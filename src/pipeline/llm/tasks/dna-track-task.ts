/**
 * 近期楼层角色特征动态追踪执行器与回退引擎 (`dna-track-task.ts`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 读取近期有效聊天楼层并剥离思考块与生图标记，得出纯净剧情文本与楼层区间；
 * 2. 依据当前聊天会话档案过滤出场角色，未命中任何出场角色且开启过滤时跳过请求；
 * 3. 调用 `text` 通道执行 `dna_track_recent_floors` 预设并通过 `dna-patch-schema` 白名单校验；
 * 4. 在单聊天互斥锁保护下执行标签级增删（权重感知去重）、元信息受保护更新、同批次新建名映射及变更日志记录；
 * 5. 支持按批次与逐条的三级安全回退（成功回退 / 冲突跳过 / `create_*` 删除清理）。
 */

import type {
    CharacterPartKey,
    CharacterPresetData,
    OutfitPartKey,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    extractJsonFromLlmOutput,
    matchKeywordToken,
    sanitizeDrawingText,
    splitKeywordTokens,
    validateDnaPatchPayload,
    type DnaTargetType,
    type ValidatedDnaTrackingOp,
} from '../../../domain';
import {
    getHostActiveChatId,
    getHostActiveCharacterCardInfo,
    getHostChatMessages,
    type HostChatMessageSliceItem,
} from '../../../host/host-context';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeFloorFingerprint,
    type AiChangeLogEntry,
    type AiChangeLogStore,
    type AiChangeOpRecord,
    type AiChangeOpStatusUpdate,
    type AiChangeSource,
    type SessionMaterialStore,
    type SettingsStore,
} from '../../../store';
import { logger } from '../../../util/logger';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    normalizeTagKey,
    readLayeredPartLayerRaw,
    serializeParts,
    setLayeredPartLayerRaw,
    splitTopLevelTags,
    type MaterialPartSingleLayerKey,
} from '../../material-definitions';
import { promptInjector } from '../../prompt-injector';
import { aiAssistantService, type AiAssistantService } from '../ai-assistant-service';
import { normalizeVisionPartsMap } from './archive-vision-task';

/** `text` 通道未启用或缺少关键配置时抛出的可识别错误 */
export class TextChannelNotConfiguredError extends Error {
    public readonly code = 'TEXT_CHANNEL_NOT_CONFIGURED';

    public constructor(
        message = '尚未启用或完整配置「纯文本推理」模型通道，请前往「AI 助手 → 模型与接口」完成配置'
    ) {
        super(message);
        this.name = 'TextChannelNotConfiguredError';
    }
}

export interface DnaTrackDeps {
    readonly aiService?: Pick<AiAssistantService, 'getChannelConfig' | 'getAiSettings' | 'executeTaskPreset'>;
    readonly settings?: Pick<SettingsStore, 'get'>;
    readonly sessionMaterials?: Pick<
        SessionMaterialStore,
        'getResolvedMaterials' | 'upsertSessionMaterial' | 'deleteSessionMaterial'
    >;
    readonly changeLog?: Pick<
        AiChangeLogStore,
        'listEntries' | 'getEntry' | 'appendEntry' | 'updateOpStatus'
    > &
        Partial<Pick<AiChangeLogStore, 'updateOpStatuses'>>;
    readonly getChatMessages?: (from: number, to?: number) => HostChatMessageSliceItem[];
    readonly getChatId?: () => string;
    readonly schedulePromptSync?: () => void;
}

export interface PlannedDnaOpPreview {
    readonly op: ValidatedDnaTrackingOp;
    readonly targetName: string;
    readonly targetId: string;
    readonly fieldLabel: string;
    readonly beforeSummary: string;
    readonly afterSummary: string;
}

export interface RunDnaTrackOptions extends DnaTrackDeps {
    readonly source?: AiChangeSource;
    /** 可选显式楼层切片（默认按 windowFloors 从当前聊天尾部截取有效楼层） */
    readonly explicitMessages?: readonly HostChatMessageSliceItem[];
    /** 仅预解析而不写入会话素材与变更日志（供 confirm 审阅弹窗使用） */
    readonly dryRun?: boolean;
    readonly signal?: AbortSignal;
}

export interface RunDnaTrackResult {
    readonly status: 'applied' | 'preview' | 'skipped' | 'noop';
    readonly skipReason?: 'empty_floors' | 'no_matched_characters';
    readonly summary: string;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly floorFingerprints: readonly AiChangeFloorFingerprint[];
    readonly entry?: AiChangeLogEntry;
    readonly plannedPreviews?: readonly PlannedDnaOpPreview[];
    readonly ops: readonly ValidatedDnaTrackingOp[];
    readonly rejectedCount: number;
}

export interface RevertOpOutcome {
    readonly opId: string;
    readonly status: 'reverted' | 'conflict' | 'skipped';
    readonly detail?: string;
}

interface LayerSnapshotValue {
    readonly partRaw: string;
    readonly layerRaw: string;
}

// 单聊天互斥队列，避免追踪应用与用户/AI 回退并发读写引发竞态覆盖
const chatMutexQueues = new Map<string, Promise<void>>();

