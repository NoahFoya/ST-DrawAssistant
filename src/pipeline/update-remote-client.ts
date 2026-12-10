/**
 * GitHub 远端版本校验客户端与语义版本/仓库路径辅助函数。
 *
 * @remarks
 * 从 `UpdateService` 拆出的远端只读检测客户端，负责：
 * 1. GitHub REST API 403/429 限流冷却窗口维护；
 * 2. 仓库默认分支解析与最新提交摘要拉取；
 * 3. `raw.githubusercontent` 与 `jsDelivr` CDN 上的 `manifest.json` 回退比对。
 */

import {
    GITHUB_REPO,
    GITHUB_API_BASE,
    GITHUB_RAW_BASE,
    GITHUB_CDN_BASE,
} from '../config/constants';
import { httpClient, HttpError } from '../util/http-client';
import { logger } from '../util/logger';

/** 限流响应未附带重置头时的默认冷却时长 (10 分钟) */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * 对比点分语义版本号 (`a` > `b` 返回 1，相等返回 0，小于返回 -1)。
 */
export function compareSemver(a: string, b: string): number {
    const normalize = (v: string): number[] =>
        v
            .trim()
            .replace(/^v/i, '')
            .split('-')[0]
            .split('.')
            .map((part) => {
                const n = Number.parseInt(part, 10);
                return Number.isFinite(n) ? n : 0;
            });

    const pa = normalize(a);
    const pb = normalize(b);
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
        const va = pa[i] ?? 0;
        const vb = pb[i] ?? 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
    }
    return 0;
}

/** 从 Git 远端地址中提取 GitHub `owner/repo` 路径 */
export function parseGithubRepoSlug(remoteUrl?: string): string | null {
    if (!remoteUrl || typeof remoteUrl !== 'string') {
        return null;
    }
    const match = remoteUrl
        .trim()
        .match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
    return match?.[1] || null;
}

/**
 * 封装带限流感知的 GitHub REST / Raw / CDN 只读检测客户端。
 */
export class UpdateRemoteClient {
    private _resolvedDefaultBranch: { repo: string; branch: string } | null = null;
    private _rateLimitedUntil = 0;

    public clearCache(): void {
        this._resolvedDefaultBranch = null;
        this._rateLimitedUntil = 0;
    }

    /** 检查是否处于 GitHub API 限流冷却窗口 */
    public isRateLimited(): boolean {
        return this._rateLimitedUntil > Date.now();
    }

    /** 返回当前限流恢复时间戳（毫秒），未限流或已过期时返回 0 */
    public get rateLimitedUntil(): number {
        return this._rateLimitedUntil;
    }

    /** 根据 GitHub API 403/429 响应头计算限流恢复时间戳 */
    private recordRateLimitCooldown(headers?: Headers): number {
        let resetAtMs = Date.now() + DEFAULT_RATE_LIMIT_COOLDOWN_MS;
        const resetHeader = headers?.get('X-RateLimit-Reset');
        const retryAfterHeader = headers?.get('Retry-After');

        if (resetHeader) {
            const epochSec = Number.parseInt(resetHeader, 10);
            if (Number.isFinite(epochSec) && epochSec * 1000 > Date.now()) {
                resetAtMs = epochSec * 1000;
            }
        } else if (retryAfterHeader) {
            const waitSec = Number.parseInt(retryAfterHeader, 10);
            if (Number.isFinite(waitSec) && waitSec > 0) {
                resetAtMs = Date.now() + waitSec * 1000;
            }
        }

        this._rateLimitedUntil = resetAtMs;
        return resetAtMs;
    }

    /** 从 GitHub REST API 动态解析仓库当前默认分支 */
    public async resolveDefaultBranch(
        repo: string,
        timeoutMs: number,
        externalSignal?: AbortSignal
    ): Promise<string | null> {
        if (this._resolvedDefaultBranch?.repo === repo) {
            return this._resolvedDefaultBranch.branch;
        }
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        if (this.isRateLimited()) {
            return null;
        }

        try {
            const resp = await httpClient.fetch(`${GITHUB_API_BASE}/repos/${repo}`, {
                method: 'GET',
                timeoutMs,
                retries: 0,
                signal: externalSignal,
                headers: {
                    Accept: 'application/vnd.github.v3+json',
                },
            });
            const meta = (await resp.json()) as { default_branch?: unknown };
            const defaultBranch =
                typeof meta?.default_branch === 'string' ? meta.default_branch.trim() : '';
            if (defaultBranch) {
                this._resolvedDefaultBranch = { repo, branch: defaultBranch };
                return defaultBranch;
            }
        } catch (err: unknown) {
            if (externalSignal?.aborted) {
                throw err instanceof DOMException && err.name === 'AbortError'
                    ? err
                    : new DOMException('Aborted', 'AbortError');
            }
            if (err instanceof HttpError && (err.status === 403 || err.status === 429)) {
                this.recordRateLimitCooldown(err.headers);
                return null;
            }
            logger.debug(`[UpdateService] 解析仓库默认分支异常 (${repo}):`, err);
        }
        return null;
    }

