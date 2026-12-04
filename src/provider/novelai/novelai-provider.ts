/**
 * NovelAI 绘图服务提供方适配器 (NovelAIProvider)。
 *
 * 基于 NovelAI HTTP API 对接官方云端 (`novelai-official`)、官方反代 (`novelai-proxy`) 与第三方兼容中转 (`custom`) 图像生成服务：
 * 1. 官方与官方反代仅在请求头携带 Authorization: Bearer 鉴权并解包 ZIP；第三方中转额外兼容请求体 token 及 JSON/图像直出响应；
 * 2. 图像宽高必须为 64 的整数倍；
 * 3. 严格区分 V3 / V4-V4.5 / V5 三代参数协议：独立处理 Variety+ (skip_cfg_above_sigma)、V5 Effort / straight_alpha / 可选 noise_schedule 与多角色 `[Base]`/`[Char]` 结构。
 */

import type {
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderType,
    ImageGenerationMetadata,
    NovelAIProviderConfig,
    NovelAIUcPreset,
    DrawingPresetData,
} from '@types';
import { BaseGenerationProvider, type BaseProviderOptions } from '../base-provider';
import { fetchSecondaryImageBlob } from '../cloud-provider-utils';
import {
    base64ToBlob,
    detectHostRuntime,
    ensureValidImageBlob,
    HttpError,
    resolveHttpErrorMessage,
} from '../../util/http-client';
import {
    NOVELAI_IMAGE_HOST,
    NOVELAI_CUSTOM_SERVICE_ID,
    NOVELAI_OFFICIAL_SERVICE_ID,
    NOVELAI_PROXY_SERVICE_ID,
    type NovelAIV5Effort,
    joinPromptSegment,
    parseNovelAISlotBlocks,
    resolveNovelAIModelFamily,
    resolveNovelAIModelName,
} from '../../domain';
import { logger } from '../../util/logger';
import {
    NOVELAI_GENERATE_ENDPOINT,
    alignTo64,
    buildNovelAIRequestPayload,
    detectResponseBodyType,
    extractGatewayErrorMessage,
    resolveNovelAIEndpoint,
    resolveNovelAISubscriptionEndpoint,
    type BuiltNovelAIRequestPayload,
    type NovelAIGatewayResponse,
    type NovelAIRequestPayloadInput,
    type NovelAISubscriptionInfo,
} from './payload-builder';
import { extractImageFromZip } from './zip-extractor';

export {
    alignTo64,
    buildNovelAIRequestPayload,
    detectResponseBodyType,
    extractGatewayErrorMessage,
    resolveNovelAIEndpoint,
    resolveNovelAISubscriptionEndpoint,
    type BuiltNovelAIRequestPayload,
    type NovelAIRequestPayloadInput,
    type NovelAISubscriptionInfo,
    extractImageFromZip,
};

/** NovelAI 第三方中转缺失后缀时的候选补全后缀 */
const NOVELAI_CUSTOM_SUFFIX_CANDIDATES = ['/ai/generate-image', '/generate-image'] as const;
/** NovelAI 生图接口收到空请求或方法不匹配时视为服务可达的 HTTP 状态码 */
const NOVELAI_REACHABLE_ERROR_STATUSES = new Set([400, 405, 415, 422]);

function rethrowIfAborted(err: unknown, signal?: AbortSignal): void {
    if (!signal?.aborted) return;
    if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
        throw signal.reason;
    }
    if (
        err instanceof DOMException &&
        (err.name === 'AbortError' || err.name === 'TimeoutError')
    ) {
        throw err;
    }
    throw new DOMException('Aborted', 'AbortError');
}

function resolveNovelAIRateLimitBackoffMs(attempt: number, details: unknown): number {
    if (details && typeof details === 'object') {
        const record = details as Record<string, unknown>;
        const rawRetryAfter = record.retry_after ?? record.retryAfter;
        if (typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) && rawRetryAfter > 0) {
            return Math.min(Math.max(rawRetryAfter * 1000, 500), 10000);
        }
    }
    return Math.min(1500 * Math.pow(2, attempt), 6000);
}

