/**
 * 近期楼层角色特征动态追踪结构化操作 (`DnaTrackingOp`) 定义与白名单校验器。
 *
 * @remarks
 * 纯领域模块（仅依赖 `@types` 与 `domain/material`）：
 * - 校验 LLM 输出的标签级操作，逐条清洗：单条不合法仅丢弃该条并记录 rejection 详情；
 * - 严格禁止修改 `name` / `trigger` / `avatarId` 等身份主键与索引字段。
 */

import type {
    AiTrackingSettings,
    CharacterPartKey,
    MaterialLibraryConfig,
    OutfitPartKey,
} from '@types';
import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    isCharacterPartKey,
    isCharacterPartState,
    isOutfitPartKey,
    isOutfitPartState,
} from './part-specs';
import { splitTopLevelTags } from './material-tag-parser';

export type { AiTrackingMode, AiTrackingSettings } from '@types';

export const DEFAULT_AI_TRACKING_SETTINGS: AiTrackingSettings = Object.freeze({
    enabled: false,
    mode: 'manual',
    windowFloors: 3,
    everyNFloors: 3,
    debounceMs: 1500,
    allowNewOutfits: true,
    onlyMatchedCharacters: true,
    includeCardInfo: false,
});

/** 解析素材库配置下的楼层追踪配置（缺失键按默认值补齐） */
export function resolveMaterialAiTracking(
    materialConfig?: Partial<MaterialLibraryConfig> | null
): AiTrackingSettings {
    const raw = materialConfig?.aiTracking;
    if (!raw || typeof raw !== 'object') {
        return { ...DEFAULT_AI_TRACKING_SETTINGS };
    }
    return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_AI_TRACKING_SETTINGS.enabled,
        mode:
            raw.mode === 'manual' || raw.mode === 'confirm' || raw.mode === 'auto'
                ? raw.mode
                : DEFAULT_AI_TRACKING_SETTINGS.mode,
        windowFloors:
            typeof raw.windowFloors === 'number' && Number.isFinite(raw.windowFloors)
                ? raw.windowFloors
                : DEFAULT_AI_TRACKING_SETTINGS.windowFloors,
        everyNFloors:
            typeof raw.everyNFloors === 'number' && Number.isFinite(raw.everyNFloors)
                ? raw.everyNFloors
                : DEFAULT_AI_TRACKING_SETTINGS.everyNFloors,
        debounceMs:
            typeof raw.debounceMs === 'number' && Number.isFinite(raw.debounceMs)
                ? raw.debounceMs
                : DEFAULT_AI_TRACKING_SETTINGS.debounceMs,
        allowNewOutfits:
            typeof raw.allowNewOutfits === 'boolean'
                ? raw.allowNewOutfits
                : DEFAULT_AI_TRACKING_SETTINGS.allowNewOutfits,
        onlyMatchedCharacters:
            typeof raw.onlyMatchedCharacters === 'boolean'
                ? raw.onlyMatchedCharacters
                : DEFAULT_AI_TRACKING_SETTINGS.onlyMatchedCharacters,
        includeCardInfo:
            typeof raw.includeCardInfo === 'boolean'
                ? raw.includeCardInfo
                : DEFAULT_AI_TRACKING_SETTINGS.includeCardInfo,
    };
}

export type DnaTargetType = 'character' | 'outfit';
export type DnaTrackingLayer =
    | 'common'
    | (typeof CHARACTER_PART_STATES)[number]
    | (typeof OUTFIT_PART_STATES)[number];
export type DnaEditableMetaField = 'aliases' | 'description';

export const PROTECTED_DNA_META_FIELDS: ReadonlySet<string> = new Set([
    'name',
    'trigger',
    'avatarId',
    'id',
    'boundOutfitIds',
    'parts',
]);

export const EDITABLE_DNA_META_FIELDS: ReadonlySet<string> = new Set<DnaEditableMetaField>([
    'aliases',
    'description',
]);

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface AddTagsOp {
    readonly op: 'add_tags';
    readonly targetType: DnaTargetType;
    readonly targetId: string;
    readonly partKey: CharacterPartKey | OutfitPartKey;
    readonly layer: DnaTrackingLayer;
    readonly tags: readonly string[];
    readonly reason: string;
}

export interface RemoveTagsOp {
    readonly op: 'remove_tags';
    readonly targetType: DnaTargetType;
    readonly targetId: string;
    readonly partKey: CharacterPartKey | OutfitPartKey;
    readonly layer: DnaTrackingLayer;
    readonly tags: readonly string[];
    readonly reason: string;
}

export interface SetLayerTagsOp {
    readonly op: 'set_layer_tags';
    readonly targetType: DnaTargetType;
    readonly targetId: string;
    readonly partKey: CharacterPartKey | OutfitPartKey;
    readonly layer: DnaTrackingLayer;
    readonly tags: readonly string[];
    readonly reason: string;
}

export interface UpdateMetaOp {
    readonly op: 'update_meta';
    readonly targetType: DnaTargetType;
    readonly targetId: string;
    readonly field: DnaEditableMetaField;
    readonly value: string;
    readonly reason: string;
}

