/**
 * 绘图服务提供方抽象基类。
 *
 * @remarks
 * 为具体生图后端驱动（SD-WebUI、ComfyUI、NovelAI、OpenAI 等）提供通用通信能力：
 * - 依赖注入管理：统一持有 HTTP 客户端与运行期配置端口 (ProviderRuntimePort)；
 * - 基础环境参数：按需实时从配置中心读取通信通道（Direct/Relay）与单任务超时时限；
 * - 统一网络通信与报错归因：封装 fetchWithTransport 方法与 HttpError / PingResult 诊断格式化，确保代理及传输问题显式呈现；
 * - 通用异步辅助：提供基础 URL 尾斜杠规整与带中止信号的安全延迟能力。
 */

import type {
    DrawingPresetData,
    GenerationProvider,
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderRuntimePort,
    ProviderType,
    TransportMode,
} from '@types';
import {
    HttpError,
    httpClient,
    resolveHttpErrorMessage,
    sleepWithSignal,
    validateHttpEndpointUrl,
    type HttpClient,
    type HttpRequestOptions,
    type PingResult,
} from '../util/http-client';

/** 检查接口时收到空请求体、方法不受理或参数缺省仍表明服务可达的 HTTP 状态码 */
export const DEFAULT_REACHABLE_ERROR_STATUSES = new Set([400, 405, 415, 422]);

/** HTTP 连通性检查结果分类选项 */
export interface HttpProbeClassificationOptions {
    /** 视为可达的非 2xx 状态码集合，默认 [400, 405, 415, 422] */
    readonly reachableStatuses?: ReadonlySet<number>;
    /** 明确触发回退检测的 HTTP 状态码集合（优先于 >= 500 宕机判定，例如 501 Not Implemented） */
    readonly fallbackStatuses?: ReadonlySet<number>;
    /** 可达提示文案生成器 */
    readonly okMessage: (latencyMs: number) => string;
    /** 可达时是否附加非阻断警告标记 */
    readonly okWarning?: boolean;
    /** 鉴权失败文案前缀 */
    readonly authMessagePrefix?: string;
    /** 是否将非 WAF 的 401/403 降级为可点击查看细节的非阻断警告态 */
    readonly treatAuthErrorAsWarning?: boolean;
    /** `treatAuthErrorAsWarning` 命中时生成的提示文案 */
    readonly warningAuthMessage?: (latencyMs: number) => string;
    /** 格式化 Ping 失败的回调 */
    readonly formatFailure: (pingResult: PingResult, authPrefix?: string) => ProviderHealthResult;
}

/** HTTP 连通性检查结果语义分类 */
export type HttpProbeOutcome =
    | { readonly kind: 'reachable'; readonly result: ProviderHealthResult }
    | { readonly kind: 'auth_error'; readonly result: ProviderHealthResult }
    | { readonly kind: 'error'; readonly result: ProviderHealthResult }
    | { readonly kind: 'try_fallback'; readonly ping: PingResult };

function isPingNetworkOrServerDown(pingResult: PingResult): boolean {
    return (
        pingResult.status === undefined ||
        pingResult.status >= 500 ||
        Boolean(
            pingResult.error &&
                (pingResult.error.includes('ECONNREFUSED') ||
                    pingResult.error.includes('ENOTFOUND') ||
                    pingResult.error.includes('Failed to fetch'))
        )
    );
}

