/**
 * 提示词预处理与意图解析模块。
 *
 * @remarks
 * 负责从原始输入指令中提取正负向提示词、剥离思考链与代码块干扰、
 * 按配置整理连续重复标点与多余空白行（完整保留原提示词与预设词元），构建含 promptSegments 的 GenerationRequest 请求对象。
 */

import type {
    GenerationRequest,
    PromptSegments,
    ProviderType,
    PresetItem,
    PromptPresetData,
    PromptPollingPoolItem,
    DrawingPresetData,
    ResolvedLoraSpec,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../config/constants';
import { type DrawAssistantSettings, type SettingsStore, settingsStore } from '../store/settings-store';
import {
    DEFAULT_PROMPT_END_TAG,
    DEFAULT_PROMPT_START_TAG,
    extractPairedTagBlocks,
    findSingleLinePairedAngleIndices,
    joinPromptSegment,
    normalizePresetNameKey,
    resolvePromptTagPair,
    resolveTriggeredLoras,
    sanitizeDrawingText,
    supportsLoraSyntax,
} from '../domain';
import {
    createMacroResolutionContext,
    resolvePromptMacros,
    type MacroResolutionContext,
} from './macro-resolver';
import { resolveActiveMaterialExtractionConfig } from './material-definitions';
import { sanitizeLoraPrompts } from './lora-utils';
import { providerRegistry } from '../provider/registry';
import { logger } from '../util/logger';

/** 提示词轮询候选池解析结果 */
export interface ResolvedPromptPollingResult {
    readonly isPolling: boolean;
    readonly hasExplicitPool: boolean;
    readonly candidates: PresetItem<PromptPresetData>[];
    readonly missingEntries: PromptPollingPoolItem[];
}

/**
 * 统一解析指定生图参数预设的提示词轮询候选预设列表与失效项（供预处理管线、资产校验与 UI 共用）。
 */
export function resolvePromptPollingCandidates(
    store: Pick<SettingsStore, 'getPresets'>,
    provider: ProviderType,
    drawingPreset?: DrawingPresetData | null
): ResolvedPromptPollingResult {
    const isPolling = drawingPreset?.promptPresetId === PROMPT_POLLING_PRESET_ID;
    const pool = Array.isArray(drawingPreset?.promptPollingPool)
        ? drawingPreset.promptPollingPool
        : [];
    const hasExplicitPool = pool.length > 0;
    const allPrompts =
        typeof store.getPresets === 'function'
            ? store.getPresets<PromptPresetData>('prompts', provider)
            : [];

    if (!isPolling) {
        return { isPolling: false, hasExplicitPool, candidates: [], missingEntries: [] };
    }

    if (!hasExplicitPool) {
        return {
            isPolling: true,
            hasExplicitPool: false,
            candidates: [...allPrompts],
            missingEntries: [],
        };
    }

    const byId = new Map(allPrompts.map((p) => [p.id, p]));
    const byName = new Map(
        allPrompts
            .filter((p) => Boolean(p.name?.trim()))
            .map((p) => [normalizePresetNameKey(p.name), p])
    );

    const candidates: PresetItem<PromptPresetData>[] = [];
    const seenIds = new Set<string>();
    const missingEntries: PromptPollingPoolItem[] = [];

    for (const entry of pool) {
        if (!entry) continue;
        const matched =
            byId.get(entry.presetId) ??
            (entry.presetName ? byName.get(normalizePresetNameKey(entry.presetName)) : undefined);
        if (!matched) {
            missingEntries.push(entry);
            continue;
        }
        if (entry.enabled !== false && !seenIds.has(matched.id)) {
            seenIds.add(matched.id);
            candidates.push(matched);
        }
    }

    return {
        isPolling: true,
        hasExplicitPool: true,
        candidates,
        missingEntries,
    };
}

/**
 * 解析当前生效生图参数预设用于资产/LoRA 校验的关联提示词预设列表（统一支持固定预设与轮询模式）。
 */
export function resolveEffectivePromptPresetsForValidation(
    store: Pick<SettingsStore, 'getPreset' | 'getPresets'>,
    provider: ProviderType,
    drawingPreset?: DrawingPresetData | null
): PromptPresetData[] {
    const pid = drawingPreset?.promptPresetId;
    if (!pid) return [];
    if (pid === PROMPT_POLLING_PRESET_ID) {
        return resolvePromptPollingCandidates(store, provider, drawingPreset).candidates.map(
            (item) => item.data
        );
    }
    const pp = store.getPreset<PromptPresetData>('prompts', pid, provider);
    return pp ? [pp.data] : [];
}

/**
 * 过滤消息文本中的干扰标签。
 *
 * @remarks
 * 剥离 HTML 注释、已闭合与未闭合的大模型思考链 (<think>/<imagethink>/<designthink>) 以及代码块，
 * 避免模型思考草稿与大段代码块干扰提取或混入生图提示词；不误删正文行内反引号内容。
 */
function sanitizeMessageText(
    rawText: string,
    promptStartTag?: string,
    archiveStartTags?: readonly string[]
): string {
    if (!rawText || typeof rawText !== 'string') {
        return '';
    }
    return sanitizeDrawingText(rawText, {
        promptStartTag,
        archiveStartTags,
    });
}

/** 在成对 `<...>` 语法标签外部将中文全角逗号与顿号替换为英文半角逗号 */
function replaceChineseCommasOutsideTags(line: string): string {
    const pairedAngles = findSingleLinePairedAngleIndices(line);
    let result = '';
    let angle = 0;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            result += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            result += ch;
            escaped = true;
            continue;
        }
        if (ch === '<' && pairedAngles.has(i)) {
            angle++;
            result += ch;
        } else if (ch === '>' && pairedAngles.has(i)) {
            angle = Math.max(0, angle - 1);
            result += ch;
        } else if (angle === 0 && (ch === '，' || ch === '、')) {
            const hasRemainingNonSpace = /[ \t]*[^\s]/.test(line.slice(i + 1));
            result = result.replace(/[ \t]+$/, '') + (hasRemainingNonSpace ? ', ' : ',');
            while (i + 1 < line.length && (line[i + 1] === ' ' || line[i + 1] === '\t')) {
                i++;
            }
        } else {
            result += ch;
        }
    }
    return result;
}