/** 按 `chatId` 串行化异步变更与回退操作 */
export async function withChatTrackingMutex<T>(
    chatId: string,
    task: () => Promise<T>
): Promise<T> {
    const key = (chatId || '__memory__').trim() || '__memory__';
    const prev = chatMutexQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => nextGate);
    chatMutexQueues.set(key, chained);

    await prev;
    try {
        return await task();
    } finally {
        release();
        if (chatMutexQueues.get(key) === chained) {
            chatMutexQueues.delete(key);
        }
    }
}

/** 生成楼层净化文本的全文 FNV-1a 指纹，用于检测内容改动 */
export function computeFloorTextFingerprint(text: string): string {
    const clean = text.trim();
    if (!clean) return '0:empty';
    let hash = 0x811c9dc5;
    for (let i = 0; i < clean.length; i += 1) {
        hash ^= clean.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `fnv1a:${clean.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/** 校验纯文本通道是否就绪 */
export function assertTextChannelReady(
    aiService: Pick<AiAssistantService, 'getChannelConfig'> = aiAssistantService
): void {
    const cfg = aiService.getChannelConfig('text');
    if (!cfg.enabled || !(cfg.baseUrl || '').trim() || !(cfg.model || '').trim()) {
        throw new TextChannelNotConfiguredError();
    }
}

function collectRecentCleanFloors(
    windowFloors: number,
    promptStartTag: string,
    explicitMessages?: readonly HostChatMessageSliceItem[],
    getChatMessagesFn: (from: number, to?: number) => HostChatMessageSliceItem[] = getHostChatMessages
): {
    readonly formattedText: string;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly fingerprints: AiChangeFloorFingerprint[];
} {
    const rawSlice = explicitMessages
        ? [...explicitMessages]
        : (() => {
              const all = getChatMessagesFn(0);
              const eligible = all.filter((item) => {
                  const msg = item.message;
                  if (!msg || msg.is_system) return false;
                  if (msg.extra && (msg.extra as Record<string, unknown>).type === 'quiet') {
                      return false;
                  }
                  return Boolean((msg.mes || '').trim());
              });
              return eligible.slice(-Math.max(1, Math.min(10, Math.round(windowFloors))));
          })();

    const lines: string[] = [];
    const fingerprints: AiChangeFloorFingerprint[] = [];
    let minIdx = Number.POSITIVE_INFINITY;
    let maxIdx = -1;

    for (const item of rawSlice) {
        const msg = item.message;
        if (!msg || msg.is_system) continue;
        if (msg.extra && (msg.extra as Record<string, unknown>).type === 'quiet') continue;

        const cleaned = sanitizeDrawingText(msg.mes || '', { promptStartTag });
        if (!cleaned) continue;

        minIdx = Math.min(minIdx, item.index);
        maxIdx = Math.max(maxIdx, item.index);
        const speaker = (msg.name || (msg.is_user ? 'User' : 'Character')).trim();
        lines.push(`#${item.index} [${speaker}]: ${cleaned}`);
        fingerprints.push({
            index: item.index,
            fingerprint: computeFloorTextFingerprint(cleaned),
        });
    }

    if (lines.length === 0 || maxIdx < 0) {
        return {
            formattedText: '',
            floorRange: { from: 0, to: -1 },
            fingerprints: [],
        };
    }

    return {
        formattedText: lines.join('\n\n'),
        floorRange: { from: minIdx, to: maxIdx },
        fingerprints,
    };
}

function doesCharacterMatchFloors(
    charItem: PresetItem<CharacterPresetData>,
    ruleEnabled: boolean,
    triggerMode: string | undefined,
    floorsRawText: string,
    floorsLowerText: string
): boolean {
    if (!ruleEnabled) {
        return false;
    }
    if (triggerMode === 'always') {
        return true;
    }
    const candidates: string[] = [];
    const mainName = (charItem.data?.name || charItem.name || '').trim();
    if (mainName) candidates.push(mainName);
    const aliasesRaw = (charItem.data?.aliases || '').trim();
    if (aliasesRaw) {
        candidates.push(...splitKeywordTokens(aliasesRaw));
    }
    return candidates.some((kw) =>
        matchKeywordToken(kw, floorsRawText, floorsLowerText, false, true)
    );
}

function buildRecentChangesText(entries: readonly AiChangeLogEntry[]): string {
    const recent = entries.slice(-5);
    if (recent.length === 0) return '';
    return recent
        .map((entry) => {
            const activeReasons = entry.ops
                .filter((op) => op.status === 'active')
                .map((op) => `${op.targetName}: ${op.reason}`)
                .slice(0, 4);
            return `- 批次 #${entry.floorRange.from}-#${entry.floorRange.to} (${entry.summary})${
                activeReasons.length > 0 ? ` [${activeReasons.join('；')}]` : ''
            }`;
        })
        .join('\n');
}

function buildCardInfoText(): string {
    const info = getHostActiveCharacterCardInfo();
    if (!info) return '';
    const lines: string[] = [];
    if (info.name) lines.push(`角色名：${info.name}`);
    if (info.userName) lines.push(`用户名：${info.userName}`);
    if (info.personality) lines.push(`性格摘要：${info.personality.slice(0, 400)}`);
    if (info.description) lines.push(`外貌与设定摘要：${info.description.slice(0, 800)}`);
    if (info.scenario) lines.push(`场景前提：${info.scenario.slice(0, 400)}`);
    return lines.join('\n');
}