/** 统一分类底层 PingResult，避免各引擎重复编写状态码与网络故障判断分支 */
export function classifyHttpProbeResult(
    pingResult: PingResult,
    options: HttpProbeClassificationOptions
): HttpProbeOutcome {
    if (pingResult.isTransportDiagnostic) {
        return {
            kind: 'error',
            result: options.formatFailure(pingResult, options.authMessagePrefix),
        };
    }

    if (pingResult.isAuthError || pingResult.status === 401 || pingResult.status === 403) {
        if (options.treatAuthErrorAsWarning) {
            return {
                kind: 'reachable',
                result: {
                    status: 'ok',
                    warning: true,
                    latencyMs: pingResult.latencyMs,
                    message: options.warningAuthMessage
                        ? options.warningAuthMessage(pingResult.latencyMs)
                        : `服务接口可达 (${pingResult.latencyMs}ms)，但鉴权返回 HTTP ${pingResult.status ?? 401}`,
                },
            };
        }
        return {
            kind: 'auth_error',
            result: options.formatFailure(pingResult, options.authMessagePrefix),
        };
    }

    const reachableStatuses = options.reachableStatuses ?? DEFAULT_REACHABLE_ERROR_STATUSES;
    if (
        pingResult.ok ||
        (pingResult.status !== undefined && reachableStatuses.has(pingResult.status))
    ) {
        return {
            kind: 'reachable',
            result: {
                status: 'ok',
                ...(options.okWarning ? { warning: true } : {}),
                latencyMs: pingResult.latencyMs,
                message: options.okMessage(pingResult.latencyMs),
            },
        };
    }

    if (
        pingResult.status !== undefined &&
        options.fallbackStatuses?.has(pingResult.status)
    ) {
        return {
            kind: 'try_fallback',
            ping: pingResult,
        };
    }

    if (isPingNetworkOrServerDown(pingResult)) {
        return {
            kind: 'error',
            result: options.formatFailure(pingResult),
        };
    }

    return {
        kind: 'try_fallback',
        ping: pingResult,
    };
}
import { DEFAULT_TASK_TIMEOUT_MS } from '../config/constants';
import { getDefaultProviderRuntime } from '../util/provider-runtime';
import { logger } from '../util/logger';
import { eventBus } from '../util/event-bus';

/** 提供方基础依赖配置项（主要用于测试隔离与依赖替换） */
export interface BaseProviderOptions {
    /** 自定义 HTTP 客户端实例，缺省使用全局单例 */
    httpClient?: HttpClient;
    /** 运行期配置与预设抽象端口（替代具体 SettingsStore 耦合） */
    runtimePort?: ProviderRuntimePort;
    /** 协议清洗警告通知回调（未传时优先委托 runtimePort.onWarning，否则走统一警告总线） */
    onWarning?: (
        message: string,
        context?: { readonly source?: string; readonly strippedTags?: readonly string[] }
    ) => void;
}

/** 提供方在途资产请求复用状态 */
export interface InFlightAssetSlot<T> {
    promise: Promise<T>;
    readonly cacheKey: string;
    readonly controller: AbortController;
    consumers: number;
}

/**
 * 绘图服务提供方抽象基类。
 */
export abstract class BaseGenerationProvider implements GenerationProvider {
    public abstract readonly providerType: ProviderType;
    public abstract readonly name: string;
    public readonly supportsNegativePrompt: boolean = true;
    public readonly supportsInpaint: boolean = false;
    public readonly supportsHealthPolling: boolean = true;

    protected readonly _httpClient: HttpClient;
    private readonly _hasExplicitRuntime: boolean;
    private readonly _explicitRuntime?: ProviderRuntimePort;
    private readonly _onWarning?: BaseProviderOptions['onWarning'];

    protected constructor(options: BaseProviderOptions = {}) {
        this._httpClient = options.httpClient ?? httpClient;
        if ('runtimePort' in options) {
            this._hasExplicitRuntime = true;
            this._explicitRuntime = options.runtimePort;
        } else {
            this._hasExplicitRuntime = false;
            this._explicitRuntime = undefined;
        }
        this._onWarning = options.onWarning;
    }

    /** 动态解析运行期端口，解除提供方与配置单例初始化顺序的耦合 */
    protected get _settingsStore(): ProviderRuntimePort | undefined {
        return this._hasExplicitRuntime ? this._explicitRuntime : getDefaultProviderRuntime();
    }

    /**
     * 检查服务连通性与健康状态。
     *
     * @param signal 中止信号
     */
    public abstract checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult>;