/** 仅折叠连续重复的同类分隔与句读标点（保留 `::` 权重边界、单逗号原有空格与 `...`/`……` 省略号） */
function collapseDuplicatePunctuation(line: string): string {
    return line
        .replace(/[ \t]*,[ \t]*(?:,[ \t]*)+/g, ', ')
        .replace(/，(?:[ \t]*，)+/g, '，')
        .replace(/、(?:[ \t]*、)+/g, '、')
        .replace(/。(?:[ \t]*。)+/g, '。')
        .replace(/；(?:[ \t]*；)+/g, '；')
        .replace(/;(?:[ \t]*;)+/g, ';')
        .replace(/！(?:[ \t]*！)+/g, '！')
        .replace(/？(?:[ \t]*？)+/g, '？')
        .replace(/[ \t]+/g, ' ')
        .trim();
}

/** 提示词标点与空行清理选项 */
export interface CleanPromptOptions {
    /** 是否自动整理连续重复标点、多余逗号并去除多余空白行，默认为 true */
    readonly cleanPunctuation?: boolean;
    /** 是否将中文全角逗号与顿号规整为英文半角逗号，默认为 false */
    readonly normalizeChinesePunctuation?: boolean;
}

/**
 * 统一规范化提示词符号与空行：按需折叠连续重复标点、清理首尾悬空逗号并去除多余空白行，
 * 不删减词元也不改写单个逗号的原有空白习惯，完整保留权重语法、自然语言与画师串写法。
 *
 * @param rawPrompt 原始提示词文本
 * @param options 标点整理选项对象
 * @returns 规整后的提示词文本
 */
export function cleanPromptText(rawPrompt: string, options: CleanPromptOptions = {}): string {
    if (!rawPrompt || typeof rawPrompt !== 'string') {
        return '';
    }

    const cleanPunctuation = options.cleanPunctuation !== false;
    const normalizeZh = Boolean(options.normalizeChinesePunctuation);

    const normalizedLines = rawPrompt.replace(/\r\n?/g, '\n').split('\n');
    while (normalizedLines.length > 0 && !normalizedLines[0].trim()) {
        normalizedLines.shift();
    }
    while (normalizedLines.length > 0 && !normalizedLines[normalizedLines.length - 1].trim()) {
        normalizedLines.pop();
    }
    if (normalizedLines.length === 0) {
        return '';
    }

    if (!cleanPunctuation && !normalizeZh) {
        return normalizedLines.join('\n').trim();
    }

    const workingLines = cleanPunctuation
        ? normalizedLines.filter((line) => Boolean(line.trim()))
        : normalizedLines;
    const processedLines: string[] = [];

    for (let i = 0; i < workingLines.length; i++) {
        let line = workingLines[i].trim();
        if (!line) {
            processedLines.push('');
            continue;
        }

        if (normalizeZh) {
            line = replaceChineseCommasOutsideTags(line);
        }
        if (cleanPunctuation) {
            line = collapseDuplicatePunctuation(line).replace(/^[ \t]*,[ \t]*/, '');
            if (!line) {
                continue;
            }
        }

        processedLines.push(line);
    }

    if (cleanPunctuation && processedLines.length > 0) {
        const lastIdx = processedLines.length - 1;
        processedLines[lastIdx] = processedLines[lastIdx].replace(/,[ \t]*$/, '').trim();
        if (!processedLines[lastIdx]) {
            processedLines.pop();
        }
    }

    return processedLines.join('\n').trim();
}

