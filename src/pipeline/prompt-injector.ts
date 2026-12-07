/**
 * 多预设多深度提示词组装与宿主注入服务 (PromptInjector)。
 *
 * @remarks
 * 负责将「故事插画」、「素材创作」、「词汇指导」、「素材注入」四类提示词预设动态计算，
 * 按 `(position, depth, role)` 聚合段落并按 `order` 升序拼接，通过宿主
 * `SillyTavern.getContext().setExtensionPrompt` 写入生成上下文：
 * 1. 素材单层列表渲染：根据当前会话启用设置与「变量与宏管理」预设单层行模板生成
 *    `{{角色启用列表}}` 与 `{{服装启用列表}}`；
 * 2. 空素材隐藏与注释剥离：投递前剥离 `{{//...}}` 酒馆注释；素材注入通道开启「无有效素材时，跳过素材注入」且未激活有效角色与服装时整组跳过，局部列表为空时自动裁剪对称 XML 子容器；
 * 3. 失效注入项自动清理：追踪已注册的 `st_da_inj_*` 键集合，当预设关闭或条目深度变更时自动清空旧项。
 */

import type {
    ActivationTriggerMode,
    PresetCategory,
    PromptChannelId,
    PromptInjectionEntry,
    PromptChannelPresetData,
    CharacterPresetData,
    OutfitPresetData,
    MaterialFormatConfig,
    PresetItem,
    SessionMaterialState,
} from '@types';
import {
    settingsStore,
    sessionMaterialStore,
    getResolvedSessionMaterials,
    type SettingsStore,
    type DrawAssistantSettings,
} from '../store';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    resolveActiveMaterialExtractionConfig,
    resolveActiveMaterialFormatConfig,
} from './material-definitions';
import {
    DEFAULT_FORMAT_TEMPLATES,
    DEFAULT_PROMPT_END_TAG,
    DEFAULT_PROMPT_START_TAG,
    extractPairedTagBlocks,
    matchArchiveKeywords,
    matchKeywordToken,
    renderArchiveRowTemplate,
    renderMacroRowTemplate,
    resolvePromptTagPair,
    resolveStoryImageCount,
    sanitizeDrawingText,
    splitCommaKeywordTokens,
    stripTemplateComments,
    stripThinkingAndComments,
    type StripThinkingOptions,
} from '../domain';
import { getHostActiveChatId, getHostContext } from '../host';
import { logger } from '../util/logger';
import { isPlainObject } from '../util/object-safety';

export {
    DEFAULT_FORMAT_TEMPLATES,
    matchKeywordToken,
    renderArchiveRowTemplate,
    renderMacroRowTemplate,
};

/** 宿主扩展提示词注入键名前缀 */
const PROMPT_EXTENSION_KEY_PREFIX = 'st_da_inj_';

const PROMPT_CHANNEL_DEFS: ReadonlyArray<{
    readonly id: PromptChannelId;
    readonly category: PresetCategory;
}> = [
    { id: 'story', category: 'prompt_story' },
    { id: 'vocab', category: 'prompt_vocab' },
    { id: 'character', category: 'prompt_character' },
    { id: 'material', category: 'prompt_material' },
];

const PROMPT_INJECTOR_DEPENDENT_SETTINGS_KEYS = new Set<string>([
    'enabled',
    'promptInjection',
    'materialConfig',
    'promptStartTag',
    'promptEndTag',
    'storyImageCount',
]);

const PROMPT_INJECTOR_DEPENDENT_PRESET_KEYS = new Set<string>([
    'presets',
    'presets.prompt_story',
    'presets.prompt_vocab',
    'presets.prompt_character',
    'presets.prompt_material',
    'presets.material_formats',
    'presets.material_extractions',
]);

/**
 * 判断 `settings:updated` 事件是否会影响提示词注入结果，避免 UI 或无关配置项触发冗余同步。
 */
export function shouldSyncPromptInjectorOnSettingsUpdate(event?: {
    readonly key?: string;
    readonly keys?: readonly string[];
    readonly isReset?: boolean;
}): boolean {
    if (!event || event.isReset) {
        return true;
    }

    const matchesKey = (candidate: string): boolean => {
        if (PROMPT_INJECTOR_DEPENDENT_PRESET_KEYS.has(candidate)) {
            return true;
        }
        if (candidate.startsWith('presets.')) {
            return false;
        }
        for (const depKey of PROMPT_INJECTOR_DEPENDENT_SETTINGS_KEYS) {
            if (candidate === depKey || candidate.startsWith(`${depKey}.`)) {
                return true;
            }
        }
        return false;
    };

    if (typeof event.key === 'string' && matchesKey(event.key)) {
        return true;
    }
    if (Array.isArray(event.keys)) {
        for (const key of event.keys) {
            if (matchesKey(key)) {
                return true;
            }
        }
    }
    return event.key === undefined && (!event.keys || event.keys.length === 0);
}