    /**
     * 执行图像生成任务。
     *
     * @param request 生图请求参数
     * @param signal 中止信号
     */
    public abstract generate(
        request: GenerationRequest,
        signal?: AbortSignal
    ): Promise<GenerationResult>;

    /**
     * 发现或获取可用模型列表（可选能力）。
     *
     * @param signal 中止信号
     */
    public fetchModels?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 清空当前提供方内存中的资产缓存（可选能力）。
     */
    public clearAssetCache?(): void;

    /**
     * 获取当前环境配置的有效通信传输通道。
     */
    protected getTransport(): TransportMode {
        const store = this._settingsStore;
        if (typeof store?.get === 'function') {
            return store.get('transport') || 'direct';
        }
        return 'direct';
    }

    /**
     * 获取当前环境配置的单任务超时时限（毫秒）。
     */
    protected getTimeoutMs(): number {
        const store = this._settingsStore;
        if (typeof store?.get === 'function') {
            const storeTimeout = store.get('taskTimeoutMs');
            if (typeof storeTimeout === 'number' && storeTimeout > 0) {
                return storeTimeout;
            }
        }
        return DEFAULT_TASK_TIMEOUT_MS;
    }

    /**
     * 输出与模型/标签协议兼容性相关的运行期告警。
     */
    protected reportLoraWarning(
        warningMessage?: string,
        source?: string,
        strippedTags?: readonly string[]
    ): void {
        if (!warningMessage) {
            return;
        }
        if (this._onWarning) {
            this._onWarning(warningMessage, { source, strippedTags });
            return;
        }
        const port = this._settingsStore;
        if (typeof port?.onWarning === 'function') {
            port.onWarning(warningMessage, { source, strippedTags });
            return;
        }
        logger.warn(`[LoraGuard] ${warningMessage}`);
        eventBus.emit('toast:show', {
            type: 'warn',
            message: warningMessage,
            duration: 5000,
        });
    }

    /**
     * 使用指定或默认的通信通道发送 HTTP 请求。
     *
     * @remarks
     * 委托全局 HttpClient 执行底层网络请求：
     * - 通道决策：未显式指定时，实时从运行期配置端口获取当前激活通道 (`getTransport()`)；
     * - 直连模式 (`direct`)：由浏览器直接向本地或远程服务端发起 fetch，本地回环地址豁免 Mixed Content；
     * - 酒馆代理 (`relay`)：通过 SillyTavern `/proxy/:url(*)` 中转（保真编码 `%`/`?`/`#` 并附带宿主 CSRF 头）；若处于不支持 `/proxy/` 的 TauriTavern 宿主环境则显式报错；
     * - 瞬态重试：对 408/429/502/503/504 执行退避重试；传输诊断或代理缺失故障直接阻断不重试。
     *
     * @param url 请求目标地址
     * @param init 请求配置项
     * @param transport 可选传输模式，未指定时遵循 getTransport()
     * @returns 响应 Promise
     */
    protected async fetchWithTransport(
        url: string,
        init: HttpRequestOptions,
        transport?: TransportMode
    ): Promise<Response> {
        const effectiveTransport = transport ?? this.getTransport();
        return this._httpClient.fetch(url, { ...init, transport: effectiveTransport });
    }

    /**
     * 统一将底层 `PingResult` 失败转换为 `ProviderHealthResult`：
     * - 代理或宿主传输边界故障优先输出明确原因与解决指引；
     * - 鉴权失败覆盖 401/403 及酒馆代理从 401 改写而来的 400 Unauthorized。
     */
    protected formatPingFailure(pingResult: PingResult, authMessagePrefix?: string): ProviderHealthResult {
        if (pingResult.isTransportDiagnostic && pingResult.error) {
            return {
                status: 'error',
                latencyMs: pingResult.latencyMs,
                message: pingResult.error,
            };
        }
        if (pingResult.isAuthError || pingResult.status === 401 || pingResult.status === 403) {
            const statusLabel =
                pingResult.status !== undefined
                    ? `HTTP ${pingResult.status}${pingResult.status === 400 ? '，由酒馆代理从 401 改写' : ''}`
                    : '鉴权失败';
            return {
                status: 'error',
                latencyMs: pingResult.latencyMs,
                message: authMessagePrefix
                    ? `${authMessagePrefix} (${statusLabel})`
                    : pingResult.error || `API Key 无效或无权访问 (${statusLabel})`,
            };
        }
        return {
            status: 'error',
            latencyMs: pingResult.latencyMs,
            message: pingResult.error || `连接失败 (HTTP ${pingResult.status ?? 'unknown'})`,
        };
    }