function formatNovelAIGenerateError(
    err: unknown,
    formatProviderError: (
        httpErr: HttpError,
        prefix: string,
        extractUpstream?: (details: unknown) => string | undefined | null
    ) => Error
): Error {
    if (err instanceof HttpError) {
        if (err.isTransportDiagnostic) {
            return formatProviderError(err, 'NovelAI 生图请求失败', extractGatewayErrorMessage);
        }
        const rawDetail = resolveHttpErrorMessage(err, extractGatewayErrorMessage);
        const detailSuffix = rawDetail ? `（${rawDetail}）` : '';
        if (err.isAuthError || err.status === 401 || err.status === 403) {
            const statusHint = err.status === 400 ? '，由酒馆代理从 401 改写' : '';
            return new Error(
                `NovelAI 鉴权失败 (HTTP ${err.status}${statusHint})：API Key 无效、已过期或当前账号无权访问，请核对密钥及服务通道${detailSuffix}`
            );
        }
        if (err.status === 402) {
            return new Error(
                `NovelAI 额度不足或订阅受限 (HTTP 402)：Anlas 点数不足、当前订阅不支持所选模型或分辨率/步数超出免费档范围${detailSuffix}`
            );
        }
        if (err.status === 429) {
            return new Error(
                `NovelAI 请求过于频繁 (HTTP 429)：已触发速率或并发限制且重试后仍受限，请稍等几秒再试${detailSuffix}`
            );
        }
        return formatProviderError(err, 'NovelAI 生图请求失败', extractGatewayErrorMessage);
    }

    if (
        (err instanceof DOMException && err.name === 'TimeoutError') ||
        (err instanceof Error &&
            (err.name === 'TimeoutError' ||
                (err.name !== 'AbortError' && /timeout/i.test(err.message)) ||
                (err.name === 'AbortError' && /timeout|timed out/i.test(err.message))))
    ) {
        return new Error(
            'NovelAI 生图请求超时：服务端未在规定时间内返回图像，可在「插件设置 -> 请求超时」适当调大阈值或改用 V5 Medium 快速档位'
        );
    }

    return err instanceof Error ? err : new Error(String(err));
}

function formatNovelAISubscriptionSummary(raw: Record<string, unknown>): NovelAISubscriptionInfo {
    const tier = typeof raw.tier === 'number' ? raw.tier : undefined;
    const tierNames: Record<number, string> = {
        0: 'Free (免费)',
        1: 'Tablet 会员',
        2: 'Scroll 会员',
        3: 'Opus 会员',
    };
    const tierLabel = tier !== undefined ? (tierNames[tier] ?? `Tier ${tier}`) : '未知等级';
    const active = Boolean(raw.active);

    const stepsLeft = raw.trainingStepsLeft as Record<string, unknown> | undefined;
    const anlasFixed =
        typeof stepsLeft?.fixedTrainingStepsLeft === 'number'
            ? stepsLeft.fixedTrainingStepsLeft
            : undefined;
    const anlasPurchased =
        typeof stepsLeft?.purchasedTrainingSteps === 'number'
            ? stepsLeft.purchasedTrainingSteps
            : undefined;
    const anlasTotal =
        anlasFixed !== undefined || anlasPurchased !== undefined
            ? (anlasFixed ?? 0) + (anlasPurchased ?? 0)
            : undefined;

    const usage = raw.usage as Record<string, unknown> | undefined;
    const usagePercent =
        typeof usage?.percent === 'number'
            ? usage.percent
            : tier === 3
              ? 100
              : undefined;

    const parts = [tierLabel, active ? '订阅有效' : '未激活/已过期'];
    if (anlasTotal !== undefined) {
        parts.push(`Anlas ${anlasTotal.toLocaleString()}`);
    }
    if (usagePercent !== undefined) {
        parts.push(`能量 ${usagePercent}%`);
    }

    return {
        supported: true,
        ok: true,
        tier,
        tierLabel,
        active,
        anlasFixed,
        anlasPurchased,
        anlasTotal,
        usagePercent,
        summary: parts.join(' · '),
    };
}

/**
 * NovelAI 绘图服务提供方实现类。
 */
export class NovelAIProvider extends BaseGenerationProvider {
    public readonly providerType: ProviderType = 'novelai';
    public override readonly supportsHealthPolling = false;
    public readonly name: string = 'NovelAI';

    public constructor(options: BaseProviderOptions = {}) {
        super(options);
    }

    private _getConfig(): NovelAIProviderConfig | undefined {
        return this._settingsStore?.getProviderConfig<NovelAIProviderConfig>('novelai');
    }

    /**
     * 获取 NovelAI 当前服务商标识，未配置时固定回退为官方服务商。
     */
    public getServiceId(): string {
        return this._getConfig()?.serviceId || NOVELAI_OFFICIAL_SERVICE_ID;
    }

    private _isProxy(): boolean {
        return this.getServiceId() === NOVELAI_PROXY_SERVICE_ID;
    }

    private _isThirdParty(): boolean {
        return this.getServiceId() === NOVELAI_CUSTOM_SERVICE_ID;
    }

    private _isOfficial(): boolean {
        return !this._isProxy() && !this._isThirdParty();
    }

