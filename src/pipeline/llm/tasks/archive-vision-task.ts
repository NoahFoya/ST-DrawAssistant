/**
 * 参考图多模态识图建档与档案对照修正任务执行器 (`archive-vision-task.ts`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 前置校验 `vision` 通道启用与配置完备性；
 * 2. 经 `prepareImageForVisionApi` 标准化为视觉 API 兼容的 JPEG 与尺寸；
 * 3. 调用 `aiAssistantService.executeTaskPreset` 并解析 JSON 响应；
 * 4. 严格依据 `CHARACTER_PART_KEYS` / `OUTFIT_PART_KEYS` 清洗丢弃非法部位键并规整分层标签；
 * 5. 对「对照修正」模式提供保留未提及字段的草稿合并工具，不直接写盘持久化。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    extractJsonFromLlmOutput,
    isCharacterPartKey,
    isOutfitPartKey,
    type AiTaskId,
} from '../../../domain';
import { prepareImageForVisionApi } from '../../../util/image-compress';
import {
    buildMergedArchivePreset,
    type ArchiveMergeStrategy,
    type ExtractedArchiveItem,
} from '../../archive-extractor';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    parseLayeredPartTags,
    setLayeredPartLayerRaw,
    type MaterialLayerKind,
    type MaterialPartSingleLayerKey,
} from '../../material-definitions';
import { aiAssistantService, type AiAssistantService } from '../ai-assistant-service';

export type ArchiveVisionScope = 'character' | 'both' | 'outfit';
export type ArchiveVisionMode = 'extract' | 'refine';

/** `vision` 通道未启用或缺少关键配置时抛出的可识别错误 */
export class VisionChannelNotConfiguredError extends Error {
    public readonly code = 'VISION_CHANNEL_NOT_CONFIGURED';

    public constructor(
        message = '尚未启用或完整配置「多模态视觉」模型通道，请前往「AI 助手 → 模型与接口」完成配置'
    ) {
        super(message);
        this.name = 'VisionChannelNotConfiguredError';
    }
}

export interface ExistingArchiveDraftInput {
    readonly character?: Partial<CharacterPresetData>;
    readonly outfit?: Partial<OutfitPresetData>;
}

export interface RunArchiveVisionTaskOptions {
    readonly mode: ArchiveVisionMode;
    readonly scope: ArchiveVisionScope;
    readonly imageBlob: Blob;
    /** 仅当图片已保存在 MaterialImageStorage 时传入，用于随结果回传保留关联 */
    readonly avatarIdForItems?: string;
    readonly existingArchive?: ExistingArchiveDraftInput;
    readonly userNote?: string;
    readonly signal?: AbortSignal;
    readonly service?: Pick<
        AiAssistantService,
        'getChannelConfig' | 'executeTaskPreset'
    >;
}

export interface ArchiveVisionTaskResult {
    readonly items: ExtractedArchiveItem[];
    readonly characterDraft?: CharacterPresetData;
    readonly outfitDraft?: OutfitPresetData;
    readonly note?: string;
    readonly rawText: string;
}

const SCOPE_DESCRIPTIONS: Readonly<Record<ArchiveVisionScope, string>> = {
    character: '本次识别范围：仅提取角色外貌与身体部位特征（不需生成 outfit）。',
    both: '本次识别范围：同时提取角色外貌特征（character）与配套服装样式（outfit）。',
    outfit: '本次识别范围：仅提取服装穿戴样式（不需生成 character）。',
};

function cleanTagField(raw: unknown): string {
    if (Array.isArray(raw)) {
        return raw
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean)
            .join(', ');
    }
    return typeof raw === 'string' ? raw.trim() : '';
}

function cleanTextField(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim() : '';
}

function buildDescriptionFromMeta(obj: Record<string, unknown>, extraKeys: string[]): string {
    const directDesc = cleanTextField(obj.description);
    const metaLines: string[] = [];
    const labelMap: Record<string, string> = {
        gender: '性别',
        identity: '身份设定',
        hairAndEye: '发瞳特征',
        appearanceStyle: '外貌气质',
        matchCharacter: '搭配角色',
    };
    for (const k of extraKeys) {
        const val = cleanTagField(obj[k]);
        if (val && !directDesc.includes(val)) {
            metaLines.push(`${labelMap[k] ?? k}: ${val}`);
        }
    }
    if (directDesc && metaLines.length > 0) {
        return `${directDesc}\n${metaLines.join('；')}`.trim();
    }
    return directDesc || metaLines.join('；');
}

