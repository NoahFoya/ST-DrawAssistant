/**
 * SillyTavern 扩展管理服务端 HTTP 接口与本地目录查找适配层 (`host-extension-api.ts`)。
 *
 * @remarks
 * 封装扩展静态目录路径识别、`/api/extensions/discover`、`/api/extensions/update`、
 * `/api/extensions/delete` 与 `/api/extensions/install` 的请求构造与响应解包逻辑。
 */

import { EXTENSION_NAME } from '../config/constants';
import { extractBriefErrorDetail, httpClient, HttpError } from '../util/http-client';

export interface HostExtensionTarget {
    readonly extensionName: string;
    readonly global: boolean;
}

export const DEFAULT_HOST_EXTENSION_TARGETS: ReadonlyArray<HostExtensionTarget> = [
    { extensionName: EXTENSION_NAME, global: false },
    { extensionName: EXTENSION_NAME, global: true },
];

/**
 * SillyTavern `/api/extensions/update` 实际响应结构：
 * `{ shortCommitHash, extensionPath, isUpToDate, remoteUrl }`；
 * 同时兼容部分测试或衍生端返回 `currentCommitHash`。
 */
export interface HostExtensionUpdateResponse {
    readonly shortCommitHash?: string;
    readonly currentCommitHash?: string;
    readonly isUpToDate?: boolean;
    readonly remoteUrl?: string;
    readonly extensionPath?: string;
}

export interface HostExtensionInstallRequest {
    readonly url: string;
    readonly global?: boolean;
    readonly branch?: string;
}

export interface HostExtensionInstallResponse {
    readonly version?: string;
    readonly author?: string;
    readonly display_name?: string;
    readonly extensionPath?: string;
    readonly folderName?: string;
}

export interface HostExtensionRequestOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

interface DetectedExtensionLocation {
    readonly folderName: string;
    readonly baseUrl: string;
}