    /**
     * 若捕获到的异常为宿主代理或传输边界诊断错误，立即解包并抛出可操作的排查引导异常。
     */
    protected rethrowTransportDiagnostic(err: unknown): void {
        if (err instanceof HttpError && err.isTransportDiagnostic) {
            throw new Error(resolveHttpErrorMessage(err));
        }
    }

    /**
     * 统一整理生图或资源请求捕获到的 `HttpError`：
     * 若属于宿主代理或网络传输边界故障，直接返回诊断原因与方案，避免被误包装为业务报错。
     */
    protected formatProviderHttpError(
        err: HttpError,
        upstreamPrefix: string,
        extractUpstreamDetail?: (details: unknown) => string | undefined | null
    ): Error {
        if (err.isTransportDiagnostic) {
            return new Error(resolveHttpErrorMessage(err));
        }
        const detail = resolveHttpErrorMessage(err, extractUpstreamDetail);
        return new Error(`${upstreamPrefix}: ${detail}`);
    }

    /**
     * 标准化服务基础地址，去除首尾空白及末尾连续斜杠。
     *
     * @param url 待规整的 URL 字符串
     * @returns 规整后的基础地址
     */
    protected normalizeUrl(url: string): string {
        return url.trim().replace(/\/+$/, '');
    }

    /** 校验服务端地址格式与 http(s):// 协议前缀 */
    protected validateServerUrl(
        rawUrl: string | undefined,
        options: {
            readonly emptyMessage: string;
            readonly example?: string;
            readonly label?: string;
        }
    ): { readonly ok: true; readonly url: string } | { readonly ok: false; readonly message: string } {
        const check = validateHttpEndpointUrl(rawUrl ?? '', options);
        return check.ok
            ? { ok: true, url: check.normalizedUrl }
            : { ok: false, message: check.message };
    }

    /** 统一分类底层连通性检查结果 */
    protected classifyProbeResult(
        pingResult: PingResult,
        options: Omit<HttpProbeClassificationOptions, 'formatFailure'>
    ): HttpProbeOutcome {
        return classifyHttpProbeResult(pingResult, {
            ...options,
            formatFailure: (res, prefix) => this.formatPingFailure(res, prefix),
        });
    }

    /**
     * 支持 AbortSignal 的安全延迟等待。
     *
     * @remarks
     * 1. 信号前置检查：若传入的 signal 已处于 aborted 状态，立即抛出 AbortError；
     * 2. 定时完成即时解绑：定时器到期时解绑 abort 监听，防止轮询场景下事件累积造成泄漏；
     * 3. 中止即刻清理：收到 abort 信号时立即清理定时器并抛出 DOMException。
     *
     * @param ms 等待时间（毫秒）
     * @param signal 中止信号
     */
    protected sleep(ms: number, signal?: AbortSignal): Promise<void> {
        return sleepWithSignal(ms, signal);
    }

