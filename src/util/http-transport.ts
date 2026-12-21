/**
 * 浏览器端 HTTP 传输客户端与信号控制工具 (`http-transport.ts`)。
 *
 * @remarks
 * 统一承载插件内的 direct 浏览器直连与 relay 宿主代理请求、AbortSignal 合成与超时清理、
 * HTML 假阳性响应拦截、瞬态重试及接口连通性延迟检测。
 */

import type { TransportMode } from '@types';
import {
    detectHostRuntime,
    extractBriefErrorDetail,
    extractHtmlTitle,
    getHostRequestHeaders,
    getTauriRelayUnsupportedMessage,
    HttpError,
    looksLikeCloudflareOrHtmlChallenge,
    looksLikeHtmlDocument,
} from './host-transport-diagnostics';

/** 支持 Ping 检查使用的 HTTP 方法 */
export type PingMethod = 'GET' | 'POST' | 'HEAD' | 'OPTIONS';

/** HTTP 请求通用配置项 */
export interface HttpRequestOptions extends RequestInit {
    /** 超时时间，单位毫秒，默认为 30000 */
    timeoutMs?: number;
    /** 针对瞬态故障的最大重试次数，默认为 1，0 为不重试 */
    retries?: number;
    /** 通信通道，direct 为浏览器直连，relay 为宿主中继，未指定时默认为 direct */
    transport?: TransportMode;
}

/** 接口 Ping 连通性与延迟测试配置项 */
export interface PingOptions {
    /** 超时时间，单位毫秒，默认为 5000 */
    timeoutMs?: number;
    /** 请求所用 HTTP 方法，默认为 GET */
    method?: PingMethod;
    /** 自定义请求体，通常配合 POST 检查使用 */
    body?: BodyInit;
    /** 自定义请求头参数，如 Authorization 认证凭据 */
    headers?: Record<string, string>;
    /** 通信通道，direct 为浏览器直连，relay 为宿主中继，未指定时默认为 direct */
    transport?: TransportMode;
    /** 用户中止信号 */
    signal?: AbortSignal;
}

/** 接口 Ping 连通性与延迟测试结果 */
export interface PingResult {
    /** 接口是否可正常连通（返回 HTTP 2xx 且非 HTML/SVG 回退页） */
    readonly ok: boolean;
    /** HTTP 响应状态码 */
    readonly status?: number;
    /** 请求往返耗时，单位毫秒 */
    readonly latencyMs: number;
    /** 实际完成本次检查所用的 HTTP 方法 */
    readonly probedMethod?: PingMethod;
    /** 规范化后的响应 Content-Type（不含 charset 参数） */
    readonly contentType?: string;
    /** 异常信息，失败时存在 */
    readonly error?: string;
    /** 是否属于宿主代理或传输边界故障（如未开代理、TauriTavern 不支持、HTML 回退、私网拦截、WAF 拦截等） */
    readonly isTransportDiagnostic?: boolean;
    /** 是否属于接口鉴权失败（含 SillyTavern 将 401 改写为 400 Unauthorized 的场景） */
    readonly isAuthError?: boolean;
}

/** 默认瞬态可重试状态码集合 */
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);

const RESPONSE_CLEANUPS = new WeakMap<Response, () => void>();

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) {
        return promise;
    }
    if (signal.aborted) {
        promise.catch(() => undefined);
        return Promise.reject(
            signal.reason instanceof Error
                ? signal.reason
                : new DOMException(String(signal.reason || 'Aborted'), 'AbortError')
        );
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () =>
            reject(
                signal.reason instanceof Error
                    ? signal.reason
                    : new DOMException(String(signal.reason || 'Aborted'), 'AbortError')
            );
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(
            (val) => {
                signal.removeEventListener('abort', onAbort);
                resolve(val);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            }
        );
    });
}

/** 主动触发与指定 Response 绑定的中止清理句柄（可重复调用） */
export function releaseResponseAbortCleanup(response: Response): void {
    RESPONSE_CLEANUPS.get(response)?.();
}