/** 严格按白名单部位键与层级键清洗模型输出的 `parts` 对象，剔除一切非法部位键 */
export function normalizeVisionPartsMap(
    kind: MaterialLayerKind,
    rawParts: unknown
): Record<string, string> {
    if (!rawParts || typeof rawParts !== 'object' || Array.isArray(rawParts)) {
        return {};
    }

    const validStates: readonly string[] =
        kind === 'character' ? CHARACTER_PART_STATES : OUTFIT_PART_STATES;
    const isValidPart = kind === 'character' ? isCharacterPartKey : isOutfitPartKey;
    const result: Record<string, string> = {};

    for (const [partKey, rawVal] of Object.entries(rawParts as Record<string, unknown>)) {
        if (!isValidPart(partKey)) {
            continue;
        }

        if (typeof rawVal === 'string' || Array.isArray(rawVal)) {
            const flat = cleanTagField(rawVal);
            if (flat) {
                result[partKey] = setLayeredPartLayerRaw(kind, '', 'common', flat);
            }
            continue;
        }

        if (rawVal && typeof rawVal === 'object') {
            const layerObj = rawVal as Record<string, unknown>;
            let encoded = '';
            const allowedLayerKeys: MaterialPartSingleLayerKey[] = [
                'common',
                ...(validStates as MaterialPartSingleLayerKey[]),
            ];
            for (const layerKey of allowedLayerKeys) {
                const layerText = cleanTagField(layerObj[layerKey]);
                if (!layerText) continue;
                encoded = setLayeredPartLayerRaw(kind, encoded, layerKey, layerText);
            }
            if (encoded.trim()) {
                result[partKey] = encoded.trim();
            }
        }
    }

    return result;
}

function serializePartsForExistingPrompt(
    kind: MaterialLayerKind,
    parts: Record<string, string> | undefined
): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    if (!parts) return out;
    const isValidPart = kind === 'character' ? isCharacterPartKey : isOutfitPartKey;
    for (const [key, rawVal] of Object.entries(parts)) {
        if (!isValidPart(key) || !rawVal || !rawVal.trim()) continue;
        const parsed = parseLayeredPartTags(rawVal);
        const obj: Record<string, string> = {};
        if (parsed.commonTags.trim()) obj.common = parsed.commonTags.trim();
        for (const [st, tags] of Object.entries(parsed.stateTags)) {
            if (tags && tags.trim()) {
                obj[st] = tags.trim();
            }
        }
        if (Object.keys(obj).length > 0) {
            out[key] = obj;
        }
    }
    return out;
}

function buildExistingArchiveJsonText(
    scope: ArchiveVisionScope,
    existing?: ExistingArchiveDraftInput
): string {
    if (!existing) return '';
    const payload: Record<string, unknown> = {};

    if ((scope === 'character' || scope === 'both') && existing.character) {
        const normalized = normalizeCharacterData(existing.character);
        payload.character = {
            name: normalized.name,
            aliases: normalized.aliases,
            trigger: normalized.trigger,
            description: normalized.description,
            parts: serializePartsForExistingPrompt('character', normalized.parts),
        };
    }

    if ((scope === 'outfit' || scope === 'both') && existing.outfit) {
        const normalized = normalizeOutfitData(existing.outfit);
        payload.outfit = {
            name: normalized.name,
            aliases: normalized.aliases,
            trigger: normalized.trigger,
            description: normalized.description,
            parts: serializePartsForExistingPrompt('outfit', normalized.parts),
        };
    }

    return Object.keys(payload).length > 0 ? JSON.stringify(payload, null, 2) : '';
}

function buildExtractedCharacterItem(
    rawChar: Record<string, unknown>,
    avatarId?: string,
    linkedOutfitName?: string
): ExtractedArchiveItem {
    const parts = normalizeVisionPartsMap('character', rawChar.parts);
    const name = cleanTextField(rawChar.name) || 'AI 识图角色';
    const aliases = cleanTextField(rawChar.aliases);
    const trigger = cleanTagField(rawChar.trigger);
    const description = buildDescriptionFromMeta(rawChar, [
        'gender',
        'identity',
        'hairAndEye',
        'appearanceStyle',
    ]);
    const normalized = normalizeCharacterData({
        name,
        aliases,
        trigger,
        description,
        avatarId: avatarId ?? '',
        boundOutfitIds: linkedOutfitName ? [linkedOutfitName] : [],
        parts,
    });
    return {
        kind: 'character',
        rawBlock: '',
        startIndex: 0,
        name: normalized.name,
        aliases: normalized.aliases,
        trigger: normalized.trigger,
        description: normalized.description,
        boundOutfitIds: normalized.boundOutfitIds,
        ...(normalized.avatarId ? { avatarId: normalized.avatarId } : {}),
        parts: normalized.parts as Record<string, string>,
    };
}

