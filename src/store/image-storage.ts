/**
 * 本地 IndexedDB 图像资产存储服务 (ImageStorage)。
 *
 * @remarks
 * 图像资产持久化存储实现：
 * 1. 分表存储：
 *    - metadata 表：存储轻量索引记录（imageId、taskId、chatId、status、byteSize、prompt 等）；
 *    - blobs 表：存储图像二进制数据（按 imageQuality 配置存储原图、无损 PNG、WebP 或 JPEG，并保留或补写绘图参数元数据）；
 *    - 列表查询与统计通过单飞行水合的进程内内存索引 `_indexMap` 执行筛选排序，避免重复全表反序列化遍历；
 * 2. 状态写入：
 *    - 任务生图成功后调用 saveImage 分表顺序写入图像 Blob 与元数据索引（任一步失败时尝试回滚清理），并同步更新 `_indexMap`；
 *    - 支持局部状态更新（updateImageRecord）与标星收藏切换（toggleFavorite）；
 * 3. 存储配额：配合 navigator.storage.estimate 查询浏览器存储使用情况。
 */

import localforage from 'localforage';
import type {
    ImageStorageService,
    StoredImageRecord,
    ImageQueryOptions,
    ToggleFavoriteResult,
} from '@types';
import { logger } from '../util/logger';
import { eventBus } from '../util/event-bus';
import { isQuotaExceededError } from '../util/object-safety';
import { urlPool } from './url-pool';

/** 浏览器存储配额统计估值 */
export interface StorageEstimateInfo {
    /** 已用存储空间，单位字节 */
    readonly usageBytes: number;
    /** 总配额上限，单位字节 */
    readonly quotaBytes: number;
    /** 配额占用百分比，范围 0 到 100 */
    readonly usagePercent: number;
}

const QUOTA_ERROR_MESSAGE =
    '浏览器本地存储配额已满（QuotaExceededError），请前往「本地图库」清理旧图片，或在「插件设置」中开启图片压缩存储';

/**
 * 图像资产持久化存储服务实现类。
 */
export class ImageStorage implements ImageStorageService {
    private readonly _metaStore: LocalForage;
    private readonly _blobStore: LocalForage;
    private readonly _recordQueues = new Map<string, Promise<unknown>>();
    private _clearingPromise: Promise<unknown> | null = null;
    private _indexMap: Map<string, StoredImageRecord> | null = null;
    private _hydratePromise: Promise<Map<string, StoredImageRecord>> | null = null;
    private _indexEpoch = 0;

    public constructor() {
        this._metaStore = localforage.createInstance({
            name: 'st_draw_assistant_images',
            storeName: 'metadata',
            description: 'ST-DrawAssistant 图像元数据索引表',
        });

        this._blobStore = localforage.createInstance({
            name: 'st_draw_assistant_images',
            storeName: 'blobs',
            description: 'ST-DrawAssistant 图像二进制原始数据表',
        });
    }

    /** 按 imageId 串行化元数据变更与删除操作，并与全量清空操作有序协调，避免并发读写互相覆盖或遗留脏记录 */
    private _enqueueRecordMutation<T>(imageId: string, task: () => Promise<T>): Promise<T> {
        const prev = this._recordQueues.get(imageId) ?? Promise.resolve();
        const clearBarrier = this._clearingPromise;
        const run = Promise.allSettled([prev, clearBarrier]).then(() => task());
        const tracked = run
            .catch(() => undefined)
            .finally(() => {
                if (this._recordQueues.get(imageId) === tracked) {
                    this._recordQueues.delete(imageId);
                }
            });
        this._recordQueues.set(imageId, tracked);
        return run;
    }

    /** 单飞行水合进程内元数据索引，并发冷启动共享同一次全表遍历 */
    private async _ensureHydrated(): Promise<Map<string, StoredImageRecord>> {
        if (this._indexMap !== null) {
            return this._indexMap;
        }
        if (!this._hydratePromise) {
            const startEpoch = this._indexEpoch;
            const task = (async () => {
                const map = new Map<string, StoredImageRecord>();
                await this._metaStore.iterate<StoredImageRecord, void>((record, key) => {
                    if (record && typeof record.imageId === 'string') {
                        map.set(record.imageId, record);
                    } else if (record && typeof key === 'string') {
                        map.set(key, record);
                    }
                });
                if (this._indexEpoch === startEpoch) {
                    this._indexMap = map;
                    return map;
                }
                return this._ensureHydrated();
            })().finally(() => {
                if (this._hydratePromise === task) {
                    this._hydratePromise = null;
                }
            });
            this._hydratePromise = task;
        }
        return this._hydratePromise;
    }