/**
 * 统一提示词片段拼接（具体实现位于领域层并在此保持对外导出兼容）。
 */
export { joinPromptSegment };

/** 楼层中提取出的生图指令描述 */
export interface ExtractedDrawingCommand {
    rawMatch: string;
    promptText: string;
    instructionIndex: number;
    startTag?: string;
    endTag?: string;
}

/**
 * 从文本中扫描并提取生图指令。
 * @param text 消息原文
 * @param startTag 起始标签 (默认 'image###')
 * @param endTag 结束标签 (默认 '###')
 */
export function extractDrawingCommands(
    text: string,
    startTag = DEFAULT_PROMPT_START_TAG,
    endTag = DEFAULT_PROMPT_END_TAG,
    archiveStartTags?: readonly string[]
): ExtractedDrawingCommand[] {
    if (!text) return [];

    // 配置为空或仅含空白时回退至默认指令标签
    const { startTag: cleanStart, endTag: cleanEnd } = resolvePromptTagPair({
        promptStartTag: startTag,
        promptEndTag: endTag,
    });
    if (cleanStart.toLowerCase() === cleanEnd.toLowerCase()) {
        return [];
    }

    // 先行清洗思考链、注释与代码块干扰，避免草稿伪指令被错误提取
    const sanitizedText = sanitizeMessageText(text, cleanStart, archiveStartTags);
    const blocks = extractPairedTagBlocks(sanitizedText, cleanStart, cleanEnd, {
        skipInlineCode: true,
        skipFencedCode: true,
        extraStopTags: archiveStartTags,
    });

    const commands: ExtractedDrawingCommand[] = [];
    let idx = 0;
    for (const block of blocks) {
        const promptText = block.body.trim();
        if (promptText) {
            commands.push({
                rawMatch: block.rawMatch,
                promptText,
                instructionIndex: idx++,
                startTag: cleanStart,
                endTag: cleanEnd,
            });
        }
    }

    return commands;
}

/**
 * 按照首个英文管道符 `|` 分离正向提示词与负向提示词。
 *
 * @remarks
 * 遵循业界常规约定：首个管道符左侧为正向提示词，右侧为负向提示词。
 * 若不存在管道符，则全量文本视为正向提示词，负向词为空字符串。
 *
 * @param input 原始输入文本
 * @returns 正向与负向提示词对象
 */
export function separatePromptByPipe(input: string): { positive: string; negative: string } {
    const safe = (input ?? '').trim();
    const pairedAngles = findSingleLinePairedAngleIndices(safe);
    let paren = 0;
    let square = 0;
    let curly = 0;
    let angle = 0;
    let escaped = false;
    let pipeIndex = -1;

    for (let i = 0; i < safe.length; i++) {
        const ch = safe[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === '<' && pairedAngles.has(i)) angle++;
        else if (ch === '>' && pairedAngles.has(i)) angle = Math.max(0, angle - 1);
        else if (
            ch === '|' &&
            paren === 0 &&
            square === 0 &&
            curly === 0 &&
            angle === 0
        ) {
            pipeIndex = i;
            break;
        }
    }

    if (pipeIndex !== -1) {
        return {
            positive: safe.substring(0, pipeIndex).trim(),
            negative: safe.substring(pipeIndex + 1).trim(),
        };
    }

    return {
        positive: safe,
        negative: '',
    };
}

/**
 * 构建提示词请求的入参配置项。
 */
export interface BuildPromptOptions {
    /** 用户原始输入或楼层提取文本 */
    rawPrompt: string;
    /** 可选的图生图原图数据（Blob 或 Base64 字符串） */
    sourceImage?: Blob | string;
    /** 可选的局部重绘蒙版遮罩数据（Blob 或 Base64 字符串） */
    maskImage?: Blob | string;
    /** 可选的单次调用覆盖参数（优先于预设参数） */
    parameters?: Record<string, unknown>;
    /** 目标生图服务提供方类型 */
    providerType?: ProviderType;
}

/**
 * 提示词预处理器。
 */
export class PromptPipeline {
    private readonly _settingsStore: SettingsStore;
    private readonly _lastPolledByProvider = new Map<ProviderType, string>();

    public constructor(settingsStoreInstance?: SettingsStore) {
        this._settingsStore = settingsStoreInstance ?? settingsStore;
    }