    /**
     * 资产拉取并发请求复用与独立 AbortController 中止隔离辅助方法。
     *
     * @remarks
     * 同 cacheKey 的并发调用共享同一份底层网络请求：单个调用方取消其外部 `signal` 时仅退出自身等待，
     * 仅当全部活跃等待方均取消或缓存被主动清空时才中止底层 `AbortController`。
     */
    protected async shareInFlightAsset<T>(
        getSlot: () => InFlightAssetSlot<T> | undefined,
        setSlot: (slot: InFlightAssetSlot<T> | undefined) => void,
        cacheKey: string,
        forceRefresh: boolean,
        fetcher: (internalSignal: AbortSignal) => Promise<T>,
        signal?: AbortSignal
    ): Promise<T> {
        if (signal?.aborted) {
            throw signal.reason instanceof Error
                ? signal.reason
                : new DOMException('Aborted', 'AbortError');
        }

        const existing = getSlot();
        let slot: InFlightAssetSlot<T>;
        if (!forceRefresh && existing && existing.cacheKey === cacheKey && !existing.controller.signal.aborted) {
            slot = existing;
        } else {
            const controller = new AbortController();
            const createdSlot: InFlightAssetSlot<T> = {
                cacheKey,
                controller,
                consumers: 0,
                promise: Promise.resolve() as Promise<T>,
            };
            // 先写入复用状态再启动请求，保证同步或快速失败时 finally 分支能正确清理当前状态
            setSlot(createdSlot);
            const promise = (async () => {
                try {
                    return await fetcher(controller.signal);
                } finally {
                    if (getSlot() === createdSlot) {
                        setSlot(undefined);
                    }
                }
            })();
            // 防止全部等待方各自提前中止后底层 Promise 拒绝产生未捕获异常
            promise.catch(() => {});
            createdSlot.promise = promise;
            slot = createdSlot;
        }

        slot.consumers += 1;
        if (!signal) {
            try {
                return await slot.promise;
            } finally {
                slot.consumers = Math.max(0, slot.consumers - 1);
            }
        }

        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const releaseConsumer = () => {
                if (settled) return;
                settled = true;
                signal.removeEventListener('abort', onAbort);
                slot.consumers = Math.max(0, slot.consumers - 1);
            };
            const onAbort = () => {
                if (settled) return;
                releaseConsumer();
                const abortErr =
                    signal.reason instanceof Error
                        ? signal.reason
                        : new DOMException('Aborted', 'AbortError');
                if (slot.consumers === 0 && !slot.controller.signal.aborted) {
                    slot.controller.abort(abortErr);
                    if (getSlot() === slot) {
                        setSlot(undefined);
                    }
                }
                reject(abortErr);
            };

            signal.addEventListener('abort', onAbort, { once: true });
            slot.promise.then(
                (val) => {
                    if (settled) return;
                    releaseConsumer();
                    resolve(val);
                },
                (err) => {
                    if (settled) return;
                    releaseConsumer();
                    reject(err);
                }
            );
        });
    }

    /**
     * 解析当前任务生效的生图参数预设。
     *
     * @remarks
     * 优先使用请求参数快照 `params.drawingPresetId`；缺省时回退读取当前激活预设，
     * 并委托 {@link ProviderRuntimePort.resolveDrawingPreset} 统一校验。
     */
    protected resolveDrawingPreset<T extends DrawingPresetData = DrawingPresetData>(
        params?: Record<string, unknown>
    ): T | undefined {
        const paramPresetId =
            typeof params?.drawingPresetId === 'string' && params.drawingPresetId.trim()
                ? params.drawingPresetId.trim()
                : undefined;

        return this._settingsStore?.resolveDrawingPreset?.<T>(this.providerType, {
            explicitPresetId: paramPresetId,
        }).preset;
    }
}

/**
 * 判断提供方是否具备从服务端同步模型/LoRA/采样器等资产的能力。
 * 用于区分支持动态枚举的引擎与仅使用静态模型目录的服务（如 NovelAI）。
 */
export function hasProviderAssetSync(provider: GenerationProvider | null | undefined): boolean {
    if (!provider) return false;
    return (
        typeof provider.fetchCategorizedModels === 'function' ||
        typeof provider.fetchModels === 'function' ||
        typeof provider.fetchVaes === 'function' ||
        typeof provider.fetchClips === 'function' ||
        typeof provider.fetchSamplers === 'function' ||
        typeof provider.fetchSchedulers === 'function' ||
        typeof provider.fetchLoras === 'function'
    );
}