    /**
     * 获取 NovelAI 服务基础地址。
     *
     * @remarks
     * 1. 官方服务商恒为官方图像服务地址 (https://image.novelai.net)，忽略配置中的地址；
     * 2. 官方反代与第三方中转读取配置中心的自填地址，未填写时返回空字符串；
     * 3. 自动规整末尾斜杠以确保 URL 拼接的一致性。
     */
    public getServerUrl(): string {
        if (this._isOfficial()) {
            return NOVELAI_IMAGE_HOST;
        }
        const url = this._getConfig()?.serverUrl;
        return url ? this.normalizeUrl(url) : '';
    }

    private _buildAuthHeaders(apiKey: string): Record<string, string> {
        return {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
        };
    }

    /**
     * 检查自填地址模式（官方反代或第三方中转）的服务连通性。
     */
    private async _checkRemoteEndpointHealth(
        serverUrl: string,
        apiKey: string,
        transport: ReturnType<NovelAIProvider['getTransport']>,
        signal: AbortSignal | undefined,
        options: { readonly isProxy: boolean }
    ): Promise<ProviderHealthResult> {
        const okMessage = (ms?: number): string =>
            options.isProxy
                ? `NovelAI 反代接口可达 (${ms ?? '-'}ms)，密钥将在生图时校验`
                : `第三方服务接口可达 (${ms ?? '-'}ms)，密钥将在生图时校验`;
        const pingOptions = {
            transport,
            signal,
            timeoutMs: 4000,
            headers: { Authorization: `Bearer ${apiKey}` },
        };

        // 1. 首选单点检查：先排除宿主代理/HTML 回退诊断与鉴权失败，再识别 400/405/415/422 可达状态
        const primaryUrl = resolveNovelAIEndpoint(serverUrl);
        const endpointPing = await this._httpClient.ping(primaryUrl, pingOptions);
        if (
            endpointPing.isTransportDiagnostic ||
            endpointPing.isAuthError ||
            endpointPing.status === 401 ||
            endpointPing.status === 403
        ) {
            return this.formatPingFailure(endpointPing, 'API Key 无效或无权访问');
        }

        if (
            endpointPing.ok ||
            (endpointPing.status !== undefined && NOVELAI_REACHABLE_ERROR_STATUSES.has(endpointPing.status))
        ) {
            return { status: 'ok', latencyMs: endpointPing.latencyMs, message: okMessage(endpointPing.latencyMs) };
        }

        // 2. 判定是否属于底层网络连接失败（端口拒绝 ECONNREFUSED、主机无法解析 ENOTFOUND 或完全不可达）
        const isNetworkDown =
            !endpointPing.status ||
            endpointPing.status >= 500 ||
            (endpointPing.error && (
                endpointPing.error.includes('ECONNREFUSED') ||
                endpointPing.error.includes('ENOTFOUND') ||
                endpointPing.error.includes('Failed to fetch')
            ));

        if (isNetworkDown) {
            return this.formatPingFailure(endpointPing);
        }

        // 3. 原地址返回 404 时：反代仅尝试补全标准官方后缀 /ai/generate-image；第三方中转依次尝试 /ai/generate-image、/generate-image
        if (endpointPing.status === 404 && !signal?.aborted) {
            const trimmedBase = serverUrl.trim().replace(/\/+$/, '');
            const suffixCandidates = options.isProxy
                ? [NOVELAI_GENERATE_ENDPOINT]
                : NOVELAI_CUSTOM_SUFFIX_CANDIDATES;
            const alreadyHasSuffix = suffixCandidates.some((suffix) =>
                trimmedBase.endsWith(suffix)
            );
            if (!alreadyHasSuffix) {
                for (const suffix of suffixCandidates) {
                    if (signal?.aborted) {
                        break;
                    }
                    const candidateUrl = `${trimmedBase}${suffix}`;
                    if (candidateUrl === primaryUrl) {
                        continue;
                    }
                    const candidatePing = await this._httpClient.ping(candidateUrl, pingOptions);
                    if (
                        candidatePing.isTransportDiagnostic ||
                        candidatePing.isAuthError ||
                        candidatePing.status === 401 ||
                        candidatePing.status === 403
                    ) {
                        return this.formatPingFailure(candidatePing, 'API Key 无效或无权访问');
                    }
                    if (
                        candidatePing.ok ||
                        (candidatePing.status !== undefined &&
                            NOVELAI_REACHABLE_ERROR_STATUSES.has(candidatePing.status))
                    ) {
                        return {
                            status: 'error',
                            latencyMs: candidatePing.latencyMs,
                            suggestedUrl: candidateUrl,
                            message: `检测到可用地址: ${candidateUrl}`,
                        };
                    }
                }
            }

            // 4. 仅第三方中转在后缀补全未命中时回退检查 /api/health（不附带 Authorization 以减少 CORS 预检阻塞）
            if (!options.isProxy && !signal?.aborted) {
                try {
                    const healthUrl = `${new URL(serverUrl).origin}/api/health`;
                    const res = await this._httpClient.ping(healthUrl, {
                        transport,
                        signal,
                        timeoutMs: 4000,
                    });
                    if (res.isTransportDiagnostic) {
                        return this.formatPingFailure(res);
                    }
                    if (res.ok) {
                        return { status: 'ok', latencyMs: res.latencyMs, message: okMessage(res.latencyMs) };
                    }
                } catch {
                    // 忽略非标准 URL
                }
            }
        }

        return this.formatPingFailure(endpointPing);
    }