function attachResponseAbortCleanup(
    response: Response,
    signal: AbortSignal,
    cleanup: () => void
): Response {
    let cleaned = false;
    const cleanupOnce = () => {
        if (cleaned) return;
        cleaned = true;
        RESPONSE_CLEANUPS.delete(response);
        signal.removeEventListener('abort', cleanupOnce);
        cleanup();
    };
    RESPONSE_CLEANUPS.set(response, cleanupOnce);

    if (signal.aborted) {
        cleanupOnce();
    } else {
        signal.addEventListener('abort', cleanupOnce, { once: true });
    }

    const methods = ['text', 'json', 'blob', 'arrayBuffer', 'bytes'] as const;
    for (const method of methods) {
        const original = (response as unknown as Record<string, unknown>)[method];
        if (typeof original !== 'function') {
            continue;
        }
        const wrapped = function (this: Response) {
            if (signal.aborted) {
                cleanupOnce();
                return Promise.reject(
                    signal.reason instanceof Error
                        ? signal.reason
                        : new DOMException(String(signal.reason || 'Aborted'), 'AbortError')
                );
            }
            const inner = (original as (this: Response) => Promise<unknown>).call(this);
            return raceWithAbort(inner, signal).finally(cleanupOnce);
        };
        try {
            Object.defineProperty(response, method, {
                value: wrapped,
                configurable: true,
                writable: true,
            });
        } catch {
            // 部分测试替身对象若被冻结则保持原方法
        }
    }

    const body = response.body;
    if (body && typeof body.getReader === 'function') {
        const originalGetReader = body.getReader.bind(body) as (options?: unknown) => unknown;
        const wrappedGetReader = function (this: ReadableStream<Uint8Array>, options?: unknown) {
            const reader = originalGetReader(
                options
            ) as ReadableStreamDefaultReader<Uint8Array> | null;
            if (!reader || typeof reader.read !== 'function') {
                return reader;
            }
            const originalRead = reader.read.bind(reader);
            const originalCancel =
                typeof reader.cancel === 'function' ? reader.cancel.bind(reader) : undefined;
            const originalReleaseLock =
                typeof reader.releaseLock === 'function'
                    ? reader.releaseLock.bind(reader)
                    : undefined;

            try {
                Object.defineProperty(reader, 'read', {
                    value: () =>
                        raceWithAbort(originalRead(), signal).then(
                            (chunk) => {
                                if (chunk?.done) {
                                    cleanupOnce();
                                }
                                return chunk;
                            },
                            (err) => {
                                cleanupOnce();
                                throw err;
                            }
                        ),
                    configurable: true,
                    writable: true,
                });
                if (originalCancel) {
                    Object.defineProperty(reader, 'cancel', {
                        value: (reason?: unknown) =>
                            Promise.resolve(originalCancel(reason)).finally(cleanupOnce),
                        configurable: true,
                        writable: true,
                    });
                }
                if (originalReleaseLock) {
                    Object.defineProperty(reader, 'releaseLock', {
                        value: () => {
                            try {
                                originalReleaseLock();
                            } finally {
                                cleanupOnce();
                            }
                        },
                        configurable: true,
                        writable: true,
                    });
                }
            } catch {
                // 只读 reader 替身保持原方法
            }
            return reader;
        };
        try {
            Object.defineProperty(body, 'getReader', {
                value: wrappedGetReader,
                configurable: true,
                writable: true,
            });
        } catch {
            // 只读 body 保持原方法
        }
    }

    return response;
}

/** 组合中止信号句柄 */
export interface ComposedAbortSignalHandle {
    readonly signal: AbortSignal;
    readonly cleanup: () => void;
}

/** 超时与外部信号组合控制句柄 */
export interface TimeoutAbortSignalHandle extends ComposedAbortSignalHandle {
    readonly wasTimeout: () => boolean;
}

/** 组合多个 AbortSignal，优先使用原生 `AbortSignal.any`，不支持或遇非原生替身时回退监听器桥接 */
export function composeAbortSignals(
    signals: ReadonlyArray<AbortSignal | null | undefined>
): ComposedAbortSignalHandle {
    const validSignals = signals.filter((s): s is AbortSignal => Boolean(s));
    if (validSignals.length === 1) {
        return { signal: validSignals[0], cleanup: () => undefined };
    }

    const abortAny = (AbortSignal as unknown as {
        any?: (list: readonly AbortSignal[]) => AbortSignal;
    }).any;
    if (validSignals.length > 0 && typeof abortAny === 'function') {
        try {
            return { signal: abortAny(validSignals), cleanup: () => undefined };
        } catch {
            // 跨 realm 或测试替身信号无法传入 WebIDL AbortSignal.any 时回退监听器桥接
        }
    }

    const controller = new AbortController();
    const listeners = new Map<AbortSignal, () => void>();
    for (const sig of validSignals) {
        if (sig.aborted) {
            controller.abort(sig.reason);
            break;
        }
        const onAbort = () => controller.abort(sig.reason);
        listeners.set(sig, onAbort);
        sig.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
        for (const [sig, onAbort] of listeners.entries()) {
            sig.removeEventListener('abort', onAbort);
        }
        listeners.clear();
    };

    return { signal: controller.signal, cleanup };
}

/** 构造绑定超时计时器与外部中止信号的组合 AbortSignal 句柄 */
export function createTimeoutAbortSignal(
    timeoutMs: number,
    externalSignal?: AbortSignal | null
): TimeoutAbortSignalHandle {
    const timeoutController = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !externalSignal?.aborted) {
        timer = setTimeout(() => {
            timer = null;
            timedOut = true;
            timeoutController.abort(
                new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError')
            );
        }, timeoutMs);
    }

    const { signal, cleanup: cleanupComposed } = composeAbortSignals([
        externalSignal,
        timeoutController.signal,
    ]);

    return {
        signal,
        wasTimeout: () => timedOut,
        cleanup: () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
            cleanupComposed();
        },
    };
}

/** 带有超时与中断信号支持的异步休眠函数 */
export function sleepWithSignal(ms: number, signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            return reject(new DOMException('Aborted', 'AbortError'));
        }

        const timer = setTimeout(() => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, ms);

        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

function isHostOriginEndpoint(urlStr: string): boolean {
    if (urlStr.startsWith('/') && !urlStr.startsWith('//')) {
        return true;
    }
    if (typeof window !== 'undefined' && window.location?.origin) {
        try {
            const parsed = new URL(urlStr, window.location.origin);
            return parsed.origin === window.location.origin;
        } catch {
            return false;
        }
    }
    return false;
}

function isLoopbackHost(urlStr: string): boolean {
    try {
        const parsed = new URL(urlStr);
        const host = parsed.hostname.toLowerCase();
        return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '0.0.0.0';
    } catch {
        return false;
    }
}