    /**
     * 解析原始提示词、展开素材宏、应用预设并装配 GenerationRequest 请求对象：
     * 1. 过滤干扰标签（思考链、代码块）；
     * 2. 按服务能力分离正负向提示词；
     * 3. 展开本地素材库宏 ($ID$ / $ID-key1-key2$)；
     * 4. 解析关联的生图参数预设与提示词预设（含轮询池）；
     * 5. 提取预设前后缀与负向词，并解析关键词触发 LoRA 列表；
     * 6. 完整保留原有标签词元、权重语法与画师串写法，不执行隐式语法改写或去重删词；
     * 7. 对不支持 LoRA 语法的后端剥离残留 `<lora:...>` / `<wlr:...>`；
     * 8. 分别整理各片段连续重复标点与空行，保留前/后置预设与正文边界输出独立 `promptSegments`（供 NovelAI V4+ `[Base]`/`[Char]` 分块隔离注入）。
     *
     * @param options 处理配置项
     * @returns 装配好的生图请求对象
     */
    public buildGenerationRequest(options: BuildPromptOptions): GenerationRequest {
        const currentSettings = this._settingsStore.getSettings();
        const shouldCleanPunctuation = currentSettings?.cleanPromptPunctuation !== false;
        const normalizeChinesePunctuation = Boolean(currentSettings?.normalizeChinesePunctuation);
        const provider = options.providerType;
        const params = options.parameters || {};

        const supportsNegative = provider
            ? providerRegistry.getProvider(provider)?.supportsNegativePrompt !== false
            : true;
        const paramNegative =
            supportsNegative && typeof params.negativePrompt === 'string'
                ? params.negativePrompt.trim()
                : '';

        let sharedMacroContext: MacroResolutionContext | null = null;
        const getMacroContext = (): MacroResolutionContext => {
            if (!sharedMacroContext) {
                const sessionStore = this._settingsStore.sessionMaterials;
                const resolvedMaterials = sessionStore?.getResolvedMaterials?.();
                sharedMacroContext = createMacroResolutionContext(
                    currentSettings,
                    resolvedMaterials ? undefined : sessionStore?.getState?.(),
                    resolvedMaterials
                );
            }
            return sharedMacroContext;
        };

        const unresolvedMacros: string[] = [];
        const prepared = this.preparePromptInputs(
            options.rawPrompt,
            paramNegative,
            supportsNegative,
            currentSettings,
            getMacroContext,
            unresolvedMacros
        );
        const bindings = this.resolvePresetBindings(provider, params);
        const compiled = this.compilePresetAndLoras({
            provider,
            supportsNegative,
            prepared,
            promptPreset: bindings.promptPreset,
            currentSettings,
            getMacroContext,
            unresolvedMacros,
        });

        if (unresolvedMacros.length > 0) {
            const uniqueUnresolved = Array.from(new Set(unresolvedMacros));
            logger.warn(`未找到角色/服装宏定义：${uniqueUnresolved.map((m) => `$${m}$`).join(', ')}`);
        }

        const finalized = this.finalizePromptSegments({
            supportsNegative,
            cleanOptions: {
                cleanPunctuation: shouldCleanPunctuation,
                normalizeChinesePunctuation,
            },
            presetPrefix: compiled.presetPrefix,
            positiveBody: compiled.positiveBody,
            presetSuffix: compiled.presetSuffix,
            presetDefaultNeg: compiled.presetDefaultNeg,
            userNegative: compiled.userNegative,
        });

        return {
            prompt: finalized.cleanPositive,
            negativePrompt: finalized.cleanNegative || undefined,
            rawPrompt: prepared.rawPositiveInput,
            rawNegativePrompt: prepared.rawNegativeInput || undefined,
            promptSegments: finalized.promptSegments,
            loras: compiled.resolvedLoras.length > 0 ? compiled.resolvedLoras : undefined,
            sourceImage: options.sourceImage ?? (params.sourceImage as Blob | string | undefined),
            maskImage: options.maskImage ?? (params.maskImage as Blob | string | undefined),
            resolvedPromptPresetId: bindings.resolvedPromptPresetId,
            resolvedPromptPresetName: bindings.resolvedPromptPresetName,
            resolvedDrawingPresetId: bindings.resolvedDrawingPresetId,
            resolvedDrawingPresetName: bindings.resolvedDrawingPresetName,
            parameters: options.parameters,
        };
    }

    /** 展开单个文本片段中的本地素材宏并收集未解析标记 */
    private expandMaterialMacros(
        input: string,
        currentSettings: DrawAssistantSettings,
        getMacroContext: () => MacroResolutionContext,
        unresolvedMacros: string[]
    ): string {
        if (!input || !input.includes('$')) {
            return input;
        }
        const res = resolvePromptMacros(
            input,
            currentSettings,
            undefined,
            getMacroContext()
        );
        if (res.unresolvedMacros.length > 0) {
            unresolvedMacros.push(...res.unresolvedMacros);
        }
        return res.text;
    }