    /**
     * 查询 NovelAI 账号订阅等级、Anlas 与能量额度（官方直连受 api.novelai.net CORS 限制时容错回退）。
     */
    public async fetchSubscriptionInfo(signal?: AbortSignal): Promise<NovelAISubscriptionInfo> {
        if (this._isThirdParty()) {
            return {
                supported: false,
                ok: false,
                summary: '第三方兼容中转暂不支持 NovelAI 官方账户额度查询',
            };
        }

        const config = this._getConfig();
        if (!config?.apiKey) {
            return {
                supported: true,
                ok: false,
                summary: '未配置 NovelAI API Key',
            };
        }

        const isOfficial = this._isOfficial();
        const serverUrl = this.getServerUrl();
        if (!isOfficial && !serverUrl) {
            return {
                supported: true,
                ok: false,
                summary: '未填写 NovelAI 反代地址',
            };
        }

        const subscriptionUrl = resolveNovelAISubscriptionEndpoint(serverUrl, isOfficial);
        const transport = this.getTransport();
        try {
            const response = await this.fetchWithTransport(
                subscriptionUrl,
                {
                    method: 'GET',
                    headers: {
                        Authorization: `Bearer ${config.apiKey}`,
                        Accept: 'application/json',
                    },
                    timeoutMs: 4000,
                    retries: 0,
                    signal,
                },
                transport
            );

            if (!response || typeof response.json !== 'function') {
                return {
                    supported: true,
                    ok: false,
                    unavailable: true,
                    summary: '暂未获取到订阅额度响应',
                };
            }

            const raw = (await response.json()) as Record<string, unknown>;
            if (!raw || typeof raw !== 'object') {
                return {
                    supported: true,
                    ok: false,
                    unavailable: true,
                    summary: '订阅额度返回格式异常',
                };
            }
            return formatNovelAISubscriptionSummary(raw);
        } catch (err: unknown) {
            rethrowIfAborted(err, signal);
            if (err instanceof HttpError) {
                if (err.isTransportDiagnostic) {
                    return {
                        supported: true,
                        ok: false,
                        unavailable: true,
                        summary: resolveHttpErrorMessage(err),
                    };
                }
                if (err.isAuthError || err.status === 401 || err.status === 403) {
                    return {
                        supported: true,
                        ok: false,
                        isAuthError: true,
                        summary: `NovelAI API Key 无效或已过期 (HTTP ${err.status}${err.status === 400 ? '，由酒馆代理从 401 改写' : ''})`,
                    };
                }
                return {
                    supported: true,
                    ok: false,
                    unavailable: true,
                    summary: `额度接口暂不可用 (HTTP ${err.status})`,
                };
            }

            const isTimeoutError = err instanceof DOMException && err.name === 'TimeoutError';
            const isParseError = err instanceof SyntaxError;

            // 仅当 browser direct 请求官方 https://api.novelai.net/user/subscription 且非超时/解析错误时，才归因为 CORS 限制
            if (transport === 'direct' && isOfficial && !isTimeoutError && !isParseError) {
                return {
                    supported: true,
                    ok: false,
                    corsBlocked: true,
                    summary:
                        '浏览器直连受限于 api.novelai.net 跨域策略，无法读取账号额度（不影响直连出图；切至「酒馆代理」或使用支持跨域的「NovelAI 反代」可查看额度）',
                };
            }

            return {
                supported: true,
                ok: false,
                unavailable: true,
                summary: isTimeoutError
                    ? '订阅额度查询超时'
                    : err instanceof Error
                      ? err.message
                      : '订阅额度查询失败',
            };
        }
    }

    private async _fetchSubscriptionSafe(
        signal?: AbortSignal
    ): Promise<NovelAISubscriptionInfo | { aborted: true }> {
        try {
            return await this.fetchSubscriptionInfo(signal);
        } catch (err: unknown) {
            if (
                signal?.aborted ||
                (err instanceof DOMException && err.name === 'AbortError')
            ) {
                return { aborted: true };
            }
            return {
                supported: true,
                ok: false,
                unavailable: true,
                summary: err instanceof Error ? err.message : '订阅额度查询失败',
            };
        }
    }