export interface CreateCharacterOp {
    readonly op: 'create_character';
    readonly name: string;
    readonly aliases?: string;
    readonly description?: string;
    readonly parts?: Readonly<Record<string, unknown>>;
    readonly reason: string;
}

export interface CreateOutfitOp {
    readonly op: 'create_outfit';
    readonly name: string;
    readonly aliases?: string;
    readonly description?: string;
    readonly bindToCharacterId?: string;
    readonly parts?: Readonly<Record<string, unknown>>;
    readonly reason: string;
}

export interface BindOutfitOp {
    readonly op: 'bind_outfit';
    readonly characterId: string;
    readonly outfitId: string;
    readonly reason: string;
}

export interface UnbindOutfitOp {
    readonly op: 'unbind_outfit';
    readonly characterId: string;
    readonly outfitId: string;
    readonly reason: string;
}

/** 校验与标准化后的单项操作联合类型 */
export type ValidatedDnaTrackingOp =
    | AddTagsOp
    | RemoveTagsOp
    | SetLayerTagsOp
    | UpdateMetaOp
    | CreateCharacterOp
    | CreateOutfitOp
    | BindOutfitOp
    | UnbindOutfitOp;

export interface RejectedDnaOp {
    readonly index: number;
    readonly opName: string;
    readonly error: string;
}

export interface DnaPatchValidationResult {
    readonly summary: string;
    readonly ops: ValidatedDnaTrackingOp[];
    readonly rejected: RejectedDnaOp[];
}

export interface ValidateDnaPatchOptions {
    readonly allowNewOutfits?: boolean;
    readonly allowNewCharacters?: boolean;
}

function cleanString(raw: unknown): string {
    return typeof raw === 'string' ? raw.trim() : '';
}

function isSafeKey(value: string): boolean {
    return Boolean(value) && !FORBIDDEN_PROTOTYPE_KEYS.has(value);
}

function parseTagInputList(raw: unknown): string[] {
    if (Array.isArray(raw)) {
        return raw
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean);
    }
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        return splitTopLevelTags(trimmed, true);
    }
    return [];
}

function isValidPartForTarget(targetType: DnaTargetType, partKey: string): partKey is CharacterPartKey | OutfitPartKey {
    return targetType === 'character' ? isCharacterPartKey(partKey) : isOutfitPartKey(partKey);
}

function isValidLayerForTarget(targetType: DnaTargetType, layer: string): layer is DnaTrackingLayer {
    if (layer === 'common') return true;
    return targetType === 'character' ? isCharacterPartState(layer) : isOutfitPartState(layer);
}

function filterAllowedPartsRecord(
    targetType: DnaTargetType,
    rawParts: unknown
): Record<string, unknown> | undefined {
    if (!rawParts || typeof rawParts !== 'object' || Array.isArray(rawParts)) {
        return undefined;
    }
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rawParts as Record<string, unknown>)) {
        if (!isSafeKey(k) || !isValidPartForTarget(targetType, k)) {
            continue;
        }
        clean[k] = v;
    }
    return Object.keys(clean).length > 0 ? clean : undefined;
}

