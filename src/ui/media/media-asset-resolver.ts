/**
 * 媒体资源统一解析与作用域 URL 协调器 (MediaAssetResolver)。
 *
 * @remarks
 * 统一处理楼层、图库、动作面板、详情弹窗、灯箱与局部重绘的展示 URL 获取及本地 IndexedDB Blob 回退：
 * 1. 按 `UrlPool`（全局楼层作用域）或 `ScopedUrlPool`（独立弹窗/图库作用域）隔离 URL 生命周期；
 * 2. 对同 `imageId` 的并发回退读取去重，并在写入作用域前校验调用方有效性防止已关闭实例泄漏；
 * 3. 提供统一的 Blob 读取与下载转发，确保下载校验逻辑与收藏状态同步保持一致。
 */

import { imageStorage } from '../../store/image-storage';
import { ScopedUrlPool, UrlPool } from '../../store/url-pool';
import { downloadImageAsset, type DownloadImageAssetOptions } from '../../util/browser-io';

export { ScopedUrlPool };

/** 支持隔离作用域的 URL 池联合类型 */
export type MediaUrlScope = UrlPool | ScopedUrlPool;

export interface ResolveDisplayUrlOptions {
    /** 图像全局唯一标识符 */
    readonly imageId?: string;
    /** 优先使用的已知展示地址（如服务器相对路径） */
    readonly preferredUrl?: string;
    /** 托管重建 Blob URL 的目标作用域池 */
    readonly scope: MediaUrlScope;
    /** 异步读取完成后的调用方存活校验，返回 false 时放弃分配 URL */
    readonly isStillValid?: () => boolean;
}

export interface RecoverBrokenUrlOptions {
    /** 图像全局唯一标识符 */
    readonly imageId?: string;
    /** 触发加载异常的原展示地址，用于避免返回同一失效缓存 */
    readonly brokenUrl?: string;
    /** 托管重建 Blob URL 的目标作用域池 */
    readonly scope: MediaUrlScope;
    /** 异步读取完成后的调用方存活校验，返回 false 时放弃分配 URL */
    readonly isStillValid?: () => boolean;
}

function getScopedUrl(scope: MediaUrlScope, key: string): string | undefined {
    return scope instanceof UrlPool ? scope.getUrl(key) : scope.get(key);
}

function putScopedUrl(scope: MediaUrlScope, key: string, blob: Blob): string {
    return scope instanceof UrlPool ? scope.createUrl(key, blob) : scope.acquire(key, blob);
}

/**
 * 媒体资产解析与 URL 作用域协调器。
 */
export class MediaAssetResolver {
    private readonly inFlightBlobReads = new Map<string, Promise<Blob | undefined>>();

    private async loadSharedBlob(imageId: string): Promise<Blob | undefined> {
        const existing = this.inFlightBlobReads.get(imageId);
        if (existing) {
            return existing;
        }
        const pending = imageStorage.getImageBlob(imageId).finally(() => {
            this.inFlightBlobReads.delete(imageId);
        });
        this.inFlightBlobReads.set(imageId, pending);
        return pending;
    }

    /**
     * 优先返回 `preferredUrl` 或作用域内缓存地址；缺失时从 IndexedDB 读取 Blob 并写入目标作用域池。
     */
    public async resolveDisplayUrl(options: ResolveDisplayUrlOptions): Promise<string | undefined> {
        const { imageId, preferredUrl, scope, isStillValid } = options;
        if (isStillValid && !isStillValid()) {
            return undefined;
        }
        if (preferredUrl) {
            return preferredUrl;
        }
        if (!imageId) {
            return undefined;
        }

        const cached = getScopedUrl(scope, imageId);
        if (cached) {
            return cached;
        }

        const blob = await this.loadSharedBlob(imageId);
        if (isStillValid && !isStillValid()) {
            return undefined;
        }
        if (!blob || blob.size === 0) {
            return undefined;
        }
        return getScopedUrl(scope, imageId) ?? putScopedUrl(scope, imageId, blob);
    }

    /**
     * 当展示地址失效时从作用域缓存（非同地址）或 IndexedDB 重新构建有效 Object URL。
     */
    public async recoverBrokenUrl(options: RecoverBrokenUrlOptions): Promise<string | undefined> {
        const { imageId, brokenUrl, scope, isStillValid } = options;
        if (!imageId || (isStillValid && !isStillValid())) {
            return undefined;
        }

        const pooled = getScopedUrl(scope, imageId);
        if (pooled && pooled !== brokenUrl) {
            return pooled;
        }

        const blob = await this.loadSharedBlob(imageId);
        if (isStillValid && !isStillValid()) {
            return undefined;
        }
        if (!blob || blob.size === 0) {
            return undefined;
        }

        const latestPooled = getScopedUrl(scope, imageId);
        if (latestPooled && latestPooled !== brokenUrl) {
            return latestPooled;
        }
        return putScopedUrl(scope, imageId, blob);
    }

    /**
     * 解析可用图像二进制 Blob（优先读取本地 IndexedDB，缺失时回退抓取存活的预览 URL）。
     */
    public async resolveBlob(imageId?: string, url?: string): Promise<Blob | null> {
        return imageStorage.resolveImageBlob(imageId, url);
    }

    /**
     * 通过统一 Blob 回退链路下载图像资产，阻断失效 `blob:` 假下载。
     */
    public async downloadAsset(
        options: Omit<DownloadImageAssetOptions, 'resolveBlob'> & {
            readonly imageId?: string;
            readonly resolveBlob?: DownloadImageAssetOptions['resolveBlob'];
        }
    ): Promise<boolean> {
        return downloadImageAsset({
            blob: options.blob,
            resolveBlob:
                options.resolveBlob ?? (() => this.resolveBlob(options.imageId, options.url)),
            url: options.url,
            fileNameBase: options.fileNameBase,
        });
    }
}

/** 全局默认媒体资源解析协调器 */
export const mediaAssetResolver = new MediaAssetResolver();