    /**
     * 检查 NovelAI 服务连通性（官方与反代在连通后按通道尝试轻量校验密钥与订阅额度）。
     *
     * @param signal 中止信号
     */
    public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult> {
        const config = this._getConfig();
        const transport = this.getTransport();

        if (this._isOfficial()) {
            if (!config?.apiKey) {
                return { status: 'error', message: '未配置 NovelAI API Key' };
            }
            const officialEndpoint = resolveNovelAIEndpoint(NOVELAI_IMAGE_HOST);
            const pingResult = await this._httpClient.ping(officialEndpoint, {
                transport,
                signal,
                timeoutMs: 5000,
                headers: { Authorization: `Bearer ${config.apiKey}` },
            });
            if (signal?.aborted) {
                return { status: 'error', message: '连接测试已取消' };
            }

            if (
                pingResult.isTransportDiagnostic ||
                pingResult.isAuthError ||
                pingResult.status === 401 ||
                pingResult.status === 403
            ) {
                return this.formatPingFailure(pingResult, 'NovelAI API Key 无效或已过期');
            }

            if (
                pingResult.ok ||
                (pingResult.status !== undefined &&
                    NOVELAI_REACHABLE_ERROR_STATUSES.has(pingResult.status))
            ) {
                const sub = await this._fetchSubscriptionSafe(signal);
                if ('aborted' in sub) {
                    return { status: 'error', message: '连接测试已取消' };
                }
                if (sub.isAuthError) {
                    return { status: 'error', latencyMs: pingResult.latencyMs, message: sub.summary };
                }
                const message = sub.ok
                    ? `NovelAI 官方接口可达 (${pingResult.latencyMs ?? '-'}ms) · ${sub.summary}`
                    : `NovelAI 官方生图接口可达 (${pingResult.latencyMs ?? '-'}ms)，密钥将在生图时校验`;
                return {
                    status: 'ok',
                    latencyMs: pingResult.latencyMs,
                    message,
                };
            }

            const unreachableHint =
                transport === 'relay'
                    ? '无法经由酒馆代理连接 NovelAI 官方服务（请确认 SillyTavern enableCorsProxy 已开启且服务端网络可访问 image.novelai.net）'
                    : detectHostRuntime().supportsRelayProxy
                        ? '无法直连 NovelAI 官方域名（可能受跨域或网络限制，可在「插件设置」切换为“酒馆代理”或改用「NovelAI 反代」/「第三方中转」）'
                        : '无法直连 NovelAI 官方域名（可能受跨域或网络限制，当前 TauriTavern 不支持酒馆代理，请改用支持跨域的「NovelAI 反代」或「第三方中转」）';

            const failureMessage =
                pingResult.status !== undefined
                    ? pingResult.error || `连接失败 (HTTP ${pingResult.status})`
                    : pingResult.error
                      ? `${unreachableHint}（${pingResult.error}）`
                      : unreachableHint;

            return {
                status: 'error',
                latencyMs: pingResult.latencyMs,
                message: failureMessage,
            };
        }

        const isProxy = this._isProxy();
        const serverUrl = this.getServerUrl();
        if (!serverUrl) {
            return {
                status: 'error',
                message: isProxy ? '未填写 NovelAI 反代地址' : '未填写第三方服务地址',
            };
        }
        if (!config?.apiKey) {
            return { status: 'error', message: '未配置 API Key' };
        }

        const endpointResult = await this._checkRemoteEndpointHealth(
            serverUrl,
            config.apiKey,
            transport,
            signal,
            { isProxy }
        );
        if (endpointResult.status === 'ok' && isProxy) {
            const sub = await this._fetchSubscriptionSafe(signal);
            if ('aborted' in sub) {
                return { status: 'error', message: '连接测试已取消' };
            }
            if (sub.isAuthError) {
                return { status: 'error', latencyMs: endpointResult.latencyMs, message: sub.summary };
            }
            if (sub.ok) {
                return {
                    status: 'ok',
                    latencyMs: endpointResult.latencyMs,
                    message: `NovelAI 反代接口可达 (${endpointResult.latencyMs ?? '-'}ms) · ${sub.summary}`,
                };
            }
        }
        return endpointResult;
    }