    /** 从 GitHub REST API 读取指定分支（或 HEAD）的最新提交摘要 */
    public async fetchLatestCommit(
        branch: string,
        timeoutMs: number,
        externalSignal?: AbortSignal,
        repo = GITHUB_REPO
    ): Promise<{ sha: string; message: string }> {
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        try {
            const url = `${GITHUB_API_BASE}/repos/${repo}/commits/${encodeURIComponent(branch)}`;
            const resp = await httpClient.fetch(url, {
                method: 'GET',
                timeoutMs,
                retries: 0,
                signal: externalSignal,
                headers: {
                    Accept: 'application/vnd.github.v3+json',
                },
            });

            const rawData = (await resp.json()) as unknown;
            const commitObj = (Array.isArray(rawData) ? rawData[0] : rawData) as {
                sha?: string;
                commit?: { message?: string };
            };
            const fullSha = commitObj?.sha?.trim() || '';
            if (!fullSha) {
                throw new Error('未能从响应数据中解析出有效提交哈希');
            }
            const firstLineMsg = (commitObj?.commit?.message || '').split('\n')[0].trim();
            return {
                sha: fullSha.slice(0, 7),
                message: firstLineMsg,
            };
        } catch (err: unknown) {
            if (externalSignal?.aborted) {
                throw err instanceof DOMException && err.name === 'AbortError'
                    ? err
                    : new DOMException('Aborted', 'AbortError');
            }
            if (err instanceof HttpError) {
                if (err.status === 403 || err.status === 429) {
                    const resetAt = this.recordRateLimitCooldown(err.headers);
                    const resetTimeStr = new Date(resetAt).toLocaleTimeString();
                    throw new Error(`GitHub API 请求频次超限，将在 ${resetTimeStr} 后恢复，请稍后重试`);
                }
                throw new Error(`远程接口响应异常: HTTP ${err.status}`);
            }
            if (
                (err instanceof DOMException && err.name === 'TimeoutError') ||
                (err instanceof DOMException && err.name === 'AbortError')
            ) {
                throw new Error(`连接超时 (${Math.round(timeoutMs / 1000)}s)`);
            }
            throw err;
        }
    }

    /** 通过无频次限制的远端 manifest.json 进行语义版本号回退检查 */
    public async fetchRemoteManifestVersion(
        branch: string,
        timeoutMs: number,
        externalSignal?: AbortSignal,
        repo = GITHUB_REPO
    ): Promise<string | null> {
        const cleanBranch = branch.trim();
        const rawRef = cleanBranch || 'HEAD';
        const urls = [
            `${GITHUB_RAW_BASE}/${repo}/${encodeURIComponent(rawRef)}/manifest.json`,
        ];
        if (cleanBranch) {
            urls.push(
                `${GITHUB_CDN_BASE}/${repo}@${encodeURIComponent(cleanBranch)}/manifest.json`
            );
        }

        for (const url of urls) {
            if (externalSignal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            try {
                const resp = await httpClient.fetch(url, {
                    method: 'GET',
                    timeoutMs,
                    retries: 0,
                    signal: externalSignal,
                });
                const json = (await resp.json()) as { version?: unknown };
                if (typeof json?.version === 'string' && json.version.trim()) {
                    return json.version.trim();
                }
            } catch (err: unknown) {
                if (externalSignal?.aborted) {
                    throw err instanceof DOMException && err.name === 'AbortError'
                        ? err
                        : new DOMException('Aborted', 'AbortError');
                }
                logger.debug(`[UpdateService] 静态版本清单拉取失败 (${url}):`, err);
            }
        }
        return null;
    }
}