    /** 阶段一：清洗原始输入标签、按后端能力分离正负向并展开素材宏 */
    private preparePromptInputs(
        rawPromptInput: string,
        paramNegative: string,
        supportsNegative: boolean,
        currentSettings: DrawAssistantSettings,
        getMacroContext: () => MacroResolutionContext,
        unresolvedMacros: string[]
    ): {
        rawPositiveInput: string;
        rawNegativeInput: string;
        macroExpandedPositive: string;
        positive: string;
        negative: string;
    } {
        const sanitizedRaw = sanitizeMessageText(rawPromptInput);
        const { positive: rawPositive, negative: parsedNegative } = supportsNegative
            ? separatePromptByPipe(sanitizedRaw)
            : { positive: sanitizedRaw.trim(), negative: '' };
        const rawNegative = supportsNegative ? parsedNegative : '';
        const combinedNegative = [rawNegative, paramNegative].filter(Boolean).join(', ');

        const positive = this.expandMaterialMacros(
            rawPositive,
            currentSettings,
            getMacroContext,
            unresolvedMacros
        );
        const negative = this.expandMaterialMacros(
            combinedNegative,
            currentSettings,
            getMacroContext,
            unresolvedMacros
        );

        return {
            rawPositiveInput: rawPositive.trim(),
            rawNegativeInput: combinedNegative.trim(),
            // 保留仅包含当次生图正文与素材宏展开的快照，供关键词触发 LoRA 判定
            macroExpandedPositive: positive,
            positive,
            negative,
        };
    }

    /** 阶段二：解析关联生图预设与提示词预设（包含轮询池选择） */
    private resolvePresetBindings(
        provider: ProviderType | undefined,
        params: Record<string, unknown>
    ): {
        promptPreset?: PromptPresetData;
        resolvedDrawingPresetId?: string;
        resolvedDrawingPresetName?: string;
        resolvedPromptPresetId?: string;
        resolvedPromptPresetName?: string;
    } {
        let promptPreset: PromptPresetData | undefined;
        let drawingPreset: DrawingPresetData | undefined;
        let resolvedDrawingPresetId: string | undefined;
        let resolvedDrawingPresetName: string | undefined;
        let resolvedPromptPresetId: string | undefined;
        let resolvedPromptPresetName: string | undefined;

        const hasExplicitPromptPreset =
            Object.prototype.hasOwnProperty.call(params, 'promptPresetId') &&
            params.promptPresetId !== undefined;
        let promptPresetId =
            typeof params.promptPresetId === 'string' && params.promptPresetId.trim()
                ? params.promptPresetId.trim()
                : undefined;

        if (provider) {
            const explicitDrawingId =
                typeof params.drawingPresetId === 'string' && params.drawingPresetId.trim()
                    ? params.drawingPresetId.trim()
                    : undefined;
            const resolved = this._settingsStore.resolveDrawingPreset<DrawingPresetData>(provider, {
                explicitPresetId: explicitDrawingId,
            });
            drawingPreset = resolved.preset;
            resolvedDrawingPresetId = resolved.presetId;
            resolvedDrawingPresetName = resolved.presetName;
            if (!hasExplicitPromptPreset && !promptPresetId) {
                promptPresetId = drawingPreset?.promptPresetId;
            }
        }

        if (promptPresetId === PROMPT_POLLING_PRESET_ID) {
            if (!provider) {
                throw new Error('使用提示词轮询时必须指定生图服务');
            }
            const pollingInfo = resolvePromptPollingCandidates(
                this._settingsStore,
                provider,
                drawingPreset
            );
            if (pollingInfo.candidates.length === 0) {
                throw new Error(
                    pollingInfo.hasExplicitPool
                        ? '提示词轮询池中暂无已启用的有效预设，请在生图参数预设的轮询面板中勾选至少一项提示词预设'
                        : '当前暂无已启用的提示词预设可供轮询，请至少启用一项提示词预设'
                );
            }
            const lastId = this._lastPolledByProvider.get(provider);
            const pickPool =
                pollingInfo.candidates.length >= 2 && lastId
                    ? pollingInfo.candidates.filter((c) => c.id !== lastId)
                    : pollingInfo.candidates;
            const poolToUse = pickPool.length > 0 ? pickPool : pollingInfo.candidates;
            const chosen = poolToUse[Math.floor(Math.random() * poolToUse.length)];
            this._lastPolledByProvider.set(provider, chosen.id);
            promptPreset = chosen.data;
            resolvedPromptPresetId = chosen.id;
            resolvedPromptPresetName = chosen.name;
        } else if (promptPresetId) {
            const pp = this._settingsStore.getPreset<PromptPresetData>('prompts', promptPresetId, provider);
            if (!pp) {
                throw new Error(`关联的提示词预设已失效或不存在 (ID: ${promptPresetId})，请重新选择预设`);
            }
            promptPreset = pp.data;
            resolvedPromptPresetId = pp.id;
            resolvedPromptPresetName = pp.name;
        }

        return {
            promptPreset,
            resolvedDrawingPresetId,
            resolvedDrawingPresetName,
            resolvedPromptPresetId,
            resolvedPromptPresetName,
        };
    }