    /**
     * 将图像元数据与二进制 Blob 保存至本地数据库。
     *
     * @remarks
     * 元数据与二进制数据分表存储，避免列表检索时读取二进制数据。
     * @param record 图像元数据资产记录
     * @param blob 图像二进制数据
     */
    public async saveImage(record: StoredImageRecord, blob: Blob): Promise<void> {
        if (!blob || blob.size === 0) {
            throw new Error('拒绝保存空图像数据 (0 字节)');
        }

        return this._enqueueRecordMutation(record.imageId, async () => {
            if (this._hydratePromise) {
                await this._hydratePromise.catch(() => undefined);
            }
            try {
                await this._blobStore.setItem(record.imageId, blob);
                await this._metaStore.setItem(record.imageId, record);
                if (this._indexMap !== null) {
                    this._indexMap.set(record.imageId, { ...record });
                }
            } catch (err) {
                await this._metaStore.removeItem(record.imageId).catch(() => {});
                await this._blobStore.removeItem(record.imageId).catch(() => {});
                this._indexMap?.delete(record.imageId);
                if (isQuotaExceededError(err)) {
                    throw new Error(QUOTA_ERROR_MESSAGE);
                }
                throw err;
            }
        });
    }

    /**
     * 局部更新图像资产元数据字段（如 status、remotePath、favorited）。
     *
     * @param imageId 图像全局唯一标识符
     * @param patch 需要更新的字段（允许 status、remotePath 与 favorited）
     */
    public async updateImageRecord(
        imageId: string,
        patch: Partial<Pick<StoredImageRecord, 'status' | 'remotePath' | 'favorited'>>
    ): Promise<void> {
        return this._enqueueRecordMutation(imageId, async () => {
            const existing = await this._metaStore.getItem<StoredImageRecord>(imageId);
            if (!existing) {
                logger.warn(`updateImageRecord: 未找到 imageId=${imageId} 的元数据记录`);
                return;
            }
            const updated: StoredImageRecord = { ...existing, ...patch };
            await this._metaStore.setItem(imageId, updated);
            if (this._indexMap !== null) {
                this._indexMap.set(imageId, updated);
            }
        });
    }

    /**
     * 切换指定图像资产的标星收藏状态。
     *
     * @param imageId 图像全局唯一标识符
     * @returns 包含记录是否存在的执行结果与最新标星收藏状态
     */
    public async toggleFavorite(imageId: string): Promise<ToggleFavoriteResult> {
        return this._enqueueRecordMutation(imageId, async () => {
            const existing = await this._metaStore.getItem<StoredImageRecord>(imageId);
            if (!existing) {
                logger.warn(`toggleFavorite: 未找到 imageId=${imageId} 的元数据记录`);
                return { ok: false, favorited: false };
            }
            const newFavorited = !existing.favorited;
            const updated: StoredImageRecord = { ...existing, favorited: newFavorited };
            await this._metaStore.setItem(imageId, updated);
            if (this._indexMap !== null) {
                this._indexMap.set(imageId, updated);
            }
            eventBus.emit('image:favorite-changed', { imageId, favorited: newFavorited });
            return { ok: true, favorited: newFavorited };
        });
    }

    /**
     * 根据图像标识获取图像原始二进制 Blob。
     * @param imageId 图像全局唯一标识符
     */
    public async getImageBlob(imageId: string): Promise<Blob | undefined> {
        const blob = await this._blobStore.getItem<Blob>(imageId);
        return blob ?? undefined;
    }

    /**
     * 优先从本地 IndexedDB 解析非空图像 Blob；缺失时尝试回退抓取可见预览地址。
     */
    public async resolveImageBlob(imageId?: string, url?: string): Promise<Blob | null> {
        if (imageId) {
            const stored = await this.getImageBlob(imageId);
            if (stored && stored.size > 0) {
                return stored;
            }
        }
        if (url) {
            try {
                const res = await fetch(url);
                if (res.ok) {
                    const blob = await res.blob();
                    return blob.size > 0 ? blob : null;
                }
            } catch {
                // 忽略失效预览地址回退抓取异常
            }
        }
        return null;
    }

    /**
     * 根据图像标识获取图像元数据记录。
     * @param imageId 图像全局唯一标识符
     */
    public async getImageRecord(imageId: string): Promise<StoredImageRecord | undefined> {
        const record = await this._metaStore.getItem<StoredImageRecord>(imageId);
        return record ?? undefined;
    }

