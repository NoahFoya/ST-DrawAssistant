/**
 * 素材参考图 ObjectURL 缓存池与生命周期服务 (MaterialAvatarService)。
 *
 * @remarks
 * 保持完全无 DOM 依赖（遵循 `src/ui/state/**` 架构边界）：
 * 1. 全域引用判定与草稿持有登记：联合扫描全局预设、当前会话及活跃弹窗草稿引用计数；
 * 2. 提供无控制器依赖的 `StandaloneAvatarPool` 供会话编辑弹窗、提取确认弹窗与主控制器复用；
 * 3. 替换或放弃未保存草稿头像时回收孤立 ObjectURL 与底层 IndexedDB 记录；修改或删除已持久化档案时仅清理内存 ObjectURL 缓存池；
 * 4. 在宿主 `dispose()` 时批量销毁全部已分配 ObjectURL 防止内存泄漏。
 */

import { signal } from '@preact/signals';
import type { CharacterPresetData, OutfitPresetData } from '@types';
import { sessionMaterialStore, settingsStore, type SettingsStore } from '../../store';
import {
    acquireAvatarDraftHold,
    acquireAvatarDraftHolds,
    addAvatarDraftHold,
    isAvatarHeldByDraft,
    materialImageStorage,
    releaseAvatarDraftHold,
} from '../../store/material-image-storage';
import { createBlobObjectUrl, revokeBlobObjectUrl } from '../../util/browser-io';
import type { PresetController } from './preset-controller';
import type { Disposable } from '../types';

export {
    acquireAvatarDraftHold,
    acquireAvatarDraftHolds,
    addAvatarDraftHold,
    isAvatarHeldByDraft,
    releaseAvatarDraftHold,
};

export interface MaterialAvatarReferenceOptions {
    readonly store?: SettingsStore;
    readonly extraIds?: Iterable<string>;
    readonly ignoredHoldToken?: symbol;
}

const activeAvatarPools = new Set<{ pruneUnused(cleanId: string): void }>();

/** 判断指定 avatarId 是否仍被全局库、当前会话或任意活跃草稿引用 */
export function isMaterialAvatarReferenced(
    avatarId: string,
    options: MaterialAvatarReferenceOptions = {}
): boolean {
    const cleanId = (avatarId || '').trim();
    if (!cleanId) {
        return false;
    }

    const targetStore = options.store ?? settingsStore;
    const inCharPresets = targetStore
        .getPresets<CharacterPresetData>('characters')
        .some((p) => p.data?.avatarId === cleanId);
    if (inCharPresets) return true;

    const inOutfitPresets = targetStore
        .getPresets<OutfitPresetData>('outfits')
        .some((p) => p.data?.avatarId === cleanId);
    if (inOutfitPresets) return true;

    if (targetStore.sessionMaterials.collectReferencedAvatarIds().has(cleanId)) {
        return true;
    }

    if (isAvatarHeldByDraft(cleanId, options.ignoredHoldToken)) {
        return true;
    }

    if (options.extraIds) {
        for (const extra of options.extraIds) {
            if ((extra || '').trim() === cleanId) {
                return true;
            }
        }
    }

    return false;
}

/** 若指定 avatarId 已无当前活跃引用，仅从全部内存 ObjectURL 缓存池卸载（不删除已持久化 IndexedDB 资产） */
export function pruneMaterialAvatarPoolIfUnused(
    avatarId: string,
    options: MaterialAvatarReferenceOptions = {}
): boolean {
    const cleanId = (avatarId || '').trim();
    if (!cleanId || isMaterialAvatarReferenced(cleanId, options)) {
        return false;
    }

    for (const pool of activeAvatarPools) {
        pool.pruneUnused(cleanId);
    }
    return true;
}

/** 批量将当前无活跃引用的 avatarId 从全部内存 ObjectURL 缓存池卸载（保留 IndexedDB 记录） */
export function pruneMaterialAvatarPools(
    avatarIds: Iterable<string>,
    options: MaterialAvatarReferenceOptions = {}
): void {
    const seen = new Set<string>();
    for (const rawId of avatarIds) {
        const cleanId = (rawId || '').trim();
        if (!cleanId || seen.has(cleanId)) continue;
        seen.add(cleanId);
        pruneMaterialAvatarPoolIfUnused(cleanId, options);
    }
}