    /** 阶段三：合并风格预设前后缀、提取触发 LoRA 并按能力剥离不兼容语法 */
    private compilePresetAndLoras(args: {
        provider: ProviderType | undefined;
        supportsNegative: boolean;
        prepared: {
            rawPositiveInput: string;
            macroExpandedPositive: string;
            positive: string;
            negative: string;
        };
        promptPreset: PromptPresetData | undefined;
        currentSettings: DrawAssistantSettings;
        getMacroContext: () => MacroResolutionContext;
        unresolvedMacros: string[];
    }): {
        resolvedLoras: ResolvedLoraSpec[];
        presetPrefix: string;
        positiveBody: string;
        presetSuffix: string;
        presetDefaultNeg: string;
        userNegative: string;
    } {
        const {
            provider,
            supportsNegative,
            prepared,
            promptPreset,
            currentSettings,
            getMacroContext,
            unresolvedMacros,
        } = args;
        let resolvedLoras: ResolvedLoraSpec[] = [];
        let presetPrefix = '';
        let positiveBody = prepared.positive;
        let presetSuffix = '';
        let presetDefaultNeg = '';
        let userNegative = supportsNegative ? prepared.negative : '';

        if (promptPreset) {
            presetPrefix = this.expandMaterialMacros(
                (promptPreset.positivePrefix || '').trim(),
                currentSettings,
                getMacroContext,
                unresolvedMacros
            );
            presetSuffix = this.expandMaterialMacros(
                (promptPreset.positiveSuffix || '').trim(),
                currentSettings,
                getMacroContext,
                unresolvedMacros
            );
            presetDefaultNeg = supportsNegative
                ? this.expandMaterialMacros(
                      (promptPreset.negativePrompt || '').trim(),
                      currentSettings,
                      getMacroContext,
                      unresolvedMacros
                  )
                : '';

            if (Array.isArray(promptPreset.loras) && promptPreset.loras.length > 0 && supportsLoraSyntax(provider)) {
                resolvedLoras = resolveTriggeredLoras(
                    promptPreset.loras,
                    prepared.rawPositiveInput,
                    prepared.macroExpandedPositive
                );
            }
        }

        if (provider && !supportsLoraSyntax(provider)) {
            const loraOptions = {
                allowLora: false,
                allowWlr: false,
                sourceLabel: `${provider} 服务`,
                guidance: '当前绘图服务不支持 LoRA 语法',
            };
            const sanitizedUser = sanitizeLoraPrompts(positiveBody, userNegative, loraOptions);
            positiveBody = sanitizedUser.positivePrompt;
            if (userNegative) {
                userNegative = sanitizedUser.negativePrompt;
            }
            const loraTagPattern = /<(?:lora|wlr):/i;
            if (loraTagPattern.test(presetPrefix)) {
                presetPrefix = sanitizeLoraPrompts(presetPrefix, undefined, loraOptions).positivePrompt;
            }
            if (loraTagPattern.test(presetSuffix)) {
                presetSuffix = sanitizeLoraPrompts(presetSuffix, undefined, loraOptions).positivePrompt;
            }
            if (loraTagPattern.test(presetDefaultNeg)) {
                presetDefaultNeg = sanitizeLoraPrompts(presetDefaultNeg, undefined, loraOptions).positivePrompt;
            }
        }

        return {
            resolvedLoras,
            presetPrefix,
            positiveBody,
            presetSuffix,
            presetDefaultNeg,
            userNegative,
        };
    }

