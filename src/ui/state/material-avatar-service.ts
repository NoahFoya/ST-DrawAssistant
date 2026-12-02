/**
 * 素材参考图 ObjectURL 缓存池与生命周期服务 (MaterialAvatarService)。
 *
 * @remarks
 * 保持完全无 DOM 依赖（遵循 `src/ui/state/**` 架构边界）：
 * 1. 全域引用判定与草稿持有登记：联合扫描全局预设、当前会话及活跃弹窗草稿引用计数；
 * 2. 提供无控制器依赖的 `StandaloneAvatarPool` 供会话编辑弹窗、提取确认弹窗与主控制器复用；
 * 3. 上传新图、替换草稿头像或删除预设后统一回收孤立 ObjectURL 与底层 IndexedDB 存储；
 * 4. 在宿主 `dispose()` 时批量销毁全部已分配 ObjectURL 防止内存泄漏。
 */

import { signal } from '@preact/signals';
import type { CharacterPresetData, OutfitPresetData } from '@types';
import { sessionMaterialStore, settingsStore, type SettingsStore } from '../../store';
import { materialImageStorage } from '../../store/material-image-storage';
import { createBlobObjectUrl, revokeBlobObjectUrl } from '../../util/browser-io';
import type { PresetController } from './preset-controller';
import type { Disposable } from '../types';

export interface MaterialAvatarReferenceOptions {
    readonly store?: SettingsStore;
    readonly extraIds?: Iterable<string>;
    readonly ignoredHoldToken?: symbol;
}

const activeAvatarDraftHolds = new Map<symbol, Set<string>>();
const activeAvatarPools = new Set<{ pruneUnused(cleanId: string): void }>();

/** 为当前正在编辑的弹窗或临时草稿登记参考图持有集合，避免并发操作误删未保存头像 */
export function acquireAvatarDraftHolds(holdToken: symbol, avatarIds: Iterable<string>): void {
    const cleanSet = new Set<string>();
    for (const rawId of avatarIds) {
        const cleanId = (rawId || '').trim();
        if (cleanId) {
            cleanSet.add(cleanId);
        }
    }
    if (cleanSet.size === 0) {
        activeAvatarDraftHolds.delete(holdToken);
    } else {
        activeAvatarDraftHolds.set(holdToken, cleanSet);
    }
}

/** 为单条编辑草稿登记单个参考图持有 */
export function acquireAvatarDraftHold(holdToken: symbol, avatarId: string): void {
    const cleanId = (avatarId || '').trim();
    if (!cleanId) {
        activeAvatarDraftHolds.delete(holdToken);
        return;
    }
    acquireAvatarDraftHolds(holdToken, [cleanId]);
}

/** 释放指定弹窗/草稿登记的全部参考图持有 */
export function releaseAvatarDraftHold(holdToken: symbol): void {
    activeAvatarDraftHolds.delete(holdToken);
}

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

    for (const [token, heldIds] of activeAvatarDraftHolds.entries()) {
        if (options.ignoredHoldToken && token === options.ignoredHoldToken) {
            continue;
        }
        if (heldIds.has(cleanId)) {
            return true;
        }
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

/** 若指定 avatarId 已无任何引用，同步从全部内存缓存池卸载并删除 IndexedDB 记录 */
export function releaseMaterialAvatarIfUnused(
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
    void materialImageStorage.deleteAvatar(cleanId);
    return true;
}

/** 批量回收一组待检查的孤立参考图资产 */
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
        const newAvatarId = await materialImageStorage.saveAvatar(file);
        if (this.disposed) {
            releaseMaterialAvatarIfUnused(newAvatarId, { store: this.options.store });
            return newAvatarId;
        }
        if (holdToken) {
            const existing = activeAvatarDraftHolds.get(holdToken);
            if (existing) {
                existing.add(newAvatarId);
            } else {
                acquireAvatarDraftHold(holdToken, newAvatarId);
            }
        }
        this.ensureAvatarLoaded(newAvatarId);
        return newAvatarId;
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

        const newAvatarId = await materialImageStorage.saveAvatar(file);
        ctrl.updateDraft('avatarId', newAvatarId);
        this.ensureAvatarLoaded(newAvatarId);

        if (previousDraftAvatar && previousDraftAvatar !== baselineAvatar) {
            this.releaseAvatarIfUnused(previousDraftAvatar);
        }
        return newAvatarId;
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
        this.pool.dispose();
    }
}
