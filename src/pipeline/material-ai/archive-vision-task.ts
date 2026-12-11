/**
 * 参考图多模态 AI 识图生成档案任务执行器 (`archive-vision-task.ts`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 确保注册统一任务 `archive_from_image`（「图像识别建档与完善」），并调用 `aiAssistantApi.assertTaskReady` 执行三态校验（任务开关启用 ➔ 提示词预设绑定 ➔ `vision` 模型就绪）；
 * 2. 经 `prepareImageForVisionApi` 标准化为视觉 API 兼容的 JPEG 与尺寸；
 * 3. 若传入当前编辑中的既有档案草稿（`existingArchive`），注入 `@existing_archive` 并在识别前后严格锁定既有非空 `name` 不被 AI 改写；
 * 4. 严格依据 `CHARACTER_PART_KEYS` / `OUTFIT_PART_KEYS` 与基础层/状态层规范清洗模型返回的 JSON，产出 `ExtractedArchiveItem[]` 交由 `ArchiveConfirmModal` 暂存审阅与确认存档。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
} from '@types';
import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    extractJsonFromLlmOutput,
    isCharacterPartKey,
    isOutfitPartKey,
    normalizeCharacterData,
    normalizeOutfitData,
    serializeParts,
    setLayeredPartLayerRaw,
    type AiTaskId,
    type MaterialLayerKind,
    type MaterialPartSingleLayerKey,
} from '../../domain';
import { prepareImageForVisionApi } from '../../util/image-compress';
import type { ExtractedArchiveItem } from '../archive-extractor';
import { aiAssistantApi, type AiAssistantPluginApi } from '../llm';
import { ensureMaterialTasksOnApi } from './register-material-tasks';

export type ArchiveVisionScope = 'character' | 'both' | 'outfit';

export interface RunArchiveVisionTaskOptions {
    readonly scope: ArchiveVisionScope;
    readonly imageBlob: Blob;
    /** 仅当图片已保存在 MaterialImageStorage 时传入，用于随结果回传保留关联 */
    readonly avatarIdForItems?: string;
    readonly existingArchive?: ExistingArchiveDraftInput;
    readonly userNote?: string;
    readonly signal?: AbortSignal;
    readonly aiApi?: Pick<
        AiAssistantPluginApi,
        'assertTaskReady' | 'executeTask' | 'getTask' | 'registerTask'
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

function hasAnyExistingDraftField(existing?: ExistingArchiveDraftInput): boolean {
    if (!existing) return false;
    const checkDraft = (
        draft: Partial<CharacterPresetData> | Partial<OutfitPresetData> | undefined
    ): boolean => {
        if (!draft) return false;
        if (
            draft.name?.trim() ||
            draft.aliases?.trim() ||
            draft.trigger?.trim() ||
            draft.description?.trim()
        ) {
            return true;
        }
        return Object.values(draft.parts || {}).some((val) => typeof val === 'string' && val.trim());
    };
    return checkDraft(existing.character) || checkDraft(existing.outfit);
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
            parts: serializeParts('character', normalized.parts),
        };
    }

    if ((scope === 'outfit' || scope === 'both') && existing.outfit) {
        const normalized = normalizeOutfitData(existing.outfit);
        payload.outfit = {
            name: normalized.name,
            aliases: normalized.aliases,
            trigger: normalized.trigger,
            description: normalized.description,
            parts: serializeParts('outfit', normalized.parts),
        };
    }

    return Object.keys(payload).length > 0 ? JSON.stringify(payload, null, 2) : '';
}

function buildExtractedCharacterItem(
    rawChar: Record<string, unknown>,
    options: {
        readonly avatarId?: string;
        readonly lockedName?: string;
        readonly existingBoundOutfitIds?: readonly string[];
        readonly linkedOutfitName?: string;
    }
): { item: ExtractedArchiveItem; draft: CharacterPresetData } {
    const parts = normalizeVisionPartsMap('character', rawChar.parts);
    const name = options.lockedName || cleanTextField(rawChar.name) || 'AI 识图角色';
    const aliases = cleanTextField(rawChar.aliases);
    const trigger = cleanTagField(rawChar.trigger);
    const description = cleanTextField(rawChar.description);
    const mergedOutfitIds = Array.from(
        new Set([
            ...(options.existingBoundOutfitIds || []),
            ...(options.linkedOutfitName ? [options.linkedOutfitName] : []),
        ])
    );
    const normalized = normalizeCharacterData({
        name,
        aliases,
        trigger,
        description,
        avatarId: options.avatarId ?? '',
        boundOutfitIds: mergedOutfitIds,
        parts,
    });
    return {
        item: {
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
        },
        draft: normalized,
    };
}