function isPrivateOrLoopbackHost(urlStr: string): boolean {
    if (isLoopbackHost(urlStr)) {
        return true;
    }
    try {
        const host = new URL(urlStr).hostname.toLowerCase();
        if (
            host.startsWith('10.') ||
            host.startsWith('192.168.') ||
            host.startsWith('169.254.') ||
            host.endsWith('.local')
        ) {
            return true;
        }
        const match172 = host.match(/^172\.(\d{1,3})\./);
        if (match172) {
            const secondOctet = Number(match172[1]);
            if (secondOctet >= 16 && secondOctet <= 31) {
                return true;
            }
        }
        if (host.startsWith('[fc') || host.startsWith('[fd') || host.startsWith('[fe80:')) {
            return true;
        }
    } catch {
        return false;
    }
    return false;
}

/**
 * 将外部绝对 URL 编码为 SillyTavern Express 4 `/proxy/:url(*)` 安全接受的路径格式。
 *
 * @remarks
 * 官方 SillyTavern 路由 `app.use('/proxy/:url(*)', corsProxyMiddleware)` 直接读取 `req.params.url`，
 * 对捕获结果执行一次 `decodeURIComponent()`；对 `%`、`?`、`#` 做单次转义可保留完整查询参数。
 */
export function buildRelayProxyUrl(endpoint: string): string {
    if (endpoint.startsWith('/proxy/')) {
        return endpoint;
    }
    const encoded = endpoint
        .replace(/%/g, '%25')
        .replace(/\?/g, '%3F')
        .replace(/#/g, '%23');
    return `/proxy/${encoded}`;
}

/** 将 `/proxy/` 后的编码目标地址还原为人类可读的原始 URL */
export function decodeRelayDisplayUrl(rawTarget: string): string {
    return rawTarget.replace(/%(25|3F|23)/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16))
    );
}

interface HtmlFallbackInspection {
    readonly isTauriHtml: boolean;
    readonly title?: string;
    readonly snippet: string;
}

async function readBoundedPrefixFromResponse(
    response: Response,
    maxChars: number,
    signal?: AbortSignal
): Promise<string> {
    if (typeof response.clone !== 'function') {
        return '';
    }
    const cloned = response.clone();
    if (cloned.body && typeof cloned.body.getReader === 'function') {
        const reader = cloned.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let collected = '';
        try {
            while (collected.length < maxChars) {
                const { value, done } = await raceWithAbort(reader.read(), signal);
                if (done || !value) break;
                collected += decoder.decode(value, { stream: true });
            }
            collected += decoder.decode();
        } finally {
            try {
                await reader.cancel();
            } catch {
                // 忽略流取消阶段残留异常
            }
        }
        return collected.slice(0, maxChars);
    }
    if (typeof cloned.text === 'function') {
        const full = await raceWithAbort(cloned.text(), signal);
        return full.slice(0, maxChars);
    }
    return '';
}

async function inspectHtmlFallbackResponse(
    response: Response,
    signal?: AbortSignal
): Promise<HtmlFallbackInspection | null> {
    const rawHeader =
        typeof response.headers?.get === 'function' ? response.headers.get('content-type') : '';
    const contentType = (rawHeader || '').trim().toLowerCase().split(';')[0];

    const safeBinaryOrStructuredPrefixes = [
        'application/json',
        'application/zip',
        'application/x-zip',
        'application/octet-stream',
        'image/',
        'audio/',
        'video/',
    ];
    if (contentType && safeBinaryOrStructuredPrefixes.some((p) => contentType.startsWith(p))) {
        return null;
    }

    const isDeclaredHtml = contentType === 'text/html' || contentType === 'application/xhtml+xml';
    if (!isDeclaredHtml && contentType && contentType !== 'text/plain') {
        return null;
    }

    const snippet = await readBoundedPrefixFromResponse(
        response,
        isDeclaredHtml ? 2048 : 512,
        signal
    );
    if (!isDeclaredHtml && !looksLikeHtmlDocument(snippet)) {
        return null;
    }

    const title = extractHtmlTitle(snippet);
    const isTauriHtml =
        /tauritavern/i.test(snippet) || (typeof title === 'string' && /tauritavern/i.test(title));
    return {
        isTauriHtml,
        title,
        snippet: snippet
            .replace(/<[^>]+>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 200),
    };
}

function buildHtmlProxyFallbackMessage(
    displayUrl: string,
    inspection: HtmlFallbackInspection
): string {
    if (inspection.isTauriHtml) {
        return getTauriRelayUnsupportedMessage(displayUrl);
    }
    const titleHint = inspection.title ? `（页面标题: ${inspection.title}）` : '';
    return `酒馆代理请求未命中服务端 /proxy/ 转发接口，宿主返回了 HTML 网页内容${titleHint} [${displayUrl}]。请检查：(1) 当前宿主是否为支持 /proxy/ 的 SillyTavern Node 服务（TauriTavern 等前端外壳不支持酒馆代理，请改用「浏览器直连」）；(2) 若前端部署在 Nginx/Caddy 等反向代理后方，请检查反代配置是否将 /proxy/ 路径回退到了前端 index.html。`;
}

function buildDirectHtmlFallbackMessage(
    displayUrl: string,
    inspection: HtmlFallbackInspection
): string {
    const titleHint = inspection.title ? `（页面标题: ${inspection.title}）` : '';
    return `目标地址返回了 HTML 网页而非 API 接口响应${titleHint} [${displayUrl}]：请检查服务地址、接口路径是否正确，或确认服务未返回登录/安全验证页面`;
}

