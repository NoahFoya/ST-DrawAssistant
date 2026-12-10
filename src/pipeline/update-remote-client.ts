/**
 * GitHub 远端提交摘要只读客户端与仓库路径解析辅助函数。
 *
 * @remarks
 * 仅在宿主 Git 接口已明确发现可用更新时，按当前检出分支拉取远端最新提交短哈希与说明作为可选展示补充；
 * 强制使用 `cache: 'no-store'` 跳过浏览器缓存并内建 403/429 限流冷却窗口。
 */

import { GITHUB_API_BASE, GITHUB_REPO } from '../config/constants';
import { httpClient, HttpError } from '../util/http-client';

/** 限流响应未附带重置头时的默认冷却时长 (10 分钟) */
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 10 * 60 * 1000;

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
 * 封装带限流感知的 GitHub 提交摘要只读客户端。
 */
export class UpdateRemoteClient {
    private _rateLimitedUntil = 0;

    public clearCache(): void {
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

    /** 从 GitHub REST API 读取指定分支的最新提交摘要 */
    public async fetchLatestCommit(
        branch: string,
        timeoutMs: number,
        externalSignal?: AbortSignal,
        repo = GITHUB_REPO
    ): Promise<{ sha: string; message: string }> {
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }
        const targetBranch = branch.trim();
        if (!targetBranch) {
            throw new Error('缺少有效分支标识，无法查询远端提交摘要');
        }

        try {
            const url = `${GITHUB_API_BASE}/repos/${repo}/commits/${encodeURIComponent(targetBranch)}`;
            const resp = await httpClient.fetch(url, {
                method: 'GET',
                cache: 'no-store',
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
}