/** 校验大模型返回的结构化操作列表并逐条白名单过滤 */
export function validateDnaPatchPayload(
    rawInput: unknown,
    options: ValidateDnaPatchOptions = {}
): DnaPatchValidationResult {
    const allowNewOutfits = options.allowNewOutfits !== false;
    const allowNewCharacters = options.allowNewCharacters !== false;

    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
        throw new Error('模型追踪响应根节点必须是合法 JSON 对象');
    }

    const doc = rawInput as Record<string, unknown>;
    const summary = cleanString(doc.summary) || '已完成近期剧情分析';
    if (doc.ops !== undefined && !Array.isArray(doc.ops)) {
        throw new Error('模型追踪响应的 ops 字段必须是数组');
    }
    const rawOps = Array.isArray(doc.ops) ? doc.ops : [];

    const ops: ValidatedDnaTrackingOp[] = [];
    const rejected: RejectedDnaOp[] = [];

    const pushReject = (index: number, opName: string, error: string) => {
        rejected.push({ index, opName, error });
    };

    for (let i = 0; i < rawOps.length; i += 1) {
        const item = rawOps[i];
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            pushReject(i, 'unknown', '操作项必须是 JSON 对象');
            continue;
        }
        const obj = item as Record<string, unknown>;
        const opName = cleanString(obj.op);
        const reason = cleanString(obj.reason);

        if (!opName) {
            pushReject(i, 'unknown', '缺少操作类型 op 字段');
            continue;
        }
        if (!reason) {
            pushReject(i, opName, '每条操作必须提供非空的中文原因 (reason)');
            continue;
        }

        if (opName === 'add_tags' || opName === 'remove_tags' || opName === 'set_layer_tags') {
            const targetTypeRaw = cleanString(obj.targetType);
            if (targetTypeRaw !== 'character' && targetTypeRaw !== 'outfit') {
                pushReject(i, opName, `非法 targetType: ${targetTypeRaw || '空'}`);
                continue;
            }
            const targetId = cleanString(obj.targetId);
            if (!isSafeKey(targetId)) {
                pushReject(i, opName, 'targetId 不能为空或包含保留字段名');
                continue;
            }
            const partKey = cleanString(obj.partKey);
            if (!isValidPartForTarget(targetTypeRaw, partKey)) {
                pushReject(i, opName, `非法或越界部位键名: ${partKey || '空'}`);
                continue;
            }
            const layer = cleanString(obj.layer) || 'common';
            if (!isValidLayerForTarget(targetTypeRaw, layer)) {
                pushReject(i, opName, `目标 ${targetTypeRaw} 不支持层级: ${layer}`);
                continue;
            }
            if (opName === 'set_layer_tags' && !Array.isArray(obj.tags) && typeof obj.tags !== 'string') {
                pushReject(i, opName, 'set_layer_tags 必须显式提供数组或字符串类型的 tags 字段');
                continue;
            }
            const tags = parseTagInputList(obj.tags);
            if (opName !== 'set_layer_tags' && tags.length === 0) {
                pushReject(i, opName, 'tags 列表不能为空');
                continue;
            }
            ops.push({
                op: opName,
                targetType: targetTypeRaw,
                targetId,
                partKey,
                layer,
                tags,
                reason,
            });
            continue;
        }

        if (opName === 'update_meta') {
            const targetTypeRaw = cleanString(obj.targetType);
            if (targetTypeRaw !== 'character' && targetTypeRaw !== 'outfit') {
                pushReject(i, opName, `非法 targetType: ${targetTypeRaw || '空'}`);
                continue;
            }
            const targetId = cleanString(obj.targetId);
            if (!isSafeKey(targetId)) {
                pushReject(i, opName, 'targetId 无效');
                continue;
            }
            const field = cleanString(obj.field);
            if (PROTECTED_DNA_META_FIELDS.has(field) || !EDITABLE_DNA_META_FIELDS.has(field)) {
                pushReject(i, opName, `禁止通过 AI 修改受保护字段或未授权字段: ${field || '空'}`);
                continue;
            }
            if (typeof obj.value !== 'string') {
                pushReject(i, opName, 'update_meta 的 value 必须是字符串');
                continue;
            }
            ops.push({
                op: 'update_meta',
                targetType: targetTypeRaw,
                targetId,
                field: field as DnaEditableMetaField,
                value: obj.value.trim(),
                reason,
            });
            continue;
        }

        if (opName === 'create_character') {
            if (!allowNewCharacters) {
                pushReject(i, opName, '当前配置不允许新建角色档案');
                continue;
            }
            const name = cleanString(obj.name);
            if (!isSafeKey(name)) {
                pushReject(i, opName, 'create_character 缺少合法 name');
                continue;
            }
            ops.push({
                op: 'create_character',
                name,
                ...(cleanString(obj.aliases) ? { aliases: cleanString(obj.aliases) } : {}),
                ...(cleanString(obj.description)
                    ? { description: cleanString(obj.description) }
                    : {}),
                ...(filterAllowedPartsRecord('character', obj.parts)
                    ? { parts: filterAllowedPartsRecord('character', obj.parts) }
                    : {}),
                reason,
            });
            continue;
        }

        if (opName === 'create_outfit') {
            if (!allowNewOutfits) {
                pushReject(i, opName, '当前追踪设置已关闭「允许新建服装档案」');
                continue;
            }
            const name = cleanString(obj.name);
            if (!isSafeKey(name)) {
                pushReject(i, opName, 'create_outfit 缺少合法 name');
                continue;
            }
            const bindToCharacterId = cleanString(obj.bindToCharacterId);
            ops.push({
                op: 'create_outfit',
                name,
                ...(cleanString(obj.aliases) ? { aliases: cleanString(obj.aliases) } : {}),
                ...(cleanString(obj.description)
                    ? { description: cleanString(obj.description) }
                    : {}),
                ...(bindToCharacterId && isSafeKey(bindToCharacterId)
                    ? { bindToCharacterId }
                    : {}),
                ...(filterAllowedPartsRecord('outfit', obj.parts)
                    ? { parts: filterAllowedPartsRecord('outfit', obj.parts) }
                    : {}),
                reason,
            });
            continue;
        }

        if (opName === 'bind_outfit' || opName === 'unbind_outfit') {
            const characterId = cleanString(obj.characterId);
            const outfitId = cleanString(obj.outfitId);
            if (!isSafeKey(characterId) || !isSafeKey(outfitId)) {
                pushReject(i, opName, 'bind/unbind_outfit 缺少有效的 characterId 或 outfitId');
                continue;
            }
            ops.push({
                op: opName,
                characterId,
                outfitId,
                reason,
            });
            continue;
        }

        pushReject(i, opName, `未知或不在白名单内的操作类型: ${opName}`);
    }

    return { summary, ops, rejected };
}