function isGenericGatewayServerErrorText(rawText: string): boolean {
    const trimmed = rawText.trim();
    return !trimmed || trimmed === 'Internal Server Error' || /^Error in CORS proxy/i.test(trimmed);
}

function isAuthFailureSignal(
    status: number,
    statusText: string,
    rawText: string,
    isRelayMode: boolean,
    isHtmlResponse = false
): boolean {
    if (status === 401) {
        return true;
    }
    if (status === 403) {
        return !isHtmlResponse;
    }
    // 官方 SillyTavern util.js forwardFetchResponse() 会刻意将上游 401 改写为 400 并保留 statusText/响应体
    if (isRelayMode && status === 400) {
        if (statusText.trim().toLowerCase() === 'unauthorized') {
            return true;
        }
        return /unauthorized|incorrect access key|invalid[\s_-]*(api[\s_-]*)?key|invalid[\s_-]*token|authentication failed|not authorized/i.test(
            rawText
        );
    }
    return false;
}

function setHeaderCaseInsensitive(
    target: Record<string, string>,
    key: string,
    value: string
): void {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(target)) {
        if (existingKey.toLowerCase() === lower && existingKey !== key) {
            delete target[existingKey];
        }
    }
    target[key] = value;
}

function deleteHeaderCaseInsensitive(target: Record<string, string>, key: string): void {
    const lower = key.toLowerCase();
    for (const existingKey of Object.keys(target)) {
        if (existingKey.toLowerCase() === lower) {
            delete target[existingKey];
        }
    }
}

/**
 * 浏览器端 HTTP 请求客户端。
 *
 * @remarks
 * 统一承载插件内所有网络请求，内置支持 direct 浏览器直连与 relay 宿主中继模式，
 * 集中管理超时控制、中止信号组合、宿主 CSRF 认证凭据注入与瞬态故障重试。
 */
export class HttpClient {
    /** 发送统一 HTTP 请求（direct 直连或 relay 宿主中继） */
    public async fetch(url: string, options: HttpRequestOptions = {}): Promise<Response> {
        const transport = options.transport ?? 'direct';
        if (transport === 'relay') {
            return this.fetchHost(url, options);
        }
        return this.fetchExternal(url, options);
    }

