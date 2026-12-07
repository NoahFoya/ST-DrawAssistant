/**
 * 当前聊天会话素材控制器 (SessionMaterialController)。
 *
 * @remarks
 * 统一托管当前会话与全局素材预设库之间的增删改、服装连带拷贝与双向同步：
 * 1. 修改当前会话的扫描深度与每条规则的启停/触发模式，并调度同步至 SillyTavern 宿主；
 * 2. 保存或新建当前会话角色/服装档案，保存角色时自动拷入其绑定的全局服装；
 * 3. 从全局预设交互导入（含同名覆盖确认），或将会话档案/草稿导出回写全局预设库。
 */

import type {
    ActivationTriggerMode,
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import { normalizePresetNameKey } from '../../domain';
import {
    sessionMaterialStore,
    settingsStore,
    type ImportGlobalToSessionResult,
} from '../../store';
import { promptInjector } from '../../pipeline/prompt-injector';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { pruneMaterialAvatarPoolIfUnused } from './material-avatar-service';

export interface SessionMaterialControllerDeps {
    readonly isDisposed: () => boolean;
    readonly ensureAvatarLoaded: (avatarId: string) => void;
    readonly pruneAvatarPoolIfUnused?: (avatarId: string) => void;
    readonly releaseAvatarIfUnused: (avatarId: string) => void;
    readonly syncVisibleAvatars: () => void;
    readonly reloadGlobalControllers: () => void;
}

/**
 * 交互式从全局预设库导入或覆盖到当前会话（若会话内存在同源或同名条目则确认覆盖或另存副本）。
 */
export async function importGlobalPresetToSessionWithPrompt(
    kind: 'character' | 'outfit',
    globalId: string
): Promise<ImportGlobalToSessionResult | null> {
    const cleanId = (globalId || '').trim();
    if (!cleanId) return null;

    const globalItem =
        kind === 'character'
            ? settingsStore.getPreset<CharacterPresetData>('characters', cleanId)
            : settingsStore.getPreset<OutfitPresetData>('outfits', cleanId);
    if (!globalItem) return null;

    const cur = sessionMaterialStore.getState();
    const sessionMap = kind === 'character' ? cur.sessionCharacters : cur.sessionOutfits;
    const nameKey = normalizePresetNameKey(globalItem.name || globalItem.data?.name || '');

    const linkedEntry = Object.entries(cur.syncMeta || {}).find(
        ([k, meta]) =>
            k.startsWith(`${kind}:`) &&
            meta.globalId === cleanId &&
            k.slice(kind.length + 1) in sessionMap
    );
    const existingMatch =
        (linkedEntry ? sessionMap[linkedEntry[0].slice(kind.length + 1)] : undefined) ||
        sessionMap[cleanId] ||
        Object.values(sessionMap).find(
            (item) => normalizePresetNameKey(item.name || item.data?.name || '') === nameKey
        );

    let mode: 'add' | 'overwrite' = 'add';
    let targetSessionId: string | undefined;
    if (existingMatch) {
        const choice = await ConfirmDialog.choose({
            title: kind === 'character' ? '导入角色到当前会话' : '导入服装到当前会话',
            message: `当前会话已存在「${existingMatch.name}」，是否用全局预设「${globalItem.name}」覆盖更新，或添加为新副本？`,
            primaryText: '覆盖已有',
            secondaryText: '添加副本',
            cancelText: '取消',
        });
        if (choice === 'cancel') return null;
        if (choice === 'primary') {
            mode = 'overwrite';
            targetSessionId = existingMatch.id;
        }
    }

    const res = sessionMaterialStore.importGlobalToSession(kind, cleanId, {
        mode,
        targetSessionId,
    });
    if (!res) return null;

    void promptInjector.scheduleSyncToHost();
    const bundledHint =
        res.bundledOutfitCount > 0 ? `（已附带拷入 ${res.bundledOutfitCount} 套绑定服装）` : '';
    Toast.show(
        res.mode === 'overwritten'
            ? `已用预设覆盖当前会话「${res.name}」${bundledHint}`
            : `已将「${res.name}」添加到当前会话${bundledHint}`,
        { level: 'success' }
    );
    return res;
}

export class SessionMaterialController {
    public constructor(private readonly deps: SessionMaterialControllerDeps) {}

    public hasActiveChatSession(): boolean {
        return sessionMaterialStore.hasHostMetadataBacking();
    }

    public updateConfig(patch: { scanDepth?: number }): void {
        sessionMaterialStore.updateConfig(patch);
        void promptInjector.scheduleSyncToHost();
    }

    public updateRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ): void {
        sessionMaterialStore.setRule(kind, materialId, patch);
        void promptInjector.scheduleSyncToHost();
    }

    private pruneAvatarPool(avatarId: string): void {
        if (this.deps.pruneAvatarPoolIfUnused) {
            this.deps.pruneAvatarPoolIfUnused(avatarId);
        } else {
            pruneMaterialAvatarPoolIfUnused(avatarId);
        }
    }

    public async importGlobalPreset(kind: 'character' | 'outfit', globalId: string): Promise<void> {
        const res = await importGlobalPresetToSessionWithPrompt(kind, globalId);
        if (res && !this.deps.isDisposed()) {
            this.deps.syncVisibleAvatars();
        }
    }

    public async saveItem(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>
    ): Promise<boolean> {
        const cleanName = (item.name || item.data?.name || '').trim();
        if (!cleanName) {
            Toast.show(kind === 'character' ? '角色名称不能为空' : '服装名称不能为空', {
                level: 'warning',
            });
            return false;
        }

        const cur = sessionMaterialStore.getState();
        const existingMap = kind === 'character' ? cur.sessionCharacters : cur.sessionOutfits;
        const nameKey = normalizePresetNameKey(cleanName);
        const dup = Object.values(existingMap).some(
            (p) =>
                p.id !== item.id &&
                normalizePresetNameKey(p.name || p.data?.name || '') === nameKey
        );
        if (dup) {
            Toast.show(
                kind === 'character' ? '当前会话已存在同名角色' : '当前会话已存在同名服装',
                { level: 'warning' }
            );
            return false;
        }

        const prevAvatarId = (item.id && existingMap[item.id]?.data?.avatarId) || '';
        let preparedItem = item;
        if (kind === 'character') {
            preparedItem = this.ensureBoundOutfitsImported(item as PresetItem<CharacterPresetData>);
        }

        const saved = sessionMaterialStore.upsertSessionMaterial(kind, preparedItem);
        const nextAvatarId = saved.data?.avatarId || '';
        if (prevAvatarId && prevAvatarId !== nextAvatarId) {
            this.pruneAvatarPool(prevAvatarId);
        }
        if (nextAvatarId) {
            this.deps.ensureAvatarLoaded(nextAvatarId);
        }
        void promptInjector.scheduleSyncToHost();
        Toast.show(
            item.id
                ? `已保存当前会话档案「${saved.name}」`
                : `已在当前会话新建档案「${saved.name}」`,
            { level: 'success' }
        );
        return true;
    }

    private ensureBoundOutfitsImported(
        charItem: PresetItem<CharacterPresetData>
    ): PresetItem<CharacterPresetData> {
        const boundIds = charItem.data?.boundOutfitIds || [];
        if (boundIds.length === 0) {
            return charItem;
        }
        const sessionOutfits = sessionMaterialStore.getState().sessionOutfits;
        const globalOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
        const nextBound: string[] = [];
        for (const rawId of boundIds) {
            const cleanBid = (rawId || '').trim();
            if (!cleanBid) continue;
            if (cleanBid in sessionOutfits) {
                if (!nextBound.includes(cleanBid)) nextBound.push(cleanBid);
                continue;
            }
            if (globalOutfits.some((o) => o.id === cleanBid)) {
                const imported = sessionMaterialStore.importGlobalToSession('outfit', cleanBid, {
                    enable: false,
                });
                if (imported && !nextBound.includes(imported.sessionId)) {
                    nextBound.push(imported.sessionId);
                }
            }
        }
        return {
            ...charItem,
            data: {
                ...charItem.data,
                boundOutfitIds: nextBound,
            },
        };
    }

    public async exportDraftToGlobal(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>,
        targetGlobalId?: string
    ): Promise<boolean> {
        const cleanName = (item.name || item.data?.name || '').trim();
        if (!cleanName) {
            Toast.show(kind === 'character' ? '角色名称不能为空' : '服装名称不能为空', {
                level: 'warning',
            });
            return false;
        }

        const linkedSessionId = (item.id || '').trim() || undefined;
        const res = sessionMaterialStore.exportMaterialItemToGlobal(kind, item, {
            mode: targetGlobalId ? 'overwrite' : 'save_as_new',
            targetGlobalId,
            linkedSessionId,
        });
        if (!res) return false;
        this.deps.reloadGlobalControllers();
        Toast.show(
            res.mode === 'updated'
                ? `已覆盖全局预设「${res.name}」`
                : `已另存为全局预设「${res.name}」`,
            { level: 'success' }
        );
        return true;
    }

    public async exportToGlobal(kind: 'character' | 'outfit', sessionId: string): Promise<void> {
        const cur = sessionMaterialStore.getState();
        const sessionItem =
            kind === 'character' ? cur.sessionCharacters[sessionId] : cur.sessionOutfits[sessionId];
        if (!sessionItem) return;

        const linkedGlobalId = cur.syncMeta?.[`${kind}:${sessionId}`]?.globalId;
        const globalList =
            kind === 'character'
                ? settingsStore.getPresets<CharacterPresetData>('characters')
                : settingsStore.getPresets<OutfitPresetData>('outfits');
        const linkedGlobal = linkedGlobalId
            ? globalList.find((g) => g.id === linkedGlobalId)
            : undefined;

        let mode: 'overwrite' | 'save_as_new' = 'save_as_new';
        if (linkedGlobal) {
            const choice = await ConfirmDialog.choose({
                title: '导出至全局预设库',
                message: `当前会话档案曾自全局预设「${linkedGlobal.name}」导入，您希望如何保存至全局预设库？`,
                primaryText: `覆盖「${linkedGlobal.name}」`,
                secondaryText: '另存为新预设',
                cancelText: '取消',
            });
            if (choice === 'cancel' || this.deps.isDisposed()) return;
            mode = choice === 'primary' ? 'overwrite' : 'save_as_new';
        }

        const res = sessionMaterialStore.exportSessionToGlobal(kind, sessionId, { mode });
        if (!res || this.deps.isDisposed()) return;
        this.deps.reloadGlobalControllers();
        Toast.show(
            res.mode === 'updated'
                ? `已覆盖全局预设「${res.name}」`
                : `已导出至全局预设库「${res.name}」`,
            { level: 'success' }
        );
    }

    public async deleteSessionOnly(
        kind: 'character' | 'outfit',
        sessionId: string
    ): Promise<void> {
        const cur = sessionMaterialStore.getState();
        const entry =
            kind === 'character'
                ? cur.sessionCharacters[sessionId]
                : cur.sessionOutfits[sessionId];
        if (!entry) return;

        const boundOwners =
            kind === 'outfit'
                ? Object.values(cur.sessionCharacters)
                      .filter((c) =>
                          (c.data?.boundOutfitIds || []).some((id) => id.trim() === sessionId)
                      )
                      .map((c) => c.name)
                : [];
        const boundHint =
            boundOwners.length > 0
                ? `\n同时将解除「${boundOwners.join('、')}」对该服装的绑定。`
                : '';

        const confirmed = await ConfirmDialog.confirm({
            title: kind === 'character' ? '从当前会话移除角色' : '从当前会话移除服装',
            message: `确定从当前聊天会话移除「${entry.name || sessionId}」吗？仅影响当前会话，不影响全局预设库。${boundHint}`,
            confirmText: '移除',
            isDanger: true,
        });
        if (!confirmed || this.deps.isDisposed()) return;

        const removedAvatarId = entry.data?.avatarId || '';
        if (sessionMaterialStore.deleteSessionMaterial(kind, sessionId)) {
            if (removedAvatarId) {
                this.pruneAvatarPool(removedAvatarId);
            }
            void promptInjector.scheduleSyncToHost();
            Toast.show('已从当前会话移除该档案', { level: 'info' });
        }
    }
}
