/**
 * 近期楼层角色特征动态追踪规划与写入引擎 (`dna-track-planner.ts`)。
 *
 * @remarks
 * 负责将经过 Schema 校验的追踪操作模拟推演为差异预览，并在聊天互斥锁保护下提交至会话素材仓库与变更日志。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    normalizeTagKey,
    readLayeredPartLayerRaw,
    setLayeredPartLayerRaw,
    splitTopLevelTags,
    type DnaTargetType,
    type MaterialPartSingleLayerKey,
    type ValidatedDnaTrackingOp,
} from '../../domain';
import { getHostActiveChatId } from '../../host/host-context';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeFloorFingerprint,
    type AiChangeLogEntry,
    type AiChangeOpRecord,
    type AiChangeSource,
    type SessionMaterialStore,
} from '../../store';
import { promptInjector } from '../prompt-injector';
import { createScopedId } from '../../util/format';
import { normalizeVisionPartsMap } from './archive-vision-task';
import {
    withChatTrackingMutex,
    type DnaTrackDeps,
    type LayerSnapshotValue,
    type PlannedDnaOpPreview,
} from './dna-track-types';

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
        return options.sessionStore.upsertSessionMaterial(
            kind,
            preset,
            isNew
                ? { enable: true, triggerMode: 'keyword', reason: 'ai-tracked' }
                : { reason: 'ai-tracked' }
        );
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

            const beforeSnap: LayerSnapshotValue = {
                partRaw: beforePartRaw,
                layerRaw: beforeLayerRaw,
            };
            const afterSnap: LayerSnapshotValue = {
                partRaw: afterPartRaw,
                layerRaw: nextLayerRaw,
            };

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
            const tempId = options.dryRun ? `char_preview_${seq}` : '';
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
                    previews.push({
                        op: {
                            op: 'bind_outfit',
                            characterId: targetChar.id,
                            outfitId: created.id,
                            reason: op.reason,
                        },
                        targetName: targetChar.data.name,
                        targetId: targetChar.id,
                        fieldLabel: `绑定服装 · ${created.data.name}`,
                        beforeSummary: formatDiffPreviewValue({ bound: false, outfitId: created.id }),
                        afterSummary: formatDiffPreviewValue({ bound: true, outfitId: created.id }),
                    });
                }
            }
            continue;
        }

        if (op.op === 'bind_outfit' || op.op === 'unbind_outfit') {
            const targetChar = resolveTargetInMaps(op.characterId, charById, charNameToId);
            const targetOutfit = resolveTargetInMaps(op.outfitId, outfitById, outfitNameToId);
            if (!targetChar || !targetOutfit) continue;
            const resolvedOutfitId = targetOutfit.id;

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
            id: createScopedId('chg'),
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