    private async _postGenerateWithRetry(
        generateUrl: string,
        apiKey: string,
        requestBody: Record<string, unknown>,
        startTime: number,
        maxTimeoutMs: number,
        transport: ReturnType<NovelAIProvider['getTransport']>,
        signal?: AbortSignal
    ): Promise<Response> {
        const maxRateLimitRetries = 2;
        for (let attempt = 0; ; attempt++) {
            const elapsedMs = Math.max(0, Date.now() - startTime);
            const remainingTimeoutMs = maxTimeoutMs - elapsedMs;
            if (remainingTimeoutMs <= 0) {
                throw formatNovelAIGenerateError(
                    new DOMException('Timeout', 'TimeoutError'),
                    this.formatProviderHttpError.bind(this)
                );
            }
            try {
                return await this.fetchWithTransport(
                    generateUrl,
                    {
                        method: 'POST',
                        headers: this._buildAuthHeaders(apiKey),
                        body: JSON.stringify(requestBody),
                        timeoutMs: Math.min(maxTimeoutMs, remainingTimeoutMs),
                        retries: 0,
                        signal,
                    },
                    transport
                );
            } catch (err: unknown) {
                rethrowIfAborted(err, signal);
                if (
                    err instanceof HttpError &&
                    err.status === 429 &&
                    attempt < maxRateLimitRetries &&
                    !err.isTransportDiagnostic
                ) {
                    const backoffMs = resolveNovelAIRateLimitBackoffMs(attempt, err.details);
                    logger.warn(
                        `NovelAI 触发速率限制 (HTTP 429)，${Math.round(backoffMs)}ms 后执行第 ${attempt + 1}/${maxRateLimitRetries} 次退避重试`
                    );
                    await this.sleep(backoffMs, signal);
                    continue;
                }
                throw formatNovelAIGenerateError(err, this.formatProviderHttpError.bind(this));
            }
        }
    }