    /** 执行外部服务请求（直连或已包装为 `/proxy/...` 的宿主中转请求） */
    public async fetchExternal(url: string, options: HttpRequestOptions = {}): Promise<Response> {
        const isProxied = url.startsWith('/proxy/http:') || url.startsWith('/proxy/https:');
        const displayUrl = isProxied ? decodeRelayDisplayUrl(url.slice('/proxy/'.length)) : url;
        const isRelayMode = isProxied || options.transport === 'relay';
        const hostRuntime = detectHostRuntime();

        if (
            !isRelayMode &&
            typeof window !== 'undefined' &&
            window.location?.protocol === 'https:' &&
            url.startsWith('http:')
        ) {
            if (!isLoopbackHost(url)) {
                const guidance = hostRuntime.supportsRelayProxy
                    ? '请在「插件设置 -> 连接方式」切换为“酒馆代理”（需酒馆 config.yaml 开启 enableCorsProxy: true），或为后端服务配置 HTTPS。'
                    : '当前宿主环境不支持“酒馆代理”，请为后端服务配置 HTTPS 或使用本地回环地址访问。';
                throw new Error(
                    `网络请求受阻 (Mixed Content): 当前页面为 HTTPS 协议，浏览器禁止直接请求非安全 HTTP 服务 [${url}]。${guidance}`
                );
            }
        }

        const {
            timeoutMs = 30000,
            retries = 1,
            signal: userSignal,
            transport: _ignored,
            ...init
        } = options;
        const maxAttempts = Math.max(1, retries + 1);

        let lastError: unknown;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            const { signal, cleanup, wasTimeout } = createTimeoutAbortSignal(timeoutMs, userSignal);
            let handoffToResponse = false;

            try {
                const response = await fetch(url, { ...init, signal });

                if (!response.ok) {
                    let details: unknown;
                    let rawText = '';
                    try {
                        rawText = await raceWithAbort(response.text(), signal);
                        try {
                            details = JSON.parse(rawText);
                        } catch {
                            details = rawText || undefined;
                        }
                    } catch (readErr: unknown) {
                        if (wasTimeout() && !userSignal?.aborted) {
                            throw readErr instanceof DOMException && readErr.name === 'TimeoutError'
                                ? readErr
                                : new DOMException(
                                      `Request timed out after ${timeoutMs}ms`,
                                      'TimeoutError'
                                  );
                        }
                        if (userSignal?.aborted) {
                            throw readErr;
                        }
                        details = undefined;
                    }

                    if (response.status === 404 && rawText.includes('CORS proxy is disabled')) {
                        throw new HttpError(
                            404,
                            '酒馆 CORS 代理未开启 (CORS proxy is disabled)：请在 SillyTavern 根目录的 config.yaml 中将 enableCorsProxy 设为 true 后重启酒馆（或启动参数加 --corsProxy），或在「插件设置」中切换为“浏览器直连 (Direct)”模式',
                            displayUrl,
                            details,
                            { isTransportDiagnostic: true, headers: response.headers }
                        );
                    }

                    if (
                        isProxied &&
                        response.status === 400 &&
                        rawText.includes('Circular requests are not allowed')
                    ) {
                        throw new HttpError(
                            400,
                            `酒馆代理拒绝回环自请求 (Circular requests are not allowed) [${displayUrl}]：目标地址与当前 SillyTavern 同源，请直接访问同源路径或使用“浏览器直连”模式`,
                            displayUrl,
                            details,
                            { isTransportDiagnostic: true, headers: response.headers }
                        );
                    }

                    const headerContentType =
                        typeof response.headers?.get === 'function'
                            ? response.headers.get('content-type') || undefined
                            : undefined;
                    const wafOrHtmlCheck =
                        response.status === 403 || response.status === 503
                            ? looksLikeCloudflareOrHtmlChallenge(
                                  rawText,
                                  headerContentType,
                                  response.headers
                              )
                            : undefined;

                    if (wafOrHtmlCheck?.isWafChallenge) {
                        const titlePart = wafOrHtmlCheck.title ? `（${wafOrHtmlCheck.title}）` : '';
                        throw new HttpError(
                            response.status,
                            `目标站点触发了 Cloudflare / WAF 安全拦截 (HTTP ${response.status})${titlePart} [${displayUrl}]：这通常并非 API Key 错误，请检查节点网络、先在浏览器通过站点验证，或改用无前端质询的中转接口`,
                            displayUrl,
                            details,
                            { isTransportDiagnostic: true, headers: response.headers }
                        );
                    }

                    const contentType =
                        typeof response.headers?.get === 'function'
                            ? response.headers.get('content-type') || ''
                            : '';
                    const isJsonError = /\bjson\b/i.test(contentType) || rawText.trimStart().startsWith('{');
                    const looksLikeHostCsrf =
                        !isJsonError &&
                        (/csrf/i.test(rawText) || /^forbidden$/i.test((rawText || response.statusText).trim()));
                    if (
                        isRelayMode &&
                        response.status === 403 &&
                        !wafOrHtmlCheck?.isHtml &&
                        looksLikeHostCsrf
                    ) {
                        throw new HttpError(
                            403,
                            `酒馆宿主 CSRF 校验失败或会话已过期 (HTTP 403)：请刷新 SillyTavern 页面获取最新认证令牌后重试 [${displayUrl}]`,
                            displayUrl,
                            details,
                            { isTransportDiagnostic: true, headers: response.headers }
                        );
                    }

                    const isConnectionRefused =
                        rawText.includes('ECONNREFUSED') ||
                        rawText.includes('ENOTFOUND') ||
                        rawText.includes('Failed to connect');
                    if (isConnectionRefused) {
                        const prefix = isProxied
                            ? '酒馆代理转发失败，后端服务未启动或连接被拒绝 (ECONNREFUSED)'
                            : '后端服务未启动或连接被拒绝 (ECONNREFUSED)';
                        throw new HttpError(
                            response.status,
                            `${prefix}: 请检查生图服务是否在目标端口正常运行 [${displayUrl}]`,
                            displayUrl,
                            details,
                            { isTransportDiagnostic: true, headers: response.headers }
                        );
                    }

                    if (
                        isProxied &&
                        response.status === 500 &&
                        isGenericGatewayServerErrorText(rawText)
                    ) {
                        const hint = isPrivateOrLoopbackHost(displayUrl)
                            ? `酒馆代理转发本地/内网地址失败 (HTTP 500) [${displayUrl}]：可能原因包括 (1) 目标生图服务未启动或端口不可达；(2) SillyTavern 开启了 SSRF 防护 (privateAddressWhitelist.enabled: true) 拦截了本机或内网访问，请在 config.yaml 的 privateAddressWhitelist.allowedRanges 中放行该地址，或同机改用“浏览器直连”；(3) 请查看 SillyTavern 终端日志确认具体报错。`
                            : `酒馆代理转发请求失败 (HTTP 500) [${displayUrl}]：SillyTavern 后台请求上游服务时发生连接异常（超时、DNS 解析失败、TLS 证书错误或后台 requestProxy 配置异常），请查看 SillyTavern 终端输出确认详细错误。`;
                        throw new HttpError(500, hint, displayUrl, details, {
                            isTransportDiagnostic: true,
                            headers: response.headers,
                        });
                    }

                    const isAuthError = isAuthFailureSignal(
                        response.status,
                        response.statusText,
                        rawText,
                        isRelayMode,
                        wafOrHtmlCheck?.isHtml ?? false
                    );
                    const error = new HttpError(
                        response.status,
                        response.statusText,
                        displayUrl,
                        details,
                        {
                            ...(isAuthError ? { isAuthError: true } : {}),
                            headers: response.headers,
                        }
                    );

                    if (attempt < maxAttempts - 1 && TRANSIENT_STATUSES.has(response.status)) {
                        lastError = error;
                        const backoffMs = Math.min(
                            1000 * Math.pow(2, attempt) + Math.random() * 200,
                            5000
                        );
                        await sleepWithSignal(backoffMs, userSignal);
                        continue;
                    }

                    throw error;
                }

                const htmlFallback = await inspectHtmlFallbackResponse(response, signal);
                if (htmlFallback) {
                    const fallbackMessage = isProxied
                        ? buildHtmlProxyFallbackMessage(displayUrl, htmlFallback)
                        : buildDirectHtmlFallbackMessage(displayUrl, htmlFallback);
                    throw new HttpError(
                        502,
                        fallbackMessage,
                        displayUrl,
                        htmlFallback.snippet || undefined,
                        { isTransportDiagnostic: true, headers: response.headers }
                    );
                }

                handoffToResponse = true;
                return attachResponseAbortCleanup(response, signal, cleanup);
            } catch (err: unknown) {
                lastError = err;
                if (wasTimeout() && !userSignal?.aborted) {
                    throw err instanceof DOMException && err.name === 'TimeoutError'
                        ? err
                        : new DOMException(`Request timed out after ${timeoutMs}ms`, 'TimeoutError');
                }
                if (userSignal?.aborted) {
                    throw err;
                }

                if (err instanceof HttpError) {
                    throw err;
                }

                if (err instanceof TypeError && err.message?.includes('fetch')) {
                    const directRelayHint = hostRuntime.supportsRelayProxy
                        ? '如需规避跨域可在「插件设置」中切换为“酒馆代理”（需酒馆开启 enableCorsProxy: true）。'
                        : '当前宿主为 TauriTavern，不支持“酒馆代理”，请为生图后端配置跨域头 (CORS) 或改用支持跨域的中转服务地址。';
                    const enhancedError = new Error(
                        isRelayMode
                            ? `网络连接失败 (Failed to fetch): 无法连接宿主代理接口 [${url}]（目标地址: ${displayUrl}）。请确认 SillyTavern 服务端正在运行且网络连接正常。`
                            : `网络连接失败 (Failed to fetch): 无法访问服务地址 [${url}]。请确认后端服务是否已正常启动、地址与端口是否正确，或检查是否存在跨域 (CORS) 限制。${directRelayHint}`
                    );
                    lastError = enhancedError;
                    if (attempt >= maxAttempts - 1) {
                        throw enhancedError;
                    }
                }

                if (attempt < maxAttempts - 1) {
                    const backoffMs = Math.min(
                        1000 * Math.pow(2, attempt) + Math.random() * 200,
                        5000
                    );
                    await sleepWithSignal(backoffMs, userSignal);
                    continue;
                }

                throw lastError;
            } finally {
                if (!handoffToResponse) {
                    cleanup();
                }
            }
        }

