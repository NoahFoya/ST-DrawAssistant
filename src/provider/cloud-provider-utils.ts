/**
 * 云端图像服务 Provider 共用工具函数。
 */

import type { DrawingPresetData, ProviderHealthResult, TransportMode } from '@types';
import {
    computeRemainingTimeoutMs,
    extractBriefErrorDetail,
    HttpError,
    resolveHttpErrorMessage,
    type HttpClient,
    type HttpRequestOptions,
    type PingResult,
} from '../util/http-client';
import { logger } from '../util/logger';
import { FORBIDDEN_MERGE_KEYS, isPlainObject } from '../util/object-safety';
import {
    classifyHttpProbeResult,
    DEFAULT_REACHABLE_ERROR_STATUSES,
    type InFlightAssetSlot,
} from './base-provider';

/**
 * 计算 API Key 的 FNV-1a 短指纹，用于在内存缓存键中区分不同凭据而不保存明文。
 */
export function hashKeyFingerprint(apiKey?: string): string {
    if (!apiKey) return 'anon';
    let hash = 2166136261;
    for (let i = 0; i < apiKey.length; i++) {
        hash ^= apiKey.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${apiKey.length}:${(hash >>> 0).toString(16)}`;
}

/**
 * 统一将云端生图请求抛出的 `HttpError` 映射为诊断引导、限速提示或服务报错。
 */
export function toCloudGenerationError(
    err: HttpError,
    rateLimitPrefix: string,
    failurePrefix: string
): Error {
    const detail = resolveHttpErrorMessage(err);
    if (err.isTransportDiagnostic) {
        return new Error(detail);
    }
    if (err.status === 429) {
        return new Error(`${rateLimitPrefix}: ${detail}`);
    }
    return new Error(`${failurePrefix}: ${detail}`);
}

/** 提取并抛出隐藏在 HTTP 200 JSON 响应体中的网关错误（仅在明确含错或缺少有效结果时触发） */
export function resolveCloudPayloadErrorMessage(
    payload: unknown,
    onlyInspectErrorField = false
): string | undefined {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return undefined;
    }
    const record = payload as Record<string, unknown>;
    if (record.error !== undefined && record.error !== null && record.error !== false) {
        return extractBriefErrorDetail({ error: record.error });
    }
    if (onlyInspectErrorField) {
        return undefined;
    }
    if (!record.detail && !record.msg && !record.errors && !record.error_msg && !record.message) {
        return undefined;
    }
    return extractBriefErrorDetail(record);
}

/**
 * 安全解析自定义 JSON 请求体扩展字符串，仅接受非数组对象。
 */
export function parseCustomBodyObject(
    rawJson: unknown,
    logPrefix: string
): Record<string, unknown> | undefined {
    if (typeof rawJson !== 'string' || !rawJson.trim()) {
        return undefined;
    }
    try {
        const parsed: unknown = JSON.parse(rawJson.trim());
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
        }
        logger.warn(`${logPrefix} 自定义请求体 JSON 必须为键值对象，已跳过附加参数`);
    } catch (err) {
        logger.warn(`${logPrefix} 自定义请求体 JSON 解析失败，跳过附加参数:`, err);
    }
    return undefined;
}

/**
 * 解析云端生图服务最终使用的模型 ID。
 * 若请求显式传入 `parameters.baseModel` 或将 `parameters.customModel` 置为空串（如原参数重绘），
 * 不再回退读取 `preset.customModel`，防止当前预设修改劫持原图模型。
 */
export function resolveCloudModelId(
    parameters?: Record<string, unknown>,
    preset?: DrawingPresetData,
    fallback = ''
): string {
    const readTrimmed = (val: unknown): string =>
        typeof val === 'string' ? val.trim() : '';

    const hasExplicitCustomModel = Boolean(
        parameters && 'customModel' in parameters && typeof parameters.customModel === 'string'
    );
    const explicitBase = readTrimmed(parameters?.baseModel);

    return (
        readTrimmed(parameters?.model) ||
        readTrimmed(parameters?.customModel) ||
        explicitBase ||
        (hasExplicitCustomModel ? '' : readTrimmed(preset?.customModel)) ||
        readTrimmed(preset?.baseModel) ||
        fallback
    );
}

/** 规整带版本路由前缀的云端 API 根地址 */
export function normalizeVersionedApiBaseUrl(
    serverUrl: string,
    trailingRoutePattern: RegExp,
    defaultVersion = 'v1'
): string {
    const trimmed = serverUrl.trim().replace(/\/+$/, '');
    const base = trimmed.replace(trailingRoutePattern, '').replace(/\/+$/, '');
    if (/\/v[0-9]+(?:[a-z]*)?$/i.test(base)) {
        return base;
    }
    return `${base}/${defaultVersion}`;
}

/** 构造 Bearer 鉴权请求头（GET 等无请求体场景可关闭 Content-Type） */
export function buildBearerJsonHeaders(
    apiKey?: string,
    includeContentType = true
): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeContentType) {
        headers['Content-Type'] = 'application/json';
    }
    const trimmed = apiKey?.trim();
    if (trimmed) {
        headers['Authorization'] = `Bearer ${trimmed}`;
    }
    return headers;
}

/** 构造 Gemini 原生接口请求头（GET 等无请求体场景可关闭 Content-Type） */
export function buildGeminiHeaders(
    apiKey?: string,
    includeContentType = true
): Record<string, string> {
    const headers: Record<string, string> = {};
    if (includeContentType) {
        headers['Content-Type'] = 'application/json';
    }
    const trimmed = apiKey?.trim();
    if (trimmed) {
        headers['x-goog-api-key'] = trimmed;
    }
    return headers;
}

/** 将自定义请求体参数安全合入目标请求对象，跳过原型链危险键与受保护协议字段 */
export function mergeSafeCustomBodyJson(
    target: Record<string, unknown>,
    customObj: Record<string, unknown> | undefined,
    protectedKeys: ReadonlySet<string> = new Set()
): Record<string, unknown> {
    if (!customObj || !isPlainObject(customObj)) {
        return target;
    }
    for (const key of Object.keys(customObj)) {
        if (FORBIDDEN_MERGE_KEYS.has(key) || protectedKeys.has(key)) {
            continue;
        }
        target[key] = customObj[key];
    }
    return target;
}

/** 根据 Data URI 前缀或 outputFormat 推断图像 Blob MIME 类型，缺省回退为 image/png */
export function resolveImageMimeFromOutputFormat(
    rawB64: string,
    outputFormat?: string
): string {
    const dataUriMatch = /^data:(image\/[a-zA-Z0-9.+-]+);base64,/i.exec(rawB64.trim());
    if (dataUriMatch?.[1]) {
        return dataUriMatch[1].toLowerCase();
    }
    switch (outputFormat?.trim().toLowerCase()) {
        case 'jpeg':
        case 'jpg':
            return 'image/jpeg';
        case 'webp':
            return 'image/webp';
        case 'png':
        default:
            return 'image/png';
    }
}

/** 在同一 cacheKey 下共享单飞异步请求并隔离各调用方中止信号 */
export async function shareInFlightSlot<T>(
    getSlot: () => InFlightAssetSlot<T> | undefined,
    setSlot: (slot: InFlightAssetSlot<T> | undefined) => void,
    cacheKey: string,
    forceRefresh: boolean,
    fetcher: (internalSignal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal
): Promise<T> {
    if (callerSignal?.aborted) {
        throw callerSignal.reason ?? new DOMException('Aborted', 'AbortError');
    }

    let slot = getSlot();
    if (slot && (forceRefresh || slot.cacheKey !== cacheKey)) {
        setSlot(undefined);
        slot.controller.abort(new DOMException('Superseded by newer asset fetch', 'AbortError'));
        slot = undefined;
    }

    if (!slot) {
        const controller = new AbortController();
        const nextSlot: InFlightAssetSlot<T> = {
            cacheKey,
            controller,
            consumers: 0,
            promise: Promise.resolve(undefined as unknown as T),
        };
        nextSlot.promise = (async () => {
            try {
                return await fetcher(controller.signal);
            } finally {
                if (getSlot() === nextSlot) {
                    setSlot(undefined);
                }
            }
        })();
        slot = nextSlot;
        setSlot(slot);
    }

    const activeSlot = slot;
    activeSlot.consumers += 1;
    let released = false;
    const releaseConsumer = (abortIfEmpty: boolean): void => {
        if (released) return;
        released = true;
        activeSlot.consumers -= 1;
        if (abortIfEmpty && activeSlot.consumers <= 0 && getSlot() === activeSlot) {
            setSlot(undefined);
            activeSlot.controller.abort(new DOMException('All callers aborted', 'AbortError'));
        }
    };

    if (!callerSignal) {
        try {
            return await activeSlot.promise;
        } finally {
            releaseConsumer(false);
        }
    }

    return await new Promise<T>((resolve, reject) => {
        const onAbort = () => {
            releaseConsumer(true);
            reject(callerSignal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        callerSignal.addEventListener('abort', onAbort, { once: true });
        activeSlot.promise.then(
            (val) => {
                callerSignal.removeEventListener('abort', onAbort);
                releaseConsumer(false);
                resolve(val);
            },
            (err) => {
                callerSignal.removeEventListener('abort', onAbort);
                releaseConsumer(false);
                reject(err);
            }
        );
    });
}

export { computeRemainingTimeoutMs };

/**
 * 计算并下载响应返回的二次外链图像 URL（继承整体任务剩余超时预算，禁止重置整段超时）。
 */
export async function fetchSecondaryImageBlob(options: {
    readonly imageUrl: string;
    readonly startTime: number;
    readonly maxTimeoutMs: number;
    readonly serviceLabel: string;
    readonly transport: TransportMode;
    readonly signal?: AbortSignal;
    readonly fetchWithTransport: (
        url: string,
        init: HttpRequestOptions,
        transport?: TransportMode
    ) => Promise<Response>;
    readonly onHttpError: (err: HttpError) => Error;
}): Promise<Blob> {
    if (options.signal?.aborted) {
        const reason = options.signal.reason;
        if (reason instanceof DOMException && reason.name === 'TimeoutError') {
            throw reason;
        }
        throw new DOMException('Aborted', 'AbortError');
    }

    const timeoutMs = computeRemainingTimeoutMs(
        options.startTime,
        options.maxTimeoutMs,
        options.serviceLabel
    );

    let imgResponse: Response;
    try {
        imgResponse = await options.fetchWithTransport(
            options.imageUrl,
            {
                method: 'GET',
                timeoutMs,
                signal: options.signal,
                retries: 0,
            },
            options.transport
        );
    } catch (err: unknown) {
        if (err instanceof HttpError) {
            throw options.onHttpError(err);
        }
        throw err;
    }
    return await imgResponse.blob();
}

/** 云端服务模型列表短时内存缓存与并发版本号控制 */
export class CloudModelListCache {
    public static readonly DEFAULT_TTL_MS = 60_000;

    private cache: { data: string[]; timestamp: number; cacheKey: string } | null = null;
    public inFlight?: InFlightAssetSlot<string[]>;
    private generation = 0;

    public get currentGeneration(): number {
        return this.generation;
    }

    public getFresh(
        cacheKey: string,
        forceRefresh: boolean,
        ttlMs = CloudModelListCache.DEFAULT_TTL_MS
    ): string[] | undefined {
        if (forceRefresh || !this.cache || this.cache.cacheKey !== cacheKey) {
            return undefined;
        }
        return Date.now() - this.cache.timestamp < ttlMs ? this.cache.data : undefined;
    }

    public commit(
        requestGeneration: number,
        expectedKey: string,
        latestKey: string,
        data: string[]
    ): void {
        if (requestGeneration === this.generation && latestKey === expectedKey) {
            this.cache = { data, timestamp: Date.now(), cacheKey: expectedKey };
        }
    }

    public clear(): void {
        this.generation += 1;
        this.cache = null;
        if (this.inFlight) {
            const slot = this.inFlight;
            this.inFlight = undefined;
            slot.controller.abort(new DOMException('Asset cache cleared', 'AbortError'));
        }
    }
}

/** 统一处理云端模型枚举请求失败：直接向上抛出中止与传输诊断，对未实现 /models 的接口静默返回空列表 */
function handleCloudModelFetchError(
    err: unknown,
    internalSignal: AbortSignal,
    rethrowTransportDiagnostic: (e: unknown) => void,
    logPrefix: string,
    url: string
): string[] {
    if (
        internalSignal.aborted ||
        (err instanceof DOMException && (err.name === 'AbortError' || err.name === 'TimeoutError'))
    ) {
        throw err;
    }
    rethrowTransportDiagnostic(err);
    if (err instanceof HttpError && (err.status === 404 || err.status === 405 || err.status === 501)) {
        logger.debug(`${logPrefix} 服务端未实现 /models 接口 (HTTP ${err.status})，跳过模型枚举`);
    } else {
        logger.warn(`${logPrefix} 拉取模型列表 (${url}) 失败:`, err);
    }
    return [];
}

/**
 * 统一执行云端模型枚举缓存命中、单飞合并请求、提交校验与容错处理。
 */
export async function fetchCloudModelsWithCache(options: {
    readonly cache: CloudModelListCache;
    readonly cacheKey: string;
    readonly getLatestCacheKey: () => string;
    readonly forceRefresh: boolean;
    readonly signal?: AbortSignal;
    readonly logPrefix: string;
    readonly urlForLog: string;
    readonly rethrowTransportDiagnostic: (e: unknown) => void;
    readonly shareInFlight: (
        getSlot: () => InFlightAssetSlot<string[]> | undefined,
        setSlot: (slot: InFlightAssetSlot<string[]> | undefined) => void,
        cacheKey: string,
        forceRefresh: boolean,
        fetcher: (internalSignal: AbortSignal) => Promise<string[]>,
        signal?: AbortSignal
    ) => Promise<string[]>;
    readonly loadModels: (internalSignal: AbortSignal) => Promise<string[]>;
}): Promise<string[]> {
    const cached = options.cache.getFresh(options.cacheKey, options.forceRefresh);
    if (cached) {
        return cached;
    }

    const reqGen = options.cache.currentGeneration;
    return options.shareInFlight(
        () => options.cache.inFlight,
        (slot) => {
            options.cache.inFlight = slot;
        },
        options.cacheKey,
        options.forceRefresh,
        async (internalSignal) => {
            try {
                const models = await options.loadModels(internalSignal);
                options.cache.commit(
                    reqGen,
                    options.cacheKey,
                    options.getLatestCacheKey(),
                    models
                );
                return models;
            } catch (err: unknown) {
                return handleCloudModelFetchError(
                    err,
                    internalSignal,
                    options.rethrowTransportDiagnostic,
                    options.logPrefix,
                    options.urlForLog
                );
            }
        },
        options.signal
    );
}

const CLOUD_MODELS_FALLBACK_STATUSES = new Set([404, 405, 501]);

/** 云端生图服务健康检查配置 */
export interface CloudEndpointHealthOptions {
    readonly httpClient: Pick<HttpClient, 'ping'>;
    readonly modelsUrl: string;
    readonly fallbackPostUrl: string;
    readonly transport: TransportMode;
    readonly signal?: AbortSignal;
    readonly headers?: Record<string, string>;
    readonly postHeaders?: Record<string, string>;
    readonly okMessage: (latencyMs: number) => string;
    readonly fallbackWarningMessage?: (latencyMs: number) => string;
    readonly authMessagePrefix: string;
    readonly formatFailure: (pingResult: PingResult, authPrefix?: string) => ProviderHealthResult;
}

/**
 * 云端生图服务连通性检查：
 * 先执行 GET /models；若服务未开放 /models（404/405/501 且非传输故障），
 * 直接向已知 POST 生图接口地址发送一次轻量空体请求。
 */
export async function checkCloudEndpointHealth(
    options: CloudEndpointHealthOptions
): Promise<ProviderHealthResult> {
    const startedAt = Date.now();
    const modelsPing = await options.httpClient.ping(options.modelsUrl, {
        transport: options.transport,
        signal: options.signal,
        timeoutMs: 5000,
        headers: options.headers,
    });
    if (options.signal?.aborted) {
        return { status: 'error', message: '连接测试已取消' };
    }

    const primaryOutcome = classifyHttpProbeResult(modelsPing, {
        reachableStatuses: new Set<number>(),
        fallbackStatuses: CLOUD_MODELS_FALLBACK_STATUSES,
        okMessage: options.okMessage,
        authMessagePrefix: options.authMessagePrefix,
        formatFailure: options.formatFailure,
    });
    if (primaryOutcome.kind !== 'try_fallback') {
        return primaryOutcome.result;
    }

    if (modelsPing.status === undefined || !CLOUD_MODELS_FALLBACK_STATUSES.has(modelsPing.status)) {
        return options.formatFailure(modelsPing, options.authMessagePrefix);
    }

    const remainingMs = Math.max(1500, 5000 - (Date.now() - startedAt));
    const fallbackPing = await options.httpClient.ping(options.fallbackPostUrl, {
        method: 'POST',
        headers: options.postHeaders ?? {
            ...(options.headers ?? {}),
            'Content-Type': 'application/json',
        },
        body: '{}',
        transport: options.transport,
        signal: options.signal,
        timeoutMs: remainingMs,
    });
    if (options.signal?.aborted) {
        return { status: 'error', message: '连接测试已取消' };
    }

    const totalLatencyMs = Date.now() - startedAt;
    const fallbackOutcome = classifyHttpProbeResult(fallbackPing, {
        reachableStatuses: DEFAULT_REACHABLE_ERROR_STATUSES,
        okWarning: true,
        okMessage:
            options.fallbackWarningMessage ??
            ((ms) => `服务生图接口可达 (${ms}ms)（服务端未开放 /models，请手动填写模型 ID）`),
        authMessagePrefix: options.authMessagePrefix,
        formatFailure: options.formatFailure,
    });
    if (fallbackOutcome.kind === 'try_fallback') {
        return {
            ...options.formatFailure(fallbackOutcome.ping, options.authMessagePrefix),
            latencyMs: totalLatencyMs,
        };
    }
    return {
        ...fallbackOutcome.result,
        latencyMs: totalLatencyMs,
    };
}