function buildExtractedOutfitItem(
    rawOutfit: Record<string, unknown>,
    avatarId?: string
): ExtractedArchiveItem {
    const parts = normalizeVisionPartsMap('outfit', rawOutfit.parts);
    const stylePrompt = cleanTagField(rawOutfit.stylePrompt);
    if (stylePrompt && !parts.style) {
        parts.style = stylePrompt;
    }
    const name = cleanTextField(rawOutfit.name) || 'AI 识图服装';
    const aliases = cleanTextField(rawOutfit.aliases);
    const trigger = cleanTagField(rawOutfit.trigger);
    const description = buildDescriptionFromMeta(rawOutfit, ['matchCharacter']);
    const normalized = normalizeOutfitData({
        name,
        aliases,
        trigger,
        description,
        avatarId: avatarId ?? '',
        parts,
    });
    return {
        kind: 'outfit',
        rawBlock: '',
        startIndex: 0,
        name: normalized.name,
        aliases: normalized.aliases,
        trigger: normalized.trigger,
        description: normalized.description,
        boundOutfitIds: [],
        ...(normalized.avatarId ? { avatarId: normalized.avatarId } : {}),
        parts: normalized.parts as Record<string, string>,
    };
}

/** 校验视觉通道是否已启用且填写了必要参数 */
export function assertVisionChannelReady(
    service: Pick<AiAssistantService, 'getChannelConfig'> = aiAssistantService
): void {
    const cfg = service.getChannelConfig('vision');
    if (!cfg.enabled || !(cfg.baseUrl || '').trim() || !(cfg.model || '').trim()) {
        throw new VisionChannelNotConfiguredError();
    }
}

/** 执行参考图识图建档或参考图对照修正任务 */
export async function runArchiveVisionTask(
    options: RunArchiveVisionTaskOptions
): Promise<ArchiveVisionTaskResult> {
    const service = options.service ?? aiAssistantService;
    assertVisionChannelReady(service);

    if (options.signal?.aborted) {
        throw new DOMException('请求已取消', 'AbortError');
    }

    const prepared = await prepareImageForVisionApi(options.imageBlob, {
        maxEdge: 1024,
        quality: 0.85,
        targetMime: 'image/jpeg',
    });

    if (options.signal?.aborted) {
        throw new DOMException('请求已取消', 'AbortError');
    }

    const taskId: AiTaskId =
        options.mode === 'refine' ? 'archive_refine_from_image' : 'archive_from_image';
    const noteText = (options.userNote || '').trim();
    const instructionLines = [SCOPE_DESCRIPTIONS[options.scope]];
    if (noteText) {
        instructionLines.push(`用户补充说明：${noteText}`);
    }

    const existingArchiveText =
        options.mode === 'refine'
            ? buildExistingArchiveJsonText(options.scope, options.existingArchive)
            : '';

    const response = await service.executeTaskPreset(
        taskId,
        {
            taskInstruction: instructionLines.join('\n'),
            existingArchive: existingArchiveText,
            referenceImage: {
                mimeType: prepared.mimeType,
                base64: prepared.base64,
                dataUrl: prepared.dataUrl,
            },
            extraVars: {
                'task.scope': options.scope,
                'task.note': noteText,
            },
        },
        {
            signal: options.signal,
            jsonMode: true,
            scopeKey: 'task:archive_vision',
        }
    );

    const extracted = extractJsonFromLlmOutput<Record<string, unknown>>(response.text);
    if (
        !extracted.ok ||
        !extracted.data ||
        typeof extracted.data !== 'object' ||
        Array.isArray(extracted.data)
    ) {
        throw new Error(extracted.ok ? '模型返回的 JSON 根节点必须是对象' : extracted.error);
    }
    const parsed = extracted.data;
    const items: ExtractedArchiveItem[] = [];
    let characterDraft: CharacterPresetData | undefined;
    let outfitDraft: OutfitPresetData | undefined;

    const rawOutfit =
        parsed.outfit && typeof parsed.outfit === 'object' && !Array.isArray(parsed.outfit)
            ? (parsed.outfit as Record<string, unknown>)
            : null;
    const rawChar =
        parsed.character && typeof parsed.character === 'object' && !Array.isArray(parsed.character)
            ? (parsed.character as Record<string, unknown>)
            : null;

    let outfitNameForBinding: string | undefined;
    if ((options.scope === 'outfit' || options.scope === 'both') && rawOutfit) {
        const outfitItem = buildExtractedOutfitItem(rawOutfit, options.avatarIdForItems);
        items.push(outfitItem);
        outfitNameForBinding = outfitItem.name;
        outfitDraft = normalizeOutfitData({
            name: outfitItem.name,
            aliases: outfitItem.aliases,
            trigger: outfitItem.trigger,
            description: outfitItem.description,
            avatarId: outfitItem.avatarId ?? '',
            parts: outfitItem.parts,
        });
    }

    if ((options.scope === 'character' || options.scope === 'both') && rawChar) {
        const charItem = buildExtractedCharacterItem(
            rawChar,
            options.avatarIdForItems,
            options.scope === 'both' ? outfitNameForBinding : undefined
        );
        items.unshift(charItem);
        characterDraft = normalizeCharacterData({
            name: charItem.name,
            aliases: charItem.aliases,
            trigger: charItem.trigger,
            description: charItem.description,
            avatarId: charItem.avatarId ?? '',
            boundOutfitIds: charItem.boundOutfitIds,
            parts: charItem.parts,
        });
    }

    if (items.length === 0) {
        throw new Error('模型响应中未包含符合所选范围的角色或服装档案字段，请重试或调整提示词');
    }

    return {
        items,
        characterDraft,
        outfitDraft,
        note: cleanTextField(parsed.note) || undefined,
        rawText: response.text,
    };
}