    /** 阶段四：规范化各片段标点空白并拼接生成正文与分块结果 */
    private finalizePromptSegments(args: {
        supportsNegative: boolean;
        cleanOptions: CleanPromptOptions;
        presetPrefix: string;
        positiveBody: string;
        presetSuffix: string;
        presetDefaultNeg: string;
        userNegative: string;
    }): {
        cleanPositive: string;
        cleanNegative: string;
        promptSegments: PromptSegments | undefined;
    } {
        const {
            supportsNegative,
            cleanOptions,
            presetPrefix,
            positiveBody,
            presetSuffix,
            presetDefaultNeg,
            userNegative,
        } = args;
        const cleanPrefix = presetPrefix ? cleanPromptText(presetPrefix, cleanOptions) : '';
        const cleanBody = positiveBody ? cleanPromptText(positiveBody, cleanOptions) : '';
        const cleanSuffix = presetSuffix ? cleanPromptText(presetSuffix, cleanOptions) : '';
        const cleanDefaultNeg = presetDefaultNeg ? cleanPromptText(presetDefaultNeg, cleanOptions) : '';
        const cleanUserNeg = userNegative ? cleanPromptText(userNegative, cleanOptions) : '';

        let cleanPositive = cleanBody;
        if (cleanPrefix) {
            cleanPositive = joinPromptSegment(cleanPrefix, cleanPositive);
        }
        if (cleanSuffix) {
            cleanPositive = joinPromptSegment(cleanPositive, cleanSuffix);
        }

        const cleanNegative = supportsNegative
            ? cleanDefaultNeg && cleanUserNeg
                ? joinPromptSegment(cleanDefaultNeg, cleanUserNeg)
                : cleanDefaultNeg || cleanUserNeg
            : '';

        const promptSegments: PromptSegments | undefined =
            cleanPrefix || cleanBody || cleanSuffix
                ? {
                      ...(cleanPrefix ? { prefix: cleanPrefix } : {}),
                      body: cleanBody,
                      ...(cleanSuffix ? { suffix: cleanSuffix } : {}),
                  }
                : undefined;

        return {
            cleanPositive,
            cleanNegative,
            promptSegments,
        };
    }

    /**
     * 从文本中提取符合当前指令标签配置的全部生图指令
     * @param text 消息原文
     */
    public extractCommands(text: string): ExtractedDrawingCommand[] {
        const settings = this._settingsStore.getSettings();
        const { startTag, endTag } = resolvePromptTagPair(settings);
        const extraction = settings ? resolveActiveMaterialExtractionConfig(settings) : undefined;
        const archiveStartTags = extraction
            ? [extraction.charStartTag, extraction.outfitStartTag].filter(Boolean)
            : undefined;
        return extractDrawingCommands(text, startTag, endTag, archiveStartTags);
    }
}

