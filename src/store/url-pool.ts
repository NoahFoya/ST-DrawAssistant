/**
 * Object URL 内存生命周期管理池 (UrlPool / ScopedUrlPool)。
 *
 * @remarks
 * 管理临时 Object URL 的创建与释放，避免内存泄漏：
 * 1. 同 key 覆盖：创建同 key 的 URL 时自动释放旧 URL；
 * 2. 会话与作用域联动：全局 `urlPool` 绑定会话生命周期，`ScopedUrlPool` 隔离独立弹窗与图库作用域。
 */

import type { Disposable, ImageUrlPool } from '@types';
import { logger } from '../util/logger';

/**
 * 图像 Object URL 生命周期管理池。
 */
export class UrlPool implements ImageUrlPool {
    private readonly _urls = new Map<string, string>();

    /**
     * 为指定的 Blob 二进制数据创建并记录 Object URL。
     *
     * @remarks
     * 若已存在同名 key，会自动调用 URL.revokeObjectURL 释放旧资源，避免内存泄漏。
     * @param key 资产唯一标识或展示定位 key
     * @param blob 待引用的图像二进制 Blob
     * @returns 生成的 Object URL 地址
     */
    public createUrl(key: string, blob: Blob): string {
        if (!blob || blob.size === 0) {
            logger.error(`创建 Object URL 失败: 传入的 Blob 为空或 0 字节 (key: ${key})`);
            throw new Error(`[UrlPool] 创建 Object URL 失败: Blob 不能为空或 0 字节 (key: ${key})`);
        }

        this.revokeUrl(key);

        try {
            const url = URL.createObjectURL(blob);
            this._urls.set(key, url);
            return url;
        } catch (err) {
            logger.error(`创建 Object URL 异常 (key: ${key}):`, err);
            throw err;
        }
    }

    /**
     * 根据 key 获取当前生效的 Object URL。
     * @param key 资产唯一标识或展示定位 key
     */
    public getUrl(key: string): string | undefined {
        return this._urls.get(key);
    }

    /**
     * 释放并销毁指定 key 关联的 Object URL。
     * @param key 资产唯一标识或展示定位 key
     */
    public revokeUrl(key: string): boolean {
        const existing = this._urls.get(key);
        if (!existing) {
            return false;
        }

        this._urls.delete(key);
        try {
            URL.revokeObjectURL(existing);
        } catch (err) {
            logger.warn(`释放 Object URL 异常 (key: ${key}):`, err);
        }

        return true;
    }

    /**
     * 释放管理池中记录的所有 Object URL。
     *
     * @remarks
     * 通常在会话切换、画廊卸载或插件退出时调用。
     */
    public revokeAll(): void {
        if (this._urls.size === 0) {
            return;
        }

        const entries = Array.from(this._urls.entries());
        this._urls.clear();

        for (const [key, url] of entries) {
            try {
                URL.revokeObjectURL(url);
            } catch (err) {
                logger.warn(`批量释放 Object URL 异常 (key: ${key}):`, err);
            }
        }
    }

    /** 当前活跃的 Object URL 数量 */
    public get size(): number {
        return this._urls.size;
    }

    /** 检查池中是否包含指定 URL 字符串 */
    public hasUrl(url: string): boolean {
        for (const existing of this._urls.values()) {
            if (existing === url) {
                return true;
            }
        }
        return false;
    }

    /** 枚举当前池中所有键值条目 */
    public entries(): IterableIterator<[string, string]> {
        return this._urls.entries();
    }
}

/**
 * 作用域隔离的 Object URL 管理池（供独立弹窗、图库等组件持有与按作用域回收）。
 */
export class ScopedUrlPool implements Disposable {
    private readonly _pool = new UrlPool();

    /** 为指定资产键创建并托管 Object URL（同键覆盖自动释放旧地址） */
    public acquire(key: string, blob: Blob): string {
        return this._pool.createUrl(key, blob);
    }

    /** 获取当前作用域中缓存的 Object URL */
    public get(key: string): string | undefined {
        return this._pool.getUrl(key);
    }

    /** 检查当前作用域是否持有指定 Object URL */
    public hasUrl(url: string): boolean {
        return this._pool.hasUrl(url);
    }

    /** 释放指定资产键关联的 Object URL */
    public release(key: string): boolean {
        return this._pool.revokeUrl(key);
    }

    /** 按条件筛选并批量释放作用域内不再需要的 Object URL */
    public releaseMatching(predicate: (key: string, url: string) => boolean): number {
        const toRelease: string[] = [];
        for (const [key, url] of this._pool.entries()) {
            if (predicate(key, url)) {
                toRelease.push(key);
            }
        }
        let count = 0;
        for (const key of toRelease) {
            if (this._pool.revokeUrl(key)) {
                count += 1;
            }
        }
        return count;
    }

    /** 当前作用域托管的活跃 URL 数量 */
    public get size(): number {
        return this._pool.size;
    }

    /** 释放当前作用域内全部 Object URL */
    public dispose(): void {
        this._pool.revokeAll();
    }
}

/** 全局默认单例 Object URL 管理池（绑定聊天楼层会话生命周期） */
export const urlPool = new UrlPool();