/** 若未持久化临时草稿 `avatarId` 无活跃引用，卸载 ObjectURL 缓存并删除对应的 IndexedDB 记录 */
export function releaseMaterialAvatarIfUnused(
    avatarId: string,
    options: MaterialAvatarReferenceOptions = {}
): boolean {
    const cleanId = (avatarId || '').trim();
    if (!pruneMaterialAvatarPoolIfUnused(cleanId, options)) {
        return false;
    }
    void materialImageStorage.deleteAvatar(cleanId);
    return true;
}

/** 批量回收一组未持久化临时上传产生的孤立 `avatarId` 缓存与 IndexedDB 记录 */
export function cleanupUnusedMaterialAvatars(
    avatarIds: Iterable<string>,
    options: MaterialAvatarReferenceOptions = {}
): void {
    const seen = new Set<string>();
    for (const rawId of avatarIds) {
        const cleanId = (rawId || '').trim();
        if (!cleanId || seen.has(cleanId)) continue;
        seen.add(cleanId);
        releaseMaterialAvatarIfUnused(cleanId, options);
    }
}

export interface StandaloneAvatarPoolOptions {
    readonly store?: SettingsStore;
    readonly getExtraReferencedIds?: () => Iterable<string>;
}

/**
 * 独立于标签页控制器的共享参考图缓存池，供弹窗与状态服务共用。
 */
export class StandaloneAvatarPool implements Disposable {
    public readonly avatarUrlsSignal = signal<Record<string, string>>({});

    private disposed = false;
    private readonly avatarObjectUrls = new Map<string, string>();
    private readonly pendingAvatarLoads = new Set<string>();
    private readonly registryHook = {
        pruneUnused: (cleanId: string) => {
            this.pruneUnusedUrl(cleanId);
        },
    };

    public constructor(private readonly options: StandaloneAvatarPoolOptions = {}) {
        activeAvatarPools.add(this.registryHook);
    }

    public hasAvatarReference(cleanId: string): boolean {
        return isMaterialAvatarReferenced(cleanId, {
            store: this.options.store,
            extraIds: this.options.getExtraReferencedIds?.(),
        });
    }

    public syncIds(avatarIds: Iterable<string>): void {
        if (this.disposed) return;
        for (const id of avatarIds) {
            this.ensureAvatarLoaded(id);
        }
    }

    public ensureAvatarLoaded(avatarId: string): void {
        const cleanId = (avatarId || '').trim();
        if (
            !cleanId ||
            this.disposed ||
            this.avatarObjectUrls.has(cleanId) ||
            this.pendingAvatarLoads.has(cleanId)
        ) {
            return;
        }
        this.pendingAvatarLoads.add(cleanId);
        void materialImageStorage
            .getAvatarBlob(cleanId)
            .then((blob) => {
                if (this.disposed || !blob || !this.hasAvatarReference(cleanId)) {
                    return;
                }
                if (this.avatarObjectUrls.has(cleanId)) {
                    return;
                }
                const objUrl = createBlobObjectUrl(blob);
                if (!objUrl) {
                    return;
                }
                this.avatarObjectUrls.set(cleanId, objUrl);
                this.avatarUrlsSignal.value = {
                    ...this.avatarUrlsSignal.value,
                    [cleanId]: objUrl,
                };
            })
            .catch(() => undefined)
            .finally(() => {
                this.pendingAvatarLoads.delete(cleanId);
            });
    }

    public async uploadStandaloneAvatar(file: File, holdToken?: symbol): Promise<string> {
        const uploadedAvatarId = await materialImageStorage.saveAvatar(file);
        if (this.disposed) {
            releaseMaterialAvatarIfUnused(uploadedAvatarId, { store: this.options.store });
            return uploadedAvatarId;
        }
        if (holdToken) {
            addAvatarDraftHold(holdToken, uploadedAvatarId);
        }
        this.ensureAvatarLoaded(uploadedAvatarId);
        return uploadedAvatarId;
    }

    public pruneAvatarPoolIfUnused(avatarId: string): void {
        pruneMaterialAvatarPoolIfUnused(avatarId, {
            store: this.options.store,
            extraIds: this.options.getExtraReferencedIds?.(),
        });
    }

    public releaseAvatarIfUnused(avatarId: string): void {
        releaseMaterialAvatarIfUnused(avatarId, {
            store: this.options.store,
            extraIds: this.options.getExtraReferencedIds?.(),
        });
    }