function mergeLayeredPartWithStrategy(
    kind: MaterialLayerKind,
    existingRaw: string,
    incomingRaw: string,
    strategy: Exclude<ArchiveMergeStrategy, 'import_new'>
): string {
    const cleanIncoming = (incomingRaw || '').trim();
    if (!cleanIncoming) {
        return existingRaw;
    }
    const cleanExisting = (existingRaw || '').trim();
    if (!cleanExisting) {
        return cleanIncoming;
    }

    const left = parseLayeredPartTags(cleanExisting);
    const right = parseLayeredPartTags(cleanIncoming);
    const validStates = kind === 'character' ? CHARACTER_PART_STATES : OUTFIT_PART_STATES;
    let merged = cleanExisting;

    if (right.commonTags.trim()) {
        if (strategy === 'overwrite') {
            merged = setLayeredPartLayerRaw(kind, merged, 'common', right.commonTags.trim());
        } else if (!left.commonTags.trim()) {
            merged = setLayeredPartLayerRaw(kind, merged, 'common', right.commonTags.trim());
        }
    }

    for (const st of validStates) {
        const incomingState = (right.stateTags[st] || '').trim();
        if (!incomingState) continue;
        const existingState = (left.stateTags[st] || '').trim();
        if (strategy === 'overwrite') {
            merged = setLayeredPartLayerRaw(
                kind,
                merged,
                st as MaterialPartSingleLayerKey,
                incomingState
            );
        } else if (!existingState) {
            merged = setLayeredPartLayerRaw(
                kind,
                merged,
                st as MaterialPartSingleLayerKey,
                incomingState
            );
        }
    }

    return merged;
}

/** 将视觉模型修正结果按 `fill_empty` / `overwrite` 策略合并回当前编辑草稿（不直接写盘） */
export function applyRefinedArchiveToDraft<T extends CharacterPresetData | OutfitPresetData>(
    kind: 'character' | 'outfit',
    currentDraft: T,
    refinedItem: ExtractedArchiveItem,
    strategy: Exclude<ArchiveMergeStrategy, 'import_new'> = 'fill_empty'
): T {
    const baseData =
        kind === 'character'
            ? normalizeCharacterData(currentDraft as Partial<CharacterPresetData>)
            : normalizeOutfitData(currentDraft as Partial<OutfitPresetData>);

    const preMergedParts: Record<string, string> = {};
    for (const [partKey, incomingVal] of Object.entries(refinedItem.parts)) {
        const existingVal = (baseData.parts as Record<string, string>)[partKey] || '';
        preMergedParts[partKey] = mergeLayeredPartWithStrategy(
            kind,
            existingVal,
            incomingVal,
            strategy
        );
    }

    const tempPreset: PresetItem<CharacterPresetData | OutfitPresetData> = {
        id: 'draft_preview',
        name: baseData.name || refinedItem.name,
        description: baseData.description,
        data: baseData,
        updatedAt: Date.now(),
    };

    const mergedPreset = buildMergedArchivePreset(
        {
            ...refinedItem,
            // 保持既有草稿名称与参考图关联不被视觉识别意外改写
            avatarId: baseData.avatarId,
            parts: preMergedParts,
        },
        tempPreset,
        strategy
    );

    return mergedPreset.data as T;
}