function computeNextLayerValue(
    opType: 'add_tags' | 'remove_tags' | 'set_layer_tags',
    currentLayerRaw: string,
    incomingTags: readonly string[]
): string {
    const existingList = splitTopLevelTags(currentLayerRaw || '');
    if (opType === 'add_tags') {
        const seenKeys = new Set<string>(existingList.map(normalizeTagKey).filter(Boolean));
        const nextList = [...existingList];
        for (const tag of incomingTags) {
            const trimmed = tag.trim();
            const key = normalizeTagKey(trimmed);
            if (!key || seenKeys.has(key)) continue;
            seenKeys.add(key);
            nextList.push(trimmed);
        }
        return nextList.join(', ');
    }
    if (opType === 'remove_tags') {
        const removeKeys = new Set<string>(incomingTags.map(normalizeTagKey).filter(Boolean));
        const filtered = existingList.filter((item) => !removeKeys.has(normalizeTagKey(item)));
        return filtered.join(', ');
    }
    // set_layer_tags
    const seenKeys = new Set<string>();
    const deduped: string[] = [];
    for (const tag of incomingTags) {
        const trimmed = tag.trim();
        const key = normalizeTagKey(trimmed);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        deduped.push(trimmed);
    }
    return deduped.join(', ');
}

function resolveTargetInMaps<T extends CharacterPresetData | OutfitPresetData>(
    idOrName: string,
    byId: Map<string, PresetItem<T>>,
    nameToId: Map<string, string>
): PresetItem<T> | undefined {
    const trimmed = idOrName.trim();
    if (!trimmed) return undefined;
    const direct = byId.get(trimmed);
    if (direct) return direct;
    const mappedId = nameToId.get(trimmed.toLowerCase());
    return mappedId ? byId.get(mappedId) : undefined;
}

function buildSimulatedSessionMaps(
    sessionStore: Pick<SessionMaterialStore, 'getResolvedMaterials'>
): {
    charById: Map<string, PresetItem<CharacterPresetData>>;
    outfitById: Map<string, PresetItem<OutfitPresetData>>;
    charNameToId: Map<string, string>;
    outfitNameToId: Map<string, string>;
} {
    const resolved = sessionStore.getResolvedMaterials();
    const charById = new Map<string, PresetItem<CharacterPresetData>>();
    const outfitById = new Map<string, PresetItem<OutfitPresetData>>();
    const charNameToId = new Map<string, string>();
    const outfitNameToId = new Map<string, string>();

    for (const entry of resolved.characters) {
        const copy = structuredClone(entry.item);
        charById.set(copy.id, copy);
        const mainName = (copy.data?.name || copy.name || '').trim().toLowerCase();
        if (mainName) charNameToId.set(mainName, copy.id);
    }
    for (const entry of resolved.outfits) {
        const copy = structuredClone(entry.item);
        outfitById.set(copy.id, copy);
        const mainName = (copy.data?.name || copy.name || '').trim().toLowerCase();
        if (mainName) outfitNameToId.set(mainName, copy.id);
    }

    return { charById, outfitById, charNameToId, outfitNameToId };
}

function formatDiffPreviewValue(val: unknown): string {
    if (val === null || val === undefined || val === '') return '（空）';
    if (typeof val === 'string') return val;
    if (typeof val === 'object' && 'layerRaw' in (val as Record<string, unknown>)) {
        const layerRaw = (val as LayerSnapshotValue).layerRaw;
        return layerRaw || '（空）';
    }
    if (typeof val === 'object' && 'bound' in (val as Record<string, unknown>)) {
        const obj = val as { bound: boolean; outfitId: string };
        return obj.bound ? `已绑定 (${obj.outfitId})` : `未绑定 (${obj.outfitId})`;
    }
    return JSON.stringify(val);
}