    /**
     * 执行 NovelAI 图像生成任务。
     *
     * @remarks
     * 向服务端提交生成请求，并统一解包官方 ZIP 流（STORE / Deflate）、第三方中转 JSON（Base64 / URL）或直出图像二进制流。
     *
     * @param request 生图请求参数
     * @param signal 中止信号
     * @returns 包含图像 Blob 与生成元数据的生成结果
     */
    public async generate(
        request: GenerationRequest,
        signal?: AbortSignal
    ): Promise<GenerationResult> {
        if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const startTime = Date.now();
        const config = this._getConfig();

        // 1. 校验凭据与服务地址
        if (!config?.apiKey) {
            throw new Error('未配置 NovelAI API Key，请在设置中填写');
        }
        if (!this._isOfficial() && !this.getServerUrl()) {
            throw new Error(
                this._isProxy()
                    ? '未填写 NovelAI 反代地址，请在设置中填写'
                    : '未填写第三方服务地址，请在设置中填写'
            );
        }

        const transport = this.getTransport();
        const params = request.parameters ?? {};
        const maxTimeoutMs = this.getTimeoutMs();

        // 2. 读取激活的生图参数预设（优先使用队列快照固定的 drawingPresetId）
        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>(params);

        // 3. 解析提示词与模型规格
        const resolvedPrompt = request.prompt;
        const resolvedNegative = request.negativePrompt || '';
        const resolvedModel = resolveNovelAIModelName(params, drawingPreset);

        // 架构分流：V3 按传统扁平参数组装，其余（V4 / V4.5 / V5 及无法识别的第三方模型）按 V4+ 结构化参数组装
        const modelFamily = resolveNovelAIModelFamily(resolvedModel);
        const isV4OrHigher = modelFamily !== 'v3';

        // 解析 [Base] / [Char] 多角色区块；当存在 promptSegments 时仅将 preset 前后缀合并进主画面 [Base]
        const slotSource = request.promptSegments?.body ?? resolvedPrompt;
        const slotBlocks = parseNovelAISlotBlocks(slotSource);
        const slotPrefix = request.promptSegments?.prefix || '';
        const slotSuffix = request.promptSegments?.suffix || '';

        let effectiveBasePrompt = resolvedPrompt;
        let resolvedCharCaptions: readonly string[] = [];

        if (slotBlocks.hasMarkers) {
            if (isV4OrHigher) {
                let mergedBase = slotBlocks.baseCaption;
                if (request.promptSegments) {
                    if (slotPrefix) {
                        mergedBase = joinPromptSegment(slotPrefix, mergedBase);
                    }
                    if (slotSuffix) {
                        mergedBase = joinPromptSegment(mergedBase, slotSuffix);
                    }
                }
                effectiveBasePrompt = mergedBase;
                resolvedCharCaptions = slotBlocks.charCaptions;
            } else {
                // V3 等不支持独立角色区块的模型：按顺序展平所有区块，避免原样传出字面 [Base]/[Char] 标记
                const flatParts = request.promptSegments
                    ? [slotPrefix, slotBlocks.baseCaption, ...slotBlocks.charCaptions, slotSuffix]
                    : [slotBlocks.baseCaption, ...slotBlocks.charCaptions];
                effectiveBasePrompt = flatParts
                    .filter((part) => Boolean(part && part.trim()))
                    .reduce((acc, part) => (acc ? joinPromptSegment(acc, part) : part.trim()), '');
            }
        }

        const metadataPrompt =
            isV4OrHigher && slotBlocks.hasMarkers && resolvedCharCaptions.length > 0
                ? [
                      effectiveBasePrompt ? `[Base]\n${effectiveBasePrompt}` : '',
                      ...resolvedCharCaptions.map((caption) => `[Char]\n${caption}`),
                  ]
                      .filter(Boolean)
                      .join('\n')
                : effectiveBasePrompt;

        // 4. 将分辨率尺寸按 64 像素整数倍取整
        const rawWidth = (params.width ?? drawingPreset?.width ?? 832) as number;
        const rawHeight = (params.height ?? drawingPreset?.height ?? 1216) as number;
        const resolvedWidth = alignTo64(rawWidth);
        const resolvedHeight = alignTo64(rawHeight);

        const resolvedSteps = (params.steps ?? drawingPreset?.steps ?? 28) as number;
        const resolvedCfgScale = (params.cfgScale ?? drawingPreset?.cfgScale ?? 5.0) as number;
        const resolvedSampler = (params.samplerName ?? drawingPreset?.samplerName ?? 'k_euler_ancestral') as string;
        const rawScheduler = (params.scheduler ?? drawingPreset?.scheduler ?? '') as string;
        const rawSeed = params.seed ?? drawingPreset?.seed;
        const resolvedSeed =
            typeof rawSeed === 'number' && Number.isFinite(rawSeed) && rawSeed >= 0
                ? Math.floor(rawSeed)
                : Math.floor(Math.random() * 2 ** 32);

        const rawQualityToggle = params.qualityToggle ?? drawingPreset?.qualityToggle;
        const rawUcPreset = (params.ucPreset ?? drawingPreset?.ucPreset) as NovelAIUcPreset | undefined;
        const rawCfgRescale = (params.cfgRescale ?? drawingPreset?.cfgRescale) as number | undefined;
        const smeaMode = (params.smeaMode ?? drawingPreset?.smeaMode ?? 'smea_dyn') as string;
        const decrisper = Boolean(params.decrisper ?? drawingPreset?.decrisper);
        const variety = Boolean(params.variety ?? drawingPreset?.variety);
        const rawV5Effort = (params.v5Effort ?? drawingPreset?.v5Effort) as NovelAIV5Effort | undefined;
        const straightAlpha = Boolean(params.straightAlpha ?? drawingPreset?.straightAlpha);

        // 5. 按 V3 / V4-V4.5 / V5 三代协议组装 NovelAI 请求体
        const built = buildNovelAIRequestPayload({
            resolvedModel,
            effectiveBasePrompt,
            resolvedNegative,
            resolvedCharCaptions: isV4OrHigher ? resolvedCharCaptions : [],
            width: resolvedWidth,
            height: resolvedHeight,
            steps: resolvedSteps,
            cfgScale: resolvedCfgScale,
            sampler: resolvedSampler,
            scheduler: rawScheduler.trim(),
            seed: resolvedSeed,
            qualityToggle: rawQualityToggle === undefined ? undefined : Boolean(rawQualityToggle),
            ucPreset: rawUcPreset,
            cfgRescale: rawCfgRescale,
            smeaMode,
            decrisper,
            variety,
            v5Effort: rawV5Effort,
            straightAlpha,
            thirdPartyToken: this._isThirdParty() ? config.apiKey : undefined,
        });

        // 6. 发起 HTTP 生图请求（含 429 限流有限次数退避重试与明确中文报错）
        const serverUrl = this.getServerUrl();
        const generateUrl = resolveNovelAIEndpoint(serverUrl);
        const response = await this._postGenerateWithRetry(
            generateUrl,
            config.apiKey,
            built.requestBody,
            startTime,
            maxTimeoutMs,
            transport,
            signal
        );

        // 7. 解包响应数据（官方与官方反代仅解包 ZIP；第三方中转额外支持 JSON Base64/图片外链及直出图像二进制流）
        const arrayBuffer = await response.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        const contentTypeHeader = response.headers?.get ? response.headers.get('content-type') : '';
        const contentType = (contentTypeHeader || '').toLowerCase();
        const bodyType = detectResponseBodyType(bytes, contentType);
        const isThirdParty = this._isThirdParty();
        let blob: Blob;

        if (bodyType === 'zip') {
            // 兼容官方 STORE 与第三方流式 Data Descriptor + Deflate ZIP
            blob = await extractImageFromZip(arrayBuffer, 'image/png');
        } else if (isThirdParty && bodyType === 'json') {
            let json: NovelAIGatewayResponse;
            try {
                const text = new TextDecoder('utf-8').decode(bytes);
                json = JSON.parse(text) as NovelAIGatewayResponse;
            } catch {
                throw new Error('NovelAI 响应 JSON 解析失败');
            }

            // 1. 优先提取 Base64 图像数据（仅第三方中转 custom 模式启用）
            const firstData = Array.isArray(json.data) ? json.data[0] : undefined;
            const b64Candidate =
                json.b64_json ||
                json.image ||
                firstData?.b64_json ||
                firstData?.image ||
                (Array.isArray(json.images) ? json.images[0] : undefined);

            if (typeof b64Candidate === 'string' && b64Candidate.length > 50) {
                const mime = b64Candidate.startsWith('data:image/jpeg') ? 'image/jpeg' : 'image/png';
                blob = base64ToBlob(b64Candidate, mime);
            } else {
                // 2. 检查图片 Data URI 或外链 URL
                const imageUrl =
                    json.url ||
                    json.image_url ||
                    (Array.isArray(json.data) ? json.data[0]?.url : json.data?.url);
                if (typeof imageUrl === 'string' && imageUrl.startsWith('data:image/')) {
                    blob = base64ToBlob(imageUrl, 'image/png');
                } else if (typeof imageUrl === 'string' && imageUrl.startsWith('http')) {
                    blob = await fetchSecondaryImageBlob({
                        imageUrl,
                        startTime,
                        maxTimeoutMs,
                        serviceLabel: 'NovelAI',
                        transport,
                        signal,
                        fetchWithTransport: (u, init, t) => this.fetchWithTransport(u, init, t),
                        onHttpError: (err) =>
                            formatNovelAIGenerateError(err, this.formatProviderHttpError.bind(this)),
                    });
                } else {
                    const errorMsg = extractGatewayErrorMessage(json);
                    if (errorMsg) {
                        throw new Error(`NovelAI 接口异常: ${errorMsg}`);
                    }
                    throw new Error('NovelAI 响应未包含有效图像数据');
                }
            }
        } else if (isThirdParty && bodyType === 'image') {
            // 直接返回图像二进制流 (PNG / JPEG / WebP 等)
            const mimeType = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/png';
            blob = new Blob([arrayBuffer], { type: mimeType });
        } else {
            if (!isThirdParty && bodyType === 'json') {
                try {
                    const text = new TextDecoder('utf-8').decode(bytes);
                    const errorMsg = extractGatewayErrorMessage(JSON.parse(text));
                    if (errorMsg) {
                        throw new Error(`NovelAI 接口异常: ${errorMsg}`);
                    }
                } catch (err: unknown) {
                    if (err instanceof Error && err.message.startsWith('NovelAI 接口异常:')) {
                        throw err;
                    }
                }
            }
            const rawText = new TextDecoder('utf-8')
                .decode(bytes.slice(0, 512))
                .replace(/<[^>]+>/g, ' ')
                .replace(/\s+/g, ' ')
                .trim();
            const snippet = rawText ? `: ${rawText.slice(0, 120)}` : '';
            throw new Error(
                isThirdParty
                    ? `NovelAI 响应格式异常（非有效 ZIP 或图像数据）${snippet}`
                    : `NovelAI 响应格式异常（非有效 ZIP 数据）${snippet}`
            );
        }

        blob = await ensureValidImageBlob(blob, 'NovelAI');

        // 8. 装配生成元数据
        const durationMs = Date.now() - startTime;
        const metadata: ImageGenerationMetadata = {
            prompt: metadataPrompt,
            negativePrompt: resolvedNegative || undefined,
            seed: resolvedSeed,
            sampler: built.effectiveSampler,
            scheduler: built.effectiveScheduler,
            steps: built.effectiveSteps,
            cfgScale: resolvedCfgScale,
            qualityToggle: built.resolvedQualityToggle,
            ucPreset: built.resolvedUcPreset,
            cfgRescale: built.effectiveCfgRescale,
            smeaMode: built.resolvedSmeaMode,
            decrisper: built.resolvedDecrisper,
            variety: built.resolvedVariety,
            skipCfgAboveSigma: built.skipCfgAboveSigma,
            v5Effort: built.resolvedV5Effort,
            straightAlpha: built.resolvedStraightAlpha,
            engine: 'novelai',
            mode: 'txt2img',
            durationMs,
            baseModel: built.effectiveBaseModel,
            width: resolvedWidth,
            height: resolvedHeight,
        };

        return {
            blob,
            metadata,
        };
    }
}