function buildExtractedOutfitItem(
    rawOutfit: Record<string, unknown>,
    options: {
        readonly avatarId?: string;
        readonly lockedName?: string;
    }
): { item: ExtractedArchiveItem; draft: OutfitPresetData } {
    const parts = normalizeVisionPartsMap('outfit', rawOutfit.parts);
    const name = options.lockedName || cleanTextField(rawOutfit.name) || 'AI 识图服装';
    const aliases = cleanTextField(rawOutfit.aliases);
    const trigger = cleanTagField(rawOutfit.trigger);
    const description = cleanTextField(rawOutfit.description);
    const normalized = normalizeOutfitData({
        name,
        aliases,
        trigger,
        description,
        avatarId: options.avatarId ?? '',
        parts,
    });
    return {
        item: {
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
        },
        draft: normalized,
    };
}

export interface ExistingArchiveDraftInput {
    readonly character?: Partial<CharacterPresetData>;
    readonly outfit?: Partial<OutfitPresetData>;
}

const ARCHIVE_VISION_TASK_ID: AiTaskId = 'archive_from_image';

/** 执行 AI 识图生成档案任务（有既有档案草稿时自动附带对照，并锁定已有名称） */
export async function runArchiveVisionTask(
    options: RunArchiveVisionTaskOptions
): Promise<ArchiveVisionTaskResult> {
    const aiApi = options.aiApi ?? aiAssistantApi;
    ensureMaterialTasksOnApi(aiApi);
    aiApi.assertTaskReady(ARCHIVE_VISION_TASK_ID);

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

    const lockedCharName = cleanTextField(options.existingArchive?.character?.name);
    const lockedOutfitName = cleanTextField(options.existingArchive?.outfit?.name);
    const hasExisting = hasAnyExistingDraftField(options.existingArchive);
    const existingArchiveText = hasExisting
        ? buildExistingArchiveJsonText(options.scope, options.existingArchive)
        : '';

    const noteText = (options.userNote || '').trim();
    const instructionLines = [
        existingArchiveText
            ? '当前上下文：已提供既有档案草稿，请保留原样名称 (`name`) 与未冲突设定，结合参考图补全完善部位标签与描述。'
            : '当前上下文：尚未提供既有档案草稿，请根据参考图生成清晰结构化的角色/服装档案。',
        SCOPE_DESCRIPTIONS[options.scope],
    ];
    if (lockedCharName && (options.scope === 'character' || options.scope === 'both')) {
        instructionLines.push(`角色档案已有名称为「${lockedCharName}」，严禁改名。`);
    }
    if (lockedOutfitName && (options.scope === 'outfit' || options.scope === 'both')) {
        instructionLines.push(`服装档案已有名称为「${lockedOutfitName}」，严禁改名。`);
    }
    if (noteText) {
        instructionLines.push(`用户补充说明：${noteText}`);
    }

    const response = await aiApi.executeTask(
        ARCHIVE_VISION_TASK_ID,
        {
            taskInstruction: instructionLines.join('\n'),
            markers: {
                existing_archive: existingArchiveText,
            },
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
        const builtOutfit = buildExtractedOutfitItem(rawOutfit, {
            avatarId: options.avatarIdForItems,
            lockedName: lockedOutfitName || undefined,
        });
        items.push(builtOutfit.item);
        outfitNameForBinding = builtOutfit.item.name;
        outfitDraft = builtOutfit.draft;
    }

    if ((options.scope === 'character' || options.scope === 'both') && rawChar) {
        const builtChar = buildExtractedCharacterItem(rawChar, {
            avatarId: options.avatarIdForItems,
            lockedName: lockedCharName || undefined,
            existingBoundOutfitIds: options.existingArchive?.character?.boundOutfitIds,
            linkedOutfitName: options.scope === 'both' ? outfitNameForBinding : undefined,
        });
        items.unshift(builtChar.item);
        characterDraft = builtChar.draft;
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