/** 预演或执行已校验的追踪操作集合（支持 dryRun 供审阅弹窗预览） */
function runOpsAgainstState(
    ops: readonly ValidatedDnaTrackingOp[],
    options: {
        readonly sessionStore: Pick<
            SessionMaterialStore,
            'getResolvedMaterials' | 'upsertSessionMaterial'
        >;
        readonly dryRun: boolean;
    }
): {
    readonly opRecords: AiChangeOpRecord[];
    readonly previews: PlannedDnaOpPreview[];
} {
    const { charById, outfitById, charNameToId, outfitNameToId } = buildSimulatedSessionMaps(
        options.sessionStore
    );
    const opRecords: AiChangeOpRecord[] = [];
    const previews: PlannedDnaOpPreview[] = [];
    let seq = 0;

    const persistMaterial = (
        kind: DnaTargetType,
        preset: PresetItem<CharacterPresetData | OutfitPresetData>,
        isNew: boolean
    ) => {
        if (options.dryRun) return preset;
        const saved = options.sessionStore.upsertSessionMaterial(
            kind,
            preset,
            isNew
                ? { enable: true, triggerMode: 'keyword', reason: 'ai-tracked' }
                : { reason: 'ai-tracked' }
        );
        return saved;
    };

    for (const op of ops) {
        seq += 1;
        const opId = `op_${Date.now().toString(36)}_${seq}_${Math.random().toString(36).slice(2, 5)}`;

        if (op.op === 'add_tags' || op.op === 'remove_tags' || op.op === 'set_layer_tags') {
            const target =
                op.targetType === 'character'
                    ? resolveTargetInMaps(op.targetId, charById, charNameToId)
                    : resolveTargetInMaps(op.targetId, outfitById, outfitNameToId);
            if (!target) continue;

            const partsMap = (target.data.parts || {}) as Record<string, string>;
            const beforePartRaw = partsMap[op.partKey] || '';
            const beforeLayerRaw = readLayeredPartLayerRaw(
                op.targetType,
                beforePartRaw,
                op.layer as MaterialPartSingleLayerKey
            );
            const nextLayerRaw = computeNextLayerValue(op.op, beforeLayerRaw, op.tags);
            const afterPartRaw = setLayeredPartLayerRaw(
                op.targetType,
                beforePartRaw,
                op.layer as MaterialPartSingleLayerKey,
                nextLayerRaw
            );

            if (beforePartRaw === afterPartRaw && beforeLayerRaw === nextLayerRaw) {
                continue;
            }

            const targetName = target.data.name || target.name;
            const nextPreset: PresetItem<CharacterPresetData | OutfitPresetData> = {
                ...target,
                data: {
                    ...target.data,
                    parts: {
                        ...partsMap,
                        [op.partKey]: afterPartRaw,
                    } as CharacterPresetData['parts'] & OutfitPresetData['parts'],
                },
                updatedAt: Date.now(),
            };

            if (op.targetType === 'character') {
                charById.set(target.id, nextPreset as PresetItem<CharacterPresetData>);
            } else {
                outfitById.set(target.id, nextPreset as PresetItem<OutfitPresetData>);
            }
            persistMaterial(op.targetType, nextPreset, false);

            const beforeSnap: LayerSnapshotValue = { partRaw: beforePartRaw, layerRaw: beforeLayerRaw };
            const afterSnap: LayerSnapshotValue = { partRaw: afterPartRaw, layerRaw: nextLayerRaw };

            opRecords.push({
                opId,
                op: op.op,
                targetType: op.targetType,
                targetId: target.id,
                targetName,
                partKey: op.partKey,
                layer: op.layer,
                reason: op.reason,
                before: beforeSnap,
                after: afterSnap,
                status: 'active',
            });
            previews.push({
                op,
                targetName,
                targetId: target.id,
                fieldLabel: `${op.partKey}.${op.layer}`,
                beforeSummary: formatDiffPreviewValue(beforeSnap),
                afterSummary: formatDiffPreviewValue(afterSnap),
            });
            continue;
        }

        if (op.op === 'update_meta') {
            const target =
                op.targetType === 'character'
                    ? resolveTargetInMaps(op.targetId, charById, charNameToId)
                    : resolveTargetInMaps(op.targetId, outfitById, outfitNameToId);
            if (!target) continue;

            const oldVal = (target.data[op.field] || '').trim();
            if (oldVal === op.value) continue;

            const targetName = target.data.name || target.name;
            const nextPreset: PresetItem<CharacterPresetData | OutfitPresetData> = {
                ...target,
                ...(op.field === 'description' ? { description: op.value } : {}),
                data: {
                    ...target.data,
                    [op.field]: op.value,
                },
                updatedAt: Date.now(),
            };
            if (op.targetType === 'character') {
                charById.set(target.id, nextPreset as PresetItem<CharacterPresetData>);
            } else {
                outfitById.set(target.id, nextPreset as PresetItem<OutfitPresetData>);
            }
            persistMaterial(op.targetType, nextPreset, false);

            opRecords.push({
                opId,
                op: op.op,
                targetType: op.targetType,
                targetId: target.id,
                targetName,
                field: op.field,
                reason: op.reason,
                before: oldVal,
                after: op.value,
                status: 'active',
            });
            previews.push({
                op,
                targetName,
                targetId: target.id,
                fieldLabel: op.field,
                beforeSummary: formatDiffPreviewValue(oldVal),
                afterSummary: formatDiffPreviewValue(op.value),
            });
            continue;
        }

        if (op.op === 'create_character') {
            const lowerName = op.name.toLowerCase();
            if (charNameToId.has(lowerName)) continue;

            const cleanParts = normalizeVisionPartsMap('character', op.parts);
            const charData = normalizeCharacterData({
                name: op.name,
                aliases: op.aliases ?? '',
                description: op.description ?? '',
                trigger: '',
                avatarId: '',
                boundOutfitIds: [],
                parts: cleanParts,
            });
            const tempId = options.dryRun
                ? `char_preview_${seq}`
                : '';
            const created = persistMaterial(
                'character',
                {
                    id: tempId,
                    name: charData.name,
                    description: charData.description,
                    data: charData,
                    updatedAt: Date.now(),
                },
                true
            ) as PresetItem<CharacterPresetData>;

            charById.set(created.id, created);
            charNameToId.set(lowerName, created.id);

            opRecords.push({
                opId,
                op: 'create_character',
                targetType: 'character',
                targetId: created.id,
                targetName: created.data.name,
                reason: op.reason,
                before: null,
                after: { id: created.id, name: created.data.name },
                status: 'active',
            });
            previews.push({
                op,
                targetName: created.data.name,
                targetId: created.id,
                fieldLabel: '新建会话角色',
                beforeSummary: '（无）',
                afterSummary: created.data.name,
            });
            continue;
        }

        if (op.op === 'create_outfit') {
            const lowerName = op.name.toLowerCase();
            if (outfitNameToId.has(lowerName)) continue;

            const cleanParts = normalizeVisionPartsMap('outfit', op.parts);
            const outfitData = normalizeOutfitData({
                name: op.name,
                aliases: op.aliases ?? '',
                description: op.description ?? '',
                trigger: '',
                avatarId: '',
                parts: cleanParts,
            });
            const tempId = options.dryRun ? `outfit_preview_${seq}` : '';
            const created = persistMaterial(
                'outfit',
                {
                    id: tempId,
                    name: outfitData.name,
                    description: outfitData.description,
                    data: outfitData,
                    updatedAt: Date.now(),
                },
                true
            ) as PresetItem<OutfitPresetData>;

            outfitById.set(created.id, created);
            outfitNameToId.set(lowerName, created.id);

            opRecords.push({
                opId,
                op: 'create_outfit',
                targetType: 'outfit',
                targetId: created.id,
                targetName: created.data.name,
                reason: op.reason,
                before: null,
                after: { id: created.id, name: created.data.name },
                status: 'active',
            });
            previews.push({
                op,
                targetName: created.data.name,
                targetId: created.id,
                fieldLabel: '新建会话服装',
                beforeSummary: '（无）',
                afterSummary: created.data.name,
            });

            // 若指明了所属角色且存在于会话中，同步建立绑定记录以便独立回退
            if (op.bindToCharacterId) {
                const targetChar = resolveTargetInMaps(op.bindToCharacterId, charById, charNameToId);
                if (targetChar && !targetChar.data.boundOutfitIds.includes(created.id)) {
                    const nextBound = [...targetChar.data.boundOutfitIds, created.id];
                    const updatedChar: PresetItem<CharacterPresetData> = {
                        ...targetChar,
                        data: { ...targetChar.data, boundOutfitIds: nextBound },
                        updatedAt: Date.now(),
                    };
                    charById.set(targetChar.id, updatedChar);
                    persistMaterial('character', updatedChar, false);
                    opRecords.push({
                        opId: `${opId}_bind`,
                        op: 'bind_outfit',
                        targetType: 'character',
                        targetId: targetChar.id,
                        targetName: targetChar.data.name,
                        field: 'boundOutfitIds',
                        reason: op.reason,
                        before: { bound: false, outfitId: created.id },
                        after: { bound: true, outfitId: created.id },
                        status: 'active',
                    });
                }
            }
            continue;
        }

        if (op.op === 'bind_outfit' || op.op === 'unbind_outfit') {
            const targetChar = resolveTargetInMaps(op.characterId, charById, charNameToId);
            const targetOutfit = resolveTargetInMaps(op.outfitId, outfitById, outfitNameToId);
            const resolvedOutfitId = targetOutfit?.id || op.outfitId.trim();
            if (!targetChar || !resolvedOutfitId) continue;

            const currentlyBound = targetChar.data.boundOutfitIds.includes(resolvedOutfitId);
            const wantBound = op.op === 'bind_outfit';
            if (currentlyBound === wantBound) continue;

            const nextBound = wantBound
                ? [...targetChar.data.boundOutfitIds, resolvedOutfitId]
                : targetChar.data.boundOutfitIds.filter((id) => id !== resolvedOutfitId);

            const nextChar: PresetItem<CharacterPresetData> = {
                ...targetChar,
                data: {
                    ...targetChar.data,
                    boundOutfitIds: nextBound,
                },
                updatedAt: Date.now(),
            };
            charById.set(targetChar.id, nextChar);
            persistMaterial('character', nextChar, false);

            const targetName = targetChar.data.name || targetChar.name;
            const outfitLabel = targetOutfit?.data.name || targetOutfit?.name || resolvedOutfitId;
            const beforeSnap = { bound: currentlyBound, outfitId: resolvedOutfitId };
            const afterSnap = { bound: wantBound, outfitId: resolvedOutfitId };

            opRecords.push({
                opId,
                op: op.op,
                targetType: 'character',
                targetId: targetChar.id,
                targetName,
                field: 'boundOutfitIds',
                reason: op.reason,
                before: beforeSnap,
                after: afterSnap,
                status: 'active',
            });
            previews.push({
                op,
                targetName,
                targetId: targetChar.id,
                fieldLabel: `绑定服装 · ${outfitLabel}`,
                beforeSummary: formatDiffPreviewValue(beforeSnap),
                afterSummary: formatDiffPreviewValue(afterSnap),
            });
        }
    }

    return { opRecords, previews };
}

