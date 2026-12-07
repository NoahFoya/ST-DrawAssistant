/**
 * AI 助手大模型协议客户端统一接口与共用传输/报错辅助。
 *
 * @remarks
 * 严格保持 `provider` 层边界：仅通过构造函数或入参接收 `LlmChannelConfig`、
 * 已解析的 `TransportMode` 与可选 `HttpClient`，不直接读取 `store`。
 */

import type { TransportMode } from '@types';
import type {
    LlmChannelConfig,
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    LlmProtocol,
} from '../../domain';
import {
    httpClient as defaultHttpClient,
    HttpError,
    resolveHttpErrorMessage,
    type HttpClient,
    type HttpRequestOptions,
    type PingResult,
} from '../../util/http-client';
import { logger } from '../../util/logger';
import { CloudModelListCache, hashKeyFingerprint, shareInFlightSlot } from '../cloud-provider-utils';

/** 实例化 LLM 客户端所需显式上下文参数 */
export interface LlmClientContext {
    readonly config: LlmChannelConfig;
    readonly transport: TransportMode;
    readonly httpClient?: Pick<HttpClient, 'fetch' | 'ping'>;
}

/** 大模型通道统一接口 */
export interface LlmClient {
    readonly protocol: LlmProtocol;
    chat(request: LlmChatRequest): Promise<LlmChatResponse>;
    testConnection(signal?: AbortSignal): Promise<LlmConnectionTestResult>;
    fetchModels(signal?: AbortSignal, forceRefresh?: boolean): Promise<string[]>;
    clearModelCache(): void;
}

/** 构造统一模型缓存键（按归一化地址 + 传输模式 + 密钥指纹隔离） */
export function buildLlmModelCacheKey(
    apiBase: string,
    transport: TransportMode,
    apiKey?: string
): string {
    return `${apiBase}::${transport}::${hashKeyFingerprint(apiKey)}`;
}

/** 校验并解析有效超时毫秒数 */
export function resolveLlmTimeoutMs(
    requestTimeoutMs?: number,
    configTimeoutMs?: number,
    fallbackMs = 60_000
): number {
    const raw =
        typeof requestTimeoutMs === 'number' && Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
            ? requestTimeoutMs
            : typeof configTimeoutMs === 'number' && Number.isFinite(configTimeoutMs) && configTimeoutMs > 0
              ? configTimeoutMs
              : fallbackMs;
    return Math.max(1000, Math.min(600_000, Math.round(raw)));
}

/** 判定异常是否源于外部主动取消 */
export function isUserAbortedError(err: unknown, externalSignal?: AbortSignal): boolean {
    if (externalSignal?.aborted) {
        return true;
    }
    return err instanceof DOMException && err.name === 'AbortError';
}

/** 通过传入或默认 HttpClient 执行支持 direct / relay 通道的网络请求 */
export async function executeLlmHttpRequest(
    client: Pick<HttpClient, 'fetch'> | undefined,
    url: string,
    init: HttpRequestOptions,
    transport: TransportMode
): Promise<Response> {
    const activeClient = client ?? defaultHttpClient;
    return activeClient.fetch(url, { ...init, transport });
}

/** 将 HttpClient.ping 结果统一转换为模型通道连通性结果 */
export function formatLlmPingResult(
    pingResult: PingResult,
    channelLabel: string
): LlmConnectionTestResult {
    if (pingResult.ok) {
        return {
            ok: true,
            latencyMs: pingResult.latencyMs,
            message: `${channelLabel} 接口连通正常 (${pingResult.latencyMs}ms)`,
        };
    }
    if (pingResult.isTransportDiagnostic && pingResult.error) {
        return {
            ok: false,
            latencyMs: pingResult.latencyMs,
            message: pingResult.error,
            isTransportDiagnostic: true,
        };
    }
    if (pingResult.isAuthError || pingResult.status === 401 || pingResult.status === 403) {
        const detail = pingResult.error || `HTTP ${pingResult.status ?? 'unknown'}`;
        return {
            ok: false,
            latencyMs: pingResult.latencyMs,
            message: `${channelLabel} API Key 无效或无权访问 (${detail})`,
            isAuthError: true,
        };
    }
    return {
        ok: false,
        latencyMs: pingResult.latencyMs,
        message: pingResult.error || `连接失败 (HTTP ${pingResult.status ?? 'unknown'})`,
    };
}