    private pruneUnusedUrl(cleanId: string): void {
        if (this.disposed) return;
        const existingUrl = this.avatarObjectUrls.get(cleanId);
        if (!existingUrl) return;
        revokeBlobObjectUrl(existingUrl);
        this.avatarObjectUrls.delete(cleanId);
        const nextMap = { ...this.avatarUrlsSignal.value };
        delete nextMap[cleanId];
        this.avatarUrlsSignal.value = nextMap;
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        activeAvatarPools.delete(this.registryHook);
        for (const url of this.avatarObjectUrls.values()) {
            revokeBlobObjectUrl(url);
        }
        this.avatarObjectUrls.clear();
        this.pendingAvatarLoads.clear();
        this.avatarUrlsSignal.value = {};
    }
}

export interface MaterialAvatarServiceOptions {
    readonly charController: PresetController<CharacterPresetData>;
    readonly outfitController: PresetController<OutfitPresetData>;
}

export class MaterialAvatarService implements Disposable {
    public readonly avatarUrlsSignal;

    private disposed = false;
    private readonly pool: StandaloneAvatarPool;

    public constructor(private readonly options: MaterialAvatarServiceOptions) {
        this.pool = new StandaloneAvatarPool({
            getExtraReferencedIds: () => {
                const ids: string[] = [];
                const charDraft = this.options.charController.draftConfig.value?.avatarId;
                const outfitDraft = this.options.outfitController.draftConfig.value?.avatarId;
                if (charDraft) ids.push(charDraft);
                if (outfitDraft) ids.push(outfitDraft);
                return ids;
            },
        });
        this.avatarUrlsSignal = this.pool.avatarUrlsSignal;
    }

    public syncVisibleAvatars(): void {
        const ids = new Set<string>();
        const charDraftAvatar = this.options.charController.draftConfig.value?.avatarId;
        const outfitDraftAvatar = this.options.outfitController.draftConfig.value?.avatarId;
        if (charDraftAvatar) ids.add(charDraftAvatar);
        if (outfitDraftAvatar) ids.add(outfitDraftAvatar);

        for (const c of this.options.charController.presets.value) {
            if (c.data?.avatarId) ids.add(c.data.avatarId);
        }
        for (const o of this.options.outfitController.presets.value) {
            if (o.data?.avatarId) ids.add(o.data.avatarId);
        }
        for (const sessionAvatarId of sessionMaterialStore.collectReferencedAvatarIds()) {
            ids.add(sessionAvatarId);
        }

        this.pool.syncIds(ids);
    }

    public hasAvatarReference(cleanId: string): boolean {
        return this.pool.hasAvatarReference(cleanId);
    }

    public ensureAvatarLoaded(avatarId: string): void {
        this.pool.ensureAvatarLoaded(avatarId);
    }

    public pruneAvatarPoolIfUnused(avatarId: string): void {
        this.pool.pruneAvatarPoolIfUnused(avatarId);
    }

    public releaseAvatarIfUnused(avatarId: string): void {
        this.pool.releaseAvatarIfUnused(avatarId);
    }

    public async uploadStandaloneAvatar(file: File): Promise<string> {
        return this.pool.uploadStandaloneAvatar(file);
    }

    public async uploadDraftAvatar(kind: 'character' | 'outfit', file: File): Promise<string> {
        const ctrl =
            kind === 'character' ? this.options.charController : this.options.outfitController;
        const previousDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
        const baselineAvatar = ctrl.baselineSnapshot.value?.avatarId || '';

        const uploadedAvatarId = await materialImageStorage.saveAvatar(file);
        if (this.disposed) {
            this.releaseAvatarIfUnused(uploadedAvatarId);
            return uploadedAvatarId;
        }
        ctrl.updateDraft('avatarId', uploadedAvatarId);
        this.ensureAvatarLoaded(uploadedAvatarId);

        if (previousDraftAvatar && previousDraftAvatar !== baselineAvatar) {
            this.releaseAvatarIfUnused(previousDraftAvatar);
        }
        return uploadedAvatarId;
    }

    public removeDraftAvatar(kind: 'character' | 'outfit'): void {
        const ctrl =
            kind === 'character' ? this.options.charController : this.options.outfitController;
        const previousDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
        const baselineAvatar = ctrl.baselineSnapshot.value?.avatarId || '';

        ctrl.updateDraft('avatarId', '');
        if (previousDraftAvatar && previousDraftAvatar !== baselineAvatar) {
            this.releaseAvatarIfUnused(previousDraftAvatar);
        }
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.pool.dispose();
    }
}