/** 素材启用列表单层行渲染结果 */
export interface MaterialRenderedListsResult {
    /** 当前会话标识（位于无宿主上下文环境时为空） */
    readonly sessionChatId?: string;
    /** 角色列表文本（对应 {{角色启用列表}}） */
    readonly charactersText: string;
    /** 服装列表文本（对应 {{服装启用列表}}） */
    readonly outfitsText: string;
    /** 角色可用宏列表文本（对应 {{角色可用宏列表}}） */
    readonly characterMacrosText: string;
    /** 服装可用宏列表文本（对应 {{服装可用宏列表}}） */
    readonly outfitMacrosText: string;
    /** 命中的角色条数 */
    readonly charactersCount: number;
    /** 命中的服装条数 */
    readonly outfitsCount: number;
    /** 命中的角色是否实际携带至少一套有效专属服装 */
    readonly hasBoundOutfits?: boolean;
    /** 命中的角色展示名列表 */
    readonly matchedCharacterNames: string[];
    /** 命中的服装展示名列表 */
    readonly matchedOutfitNames: string[];
}

/** 命中的单条提示词注入摘要 */
export interface MatchedPromptEntrySummary {
    readonly channelId: PromptChannelId;
    readonly entryId: string;
    readonly entryName: string;
    readonly triggerMode: ActivationTriggerMode;
    readonly matchedKeywords?: readonly string[];
    readonly position: 0 | 1 | 2;
    readonly depth: number;
    readonly role: 0 | 1 | 2;
    readonly order: number;
    readonly renderedContent: string;
}

/** 按 (position, depth, role) 聚合后的单个宿主注入段落 */
export interface PromptInjectionBucket {
    readonly key: string;
    readonly position: 0 | 1 | 2;
    readonly depth: number;
    readonly role: 0 | 1 | 2;
    readonly content: string;
    readonly entries: MatchedPromptEntrySummary[];
}

/** 提示词注入整体计算结果 */
export interface PromptComputedResult {
    readonly buckets: PromptInjectionBucket[];
    readonly matchedEntries: MatchedPromptEntrySummary[];
    readonly materialLists: MaterialRenderedListsResult;
}

/** 提示词注入计算可选参数 */
export interface ComputePromptInjectionsOptions {
    /** 配置快照（缺省读取全局 settingsStore） */
    readonly settings?: DrawAssistantSettings;
    /** 当前会话级素材状态快照（缺省读取全局 sessionMaterialStore） */
    readonly sessionMaterials?: SessionMaterialState;
    /** 聊天消息数组（缺省读取宿主 context.chat） */
    readonly chatMessages?: Array<{ mes?: string }>;
    /** 是否忽略插件总开关与预设级开关（供设置页实时预览使用，单条目自身的 enabled 仍生效） */
    readonly ignoreChannelEnabled?: boolean;
    /** 仅计算指定的预设类型子集（缺省计算全部四类） */
    readonly channels?: PromptChannelId[];
}

export { stripThinkingAndComments, type StripThinkingOptions };

/**
 * 剥离历史消息中的代码块、思考块、生图指令块与角色/服装档案块，防止已输出标签或草稿误触发关键词条目。
 */