        throw lastError;
    }

    /** 执行经由 SillyTavern 宿主代理或宿主本地同源的接口请求 */
    public async fetchHost(endpoint: string, options: HttpRequestOptions = {}): Promise<Response> {
        const alreadyProxied =
            endpoint.startsWith('/proxy/http:') || endpoint.startsWith('/proxy/https:');
        const isHostOrigin = alreadyProxied || isHostOriginEndpoint(endpoint);
        let targetUrl = endpoint;
        const mergedHeaders: Record<string, string> = {};

        if (isHostOrigin) {
            for (const [k, v] of Object.entries(getHostRequestHeaders())) {
                setHeaderCaseInsensitive(mergedHeaders, k, v);
            }
        } else if (endpoint.startsWith('http:') || endpoint.startsWith('https:')) {
            const hostRuntime = detectHostRuntime();
            if (!hostRuntime.supportsRelayProxy) {
                throw new HttpError(
                    501,
                    getTauriRelayUnsupportedMessage(endpoint),
                    endpoint,
                    undefined,
                    { isTransportDiagnostic: true }
                );
            }
            targetUrl = buildRelayProxyUrl(endpoint);
            for (const [k, v] of Object.entries(getHostRequestHeaders())) {
                setHeaderCaseInsensitive(mergedHeaders, k, v);
            }
        }

        const methodUpper = (options.method || 'GET').toUpperCase();
        if (
            (options.body === undefined || options.body === null) &&
            (methodUpper === 'GET' || methodUpper === 'HEAD')
        ) {
            deleteHeaderCaseInsensitive(mergedHeaders, 'Content-Type');
        }

        if (options.headers) {
            if (typeof Headers !== 'undefined' && options.headers instanceof Headers) {
                options.headers.forEach((value, key) => {
                    setHeaderCaseInsensitive(mergedHeaders, key, value);
                });
            } else if (Array.isArray(options.headers)) {
                for (const [key, value] of options.headers) {
                    setHeaderCaseInsensitive(mergedHeaders, key, value);
                }
            } else {
                for (const [key, value] of Object.entries(
                    options.headers as Record<string, string>
                )) {
                    setHeaderCaseInsensitive(mergedHeaders, key, value);
                }
            }
        }

        if (typeof FormData !== 'undefined' && options.body instanceof FormData) {
            deleteHeaderCaseInsensitive(mergedHeaders, 'Content-Type');
        }

        return this.fetchExternal(targetUrl, {
            ...options,
            transport: 'relay',
            headers: mergedHeaders,
        });
    }

    /** 测试指定服务接口的连通性与往返延迟 */
    public async ping(url: string, options: PingOptions = {}): Promise<PingResult> {
        const start = Date.now();
        const {
            timeoutMs = 5000,
            method = 'GET',
            body,
            headers,
            transport,
            signal,
        } = options;

        try {
            const response = await this.fetch(url, {
                method,
                body,
                headers,
                timeoutMs,
                retries: 0,
                signal,
                transport,
            });
            const rawCt =
                typeof response.headers?.get === 'function'
                    ? (response.headers.get('content-type') || '')
                          .trim()
                          .toLowerCase()
                          .split(';')[0]
                    : '';

            if (response.ok) {
                const isDeclaredHtml =
                    rawCt === 'text/html' || rawCt === 'application/xhtml+xml';
                const isDeclaredSvg = rawCt === 'image/svg+xml';
                const shouldInspectPrefix =
                    isDeclaredHtml ||
                    isDeclaredSvg ||
                    !rawCt ||
                    rawCt === 'text/plain' ||
                    rawCt.includes('xml');

                if (isDeclaredHtml) {
                    releaseResponseAbortCleanup(response);
                    return {
                        ok: false,
                        status: response.status,
                        latencyMs: Date.now() - start,
                        probedMethod: method,
                        contentType: rawCt,
                        isTransportDiagnostic: true,
                        error: `目标地址返回了 HTML 网页而非 API 接口响应 [${url}]：请检查服务地址、接口路径是否正确，或确认服务已正常开启 API`,
                    };
                }

                if (shouldInspectPrefix) {
                    const prefix = await readBoundedPrefixFromResponse(response, 512, signal);
                    const trimmedPrefix = prefix.trimStart();
                    if (looksLikeHtmlDocument(trimmedPrefix)) {
                        releaseResponseAbortCleanup(response);
                        return {
                            ok: false,
                            status: response.status,
                            latencyMs: Date.now() - start,
                            probedMethod: method,
                            contentType: rawCt || undefined,
                            isTransportDiagnostic: true,
                            error: `目标地址返回了 HTML 网页而非 API 接口响应 [${url}]：请检查服务地址、接口路径是否正确，或确认服务已正常开启 API`,
                        };
                    }
                    if (
                        isDeclaredSvg ||
                        /^\s*(?:<svg[\s>]|<\?xml\b)/i.test(trimmedPrefix)
                    ) {
                        releaseResponseAbortCleanup(response);
                        return {
                            ok: false,
                            status: response.status,
                            latencyMs: Date.now() - start,
                            probedMethod: method,
                            contentType: rawCt || undefined,
                            error: `目标地址返回了 SVG/XML 标记内容而非有效 API 响应 [${url}]`,
                        };
                    }
                }
            }
            releaseResponseAbortCleanup(response);

            return {
                ok: response.ok,
                status: response.status,
                latencyMs: Date.now() - start,
                probedMethod: method,
                contentType: rawCt || undefined,
                error: response.ok ? undefined : `HTTP ${response.status} ${response.statusText}`,
            };
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                const brief = extractBriefErrorDetail(err.details, 200);
                const message = err.isTransportDiagnostic
                    ? err.statusText
                    : `HTTP ${err.status}${err.statusText ? ` ${err.statusText}` : ''}${brief && brief !== err.statusText ? ` (${brief})` : ''}`;
                const ctHeader =
                    typeof err.headers?.get === 'function'
                        ? (err.headers.get('content-type') || '')
                              .trim()
                              .toLowerCase()
                              .split(';')[0]
                        : undefined;
                return {
                    ok: false,
                    status: err.status,
                    latencyMs: Date.now() - start,
                    probedMethod: method,
                    contentType: ctHeader || undefined,
                    error: message,
                    isTransportDiagnostic: err.isTransportDiagnostic,
                    isAuthError: err.isAuthError,
                };
            }
            return {
                ok: false,
                status: undefined,
                latencyMs: Date.now() - start,
                probedMethod: method,
                error: err instanceof Error ? err.message : String(err),
            };
        }
    }
}

