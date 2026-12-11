/**
 * 浏览器端远端版本清单与更新日志只读客户端 (`update-remote-client.ts`)。
 *
 * @remarks
 * 对齐开源社区扩展做法，在检查更新阶段直接于浏览器端比对远端 `manifest.json` 语义版本号
 * 并同步读取 `config/changelog.json` 作为新版更新说明预览数据源：
 * - 优先直连 `raw.githubusercontent.com`（附带时间戳参数与 `cache: 'no-store'` 跳过缓存）；
 * - 直连失败时仅在同一发布分支 (`main`) 的等价静态 CDN 镜像地址重试，不做跨检查机制的隐性降级。
 */

import type { ChangelogItem } from '@types';
import {
    GITHUB_CDN_BASES,
    GITHUB_RAW_BASE,
    GITHUB_RELEASE_BRANCH,
    GITHUB_REPO,
} from '../config/constants';
import { httpClient, HttpError } from '../util/http-client';
import { logger } from '../util/logger';

export interface RemoteVersionInfo {
    readonly remoteVersion: string;
    readonly changelog: ChangelogItem[];
}

interface ParsedSemver {
    readonly numbers: number[];
    readonly prerelease: string;
}

function parseSemver(raw: string): ParsedSemver {
    const cleaned = raw.trim().replace(/^v\.?/i, '');
    const dashIndex = cleaned.indexOf('-');
    const core = dashIndex >= 0 ? cleaned.slice(0, dashIndex) : cleaned;
    const prerelease = dashIndex >= 0 ? cleaned.slice(dashIndex + 1).trim() : '';
    const numbers = core.split('.').map((part) => {
        const match = part.trim().match(/^\d+/);
        return match ? Number.parseInt(match[0], 10) : 0;
    });
    return { numbers, prerelease };
}

/**
 * 对比点分语义版本号 (`a` > `b` 返回 1，相等返回 0，小于返回 -1)。
 * 同主次修订号下，正式版高于预发布后缀版本（如 `1.8.0` > `1.8.0-dev`）。
 */
export function compareSemver(a: string, b: string): number {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    const len = Math.max(pa.numbers.length, pb.numbers.length);
    for (let i = 0; i < len; i++) {
        const va = pa.numbers[i] ?? 0;
        const vb = pb.numbers[i] ?? 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
    }

    if (!pa.prerelease && !pb.prerelease) return 0;
    if (!pa.prerelease && pb.prerelease) return 1;
    if (pa.prerelease && !pb.prerelease) return -1;
    const cmp = pa.prerelease.localeCompare(pb.prerelease, undefined, {
        numeric: true,
        sensitivity: 'base',
    });
    return cmp > 0 ? 1 : cmp < 0 ? -1 : 0;
}

function sanitizeChangelogItems(raw: unknown): ChangelogItem[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const items: ChangelogItem[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const rec = entry as Record<string, unknown>;
        const version = typeof rec.version === 'string' ? rec.version.trim() : '';
        if (!version) {
            continue;
        }
        const date = typeof rec.date === 'string' ? rec.date.trim() : '';
        const title = typeof rec.title === 'string' ? rec.title.trim() : `v${version}`;
        const summary =
            typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : undefined;
        const detailItems = Array.isArray(rec.items)
            ? rec.items.filter((x): x is string => typeof x === 'string' && Boolean(x.trim()))
            : [];
        items.push({
            version,
            date,
            title,
            ...(summary ? { summary } : {}),
            items: detailItems,
        });
    }
    return items;
}

interface EndpointSpec {
    readonly buildFileUrl: (filePath: string, timestamp: number) => string;
}

function buildRemoteEndpoints(repo: string, branch: string): EndpointSpec[] {
    const encodedBranch = encodeURIComponent(branch);
    const endpoints: EndpointSpec[] = [
        {
            buildFileUrl: (filePath, ts) =>
                `${GITHUB_RAW_BASE}/${repo}/${encodedBranch}/${filePath}?t=${ts}`,
        },
    ];
    for (const cdnBase of GITHUB_CDN_BASES) {
        endpoints.push({
            buildFileUrl: (filePath, ts) =>
                `${cdnBase}/${repo}@${encodedBranch}/${filePath}?t=${ts}`,
        });
    }
    return endpoints;
}

