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
import {
    BaseGenerationProvider,
    DEFAULT_REACHABLE_ERROR_STATUSES,
    type BaseProviderOptions,
} from '../base-provider';
import {
    fetchSecondaryImageBlob,
    resolveImageMimeFromOutputFormat,
} from '../cloud-provider-utils';
import {
    base64ToBlob,
    decodeBase64ToBytes,
    detectHostRuntime,
    ensureValidImageBlob,
    formatUnexpectedBodyPreview,
    HttpError,
    probeTargetWithPostFallback,
    resolveHttpErrorMessage,
    unwrapBinaryResponseEncoding,
} from '../../util/http-client';
import { detectImageMimeFromBytes } from '../../util/image-metadata';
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
    isNovelAITokenFieldRejectedError,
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
    isNovelAITokenFieldRejectedError,
    resolveNovelAIEndpoint,
    resolveNovelAISubscriptionEndpoint,
    type BuiltNovelAIRequestPayload,
    type NovelAIRequestPayloadInput,
    type NovelAISubscriptionInfo,
    extractImageFromZip,
};

/** 声明式 NovelAI 三档服务能力描述（以数据替代各处条件分叉） */
interface NovelAIServiceProfile {
    readonly id: string;
    readonly useFixedOfficialHost: boolean;
    readonly emptyServerUrlMessage?: string;
    readonly urlLabel: string;
    readonly querySubscription: boolean;
    readonly bodyTokenMode: 'never' | 'send-with-fallback';
    readonly allowDirectMedia: boolean;
    readonly authProbeAsWarning: boolean;
    readonly reachableOkLabel: string;
    readonly suffixCandidates: readonly string[];
    readonly allowApiHealthFallback: boolean;
}

const NOVELAI_SERVICE_PROFILES: Readonly<Record<string, NovelAIServiceProfile>> = {
    [NOVELAI_OFFICIAL_SERVICE_ID]: {
        id: NOVELAI_OFFICIAL_SERVICE_ID,
        useFixedOfficialHost: true,
        urlLabel: 'NovelAI 官方服务',
        querySubscription: true,
        bodyTokenMode: 'never',
        allowDirectMedia: false,
        authProbeAsWarning: false,
        reachableOkLabel: 'NovelAI 官方接口',
        suffixCandidates: [],
        allowApiHealthFallback: false,
    },
    [NOVELAI_PROXY_SERVICE_ID]: {
        id: NOVELAI_PROXY_SERVICE_ID,
        useFixedOfficialHost: false,
        emptyServerUrlMessage: '未填写 NovelAI 反代地址',
        urlLabel: 'NovelAI 反代',
        querySubscription: true,
        bodyTokenMode: 'never',
        allowDirectMedia: true,
        authProbeAsWarning: false,
        reachableOkLabel: 'NovelAI 反代接口',
        suffixCandidates: [NOVELAI_GENERATE_ENDPOINT],
        allowApiHealthFallback: false,
    },
    [NOVELAI_CUSTOM_SERVICE_ID]: {
        id: NOVELAI_CUSTOM_SERVICE_ID,
        useFixedOfficialHost: false,
        emptyServerUrlMessage: '未填写第三方服务地址',
        urlLabel: '第三方服务',
        querySubscription: false,
        bodyTokenMode: 'send-with-fallback',
        allowDirectMedia: true,
        authProbeAsWarning: true,
        reachableOkLabel: '第三方服务接口',
        suffixCandidates: [NOVELAI_GENERATE_ENDPOINT, '/generate-image'],
        allowApiHealthFallback: true,
    },
};