/** 路径方法不定时的 GET -> POST 自适应检查配置 */
export interface PostFallbackProbeOptions {
    readonly transport?: TransportMode;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
    readonly headers?: Record<string, string>;
    readonly postHeaders?: Record<string, string>;
    readonly postBody?: BodyInit;
    readonly fallbackStatuses?: ReadonlySet<number>;
    readonly shouldFallback?: (getResult: PingResult) => boolean;
}

const DEFAULT_POST_FALLBACK_STATUSES = new Set([404]);

/** 先执行 GET 检查；未遇传输故障且命中回退条件（默认 404）时在剩余超时预算内补发一次 POST 复核。 */
export async function probeTargetWithPostFallback(
    client: Pick<HttpClient, 'ping'>,
    url: string,
    options: PostFallbackProbeOptions = {}
): Promise<PingResult> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const startedAt = Date.now();
    const getResult = await client.ping(url, {
        method: 'GET',
        headers: options.headers,
        transport: options.transport,
        timeoutMs,
        signal: options.signal,
    });
    if (options.signal?.aborted || getResult.ok || getResult.isTransportDiagnostic) {
        return getResult;
    }
    const fallbackStatuses = options.fallbackStatuses ?? DEFAULT_POST_FALLBACK_STATUSES;
    const shouldRetryPost = options.shouldFallback
        ? options.shouldFallback(getResult)
        : typeof getResult.status === 'number' && fallbackStatuses.has(getResult.status);
    if (!shouldRetryPost) {
        return getResult;
    }

    const elapsed = Date.now() - startedAt;
    const remainingTimeoutMs = Math.max(1000, timeoutMs - elapsed);
    const postResult = await client.ping(url, {
        method: 'POST',
        headers: options.postHeaders ?? options.headers,
        body: options.postBody ?? '{}',
        transport: options.transport,
        timeoutMs: remainingTimeoutMs,
        signal: options.signal,
    });
    return {
        ...postResult,
        latencyMs: Date.now() - startedAt,
    };
}

/** 确定性压缩流解包结果 */
export type BinaryUnwrapResult =
    | { readonly kind: 'ok'; readonly bytes: Uint8Array; readonly decompressed: boolean }
    | { readonly kind: 'zstd' };

function hasBytesPrefix(bytes: Uint8Array, prefix: readonly number[]): boolean {
    if (bytes.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i++) {
        if (bytes[i] !== prefix[i]) return false;
    }
    return true;
}