function describeFetchError(err: unknown, timeoutMs: number): string {
    if (err instanceof HttpError) {
        return `远程响应异常 (HTTP ${err.status})`;
    }
    if (
        (err instanceof DOMException && err.name === 'TimeoutError') ||
        (err instanceof DOMException && err.name === 'AbortError')
    ) {
        return `连接超时 (${Math.max(1, Math.round(timeoutMs / 1000))}s)`;
    }
    if (err instanceof Error && err.message.trim()) {
        return err.message.trim();
    }
    return '无法连接远端版本清单';
}

export class UpdateRemoteClient {
    /**
     * 从远端 `main` 分支拉取 `manifest.json` 版本号与可选 `config/changelog.json`。
     * 全部镜像均不可达时显式抛出异常。
     */
    public async fetchRemoteVersionInfo(options: {
        readonly timeoutMs: number;
        readonly signal?: AbortSignal;
        readonly repo?: string;
        readonly branch?: string;
    }): Promise<RemoteVersionInfo> {
        const {
            timeoutMs,
            signal,
            repo = GITHUB_REPO,
            branch = GITHUB_RELEASE_BRANCH,
        } = options;

        if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const endpoints = buildRemoteEndpoints(repo, branch);
        const now = Date.now();
        let lastError = '';
        let remoteVersion: string | null = null;
        let winningEndpoint: EndpointSpec | null = null;

        for (const endpoint of endpoints) {
            if (signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }
            const manifestUrl = endpoint.buildFileUrl('manifest.json', now);
            try {
                const resp = await httpClient.fetch(manifestUrl, {
                    method: 'GET',
                    cache: 'no-store',
                    timeoutMs,
                    retries: 0,
                    signal,
                });
                const json = (await resp.json()) as { version?: unknown };
                const ver = typeof json?.version === 'string' ? json.version.trim() : '';
                if (!ver) {
                    throw new Error('远端 manifest.json 缺少有效的 version 字段');
                }
                remoteVersion = ver;
                winningEndpoint = endpoint;
                break;
            } catch (err: unknown) {
                if (signal?.aborted) {
                    throw err instanceof DOMException && err.name === 'AbortError'
                        ? err
                        : new DOMException('Aborted', 'AbortError');
                }
                lastError = describeFetchError(err, timeoutMs);
                logger.debug(`[UpdateRemoteClient] 远端版本清单读取失败 (${manifestUrl}): ${lastError}`);
            }
        }

        if (!remoteVersion || !winningEndpoint) {
            throw new Error(
                lastError
                    ? `无法获取远端最新版本清单: ${lastError}`
                    : '无法获取远端最新版本清单，请检查网络连接或代理配置'
            );
        }

        // 已获取远端版本号后，按同一可用源附带读取更新说明（失败不阻断版本判定）
        let changelog: ChangelogItem[] = [];
        try {
            const changelogUrl = winningEndpoint.buildFileUrl('config/changelog.json', now);
            const resp = await httpClient.fetch(changelogUrl, {
                method: 'GET',
                cache: 'no-store',
                timeoutMs: Math.min(timeoutMs, 5000),
                retries: 0,
                signal,
            });
            const rawChangelog = (await resp.json()) as unknown;
            changelog = sanitizeChangelogItems(rawChangelog);
        } catch (err: unknown) {
            if (signal?.aborted) {
                throw err instanceof DOMException && err.name === 'AbortError'
                    ? err
                    : new DOMException('Aborted', 'AbortError');
            }
            logger.debug('[UpdateRemoteClient] 远端更新日志拉取失败，跳过新版说明预览:', err);
        }

        return {
            remoteVersion,
            changelog,
        };
    }
}