    /**
     * 永久删除指定图像资产，同步清除元数据索引与二进制数据所占存储空间，并释放内存 URL 与广播清理事件。
     * @param imageId 图像全局唯一标识符
     */
    public async deleteImage(imageId: string): Promise<void> {
        return this._enqueueRecordMutation(imageId, async () => {
            if (this._hydratePromise) {
                await this._hydratePromise.catch(() => undefined);
            }
            try {
                await Promise.all([
                    this._metaStore.removeItem(imageId),
                    this._blobStore.removeItem(imageId),
                ]);
                this._indexMap?.delete(imageId);
            } finally {
                urlPool.revokeUrl(imageId);
            }
            eventBus.emit('image:deleted', { imageId });
        });
    }

    /**
     * 清空全部本地图像元数据与二进制存储，释放所有缓存 URL 并广播删除通知。
     *
     * @returns 清理的图像记录总数
     */
    public async clearAllImages(): Promise<number> {
        const prevClear = this._clearingPromise;
        const pendingMutations = Array.from(this._recordQueues.values());
        const clearTask = (async (): Promise<number> => {
            await Promise.allSettled([prevClear, this._hydratePromise, ...pendingMutations]);
            const storeKeys =
                typeof this._metaStore.keys === 'function'
                    ? await this._metaStore.keys().catch(() => [] as string[])
                    : ([] as string[]);
            const imageIds =
                storeKeys.length > 0
                    ? storeKeys
                    : this._indexMap
                      ? Array.from(this._indexMap.keys())
                      : [];
            try {
                await Promise.all([this._metaStore.clear(), this._blobStore.clear()]);
                this._indexEpoch += 1;
                this._indexMap = new Map();
            } finally {
                urlPool.revokeAll();
            }
            for (const imageId of imageIds) {
                eventBus.emit('image:deleted', { imageId });
            }
            return imageIds.length;
        })();

        this._clearingPromise = clearTask;
        try {
            return await clearTask;
        } finally {
            if (this._clearingPromise === clearTask) {
                this._clearingPromise = null;
            }
        }
    }

    /**
     * 查询本地图像资产元数据列表，支持按会话、角色、状态及标星筛选并分页。
     * @param options 筛选与分页查询参数
     */
    public async listImages(options: ImageQueryOptions = {}): Promise<StoredImageRecord[]> {
        if (this._clearingPromise) {
            await this._clearingPromise.catch(() => undefined);
        }
        const indexMap = await this._ensureHydrated();
        const { limit = 50, offset = 0, status, chatId, characterName, favorited } = options;
        const allRecords: StoredImageRecord[] = [];

        for (const record of indexMap.values()) {
            // 状态筛选
            if (status && record.status !== status) {
                continue;
            }

            // 会话筛选
            if (chatId && record.chatId !== chatId) {
                continue;
            }

            // 角色名称筛选
            if (characterName && record.characterName !== characterName) {
                continue;
            }

            // 标星收藏筛选
            if (favorited !== undefined && Boolean(record.favorited) !== favorited) {
                continue;
            }

            allRecords.push(record);
        }

        // 按创建时间降序排列并返还浅拷贝，防止外部修改污染内存索引
        allRecords.sort((a, b) => b.createdAt - a.createdAt);

        return allRecords.slice(offset, offset + limit).map((record) => ({ ...record }));
    }

    /**
     * 统计本地存储中的图像资产总数。
     * @param status 资产状态筛选条件，缺省统计全部资产
     */
    public async countImages(status?: 'ready' | 'generating' | 'failed'): Promise<number> {
        if (this._clearingPromise) {
            await this._clearingPromise.catch(() => undefined);
        }
        const indexMap = await this._ensureHydrated();
        if (!status) {
            return indexMap.size;
        }
        let count = 0;
        for (const record of indexMap.values()) {
            if (record.status === status) {
                count += 1;
            }
        }
        return count;
    }

    /**
     * 获取当前宿主环境的存储配额估算信息。
     */
    public async getStorageEstimate(): Promise<StorageEstimateInfo | undefined> {
        if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
            try {
                const estimate = await navigator.storage.estimate();
                const usage = estimate.usage ?? 0;
                const quota = estimate.quota ?? 0;
                const usagePercent = quota > 0 ? (usage / quota) * 100 : 0;

                return {
                    usageBytes: usage,
                    quotaBytes: quota,
                    usagePercent: Math.round(usagePercent * 10) / 10,
                };
            } catch (err) {
                logger.warn('获取浏览器存储配额估值异常:', err);
                return undefined;
            }
        }
        return undefined;
    }
}

/** 全局默认单例图像持久化存储服务 */
export const imageStorage = new ImageStorage();