/** 识别确定性压缩流（拦截 proxy 漏解压的 zstd 流；若运行环境支持则尝试标准 gzip 解压） */
export async function unwrapBinaryResponseEncoding(
    bytes: Uint8Array
): Promise<BinaryUnwrapResult> {
    // Zstandard frame magic: 28 B5 2F FD
    if (hasBytesPrefix(bytes, [0x28, 0xb5, 0x2f, 0xfd])) {
        return { kind: 'zstd' };
    }
    // gzip magic: 1F 8B
    if (hasBytesPrefix(bytes, [0x1f, 0x8b]) && typeof DecompressionStream !== 'undefined') {
        try {
            const copy = new Uint8Array(bytes.byteLength);
            copy.set(bytes);
            const stream = new Blob([copy.buffer])
                .stream()
                .pipeThrough(new DecompressionStream('gzip'));
            const buffer = await new Response(stream).arrayBuffer();
            return {
                kind: 'ok',
                bytes: new Uint8Array(buffer),
                decompressed: true,
            };
        } catch {
            // 解压失败时保留原字节交由上层诊断
        }
    }
    return { kind: 'ok', bytes, decompressed: false };
}

/** 将非预期响应字节格式化为安全可读摘要，避免半截 XML/HTML 标签与控制字符乱码 */
export function formatUnexpectedBodyPreview(
    bytes: Uint8Array,
    contentType?: string
): string {
    if (bytes.length === 0) {
        return '空响应体 (0 字节)';
    }
    const sample = bytes.subarray(0, Math.min(bytes.length, 2048));
    let decoded = '';
    try {
        decoded = new TextDecoder('utf-8', { fatal: false }).decode(sample);
    } catch {
        decoded = '';
    }
    const controlCount = [...decoded].filter((ch) => {
        const code = ch.charCodeAt(0);
        return code === 0xfffd || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d);
    }).length;
    const looksBinary = !decoded || controlCount / Math.max(1, decoded.length) > 0.12;
    const normalizedCt = (contentType || '').trim().toLowerCase().split(';')[0];

    if (looksBinary) {
        const hexPrefix = Array.from(bytes.subarray(0, 8), (b) =>
            b.toString(16).toUpperCase().padStart(2, '0')
        ).join(' ');
        const ctPart = normalizedCt ? `, Content-Type: ${normalizedCt}` : '';
        return `非预期二进制响应 (${bytes.length} 字节${ctPart}, 前缀: ${hexPrefix})`;
    }

    const trimmed = decoded.trimStart();
    const isSvg = normalizedCt === 'image/svg+xml' || /^<svg[\s>]/i.test(trimmed);
    const isHtml =
        normalizedCt === 'text/html' ||
        normalizedCt === 'application/xhtml+xml' ||
        looksLikeHtmlDocument(trimmed);
    if (isSvg || isHtml) {
        const title = extractHtmlTitle(decoded);
        const kindLabel = isSvg ? 'SVG 矢量文档' : 'HTML 网页';
        const titlePart = title ? `（标题: ${title}）` : '';
        const ctPart = normalizedCt ? ` [${normalizedCt}]` : '';
        return `返回了 ${kindLabel}${titlePart}${ctPart}`;
    }

    const singleLine = trimmed.replace(/\s+/g, ' ').trim();
    return singleLine.length > 180 ? `${singleLine.slice(0, 180)}...` : singleLine;
}

/** 计算多阶段请求链路的剩余超时预算；若总预算已耗尽则明确报错中断 */
export function computeRemainingTimeoutMs(
    startTime: number,
    maxTimeoutMs: number,
    serviceLabel: string,
    actionLabel = '生图响应超时'
): number {
    const elapsedMs = Math.max(0, Date.now() - startTime);
    const remainingMs = maxTimeoutMs - elapsedMs;
    if (remainingMs <= 0) {
        const timeoutSec = Math.max(1, Math.round(maxTimeoutMs / 1000));
        const cleanLabel = serviceLabel.trim();
        const prefix = /[A-Za-z0-9]$/.test(cleanLabel) ? `${cleanLabel} ` : cleanLabel;
        throw new Error(`${prefix}${actionLabel} (${timeoutSec}s)`);
    }
    return remainingMs;
}

/** 安全读取并解析 JSON 响应，避免消费体后流不可二次读取导致吞掉非 JSON 错包摘要 */
export async function parseJsonResponseSafely<T = unknown>(
    response: Response,
    serviceLabel: string
): Promise<T> {
    const contentType =
        typeof response.headers?.get === 'function'
            ? response.headers.get('content-type') || undefined
            : undefined;

    if (typeof response.text === 'function') {
        const rawText = await response.text();
        const cleaned = rawText.replace(/^\uFEFF/, '').trim();
        if (!cleaned) {
            throw new Error(`${serviceLabel} 返回了空响应体 (0 字节)`);
        }
        try {
            return JSON.parse(cleaned) as T;
        } catch {
            const rawBytes = new TextEncoder().encode(rawText);
            const preview = formatUnexpectedBodyPreview(rawBytes, contentType);
            throw new Error(
                `${serviceLabel} 响应格式异常（非有效 JSON）${preview ? `: ${preview}` : ''}`
            );
        }
    }

    try {
        return (await response.json()) as T;
    } catch (err: unknown) {
        throw new Error(
            `${serviceLabel} 响应 JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`
        );
    }
}

/** 全局默认单例 HTTP 客户端 */
export const httpClient = new HttpClient();