const MAX_REJECTED_BODY_TOKEN_ENDPOINTS = 32;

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
    ) => Error,
    isOfficialService = true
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
        if (err.status === 404 && !isOfficialService) {
            return new Error(
                `NovelAI 生图路由未找到 (HTTP 404)：请检查反代/中转地址路径是否完整，或到连接卡片点击「测试连接」自动识别后缀${detailSuffix}`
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
    /** 记录在严格 Schema 校验下确认不接受请求体 token 字段的第三方接口地址 */
    private readonly _rejectedBodyTokenEndpoints = new Set<string>();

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

    private _getServiceProfile(): NovelAIServiceProfile {
        return (
            NOVELAI_SERVICE_PROFILES[this.getServiceId()] ??
            NOVELAI_SERVICE_PROFILES[NOVELAI_OFFICIAL_SERVICE_ID]
        );
    }

    private _rememberRejectedBodyTokenEndpoint(endpointUrl: string): void {
        if (this._rejectedBodyTokenEndpoints.has(endpointUrl)) {
            return;
        }
        if (this._rejectedBodyTokenEndpoints.size >= MAX_REJECTED_BODY_TOKEN_ENDPOINTS) {
            const oldest = this._rejectedBodyTokenEndpoints.values().next().value;
            if (oldest !== undefined) {
                this._rejectedBodyTokenEndpoints.delete(oldest);
            }
        }
        this._rejectedBodyTokenEndpoints.add(endpointUrl);
    }

    /**
     * 获取 NovelAI 服务基础地址。
     *
     * @remarks
     * 1. 官方服务商恒为官方图像服务地址 (https://image.novelai.net)，忽略配置中的地址；
     * 2. 官方反代与第三方中转读取配置中心的自填地址，未填写时返回空字符串；
     * 3. 自动规整首尾空白与末尾斜杠以确保 URL 拼接的一致性。
     */
    public getServerUrl(): string {
        const profile = this._getServiceProfile();
        if (profile.useFixedOfficialHost) {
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
        profile: NovelAIServiceProfile
    ): Promise<ProviderHealthResult> {
        const okMessage = (ms?: number): string =>
            `${profile.reachableOkLabel}可达 (${ms ?? '-'}ms)，密钥将在生图时校验`;
        const warningAuthMessage = (ms?: number): string =>
            `${profile.reachableOkLabel}可达 (${ms ?? '-'}ms)，但鉴权返回 HTTP 401/403；若确认密钥无误可尝试直接生图，或核对 API Key`;

        const probeStartTime = Date.now();
        const totalProbeBudgetMs = 8000;
        const nextStepTimeoutMs = (): number =>
            Math.max(1500, Math.min(4000, totalProbeBudgetMs - (Date.now() - probeStartTime)));

        const primaryUrl = resolveNovelAIEndpoint(serverUrl);
        const bearerHeaders = { Authorization: `Bearer ${apiKey}` };
        const postHeaders = this._buildAuthHeaders(apiKey);
        const sendBodyToken = profile.bodyTokenMode === 'send-with-fallback' && Boolean(apiKey);
        const postBody = sendBodyToken ? JSON.stringify({ token: apiKey }) : '{}';

        // 1. 主目标先执行 GET 探针；遇 404（或体鉴权模式遇非 WAF 401）时在剩余超时预算内补发一次 POST
        const endpointPing = await probeTargetWithPostFallback(this._httpClient, primaryUrl, {
            transport,
            signal,
            timeoutMs: 4000,
            headers: bearerHeaders,
            postHeaders,
            postBody,
            shouldFallback: (getRes) =>
                getRes.status === 404 || (sendBodyToken && getRes.status === 401),
        });
        if (signal?.aborted) {
            return { status: 'error', message: '连接测试已取消' };
        }

        const primaryOutcome = this.classifyProbeResult(endpointPing, {
            reachableStatuses: DEFAULT_REACHABLE_ERROR_STATUSES,
            okMessage,
            authMessagePrefix: 'API Key 无效或无权访问',
            treatAuthErrorAsWarning: profile.authProbeAsWarning,
            warningAuthMessage,
        });
        if (primaryOutcome.kind !== 'try_fallback') {
            return primaryOutcome.result;
        }

        // 2. 主地址返回 404 时，对已知 POST 生图候选后缀直接发起 POST 校验并推荐完整地址
        if (endpointPing.status === 404 && !signal?.aborted && profile.suffixCandidates.length > 0) {
            const trimmedBase = serverUrl.trim().replace(/\/+$/, '');
            const alreadyHasSuffix = profile.suffixCandidates.some((suffix) =>
                trimmedBase.endsWith(suffix)
            );
            if (!alreadyHasSuffix) {
                for (const suffix of profile.suffixCandidates) {
                    if (signal?.aborted) {
                        return { status: 'error', message: '连接测试已取消' };
                    }
                    const candidateUrl = `${trimmedBase}${suffix}`;
                    if (candidateUrl === primaryUrl) {
                        continue;
                    }
                    const candidatePing = await this._httpClient.ping(candidateUrl, {
                        method: 'POST',
                        headers: postHeaders,
                        body: postBody,
                        transport,
                        signal,
                        timeoutMs: nextStepTimeoutMs(),
                    });
                    if (signal?.aborted) {
                        return { status: 'error', message: '连接测试已取消' };
                    }
                    const candidateOutcome = this.classifyProbeResult(candidatePing, {
                        reachableStatuses: DEFAULT_REACHABLE_ERROR_STATUSES,
                        okMessage,
                        authMessagePrefix: 'API Key 无效或无权访问',
                        treatAuthErrorAsWarning: profile.authProbeAsWarning,
                        warningAuthMessage,
                    });
                    if (candidateOutcome.kind === 'reachable') {
                        return {
                            status: 'error',
                            latencyMs: candidatePing.latencyMs,
                            suggestedUrl: candidateUrl,
                            message: `检测到可用地址: ${candidateUrl}`,
                        };
                    }
                    if (candidateOutcome.kind === 'error' || candidateOutcome.kind === 'auth_error') {
                        return candidateOutcome.result;
                    }
                }
            }

            // 3. 第三方中转在生图后缀均未命中时，补充检查通用 /api/health 状态接口（标记 warning 以提示核对生图路径）
            if (profile.allowApiHealthFallback && !signal?.aborted) {
                try {
                    const healthUrl = `${new URL(serverUrl).origin}/api/health`;
                    const healthPing = await this._httpClient.ping(healthUrl, {
                        transport,
                        signal,
                        timeoutMs: nextStepTimeoutMs(),
                    });
                    if (healthPing.isTransportDiagnostic) {
                        return this.formatPingFailure(healthPing);
                    }
                    if (healthPing.ok) {
                        return {
                            status: 'ok',
                            warning: true,
                            latencyMs: healthPing.latencyMs,
                            message: `第三方健康接口可达 (${healthPing.latencyMs ?? '-'}ms)，但常见生图后缀均返回 404，请确认服务地址中的自定义生图路径`,
                        };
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
        const profile = this._getServiceProfile();
        if (!profile.querySubscription) {
            return {
                supported: false,
                ok: false,
                summary: '第三方兼容中转暂不支持 NovelAI 官方账户额度查询',
            };
        }

        const config = this._getConfig();
        const apiKey = config?.apiKey?.trim() || '';
        if (!apiKey) {
            return {
                supported: true,
                ok: false,
                summary: '未配置 NovelAI API Key',
            };
        }

        const serverUrl = this.getServerUrl();
        if (!profile.useFixedOfficialHost && !serverUrl) {
            return {
                supported: true,
                ok: false,
                summary: profile.emptyServerUrlMessage || '未填写 NovelAI 反代地址',
            };
        }

        const subscriptionUrl = resolveNovelAISubscriptionEndpoint(
            serverUrl,
            profile.useFixedOfficialHost
        );
        const transport = this.getTransport();
        try {
            const response = await this.fetchWithTransport(
                subscriptionUrl,
                {
                    method: 'GET',
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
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
            if (transport === 'direct' && profile.useFixedOfficialHost && !isTimeoutError && !isParseError) {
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
        const apiKey = config?.apiKey?.trim() || '';
        const transport = this.getTransport();
        const profile = this._getServiceProfile();

        if (profile.useFixedOfficialHost) {
            if (!apiKey) {
                return { status: 'error', message: '未配置 NovelAI API Key' };
            }
            const officialEndpoint = resolveNovelAIEndpoint(NOVELAI_IMAGE_HOST);
            const pingResult = await this._httpClient.ping(officialEndpoint, {
                transport,
                signal,
                timeoutMs: 5000,
                headers: { Authorization: `Bearer ${apiKey}` },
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
                    DEFAULT_REACHABLE_ERROR_STATUSES.has(pingResult.status))
            ) {
                const sub = await this._fetchSubscriptionSafe(signal);
                if ('aborted' in sub) {
                    return { status: 'error', message: '连接测试已取消' };
                }
                if (sub.isAuthError) {
                    return { status: 'error', latencyMs: pingResult.latencyMs, message: sub.summary };
                }
                const message = sub.ok
                    ? `${profile.reachableOkLabel}可达 (${pingResult.latencyMs ?? '-'}ms) · ${sub.summary}`
                    : `${profile.reachableOkLabel}可达 (${pingResult.latencyMs ?? '-'}ms)，密钥将在生图时校验`;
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

        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: profile.emptyServerUrlMessage || '未填写服务地址',
            label: profile.urlLabel,
            example: 'https://example.com',
        });
        if (!urlCheck.ok) {
            return { status: 'error', message: urlCheck.message };
        }
        if (!apiKey) {
            return { status: 'error', message: '未配置 API Key' };
        }

        const endpointResult = await this._checkRemoteEndpointHealth(
            urlCheck.url,
            apiKey,
            transport,
            signal,
            profile
        );
        if (endpointResult.status === 'ok' && !endpointResult.warning && profile.querySubscription) {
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
                    message: `${profile.reachableOkLabel}可达 (${endpointResult.latencyMs ?? '-'}ms) · ${sub.summary}`,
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
        profile: NovelAIServiceProfile,
        signal?: AbortSignal
    ): Promise<Response> {
        const maxRateLimitRetries = 2;
        let activeBody = requestBody;
        let tokenFallbackUsed = false;

        for (let attempt = 0; ; ) {
            const elapsedMs = Math.max(0, Date.now() - startTime);
            const remainingTimeoutMs = maxTimeoutMs - elapsedMs;
            if (remainingTimeoutMs <= 0) {
                throw formatNovelAIGenerateError(
                    new DOMException('Timeout', 'TimeoutError'),
                    this.formatProviderHttpError.bind(this),
                    profile.useFixedOfficialHost
                );
            }
            try {
                return await this.fetchWithTransport(
                    generateUrl,
                    {
                        method: 'POST',
                        headers: this._buildAuthHeaders(apiKey),
                        body: JSON.stringify(activeBody),
                        timeoutMs: Math.min(maxTimeoutMs, remainingTimeoutMs),
                        retries: 0,
                        signal,
                    },
                    transport
                );
            } catch (err: unknown) {
                rethrowIfAborted(err, signal);
                if (
                    !tokenFallbackUsed &&
                    profile.bodyTokenMode === 'send-with-fallback' &&
                    Object.prototype.hasOwnProperty.call(activeBody, 'token') &&
                    isNovelAITokenFieldRejectedError(err)
                ) {
                    tokenFallbackUsed = true;
                    this._rememberRejectedBodyTokenEndpoint(generateUrl);
                    const strippedBody = { ...activeBody };
                    delete strippedBody.token;
                    activeBody = strippedBody;
                    logger.info(
                        `NovelAI 中转接口 [${generateUrl}] 拒绝请求体 token 字段，已自动切换为仅 Bearer 请求头重试`
                    );
                    continue;
                }
                if (
                    err instanceof HttpError &&
                    err.status === 429 &&
                    attempt < maxRateLimitRetries &&
                    !err.isTransportDiagnostic
                ) {
                    const rawBackoffMs = resolveNovelAIRateLimitBackoffMs(attempt, err.details);
                    const remainingAfterFailMs = Math.max(0, maxTimeoutMs - (Date.now() - startTime));
                    if (remainingAfterFailMs <= 0) {
                        throw formatNovelAIGenerateError(
                            new DOMException('Timeout', 'TimeoutError'),
                            this.formatProviderHttpError.bind(this),
                            profile.useFixedOfficialHost
                        );
                    }
                    const sleepMs = Math.min(rawBackoffMs, remainingAfterFailMs);
                    logger.warn(
                        `NovelAI 触发速率限制 (HTTP 429)，${Math.round(sleepMs)}ms 后执行第 ${attempt + 1}/${maxRateLimitRetries} 次退避重试`
                    );
                    await this.sleep(sleepMs, signal);
                    attempt++;
                    continue;
                }
                throw formatNovelAIGenerateError(
                    err,
                    this.formatProviderHttpError.bind(this),
                    profile.useFixedOfficialHost
                );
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
        const apiKey = config?.apiKey?.trim() || '';
        const profile = this._getServiceProfile();

        // 1. 校验凭据与服务地址
        if (!apiKey) {
            throw new Error('未配置 NovelAI API Key，请在设置中填写');
        }
        let resolvedBaseUrl = NOVELAI_IMAGE_HOST;
        if (!profile.useFixedOfficialHost) {
            const urlCheck = this.validateServerUrl(this.getServerUrl(), {
                emptyMessage: `${profile.emptyServerUrlMessage || '未填写服务地址'}，请在设置中填写`,
                label: profile.urlLabel,
                example: 'https://example.com',
            });
            if (!urlCheck.ok) {
                throw new Error(urlCheck.message);
            }
            resolvedBaseUrl = urlCheck.url;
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
        const generateUrl = resolveNovelAIEndpoint(resolvedBaseUrl);
        const includeBodyToken =
            profile.bodyTokenMode === 'send-with-fallback' &&
            !this._rejectedBodyTokenEndpoints.has(generateUrl);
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
            thirdPartyToken: includeBodyToken ? apiKey : undefined,
        });

        // 6. 发起 HTTP 生图请求（含严格 Schema 拒 token 降级与 429 有限退避重试）
        const response = await this._postGenerateWithRetry(
            generateUrl,
            apiKey,
            built.requestBody,
            startTime,
            maxTimeoutMs,
            transport,
            profile,
            signal
        );

        // 7. 响应解压边界校验与多格式解包（官方严格解包 ZIP；反代与第三方中转额外支持 JSON 与直出位图）
        const rawArrayBuffer = await response.arrayBuffer();
        const unwrapResult = await unwrapBinaryResponseEncoding(new Uint8Array(rawArrayBuffer));
        if (unwrapResult.kind === 'zstd') {
            throw new Error(
                'NovelAI 响应异常：检测到代理返回了未解压的 Zstandard (zstd) 压缩数据流（前缀 28 B5 2F FD）。请前往「插件设置 -> 连接方式」切换为「浏览器直连」，或检查酒馆代理与上游压缩设置'
            );
        }
        const bytes = unwrapResult.bytes;
        const zipBuffer: ArrayBuffer =
            bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                ? (bytes.buffer as ArrayBuffer)
                : bytes.slice().buffer;
        const contentTypeHeader = response.headers?.get ? response.headers.get('content-type') : '';
        const contentType = (contentTypeHeader || '').toLowerCase();
        const bodyType = detectResponseBodyType(bytes, contentType);
        const allowDirectMedia = profile.allowDirectMedia;
        let blob: Blob;

        if (bodyType === 'zip') {
            // 兼容官方 STORE 与第三方流式 Data Descriptor + Deflate ZIP
            blob = await extractImageFromZip(zipBuffer, 'image/png');
        } else if (allowDirectMedia && bodyType === 'base64-zip') {
            const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').trim();
            const decodedZip = decodeBase64ToBytes(text);
            const decodedBuffer: ArrayBuffer =
                decodedZip.byteOffset === 0 && decodedZip.byteLength === decodedZip.buffer.byteLength
                    ? (decodedZip.buffer as ArrayBuffer)
                    : decodedZip.slice().buffer;
            blob = await extractImageFromZip(decodedBuffer, 'image/png');
        } else if (allowDirectMedia && bodyType === 'base64-image') {
            const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '').trim();
            const mime = resolveImageMimeFromOutputFormat(text);
            blob = base64ToBlob(text, mime);
        } else if (allowDirectMedia && bodyType === 'json') {
            let json: NovelAIGatewayResponse;
            try {
                const text = new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
                json = JSON.parse(text) as NovelAIGatewayResponse;
            } catch {
                throw new Error('NovelAI 响应 JSON 解析失败');
            }

            // 1. 优先提取 Base64 图像数据
            const firstData = Array.isArray(json.data) ? json.data[0] : undefined;
            const b64Candidate =
                json.b64_json ||
                json.image ||
                firstData?.b64_json ||
                firstData?.image ||
                (Array.isArray(json.images) ? json.images[0] : undefined);

            if (typeof b64Candidate === 'string' && b64Candidate.length > 50) {
                const mime = resolveImageMimeFromOutputFormat(b64Candidate);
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
                            formatNovelAIGenerateError(
                                err,
                                this.formatProviderHttpError.bind(this),
                                profile.useFixedOfficialHost
                            ),
                    });
                } else {
                    const errorMsg = extractGatewayErrorMessage(json);
                    if (errorMsg) {
                        throw new Error(`NovelAI 接口异常: ${errorMsg}`);
                    }
                    const topKeys =
                        json && typeof json === 'object' && !Array.isArray(json)
                            ? Object.keys(json).slice(0, 12).join(', ')
                            : typeof json;
                    const keySummary = topKeys ? `，顶层键: [${topKeys}]` : '，响应为空对象';
                    throw new Error(`NovelAI 响应未包含有效图像数据 (HTTP ${response.status}${keySummary})`);
                }
            }
        } else if (allowDirectMedia && bodyType === 'image') {
            const detectedMime = detectImageMimeFromBytes(bytes);
            const fallbackMime =
                contentType.startsWith('image/') && !contentType.includes('svg')
                    ? contentType.split(';')[0].trim()
                    : 'image/png';
            blob = new Blob([zipBuffer], { type: detectedMime || fallbackMime });
        } else {
            if (!allowDirectMedia && bodyType === 'json') {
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
            const preview = formatUnexpectedBodyPreview(bytes, contentTypeHeader || undefined);
            const suffix = preview ? `: ${preview}` : '';
            throw new Error(
                allowDirectMedia
                    ? `NovelAI 响应格式异常（非有效 ZIP 或图像数据）${suffix}`
                    : `NovelAI 响应格式异常（非有效 ZIP 数据）${suffix}`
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