const EXTENSION_ASSET_PATH_PATTERN =
    /^(.*\/scripts\/extensions\/(?:third-party\/)?([^/?#]+))\/(?:dist\/index\.js|styles\/main\.css)(?:[?#]|$)/i;

function parseExtensionLocationFromUrl(rawUrl: string): DetectedExtensionLocation | null {
    if (!rawUrl || typeof rawUrl !== 'string') {
        return null;
    }
    try {
        const pathname = rawUrl.startsWith('http://') || rawUrl.startsWith('https://')
            ? new URL(rawUrl).pathname
            : rawUrl;
        const match = pathname.match(EXTENSION_ASSET_PATH_PATTERN);
        if (!match?.[1] || !match[2]) {
            return null;
        }
        const folderName = decodeURIComponent(match[2]).trim();
        const baseUrl = match[1].replace(/\/+$/, '');
        if (!folderName || !baseUrl) {
            return null;
        }
        return {
            folderName,
            baseUrl,
        };
    } catch {
        return null;
    }
}

/**
 * 从当前浏览器已加载的扩展脚本或样式表资源路径识别真实磁盘目录名与静态基础路径。
 * 确保即便用户重命名或克隆带分支后缀目录时也能准确读取本地 `manifest.json`。
 */
export function detectExtensionLocation(): DetectedExtensionLocation {
    if (typeof document !== 'undefined') {
        const candidates = document.querySelectorAll<HTMLElement>(
            'script[src*="dist/index.js"], link[rel="stylesheet"][href*="styles/main.css"]'
        );
        for (const el of Array.from(candidates)) {
            const rawAttr =
                el instanceof HTMLScriptElement
                    ? el.src || el.getAttribute('src') || ''
                    : el instanceof HTMLLinkElement
                      ? el.href || el.getAttribute('href') || ''
                      : '';
            const parsed = parseExtensionLocationFromUrl(rawAttr);
            if (
                parsed &&
                (parsed.folderName === EXTENSION_NAME ||
                    parsed.folderName.toLowerCase().includes('drawassistant'))
            ) {
                return parsed;
            }
        }
    }

    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
        try {
            const entries = performance.getEntriesByType('resource');
            for (const entry of entries) {
                const parsed = parseExtensionLocationFromUrl(entry.name || '');
                if (
                    parsed &&
                    (parsed.folderName === EXTENSION_NAME ||
                        parsed.folderName.toLowerCase().includes('drawassistant'))
                ) {
                    return parsed;
                }
            }
        } catch {
            // 忽略受限环境性能条目读取失败
        }
    }

    return {
        folderName: EXTENSION_NAME,
        baseUrl: `/scripts/extensions/third-party/${EXTENSION_NAME}`,
    };
}

/** 解析当前激活扩展的本地 `manifest.json` 静态请求地址 */
export function resolveLocalManifestUrl(): string {
    return `${detectExtensionLocation().baseUrl}/manifest.json`;
}

/** 提取宿主接口返回的错误信息文本（兼容 HttpError 与 Response） */
export async function extractHostApiError(errorOrResponse: unknown): Promise<string> {
    if (errorOrResponse instanceof HttpError) {
        return (
            extractBriefErrorDetail(errorOrResponse.details, 200) ||
            `HTTP ${errorOrResponse.status}`
        );
    }
    if (
        errorOrResponse &&
        typeof errorOrResponse === 'object' &&
        typeof (errorOrResponse as Response).text === 'function'
    ) {
        const resp = errorOrResponse as Response;
        const text = await resp.text().catch(() => '');
        if (text) {
            try {
                const parsed = JSON.parse(text) as unknown;
                const extracted = extractBriefErrorDetail(parsed, 200);
                if (extracted) {
                    return extracted;
                }
            } catch {
                const cleaned = extractBriefErrorDetail(text, 200);
                if (cleaned) {
                    return cleaned;
                }
            }
        }
        return `HTTP ${resp.status}`;
    }
    return errorOrResponse instanceof Error ? errorOrResponse.message : '未知宿主接口错误';
}

/** 从宿主 `/api/extensions/discover` 发现插件实际目录名与安装作用域；命中缓存或发现结果时直接短路返回 */
export async function discoverHostExtensionTargets(
    cachedTarget?: HostExtensionTarget | null,
    signal?: AbortSignal,
    timeoutMs = 3000
): Promise<HostExtensionTarget[]> {
    const dedupeTargets = (list: ReadonlyArray<HostExtensionTarget>): HostExtensionTarget[] => {
        const seen = new Set<string>();
        const result: HostExtensionTarget[] = [];
        for (const item of list) {
            const key = `${item.global ? 'g' : 'l'}:${item.extensionName}`;
            if (!seen.has(key)) {
                seen.add(key);
                result.push(item);
            }
        }
        return result;
    };

    if (cachedTarget) {
        return [cachedTarget];
    }

    const detectedFolder = detectExtensionLocation().folderName;
    const discovered: HostExtensionTarget[] = [];
    try {
        const resp = await httpClient.fetchHost('/api/extensions/discover', {
            method: 'GET',
            timeoutMs,
            retries: 0,
            signal,
        });
        const list = (await resp.json()) as unknown;
        if (Array.isArray(list)) {
            for (const entry of list) {
                const rec = entry as { name?: unknown; type?: unknown };
                const name = typeof rec?.name === 'string' ? rec.name.trim() : '';
                const dirName = name.replace(/^third-party\//, '').trim();
                // /api/extensions/discover 会为第三方扩展附加 third-party/ 前缀，而 /update 与 /delete 统一以实际目录名为准
                if (dirName === detectedFolder || dirName === EXTENSION_NAME) {
                    discovered.push({
                        extensionName: dirName,
                        global: rec.type === 'global',
                    });
                }
            }
        }
    } catch (err) {
        if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
            throw err;
        }
        // 宿主未提供 discover 接口或请求失败时回退默认候选清单
    }

    if (discovered.length > 0) {
        return dedupeTargets(discovered);
    }

    if (detectedFolder !== EXTENSION_NAME) {
        return dedupeTargets([
            { extensionName: detectedFolder, global: false },
            { extensionName: detectedFolder, global: true },
            ...DEFAULT_HOST_EXTENSION_TARGETS,
        ]);
    }

    return dedupeTargets(DEFAULT_HOST_EXTENSION_TARGETS);
}

/** 调用 `/api/extensions/update` 触发宿主服务端执行扩展拉取更新 */
export async function postHostExtensionUpdate(
    target: HostExtensionTarget,
    options?: HostExtensionRequestOptions
): Promise<HostExtensionUpdateResponse> {
    const resp = await httpClient.fetchHost('/api/extensions/update', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(target),
        timeoutMs: options?.timeoutMs,
        retries: 0,
        signal: options?.signal,
    });
    return (await resp.json().catch(() => ({}))) as HostExtensionUpdateResponse;
}

/** 调用 `/api/extensions/delete` 删除指定宿主扩展目录（供重装流程使用） */
export async function postHostExtensionDelete(
    target: HostExtensionTarget,
    options?: HostExtensionRequestOptions
): Promise<void> {
    await httpClient.fetchHost('/api/extensions/delete', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(target),
        timeoutMs: options?.timeoutMs,
        retries: 0,
        signal: options?.signal,
    });
}

/** 调用 `/api/extensions/install` 从 Git 仓库安装扩展（供重装流程使用） */
export async function postHostExtensionInstall(
    request: HostExtensionInstallRequest,
    options?: HostExtensionRequestOptions
): Promise<HostExtensionInstallResponse> {
    const resp = await httpClient.fetchHost('/api/extensions/install', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
        timeoutMs: options?.timeoutMs,
        retries: 0,
        signal: options?.signal,
    });
    return (await resp.json().catch(() => ({}))) as HostExtensionInstallResponse;
}