function stripAiMarkupForKeywordScan(
    text: string,
    settings?: DrawAssistantSettings
): string {
    if (!text) {
        return '';
    }

    const extraction = settings ? resolveActiveMaterialExtractionConfig(settings) : undefined;
    const { startTag: promptStart, endTag: promptEnd } = resolvePromptTagPair(settings);

    const stripByRanges = (
        input: string,
        ranges: ReadonlyArray<{ startIndex: number; endIndex: number }>
    ): string => {
        if (ranges.length === 0) return input;
        const parts: string[] = [];
        let cursor = 0;
        for (const r of ranges) {
            if (r.startIndex > cursor) {
                parts.push(input.slice(cursor, r.startIndex));
            }
            parts.push(' ');
            cursor = r.endIndex;
        }
        if (cursor < input.length) {
            parts.push(input.slice(cursor));
        }
        return parts.join('');
    };

    const archiveTags: string[] = [];
    if (extraction) {
        if (extraction.charStartTag?.trim()) archiveTags.push(extraction.charStartTag.trim());
        if (extraction.outfitStartTag?.trim()) archiveTags.push(extraction.outfitStartTag.trim());
    }

    let result = sanitizeDrawingText(text, {
        promptStartTag: promptStart,
        archiveStartTags: archiveTags,
    });

    const drawingTagPairs: Array<{ start: string; end: string }> = [
        { start: DEFAULT_PROMPT_START_TAG, end: DEFAULT_PROMPT_END_TAG },
    ];
    if (promptStart !== DEFAULT_PROMPT_START_TAG || promptEnd !== DEFAULT_PROMPT_END_TAG) {
        drawingTagPairs.push({ start: promptStart, end: promptEnd });
    }
    for (const pair of drawingTagPairs) {
        const blocks = extractPairedTagBlocks(result, pair.start, pair.end, {
            extraStopTags: archiveTags,
        });
        result = stripByRanges(result, blocks);
    }

    const archivePairs: Array<{ start: string; end: string }> = [
        { start: '<character>', end: '</character>' },
        { start: '<outfit>', end: '</outfit>' },
    ];
    if (extraction) {
        const charStart = extraction.charStartTag.trim();
        const charEnd = extraction.charEndTag.trim();
        if (charStart && charEnd && (charStart !== '<character>' || charEnd !== '</character>')) {
            archivePairs.push({ start: charStart, end: charEnd });
        }
        const outfitStart = extraction.outfitStartTag.trim();
        const outfitEnd = extraction.outfitEndTag.trim();
        if (outfitStart && outfitEnd && (outfitStart !== '<outfit>' || outfitEnd !== '</outfit>')) {
            archivePairs.push({ start: outfitStart, end: outfitEnd });
        }
    }

    for (const pair of archivePairs) {
        const blocks = extractPairedTagBlocks(result, pair.start, pair.end, {
            extraStopTags: [promptStart],
        });
        result = stripByRanges(result, blocks);
    }

    result = result.replace(/<\/?(?:character|outfit)(?=[\s>])[^>]*>/gi, ' ');

    return result
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * 提取最近 N 条聊天消息的净化拼接文本（复用并填充按消息下标隔离的清洗缓存，避免单次组装重复正则清洗）。
 * 当 `scanDepth === 0` 时返回空字符串（禁止扫描消息记录）。
 */
function extractRecentCleanChatText(
    chatMessages: Array<{ mes?: string }> | undefined,
    scanDepth: number,
    settings?: DrawAssistantSettings,
    cleanedMessagesCache?: Map<number, string>
): string {
    if (!Array.isArray(chatMessages) || chatMessages.length === 0 || scanDepth <= 0) {
        return '';
    }
    const startIdx = Math.max(0, chatMessages.length - Math.floor(scanDepth));
    const parts: string[] = [];
    for (let idx = startIdx; idx < chatMessages.length; idx++) {
        let cleaned = cleanedMessagesCache?.get(idx);
        if (cleaned === undefined) {
            const mes = chatMessages[idx]?.mes;
            cleaned =
                typeof mes === 'string' && mes.trim()
                    ? stripAiMarkupForKeywordScan(mes, settings)
                    : '';
            cleanedMessagesCache?.set(idx, cleaned);
        }
        if (cleaned) {
            parts.push(cleaned);
        }
    }
    return parts.join('\n');
}

/**
 * 根据当前会话启用规则、全局与会话素材合并池、聊天上下文与单层行模板计算角色与服装启用列表文本。
 */
export function computeMaterialRenderedLists(options: {
    readonly settings?: DrawAssistantSettings;
    readonly sessionMaterials?: SessionMaterialState;
    readonly chatMessages?: Array<{ mes?: string }>;
    readonly formatOverride?: Partial<MaterialFormatConfig>;
    readonly cleanedMessagesCache?: Map<number, string>;
} = {}): MaterialRenderedListsResult {
    const hostContext = getHostContext();
    const settings = options.settings ?? settingsStore.getSettings();
    const sessionMaterials = options.sessionMaterials ?? sessionMaterialStore.getState();
    const sessionChatId = getHostActiveChatId();
    const chatMessages =
        options.chatMessages ??
        (hostContext?.chat as Array<{ mes?: string }> | undefined) ??
        [];

    const resolvedPool = getResolvedSessionMaterials(sessionMaterials);

    const allCharPresets = resolvedPool.characters
        .map((entry) => ({
            id: entry.id,
            name: entry.item.name,
            data: normalizeCharacterData(entry.item.data),
        }))
        .filter((p) => Boolean(p.data.name.trim()));

    const allOutfitPresets = resolvedPool.outfits
        .map((entry) => ({
            id: entry.id,
            name: entry.item.name,
            data: normalizeOutfitData(entry.item.data),
        }))
        .filter((p) => Boolean(p.data.name.trim()));

    const fmtData = resolveActiveMaterialFormatConfig(settings);

    const format: MaterialFormatConfig = {
        ...DEFAULT_FORMAT_TEMPLATES,
        characterTemplate: fmtData.characterTemplate,
        outfitTemplate: fmtData.outfitTemplate,
        macroTemplate: fmtData.macroTemplate,
        ...(options.formatOverride || {}),
    };

    const effectiveMacroTemplate =
        format.macroTemplate || DEFAULT_FORMAT_TEMPLATES.macroTemplate || '- {{macro}}: {{description}}';

    const charRules = fmtData.characterMacros;
    const outfitRules = fmtData.outfitMacros;

    const characterMacrosText = charRules
        .map((r) => renderMacroRowTemplate(effectiveMacroTemplate, r))
        .join('\n');

    const outfitMacrosText = outfitRules
        .map((r) => renderMacroRowTemplate(effectiveMacroTemplate, r))
        .join('\n');

    const scanDepth =
        typeof sessionMaterials.scanDepth === 'number' &&
        Number.isFinite(sessionMaterials.scanDepth) &&
        sessionMaterials.scanDepth >= 0
            ? Math.floor(sessionMaterials.scanDepth)
            : 2;
    const rawRecentText = extractRecentCleanChatText(
        chatMessages,
        scanDepth,
        settings,
        options.cleanedMessagesCache
    );
    const lowerRecentText = rawRecentText.toLowerCase();

    const triggeredCharacters: CharacterPresetData[] = [];
    const matchedCharacterNames: string[] = [];
    const matchedOutfitNames: string[] = [];

    for (const charPreset of allCharPresets) {
        const charData = charPreset.data;
        const rule = sessionMaterials.characterRules?.[charPreset.id];
        if (!rule?.enabled) {
            continue;
        }

        const isTriggered =
            rule.triggerMode === 'always' ||
            matchArchiveKeywords(
                charData.name,
                charData.aliases,
                rawRecentText,
                lowerRecentText
            );

        if (isTriggered) {
            triggeredCharacters.push(charData);
            matchedCharacterNames.push(charData.name);
        }
    }

    // 服装启用列表独立评估全部当前会话服装（与角色专属 boundOutfitIds 无过滤互斥关系）
    const triggeredOutfits: OutfitPresetData[] = [];
    for (const outfitPreset of allOutfitPresets) {
        const outfitData = outfitPreset.data;
        const rule = sessionMaterials.outfitRules?.[outfitPreset.id];
        if (!rule?.enabled) {
            continue;
        }

        const isTriggered =
            rule.triggerMode === 'always' ||
            matchArchiveKeywords(
                outfitData.name,
                outfitData.aliases,
                rawRecentText,
                lowerRecentText
            );

        if (isTriggered) {
            triggeredOutfits.push(outfitData);
            matchedOutfitNames.push(outfitData.name);
        }
    }

    const effectiveOutfitTemplate =
        format.outfitTemplate || DEFAULT_FORMAT_TEMPLATES.outfitTemplate;
    const effectiveCharTemplate =
        format.characterTemplate || DEFAULT_FORMAT_TEMPLATES.characterTemplate;

    const hasBoundOutfits = triggeredCharacters.some(
        (charData) =>
            Array.isArray(charData.boundOutfitIds) &&
            charData.boundOutfitIds.some((id) =>
                allOutfitPresets.some((o) => o.id === (id || '').trim())
            )
    );

    const charactersText = triggeredCharacters
        .map((c) =>
            renderArchiveRowTemplate(
                effectiveCharTemplate,
                c,
                allOutfitPresets,
                effectiveOutfitTemplate
            )
        )
        .join('\n\n---\n\n');

    const outfitsText = triggeredOutfits
        .map((o) =>
            renderArchiveRowTemplate(
                effectiveOutfitTemplate,
                o,
                allOutfitPresets
            )
        )
        .join('\n\n---\n\n');

    return {
        ...(sessionChatId ? { sessionChatId } : {}),
        charactersText,
        outfitsText,
        characterMacrosText,
        outfitMacrosText,
        charactersCount: triggeredCharacters.length,
        outfitsCount: triggeredOutfits.length,
        hasBoundOutfits,
        matchedCharacterNames,
        matchedOutfitNames,
    };
}

/**
 * 将素材变量替换为多行列表文本，并继承变量所在行的前导缩进。
 */
function replaceMaterialPlaceholderWithIndent(
    source: string,
    placeholderNamePattern: string,
    replacementText: string,
    emptyFallback: string
): string {
    const hasValue = Boolean(replacementText.trim());
    const valueToInsert = hasValue ? replacementText : emptyFallback;

    if (!valueToInsert) {
        // 当为空占位符且整行仅包含该占位符时，一并清理空白行及多余空格
        const wholeLineRegex = new RegExp(
            `^[ \\t]*\\{\\{\\s*${placeholderNamePattern}\\s*\\}\\}[ \\t]*(?:\\r?\\n|$)`,
            'gm'
        );
        const inlineRegex = new RegExp(`\\{\\{\\s*${placeholderNamePattern}\\s*\\}\\}`, 'g');
        return source.replace(wholeLineRegex, '').replace(inlineRegex, '');
    }

    const lineRegex = new RegExp(
        `^([ \\t]*)\\{\\{\\s*${placeholderNamePattern}\\s*\\}\\}`,
        'gm'
    );
    const inlineRegex = new RegExp(`\\{\\{\\s*${placeholderNamePattern}\\s*\\}\\}`, 'g');

    const afterLine = source.replace(lineRegex, (_m, indent: string) =>
        valueToInsert
            .split('\n')
            .map((line) => (line ? `${indent}${line}` : line))
            .join('\n')
    );

    return afterLine.replace(inlineRegex, () => valueToInsert);
}

/**
 * 在条目正文中注入运行期变量（{{出图数量}} / {{生图开始标记}} / {{生图结束标记}}）及角色、服装启用列表与宏说明变量。
 *
 * @remarks
 * 当 `omitEmptyBlocks` 为 true 时，将空素材变量置换为空文本，并清理对应的对称 XML 子容器；
 * 若条目仅包含宏列表变量（无启用列表变量）且当前无任何对应的可用素材宏，则直接跳过整条条目，
 * 避免在 `hideWhenEmpty: false` 或零有效素材时向上下文注入空宏说明。
 */
function applyMaterialVariablesToEntryContent(
    strippedContent: string,
    materialLists: MaterialRenderedListsResult,
    settings: DrawAssistantSettings,
    omitEmptyBlocks = true
): string {
    if (!strippedContent.includes('{{')) {
        return strippedContent;
    }

    const hasCharacters = materialLists.charactersCount > 0;
    const hasOutfits = materialLists.outfitsCount > 0;
    const hasAnyOutfitMacros = hasOutfits || Boolean(materialLists.hasBoundOutfits);
    const hasCharacterMacrosOutput =
        hasCharacters && Boolean(materialLists.characterMacrosText.trim());
    const hasOutfitMacrosOutput =
        hasAnyOutfitMacros && Boolean(materialLists.outfitMacrosText.trim());

    const hasDbListPlaceholder = /\{\{\s*(?:角色启用列表|服装启用列表)\s*\}\}/.test(
        strippedContent
    );
    const hasCharMacroPlaceholder = /\{\{\s*角色可用宏列表\s*\}\}/.test(strippedContent);
    const hasOutfitMacroPlaceholder = /\{\{\s*服装可用宏列表\s*\}\}/.test(strippedContent);

    if ((hasCharMacroPlaceholder || hasOutfitMacroPlaceholder) && !hasDbListPlaceholder) {
        const hasEffectiveCharMacros = hasCharMacroPlaceholder && hasCharacterMacrosOutput;
        const hasEffectiveOutfitMacros = hasOutfitMacroPlaceholder && hasOutfitMacrosOutput;
        if (!hasEffectiveCharMacros && !hasEffectiveOutfitMacros) {
            return '';
        }
    }

    const { startTag, endTag } = resolvePromptTagPair(settings);
    const runtimeVars: Record<string, string> = {
        出图数量: String(resolveStoryImageCount(settings)),
        生图开始标记: startTag,
        生图结束标记: endTag,
    };
    let result = strippedContent.replace(
        /\{\{\s*(出图数量|生图开始标记|生图结束标记)\s*\}\}/g,
        (_match, key: string) => runtimeVars[key]
    );

    result = replaceMaterialPlaceholderWithIndent(
        result,
        '角色启用列表',
        materialLists.charactersText,
        omitEmptyBlocks ? '' : '(当前无激活角色)'
    );
    result = replaceMaterialPlaceholderWithIndent(
        result,
        '服装启用列表',
        materialLists.outfitsText,
        omitEmptyBlocks ? '' : '(当前无激活服装)'
    );
    result = replaceMaterialPlaceholderWithIndent(
        result,
        '角色可用宏列表',
        hasCharacterMacrosOutput ? materialLists.characterMacrosText : '',
        omitEmptyBlocks ? '' : '(当前无可用角色宏)'
    );
    result = replaceMaterialPlaceholderWithIndent(
        result,
        '服装可用宏列表',
        hasOutfitMacrosOutput ? materialLists.outfitMacrosText : '',
        omitEmptyBlocks ? '' : '(当前无可用服装宏)'
    );

    if (!hasCharacterMacrosOutput) {
        result = result.replace(/<character_macros\b[^>]*>\s*<\/character_macros\s*>/gi, '');
    }
    if (!hasOutfitMacrosOutput) {
        result = result.replace(/<outfit_macros\b[^>]*>\s*<\/outfit_macros\s*>/gi, '');
    }

    if (omitEmptyBlocks) {
        result = result
            .replace(
                /<(character_database|outfit_database|character_macros|outfit_macros)\b[^>]*>\s*<\/\1\s*>/gi,
                ''
            )
            .replace(/<image_database\b[^>]*>\s*<\/image_database\s*>/gi, '');
    }

    return result.replace(/\n{3,}/g, '\n\n');
}

/**
 * 生成宿主 `setExtensionPrompt` 的注入段落唯一键名。
 */
export function buildPromptBucketKey(
    position: 0 | 1 | 2,
    depth: number,
    role: 0 | 1 | 2
): string {
    return `${PROMPT_EXTENSION_KEY_PREFIX}p${position}_d${depth}_r${role}`;
}

/**
 * 纯函数：根据当前四类预设配置、素材库与聊天上下文计算全部提示词注入结果。
 */
export function computePromptInjections(
    options: ComputePromptInjectionsOptions = {}
): PromptComputedResult {
    const hostContext = getHostContext();
    const settings = options.settings ?? settingsStore.getSettings();
    const chatMessages =
        options.chatMessages ??
        (hostContext?.chat as Array<{ mes?: string }> | undefined) ??
        [];
    const ignoreChannelEnabled = Boolean(options.ignoreChannelEnabled);

    if (!ignoreChannelEnabled && !settings.enabled) {
        return {
            buckets: [],
            matchedEntries: [],
            materialLists: {
                charactersText: '',
                outfitsText: '',
                characterMacrosText: '',
                outfitMacrosText: '',
                charactersCount: 0,
                outfitsCount: 0,
                matchedCharacterNames: [],
                matchedOutfitNames: [],
            },
        };
    }

    // 在单次计算内预先创建按消息索引隔离的清洗缓存，供素材列表与四通道关键词匹配共同复用
    const cleanedMessagesCache = new Map<number, string>();
    const materialLists = computeMaterialRenderedLists({
        settings,
        sessionMaterials: options.sessionMaterials,
        chatMessages,
        cleanedMessagesCache,
    });

    const allowedChannels = options.channels ? new Set(options.channels) : null;
    const recentTextCache = new Map<number, { raw: string; lower: string }>();
    const getRecentText = (depth: number): { raw: string; lower: string } => {
        const normalizedDepth =
            typeof depth === 'number' && Number.isFinite(depth) && depth >= 0
                ? Math.floor(depth)
                : 2;
        let cached = recentTextCache.get(normalizedDepth);
        if (cached === undefined) {
            const raw = extractRecentCleanChatText(
                chatMessages,
                normalizedDepth,
                settings,
                cleanedMessagesCache
            );
            cached = raw ? { raw, lower: raw.toLowerCase() } : { raw: '', lower: '' };
            recentTextCache.set(normalizedDepth, cached);
        }
        return cached;
    };

    interface InternalBucketEntry extends MatchedPromptEntrySummary {
        readonly seq: number;
    }

    const bucketMap = new Map<
        string,
        {
            key: string;
            position: 0 | 1 | 2;
            depth: number;
            role: 0 | 1 | 2;
            items: InternalBucketEntry[];
        }
    >();
    const matchedEntries: MatchedPromptEntrySummary[] = [];
    let globalSeq = 0;

    for (const channelDef of PROMPT_CHANNEL_DEFS) {
        if (allowedChannels && !allowedChannels.has(channelDef.id)) {
            continue;
        }

        const channelCfg = settings.promptInjection?.[channelDef.id];
        if (!ignoreChannelEnabled && !channelCfg?.enabled) {
            continue;
        }

        const hasAnyMaterial =
            materialLists.charactersCount > 0 ||
            materialLists.outfitsCount > 0;
        if (channelDef.id === 'material' && channelCfg?.hideWhenEmpty !== false && !hasAnyMaterial) {
            continue;
        }
        const omitEmptyBlocks = !(channelDef.id === 'material' && channelCfg?.hideWhenEmpty === false);

        const presetList =
            (settings.presets[channelDef.category] as
                | PresetItem<PromptChannelPresetData>[]
                | undefined) || [];
        const activePreset =
            presetList.find((p) => p.id === channelCfg?.activePresetId) || presetList[0];
        const entries: PromptInjectionEntry[] = Array.isArray(activePreset?.data?.entries)
            ? activePreset.data.entries
            : [];

        for (const entry of entries) {
            const seq = globalSeq++;
            if (!entry || !entry.enabled) {
                continue;
            }

            const triggerMode: ActivationTriggerMode =
                entry.triggerMode === 'always' ? 'always' : 'keyword';
            let isTriggered = triggerMode === 'always';
            let matchedKeywords: string[] | undefined;

            if (!isTriggered) {
                const caseSensitive = Boolean(entry.caseSensitive);
                const matchWholeWords = Boolean(entry.matchWholeWords);
                const { raw: rawText, lower: lowerText } = getRecentText(entry.scanDepth ?? 2);

                const primaryKws = splitCommaKeywordTokens(entry.keywords);
                if (primaryKws.length === 0) {
                    continue;
                }

                const secondaryKws = splitCommaKeywordTokens(entry.secondaryKeywords);
                const logic = entry.logicType || 'and_any';
                const hitPrimary = primaryKws.filter((kw) =>
                    matchKeywordToken(kw, rawText, lowerText, caseSensitive, matchWholeWords)
                );

                if (secondaryKws.length > 0) {
                    if (hitPrimary.length === 0) {
                        continue;
                    }
                    const secondaryMatched =
                        logic === 'and_all'
                            ? secondaryKws.every((kw) =>
                                  matchKeywordToken(
                                      kw,
                                      rawText,
                                      lowerText,
                                      caseSensitive,
                                      matchWholeWords
                                  )
                              )
                            : logic === 'not_any'
                              ? !secondaryKws.some((kw) =>
                                    matchKeywordToken(
                                        kw,
                                        rawText,
                                        lowerText,
                                        caseSensitive,
                                        matchWholeWords
                                    )
                                )
                              : secondaryKws.some((kw) =>
                                    matchKeywordToken(
                                        kw,
                                        rawText,
                                        lowerText,
                                        caseSensitive,
                                        matchWholeWords
                                    )
                                );
                    if (!secondaryMatched) {
                        continue;
                    }
                    matchedKeywords = hitPrimary;
                } else {
                    const primaryMatched =
                        logic === 'and_all'
                            ? hitPrimary.length === primaryKws.length
                            : logic === 'not_any'
                              ? hitPrimary.length === 0
                              : hitPrimary.length > 0;
                    if (!primaryMatched) {
                        continue;
                    }
                    if (hitPrimary.length > 0) {
                        matchedKeywords = hitPrimary;
                    }
                }

                isTriggered = true;
            }

            if (!isTriggered) {
                continue;
            }

            const stripped = stripTemplateComments(entry.content || '');
            if (!stripped.trim()) {
                continue;
            }

            const rendered = applyMaterialVariablesToEntryContent(
                stripped,
                materialLists,
                settings,
                omitEmptyBlocks
            ).trim();

            if (!rendered) {
                continue;
            }

            const position: 0 | 1 | 2 =
                entry.position === 0 || entry.position === 1 || entry.position === 2
                    ? entry.position
                    : 1;
            const depth =
                position === 1 && typeof entry.depth === 'number' && Number.isFinite(entry.depth)
                    ? Math.max(0, Math.floor(entry.depth))
                    : 0;
            const role: 0 | 1 | 2 =
                position === 1 && (entry.role === 1 || entry.role === 2) ? entry.role : 0;
            const order =
                typeof entry.order === 'number' && Number.isFinite(entry.order)
                    ? Math.floor(entry.order)
                    : 100;

            const summary: MatchedPromptEntrySummary = {
                channelId: channelDef.id,
                entryId: entry.id,
                entryName: entry.name,
                triggerMode,
                ...(matchedKeywords && matchedKeywords.length > 0 ? { matchedKeywords } : {}),
                position,
                depth,
                role,
                order,
                renderedContent: rendered,
            };
            matchedEntries.push(summary);

            const bucketKey = buildPromptBucketKey(position, depth, role);
            let bucket = bucketMap.get(bucketKey);
            if (!bucket) {
                bucket = {
                    key: bucketKey,
                    position,
                    depth,
                    role,
                    items: [],
                };
                bucketMap.set(bucketKey, bucket);
            }
            bucket.items.push({ ...summary, seq });
        }
    }

    const buckets: PromptInjectionBucket[] = [];
    for (const bucket of bucketMap.values()) {
        bucket.items.sort((a, b) => a.order - b.order || a.seq - b.seq);
        const orderedSummaries: MatchedPromptEntrySummary[] = bucket.items.map(
            ({ seq: _seq, ...rest }) => rest
        );
        buckets.push({
            key: bucket.key,
            position: bucket.position,
            depth: bucket.depth,
            role: bucket.role,
            content: orderedSummaries.map((item) => item.renderedContent).join('\n\n'),
            entries: orderedSummaries,
        });
    }

    // 注入段落按 position -> depth 降序 -> role 升序排列，便于预览面板按上下文阅读顺序展示
    buckets.sort(
        (a, b) => a.position - b.position || b.depth - a.depth || a.role - b.role
    );

    return {
        buckets,
        matchedEntries,
        materialLists,
    };
}

/**
 * 提示词宿主注入管理器。
 */
export class PromptInjector {
    private readonly _store: SettingsStore;
    private readonly _registeredMeta = new Map<
        string,
        { position: 0 | 1 | 2; depth: number; role: 0 | 1 | 2 }
    >();
    private _pendingMicrotaskPromise: Promise<PromptComputedResult> | null = null;
    private _syncEpoch = 0;

    public constructor(storeInstance?: SettingsStore) {
        this._store = storeInstance ?? settingsStore;
    }

    /**
     * 微任务合批调度提示词同步注入。
     *
     * @remarks
     * 在同一个事件循环/宏任务周期内多次调用时自动合批为微任务末尾的单次全量计算与注入，
     * 消除短时间内的密集重复正则与素材匹配计算。
     * 若调度期间发生清理或停用 (`_syncEpoch` 递增)，则放弃该微任务回写。
     *
     * @returns 最终合批执行的计算结果 Promise
     */
    public scheduleSyncToHost(): Promise<PromptComputedResult> {
        if (!this._pendingMicrotaskPromise) {
            const scheduledEpoch = this._syncEpoch;
            this._pendingMicrotaskPromise = Promise.resolve().then(() => {
                this._pendingMicrotaskPromise = null;
                if (scheduledEpoch !== this._syncEpoch) {
                    return {
                        buckets: [],
                        matchedEntries: [],
                        materialLists: {
                            charactersText: '',
                            outfitsText: '',
                            characterMacrosText: '',
                            outfitMacrosText: '',
                            charactersCount: 0,
                            outfitsCount: 0,
                            matchedCharacterNames: [],
                            matchedOutfitNames: [],
                        },
                    };
                }
                return this.syncToHost();
            });
        }
        return this._pendingMicrotaskPromise;
    }

    /**
     * 计算当前激活的所有提示词段落并同步写入 SillyTavern 宿主 `setExtensionPrompt`。
     */
    public syncToHost(): PromptComputedResult {
        // 若存在待执行的合并微任务，取消旧标记并立即按最新状态计算，避免同一事件循环内重复刷新
        if (this._pendingMicrotaskPromise) {
            this._syncEpoch += 1;
            this._pendingMicrotaskPromise = null;
        }
        const settings = this._store.getSettings();
        const hostContext = getHostContext();
        const setPromptFn = hostContext?.setExtensionPrompt;

        const computed = computePromptInjections({
            settings,
            sessionMaterials: this._store.sessionMaterials.getState(),
        });

        if (typeof setPromptFn !== 'function') {
            return computed;
        }

        const staleCandidates = new Set<string>(this._registeredMeta.keys());
        const hostPrompts = hostContext?.extensionPrompts;
        if (isPlainObject(hostPrompts)) {
            for (const existingKey of Object.keys(hostPrompts)) {
                if (existingKey.startsWith(PROMPT_EXTENSION_KEY_PREFIX)) {
                    staleCandidates.add(existingKey);
                }
            }
        }

        const nextMeta = new Map<string, { position: 0 | 1 | 2; depth: number; role: 0 | 1 | 2 }>();

        for (const bucket of computed.buckets) {
            nextMeta.set(bucket.key, {
                position: bucket.position,
                depth: bucket.depth,
                role: bucket.role,
            });
            staleCandidates.delete(bucket.key);
            try {
                setPromptFn(
                    bucket.key,
                    bucket.content,
                    bucket.position,
                    bucket.depth,
                    false,
                    bucket.role
                );
            } catch (err) {
                logger.warn(
                    `[PromptInjector] 调用宿主 setExtensionPrompt(${bucket.key}) 异常:`,
                    err
                );
            }
        }

        for (const staleKey of staleCandidates) {
            const prevMeta = this._registeredMeta.get(staleKey);
            try {
                setPromptFn(
                    staleKey,
                    '',
                    prevMeta?.position ?? 1,
                    prevMeta?.depth ?? 0,
                    false,
                    prevMeta?.role ?? 0
                );
            } catch (err) {
                logger.warn(
                    `[PromptInjector] 清理宿主失效提示词注入项 (${staleKey}) 异常:`,
                    err
                );
            }
        }

        this._registeredMeta.clear();
        for (const [k, meta] of nextMeta.entries()) {
            this._registeredMeta.set(k, meta);
        }

        return computed;
    }

    /**
     * 主动清空本扩展在宿主中注册的全部提示词注入项（供插件停用卸载时调用）。
     */
    public clearAllFromHost(): void {
        this._syncEpoch += 1;
        this._pendingMicrotaskPromise = null;
        const hostContext = getHostContext();
        const setPromptFn = hostContext?.setExtensionPrompt;
        if (typeof setPromptFn !== 'function') {
            this._registeredMeta.clear();
            return;
        }

        const keysToClear = new Set<string>(this._registeredMeta.keys());
        const hostPrompts = hostContext?.extensionPrompts;
        if (isPlainObject(hostPrompts)) {
            for (const existingKey of Object.keys(hostPrompts)) {
                if (existingKey.startsWith(PROMPT_EXTENSION_KEY_PREFIX)) {
                    keysToClear.add(existingKey);
                }
            }
        }

        for (const key of keysToClear) {
            const prevMeta = this._registeredMeta.get(key);
            try {
                setPromptFn(
                    key,
                    '',
                    prevMeta?.position ?? 1,
                    prevMeta?.depth ?? 0,
                    false,
                    prevMeta?.role ?? 0
                );
            } catch {
                // 忽略卸载阶段异常
            }
        }
        this._registeredMeta.clear();
    }
}

/** 全局提示词注入管理器单例 */
export const promptInjector = new PromptInjector();