/** 统一转换 LLM 对话或拉取请求抛出的异常 */
export function normalizeLlmRequestError(
    err: unknown,
    channelLabel: string,
    timeoutMs: number,
    externalSignal?: AbortSignal
): Error {
    if (isUserAbortedError(err, externalSignal)) {
        return err instanceof Error ? err : new DOMException('请求已取消', 'AbortError');
    }
    if (err instanceof DOMException && err.name === 'TimeoutError') {
        const sec = Math.max(1, Math.round(timeoutMs / 1000));
        return new Error(`${channelLabel} 请求超时 (${sec}s)`);
    }
    if (err instanceof HttpError) {
        if (err.isTransportDiagnostic) {
            return new Error(resolveHttpErrorMessage(err));
        }
        if (err.isAuthError || err.status === 401 || err.status === 403) {
            return new Error(
                `${channelLabel} API Key 无效或无权访问 (${resolveHttpErrorMessage(err)})`
            );
        }
        return new Error(`${channelLabel} 请求失败 (${err.status}): ${resolveHttpErrorMessage(err)}`);
    }
    return err instanceof Error ? err : new Error(String(err || `${channelLabel} 请求异常`));
}

/** 判断 HTTP 400 / 422 错误是否因上游中转不支持特定扩展参数引起，用于参数降级重试 */
export function isUnsupportedFieldHttpError(
    err: unknown,
    fieldKeywords: readonly string[]
): boolean {
    if (!(err instanceof HttpError) || (err.status !== 400 && err.status !== 422)) {
        return false;
    }
    const msg = resolveHttpErrorMessage(err).toLowerCase();
    const rawDetails =
        typeof err.details === 'string'
            ? err.details.toLowerCase()
            : err.details
              ? JSON.stringify(err.details).toLowerCase()
              : '';
    const combined = `${msg} ${rawDetails}`;
    return fieldKeywords.some((kw) => combined.includes(kw.toLowerCase()));
}

/** 带短时缓存、并发单飞去重与容错处理的模型列表拉取共用流程 */
export async function fetchLlmModelsCached(options: {
    readonly cache: CloudModelListCache;
    readonly cacheKey: string;
    readonly forceRefresh: boolean;
    readonly logPrefix: string;
    readonly channelLabel: string;
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
    readonly loader: (signal?: AbortSignal) => Promise<string[]>;
}): Promise<string[]> {
    const cached = options.cache.getFresh(options.cacheKey, options.forceRefresh);
    if (cached) {
        return cached;
    }

    const reqGen = options.cache.currentGeneration;
    return shareInFlightSlot(
        () => options.cache.inFlight,
        (slot) => {
            options.cache.inFlight = slot;
        },
        options.cacheKey,
        options.forceRefresh,
        async (internalSignal) => {
            try {
                const models = await options.loader(internalSignal);
                options.cache.commit(reqGen, options.cacheKey, options.cacheKey, models);
                return models;
            } catch (err: unknown) {
                if (isUserAbortedError(err, internalSignal)) {
                    throw err;
                }
                if (err instanceof HttpError && (err.status === 404 || err.status === 405 || err.status === 501)) {
                    logger.debug(`${options.logPrefix} 服务端未提供 /models 列表接口 (HTTP ${err.status})`);
                    return [];
                }
                throw normalizeLlmRequestError(
                    err,
                    options.channelLabel,
                    options.timeoutMs,
                    internalSignal
                );
            }
        },
        options.signal
    );
}
