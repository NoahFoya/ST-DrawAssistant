/**
 * SillyTavern 扩展管理服务端 HTTP 接口适配层 (`host-extension-api.ts`)。
 *
 * @remarks
 * 封装 `/api/extensions/discover`、`/api/extensions/version` 与 `/api/extensions/update`
 * 的请求构造、目标查找与响应解包逻辑。
 */

import { extractBriefErrorDetail, httpClient, HttpError } from '../util/http-client';

export interface HostExtensionTarget {
    readonly extensionName: string;
    readonly global: boolean;
}

export const DEFAULT_HOST_EXTENSION_TARGETS: ReadonlyArray<HostExtensionTarget> = [
    { extensionName: 'ST-DrawAssistant', global: false },
    { extensionName: 'ST-DrawAssistant', global: true },
    { extensionName: 'third-party/ST-DrawAssistant', global: false },
    { extensionName: 'third-party/ST-DrawAssistant', global: true },
];

export interface HostExtensionVersionResponse {
    readonly currentCommitHash?: string;
    readonly currentBranchName?: string;
    readonly isUpToDate?: boolean;
    readonly remoteUrl?: string;
}

export interface HostExtensionUpdateResponse {
    readonly currentCommitHash?: string;
}

export interface HostExtensionRequestOptions {
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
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
                if (
                    name &&
                    (name === 'ST-DrawAssistant' || name.endsWith('/ST-DrawAssistant'))
                ) {
                    const isGlobal = rec.type === 'global';
                    // SillyTavern /api/extensions/version 与 /update 服务端会对 extensionName 执行文件名净化并剥离斜杠，
                    // 直接传入 discover 返回的 "third-party/..." 会拼接为不存在目录 "third-partyST-DrawAssistant"。
                    // 优先发送剥离 "third-party/" 前缀的目录名，再保留原名仅作极少数旧端兼容备选。
                    const dirName = name.replace(/^third-party\//, '').trim();
                    if (dirName) {
                        discovered.push({
                            extensionName: dirName,
                            global: isGlobal,
                        });
                    }
                    if (dirName !== name) {
                        discovered.push({
                            extensionName: name,
                            global: isGlobal,
                        });
                    }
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

    return dedupeTargets(DEFAULT_HOST_EXTENSION_TARGETS);
}

/** 调用 `/api/extensions/version` 查询宿主本地扩展 Git 状态 */
export async function postHostExtensionVersion(
    target: HostExtensionTarget,
    options?: HostExtensionRequestOptions
): Promise<HostExtensionVersionResponse> {
    const resp = await httpClient.fetchHost('/api/extensions/version', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(target),
        timeoutMs: options?.timeoutMs,
        retries: 0,
        signal: options?.signal,
    });
    return (await resp.json()) as HostExtensionVersionResponse;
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