/** 计算楼层生图指令正文（trim 后）的 FNV-1a 指纹，用于正文局部编辑后的按内容哈希对齐 */
export function computeDrawingCommandHash(promptText: string): string {
    const normalized = (promptText || '').trim();
    let hash = 2166136261;
    for (let i = 0; i < normalized.length; i++) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${normalized.length}:${(hash >>> 0).toString(16)}`;
}

export interface AlignedSlotItem<T> {
    readonly newIndex: number;
    readonly oldIndex: number;
    readonly item: T;
}

export interface SlotHashAlignmentResult<T> {
    readonly keptOrRelocated: ReadonlyArray<AlignedSlotItem<T>>;
    readonly discarded: ReadonlyArray<{ readonly oldIndex: number; readonly item: T }>;
    readonly relocatedCount: number;
}

interface AlignmentScore {
    readonly matchedCount: number;
    readonly exactAnchorCount: number;
    readonly totalDisplacement: number;
}

function isBetterAlignmentScore(candidate: AlignmentScore, baseline: AlignmentScore): boolean {
    if (candidate.matchedCount !== baseline.matchedCount) {
        return candidate.matchedCount > baseline.matchedCount;
    }
    if (candidate.exactAnchorCount !== baseline.exactAnchorCount) {
        return candidate.exactAnchorCount > baseline.exactAnchorCount;
    }
    return candidate.totalDisplacement < baseline.totalDisplacement;
}

/**
 * 对同一 `commandHash` 的升序旧下标列表与目标下标列表求解保序最优对齐：
 * 按 `(matchedCount 降序, exactAnchorCount 降序, totalDisplacement 升序)` 三级比较，保持相同哈希条目原有先后顺序。
 */
function matchMonotonicIndices(
    oldIndices: ReadonlyArray<number>,
    targetIndices: ReadonlyArray<number>
): Map<number, number> {
    const m = oldIndices.length;
    const k = targetIndices.length;
    const matched = new Map<number, number>();
    if (m === 0 || k === 0) {
        return matched;
    }

    const dp: AlignmentScore[][] = Array.from({ length: m + 1 }, () =>
        Array.from({ length: k + 1 }, () => ({
            matchedCount: 0,
            exactAnchorCount: 0,
            totalDisplacement: 0,
        }))
    );
    const choice: Array<Array<'pair' | 'skipOld' | 'skipNew'>> = Array.from(
        { length: m + 1 },
        () => Array<'pair' | 'skipOld' | 'skipNew'>(k + 1).fill('skipOld')
    );

    for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= k; j++) {
            const skipOldScore = dp[i - 1][j];
            const skipNewScore = dp[i][j - 1];
            let bestScore = skipOldScore;
            let bestChoice: 'pair' | 'skipOld' | 'skipNew' = 'skipOld';

            if (isBetterAlignmentScore(skipNewScore, bestScore)) {
                bestScore = skipNewScore;
                bestChoice = 'skipNew';
            }

            const oldIdx = oldIndices[i - 1];
            const targetIdx = targetIndices[j - 1];
            const prevScore = dp[i - 1][j - 1];
            const pairScore: AlignmentScore = {
                matchedCount: prevScore.matchedCount + 1,
                exactAnchorCount: prevScore.exactAnchorCount + (oldIdx === targetIdx ? 1 : 0),
                totalDisplacement: prevScore.totalDisplacement + Math.abs(oldIdx - targetIdx),
            };
            if (isBetterAlignmentScore(pairScore, bestScore)) {
                bestScore = pairScore;
                bestChoice = 'pair';
            }

            dp[i][j] = bestScore;
            choice[i][j] = bestChoice;
        }
    }

    let i = m;
    let j = k;
    while (i > 0 && j > 0) {
        const step = choice[i][j];
        if (step === 'pair') {
            matched.set(oldIndices[i - 1], targetIndices[j - 1]);
            i -= 1;
            j -= 1;
        } else if (step === 'skipNew') {
            j -= 1;
        } else {
            i -= 1;
        }
    }
    return matched;
}

/**
 * 按指令哈希与列表顺序重映射插槽列表：
 * 1. 带 `commandHash` 的条目按哈希分组求解保序匹配，优先占用目标下标；
 * 2. 无 `commandHash` 的存量条目在其原下标未被占用且未越界时保留，其余归入 `discarded`。
 */
export function alignEntriesByCommandHash<T>(
    items: ReadonlyArray<{
        readonly oldIndex: number;
        readonly commandHash?: string;
        readonly item: T;
    }>,
    targetCommandHashes: ReadonlyArray<string>
): SlotHashAlignmentResult<T> {
    const sorted = [...items].sort((a, b) => a.oldIndex - b.oldIndex);
    const claimedTarget = new Set<number>();
    const keptOrRelocated: AlignedSlotItem<T>[] = [];
    const discarded: Array<{ readonly oldIndex: number; readonly item: T }> = [];
    const hashedGroups = new Map<string, Array<{ readonly oldIndex: number; readonly item: T }>>();
    const unhashedItems: Array<{ readonly oldIndex: number; readonly item: T }> = [];

    for (const entry of sorted) {
        if (!Number.isInteger(entry.oldIndex) || entry.oldIndex < 0) {
            discarded.push({ oldIndex: entry.oldIndex, item: entry.item });
            continue;
        }
        const cleanHash =
            typeof entry.commandHash === 'string' && entry.commandHash.trim()
                ? entry.commandHash.trim()
                : undefined;
        if (cleanHash) {
            const list = hashedGroups.get(cleanHash) ?? [];
            list.push({ oldIndex: entry.oldIndex, item: entry.item });
            hashedGroups.set(cleanHash, list);
        } else {
            unhashedItems.push({ oldIndex: entry.oldIndex, item: entry.item });
        }
    }

    const targetIndicesByHash = new Map<string, number[]>();
    for (let i = 0; i < targetCommandHashes.length; i++) {
        const hash = targetCommandHashes[i];
        if (!hash) continue;
        const bucket = targetIndicesByHash.get(hash) ?? [];
        bucket.push(i);
        targetIndicesByHash.set(hash, bucket);
    }

    let relocatedCount = 0;
    for (const [hash, groupEntries] of hashedGroups.entries()) {
        const matchedMap = matchMonotonicIndices(
            groupEntries.map((e) => e.oldIndex),
            targetIndicesByHash.get(hash) ?? []
        );
        for (const entry of groupEntries) {
            const matchedTarget = matchedMap.get(entry.oldIndex);
            if (matchedTarget !== undefined) {
                claimedTarget.add(matchedTarget);
                keptOrRelocated.push({
                    newIndex: matchedTarget,
                    oldIndex: entry.oldIndex,
                    item: entry.item,
                });
                if (matchedTarget !== entry.oldIndex) {
                    relocatedCount += 1;
                }
            } else {
                discarded.push({ oldIndex: entry.oldIndex, item: entry.item });
            }
        }
    }

    for (const entry of unhashedItems) {
        if (entry.oldIndex < targetCommandHashes.length && !claimedTarget.has(entry.oldIndex)) {
            claimedTarget.add(entry.oldIndex);
            keptOrRelocated.push({
                newIndex: entry.oldIndex,
                oldIndex: entry.oldIndex,
                item: entry.item,
            });
        } else {
            discarded.push({ oldIndex: entry.oldIndex, item: entry.item });
        }
    }

    keptOrRelocated.sort((a, b) => a.newIndex - b.newIndex);
    return { keptOrRelocated, discarded, relocatedCount };
}

/** 全局默认提示词预处理器实例 */
export const promptPipeline = new PromptPipeline();
