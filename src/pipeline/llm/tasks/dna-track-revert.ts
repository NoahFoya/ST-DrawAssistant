/**
 * 近期楼层角色特征追踪回退引擎 (`dna-track-revert.ts`)。
 *
 * @remarks
 * 支持按单条与整批（逆序）执行三级安全回退（成功回退 / 冲突跳过 / 新建条目删除清理），
 * 全程在聊天维度互斥锁保护下完成并触发宿主提示词重新注入。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
} from '@types';
import { getHostActiveChatId } from '../../../host/host-context';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeOpRecord,
    type AiChangeOpStatusUpdate,
    type SessionMaterialStore,
} from '../../../store';
import {
    readLayeredPartLayerRaw,
    setLayeredPartLayerRaw,
    type MaterialPartSingleLayerKey,
} from '../../material-definitions';
import { promptInjector } from '../../prompt-injector';
import {
    withChatTrackingMutex,
    type DnaTrackDeps,
    type LayerSnapshotValue,
    type RevertOpOutcome,
} from './dna-track-types';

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

    if (
        opRecord.op === 'add_tags' ||
        opRecord.op === 'remove_tags' ||
        opRecord.op === 'set_layer_tags'
    ) {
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
        const curVal =
            ((target.data as Record<string, unknown>)[opRecord.field] as string | undefined)?.trim() ??
            '';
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