/** 将已审核勾选的追踪操作应用到当前聊天会话并持久化变更日志（受单聊天互斥锁保护） */
export async function applyValidatedDnaOps(params: {
    readonly ops: readonly ValidatedDnaTrackingOp[];
    readonly summary: string;
    readonly source: AiChangeSource;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly floorFingerprints?: readonly AiChangeFloorFingerprint[];
} & DnaTrackDeps): Promise<AiChangeLogEntry | null> {
    const sessionStore = params.sessionMaterials ?? settingsStore.sessionMaterials;
    const changeLog = params.changeLog ?? aiChangeLogStore;
    const chatId = params.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    const syncFn = params.schedulePromptSync ?? (() => void promptInjector.scheduleSyncToHost());

    return withChatTrackingMutex(chatId, async () => {
        const { opRecords } = runOpsAgainstState(params.ops, {
            sessionStore,
            dryRun: false,
        });
        if (opRecords.length === 0) {
            return null;
        }

        const entry: AiChangeLogEntry = {
            id: `chg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
            chatId,
            timestamp: Date.now(),
            source: params.source,
            floorRange: params.floorRange,
            ...(params.floorFingerprints ? { floorFingerprints: params.floorFingerprints } : {}),
            summary: params.summary,
            ops: opRecords,
        };
        changeLog.appendEntry(entry);
        syncFn();
        return entry;
    });
}

/** 预览某批已校验操作在不修改状态情况下的逐条变更摘要 */
export function previewValidatedDnaOps(
    ops: readonly ValidatedDnaTrackingOp[],
    sessionMaterials: Pick<
        SessionMaterialStore,
        'getResolvedMaterials' | 'upsertSessionMaterial'
    > = settingsStore.sessionMaterials
): PlannedDnaOpPreview[] {
    return runOpsAgainstState(ops, {
        sessionStore: sessionMaterials,
        dryRun: true,
    }).previews;
}

/** 执行近期楼层角色特征动态追踪 */
export async function runDnaTrackRecentFloorsTask(
    options: RunDnaTrackOptions = {}
): Promise<RunDnaTrackResult> {
    const aiService = options.aiService ?? aiAssistantService;
    const settings = options.settings ?? settingsStore;
    const sessionStore = options.sessionMaterials ?? settingsStore.sessionMaterials;
    const changeLog = options.changeLog ?? aiChangeLogStore;
    const chatId = options.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    const trackingCfg = aiService.getAiSettings().tracking;
    const promptStartTag = settings.get('promptStartTag');

    const { formattedText, floorRange, fingerprints } = collectRecentCleanFloors(
        trackingCfg.windowFloors,
        promptStartTag,
        options.explicitMessages,
        options.getChatMessages
    );

    if (!formattedText) {
        return {
            status: 'skipped',
            skipReason: 'empty_floors',
            summary: '当前没有可分析的有效故事对话楼层',
            floorRange,
            floorFingerprints: [],
            ops: [],
            rejectedCount: 0,
        };
    }

    // 读取当前会话档案，按设定过滤出场角色；未命中角色时跳过文本大模型调用
    const resolved = sessionStore.getResolvedMaterials();
    const floorsLower = formattedText.toLowerCase();
    const matchedCharacters = trackingCfg.onlyMatchedCharacters
        ? resolved.characters.filter((c) =>
              doesCharacterMatchFloors(
                  c.item,
                  c.rule.enabled,
                  c.rule.triggerMode,
                  formattedText,
                  floorsLower
              )
          )
        : resolved.characters;

    if (trackingCfg.onlyMatchedCharacters && matchedCharacters.length === 0) {
        return {
            status: 'skipped',
            skipReason: 'no_matched_characters',
            summary: '近期楼层未匹配到当前会话中的出场角色档案，已跳过追踪请求',
            floorRange,
            floorFingerprints: fingerprints,
            ops: [],
            rejectedCount: 0,
        };
    }

    assertTextChannelReady(aiService);

    if (options.signal?.aborted) {
        throw new DOMException('追踪已取消', 'AbortError');
    }

    const activeOutfitIds = new Set<string>();
    for (const c of matchedCharacters) {
        for (const oid of c.item.data.boundOutfitIds || []) {
            activeOutfitIds.add(oid);
        }
    }
    const relevantOutfits = resolved.outfits.filter(
        (o) => activeOutfitIds.has(o.id) || o.rule.enabled
    );

    const sessionMaterialsPayload = {
        characters: matchedCharacters.map((c) => ({
            id: c.id,
            name: c.item.data.name || c.item.name,
            aliases: c.item.data.aliases,
            description: c.item.data.description,
            boundOutfitIds: c.item.data.boundOutfitIds,
            parts: serializeParts('character', c.item.data.parts),
        })),
        outfits: (relevantOutfits.length > 0 ? relevantOutfits : resolved.outfits).map((o) => ({
            id: o.id,
            name: o.item.data.name || o.item.name,
            aliases: o.item.data.aliases,
            description: o.item.data.description,
            parts: serializeParts('outfit', o.item.data.parts),
        })),
    };

    const cardInfo = trackingCfg.includeCardInfo ? buildCardInfoText() : '';
    const recentChanges = buildRecentChangesText(changeLog.listEntries());
    const instruction = `允许新建服装档案：${
        trackingCfg.allowNewOutfits ? '是' : '否'
    }；仅追踪已匹配且活跃角色：${trackingCfg.onlyMatchedCharacters ? '是' : '否'}。`;

    const response = await aiService.executeTaskPreset(
        'dna_track_recent_floors',
        {
            cardInfo,
            sessionMaterials: JSON.stringify(sessionMaterialsPayload, null, 2),
            recentChanges,
            recentFloors: formattedText,
            taskInstruction: instruction,
            extraVars: {
                'task.allow_new_outfits': String(trackingCfg.allowNewOutfits),
                'task.window_floors': String(trackingCfg.windowFloors),
            },
        },
        {
            signal: options.signal,
            jsonMode: true,
            scopeKey: `task:dna_track:${chatId}`,
        }
    );

    const extracted = extractJsonFromLlmOutput<unknown>(response.text);
    if (!extracted.ok) {
        throw new Error(extracted.error);
    }

    const validated = validateDnaPatchPayload(extracted.data, {
        allowNewOutfits: trackingCfg.allowNewOutfits,
    });
    if (validated.rejected.length > 0) {
        logger.debug('[DnaTrackTask] 已忽略部分越界或不合法追踪操作:', validated.rejected);
    }

    if (validated.ops.length === 0) {
        return {
            status: 'noop',
            summary: validated.summary,
            floorRange,
            floorFingerprints: fingerprints,
            ops: [],
            rejectedCount: validated.rejected.length,
        };
    }

    if (options.dryRun) {
        const plannedPreviews = previewValidatedDnaOps(validated.ops, sessionStore);
        return {
            status: plannedPreviews.length > 0 ? 'preview' : 'noop',
            summary: validated.summary,
            floorRange,
            floorFingerprints: fingerprints,
            plannedPreviews,
            ops: validated.ops,
            rejectedCount: validated.rejected.length,
        };
    }

    const entry = await applyValidatedDnaOps({
        ops: validated.ops,
        summary: validated.summary,
        source: options.source ?? 'manual',
        floorRange,
        floorFingerprints: fingerprints,
        sessionMaterials: sessionStore,
        changeLog,
        getChatId: () => chatId,
        schedulePromptSync: options.schedulePromptSync,
    });

    if (!entry) {
        return {
            status: 'noop',
            summary: validated.summary,
            floorRange,
            floorFingerprints: fingerprints,
            ops: validated.ops,
            rejectedCount: validated.rejected.length,
        };
    }

    return {
        status: 'applied',
        summary: validated.summary,
        floorRange,
        floorFingerprints: fingerprints,
        entry,
        ops: validated.ops,
        rejectedCount: validated.rejected.length,
    };
}

function executeSingleOpRevert(
    opRecord: AiChangeOpRecord,
    sessionStore: Pick<
        SessionMaterialStore,
        'getResolvedMaterials' | 'upsertSessionMaterial' | 'deleteSessionMaterial'
    >
): { status: 'reverted' | 'conflict'; detail?: string } {
    const resolved = sessionStore.getResolvedMaterials();

    if (opRecord.op === 'create_character' || opRecord.op === 'create_outfit') {
        const deleted = sessionStore.deleteSessionMaterial(
            opRecord.targetType,
            opRecord.targetId,
            'ai-reverted'
        );
        return {
            status: 'reverted',
            ...(deleted ? {} : { detail: '目标已不在当前会话，已标记为已回退' }),
        };
    }

    if (opRecord.op === 'add_tags' || opRecord.op === 'remove_tags' || opRecord.op === 'set_layer_tags') {
        const list =
            opRecord.targetType === 'character' ? resolved.characters : resolved.outfits;
        const target = list.find((item) => item.id === opRecord.targetId)?.item;
        if (!target || !opRecord.partKey || !opRecord.layer) {
            return {
                status: 'conflict',
                detail: '目标档案已不存在或缺少部位信息，无法安全回退',
            };
        }

        const beforeSnap = opRecord.before as LayerSnapshotValue | null;
        const afterSnap = opRecord.after as LayerSnapshotValue | null;
        if (!beforeSnap || !afterSnap) {
            return {
                status: 'conflict',
                detail: '缺少操作前后快照，已跳过回退',
            };
        }

        const curPartRaw = (target.data.parts as Record<string, string>)[opRecord.partKey] || '';
        const curLayerRaw = readLayeredPartLayerRaw(
            opRecord.targetType,
            curPartRaw,
            opRecord.layer as MaterialPartSingleLayerKey
        );
        if (curLayerRaw !== afterSnap.layerRaw) {
            return {
                status: 'conflict',
                detail: '该部位标签已被手动修改或后续操作覆盖，已跳过以避免覆盖您的调整',
            };
        }

        const revertedPartRaw = setLayeredPartLayerRaw(
            opRecord.targetType,
            curPartRaw,
            opRecord.layer as MaterialPartSingleLayerKey,
            beforeSnap.layerRaw
        );
        sessionStore.upsertSessionMaterial(
            opRecord.targetType,
            {
                id: target.id,
                name: target.name,
                description: target.description,
                data: {
                    ...target.data,
                    parts: {
                        ...(target.data.parts as Record<string, string>),
                        [opRecord.partKey]: revertedPartRaw,
                    } as CharacterPresetData['parts'] & OutfitPresetData['parts'],
                },
                updatedAt: Date.now(),
            },
            { reason: 'ai-reverted' }
        );
        return { status: 'reverted' };
    }

    if (opRecord.op === 'update_meta') {
        const list =
            opRecord.targetType === 'character' ? resolved.characters : resolved.outfits;
        const target = list.find((item) => item.id === opRecord.targetId)?.item;
        if (!target || !opRecord.field) {
            return { status: 'conflict', detail: '目标档案已不存在，已跳过回退' };
        }
        const curVal = ((target.data as Record<string, unknown>)[opRecord.field] as string | undefined)?.trim() ?? '';
        const expectedAfter = typeof opRecord.after === 'string' ? opRecord.after.trim() : '';
        if (curVal !== expectedAfter) {
            return {
                status: 'conflict',
                detail: '字段内容已被后续更改，已跳过回退以避免覆盖',
            };
        }
        const prevVal = typeof opRecord.before === 'string' ? opRecord.before : '';
        sessionStore.upsertSessionMaterial(
            opRecord.targetType,
            {
                id: target.id,
                name: opRecord.field === 'name' ? prevVal : target.name,
                description:
                    opRecord.field === 'description' ? prevVal : target.description,
                data: {
                    ...target.data,
                    [opRecord.field]: prevVal,
                },
                updatedAt: Date.now(),
            },
            { reason: 'ai-reverted' }
        );
        return { status: 'reverted' };
    }

    if (opRecord.op === 'bind_outfit' || opRecord.op === 'unbind_outfit') {
        const target = resolved.characters.find((c) => c.id === opRecord.targetId)?.item;
        const beforeSnap = opRecord.before as { bound?: boolean; outfitId?: string } | null;
        const afterSnap = opRecord.after as { bound?: boolean; outfitId?: string } | null;
        const outfitId = afterSnap?.outfitId || beforeSnap?.outfitId;
        if (!target || !outfitId || typeof afterSnap?.bound !== 'boolean') {
            return { status: 'conflict', detail: '角色或服装绑定关系快照无效' };
        }
        const liveBound = target.data.boundOutfitIds.includes(outfitId);
        if (liveBound !== afterSnap.bound) {
            return {
                status: 'conflict',
                detail: '当前绑定关系已发生后续变更，已跳过回退',
            };
        }
        const wantBoundBefore = Boolean(beforeSnap?.bound);
        const nextBound = wantBoundBefore
            ? target.data.boundOutfitIds.includes(outfitId)
                ? [...target.data.boundOutfitIds]
                : [...target.data.boundOutfitIds, outfitId]
            : target.data.boundOutfitIds.filter((id) => id !== outfitId);

        sessionStore.upsertSessionMaterial(
            'character',
            {
                id: target.id,
                name: target.name,
                description: target.description,
                data: {
                    ...target.data,
                    boundOutfitIds: nextBound,
                },
                updatedAt: Date.now(),
            },
            { reason: 'ai-reverted' }
        );
        return { status: 'reverted' };
    }

    return { status: 'conflict', detail: '暂不支持该操作类型的自动回退' };
}

/** 回退单条追踪变更操作（含并发互斥与冲突检查） */
export async function revertChangeLogOp(
    entryId: string,
    opId: string,
    deps: DnaTrackDeps = {}
): Promise<RevertOpOutcome> {
    const sessionStore = deps.sessionMaterials ?? settingsStore.sessionMaterials;
    const changeLog = deps.changeLog ?? aiChangeLogStore;
    const chatId = deps.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    const syncFn = deps.schedulePromptSync ?? (() => void promptInjector.scheduleSyncToHost());

    return withChatTrackingMutex(chatId, async () => {
        const entry = changeLog.getEntry(entryId);
        const opRecord = entry?.ops.find((o) => o.opId === opId);
        if (!entry || !opRecord) {
            return { opId, status: 'skipped', detail: '未找到对应变更记录' };
        }
        if (opRecord.status === 'reverted' || opRecord.status === 'conflict') {
            return { opId, status: 'skipped', detail: '该条记录已处理过回退' };
        }

        const res = executeSingleOpRevert(opRecord, sessionStore);
        changeLog.updateOpStatus(entryId, opId, res.status, res.detail);
        if (res.status === 'reverted') {
            syncFn();
        }
        return { opId, status: res.status, detail: res.detail };
    });
}

/** 按逆序逐条回退整批追踪变更记录 */
export async function revertChangeLogEntry(
    entryId: string,
    deps: DnaTrackDeps = {}
): Promise<RevertOpOutcome[]> {
    const sessionStore = deps.sessionMaterials ?? settingsStore.sessionMaterials;
    const changeLog = deps.changeLog ?? aiChangeLogStore;
    const chatId = deps.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    const syncFn = deps.schedulePromptSync ?? (() => void promptInjector.scheduleSyncToHost());

    return withChatTrackingMutex(chatId, async () => {
        const entry = changeLog.getEntry(entryId);
        if (!entry) return [];

        const outcomes: RevertOpOutcome[] = [];
        const statusUpdates: AiChangeOpStatusUpdate[] = [];
        let revertedAny = false;
        // 逆序回退可先解除依赖/绑定再删除新建服装或角色
        for (let i = entry.ops.length - 1; i >= 0; i -= 1) {
            const opRecord = entry.ops[i];
            if (opRecord.status === 'reverted' || opRecord.status === 'conflict') {
                outcomes.push({ opId: opRecord.opId, status: 'skipped' });
                continue;
            }
            const res = executeSingleOpRevert(opRecord, sessionStore);
            statusUpdates.push({
                opId: opRecord.opId,
                status: res.status,
                ...(res.detail ? { conflictDetail: res.detail } : {}),
            });
            if (res.status === 'reverted') {
                revertedAny = true;
            }
            outcomes.push({ opId: opRecord.opId, status: res.status, detail: res.detail });
        }
        if (statusUpdates.length > 0) {
            if (typeof changeLog.updateOpStatuses === 'function') {
                changeLog.updateOpStatuses(entryId, statusUpdates);
            } else {
                for (const item of statusUpdates) {
                    changeLog.updateOpStatus(
                        entryId,
                        item.opId,
                        item.status,
                        item.conflictDetail
                    );
                }
            }
        }
        if (revertedAny) {
            syncFn();
        }
        return outcomes;
    });
}

export type { CharacterPartKey, OutfitPartKey };
