/**
 * Google Gemini 原生对话与多模态视觉协议客户端 (`GeminiNativeLlmClient`)。
 *
 * @remarks
 * 沿用项目既有 `x-goog-api-key` 请求头鉴权方式：
 * 1. 请求 `POST {apiBase}/models/{model}:generateContent`，支持 `systemInstruction` 与 `inlineData` 图片；
 * 2. 按 Gemini 主版本号区分 `thinkingLevel`（Gemini 3+）与 `thinkingBudget`（Gemini 2.5 及未知模型），中转不支持时先尝试降级再省略重试；
 * 3. 解析响应时自动跳过 `thought: true` 的思考分片；
 * 4. 请求 `GET {apiBase}/models` 发现支持 `generateContent` 的可用模型。
 */

import type {
    LlmChannelConfig,
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    LlmMessage,
    LlmReasoningEffort,
} from '../../domain';
import {
    computeRemainingTimeoutMs,
    httpClient as defaultHttpClient,
    parseJsonResponseSafely,
    type HttpClient,
} from '../../util/http-client';
import {
    buildGeminiHeaders,
    CloudModelListCache,
    normalizeVersionedApiBaseUrl,
    resolveCloudPayloadErrorMessage,
} from '../cloud-provider-utils';
import {
    buildLlmModelCacheKey,
    executeLlmHttpRequest,
    fetchLlmModelsCached,
    isUnsupportedFieldHttpError,
    normalizeLlmRequestError,
    resolveLlmTimeoutMs,
    testLlmEndpointConnection,
    type LlmClient,
    type LlmClientContext,
} from './llm-client';

const CHANNEL_LABEL = 'Gemini 原生';

const GEMINI_BLOCK_FINISH_REASONS = new Set([
    'SAFETY',
    'RECITATION',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
]);

interface GeminiContentPart {
    text?: string;
    thought?: boolean;
    inlineData?: { mimeType?: string; data?: string };
}

interface GeminiGenerateContentResponse {
    candidates?: Array<{
        content?: { parts?: GeminiContentPart[] };
        finishReason?: string;
        finishMessage?: string;
    }>;
    promptFeedback?: {
        blockReason?: string;
        blockReasonMessage?: string;
    };
    usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
    };
}

interface GeminiModelListResponse {
    models?: Array<{
        name?: string;
        supportedGenerationMethods?: string[];
    }>;
    nextPageToken?: string;
}

type GeminiThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH';
type GeminiThinkingConfig =
    | { readonly thinkingLevel: GeminiThinkingLevel }
    | { readonly thinkingBudget: number };

const THINKING_UNSUPPORTED_KEYWORDS = [
    'thinkingconfig',
    'thinkinglevel',
    'thinkingbudget',
    'thinking_level',
    'thinking_budget',
    'thinking',
] as const;

function resolveInitialGeminiThinkingConfig(
    modelId: string,
    effort: LlmReasoningEffort | undefined,
    maxOutputTokens?: number
): GeminiThinkingConfig | undefined {
    if (!effort || effort === 'default') {
        return undefined;
    }

    const normalized = modelId.trim().replace(/^models\//i, '').toLowerCase();
    const versionMatch = /^gemini-(\d+)(?:\.\d+)?(?:-|$)/.exec(normalized);
    const major = versionMatch ? Number(versionMatch[1]) : undefined;
    const isPro = /(?:^|-)pro(?:-|$)/.test(normalized) || normalized.includes('pro');

    if (major !== undefined && major >= 3) {
        const supportsMinimal = major === 3 && !isPro;
        switch (effort) {
            case 'none':
                return { thinkingLevel: supportsMinimal ? 'MINIMAL' : 'LOW' };
            case 'low':
                return { thinkingLevel: 'LOW' };
            case 'medium':
                return { thinkingLevel: 'MEDIUM' };
            case 'high':
            case 'max':
                return { thinkingLevel: 'HIGH' };
        }
    }

    let budget: number;
    switch (effort) {
        case 'none':
            budget = 0;
            break;
        case 'low':
            budget = 1024;
            break;
        case 'medium':
            budget = 4096;
            break;
        case 'high':
            budget = 8192;
            break;
        case 'max':
            budget = 24576;
            break;
    }

    if (budget > 0 && typeof maxOutputTokens === 'number' && Number.isFinite(maxOutputTokens) && maxOutputTokens > 0) {
        const safeCap = Math.max(0, Math.floor(Math.round(maxOutputTokens) * 0.5));
        budget = Math.min(budget, safeCap);
    }

    return { thinkingBudget: budget };
}

function buildGeminiRequestParts(messages: readonly LlmMessage[]): {
    systemTexts: string[];
    contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }>;
} {
    const systemTexts: string[] = [];
    const contents: Array<{ role: 'user' | 'model'; parts: Array<Record<string, unknown>> }> = [];

    for (const msg of messages) {
        if (msg.role === 'system') {
            if (typeof msg.content === 'string') {
                if (msg.content.trim()) systemTexts.push(msg.content);
            } else {
                const text = msg.content
                    .filter((p) => p.type === 'text' && p.text.trim())
                    .map((p) => (p.type === 'text' ? p.text : ''))
                    .join('\n');
                if (text) systemTexts.push(text);
            }
            continue;
        }

        const role: 'user' | 'model' = msg.role === 'assistant' ? 'model' : 'user';
        const parts: Array<Record<string, unknown>> = [];
        if (typeof msg.content === 'string') {
            parts.push({ text: msg.content });
        } else {
            for (const part of msg.content) {
                if (part.type === 'text') {
                    parts.push({ text: part.text });
                } else {
                    parts.push({
                        inlineData: {
                            mimeType: part.mimeType,
                            data: part.base64,
                        },
                    });
                }
            }
        }
        if (parts.length > 0) {
            contents.push({ role, parts });
        }
    }

    return { systemTexts, contents };
}

export class GeminiNativeLlmClient implements LlmClient {
    public readonly protocol = 'gemini_native' as const;
    private readonly config: LlmChannelConfig;
    private readonly http: Pick<HttpClient, 'fetch' | 'ping'>;
    private readonly modelCache = new CloudModelListCache();

    public constructor(context: LlmClientContext) {
        this.config = context.config;
        this.http = context.httpClient ?? defaultHttpClient;
    }

    public clearModelCache(): void {
        this.modelCache.clear();
    }

    public getApiBaseUrl(): string {
        const rawUrl = (this.config.baseUrl || '').trim();
        if (!rawUrl) {
            return '';
        }
        return normalizeVersionedApiBaseUrl(rawUrl, /\/models(?:\/.*)?$/i, 'v1beta');
    }

    public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        const apiBase = this.getApiBaseUrl();
        if (!apiBase) {
            throw new Error(`请先填写 ${CHANNEL_LABEL} 服务地址 (Base URL)`);
        }
        const rawModel = (request.model || this.config.model || '').trim().replace(/^models\//i, '');
        if (!rawModel) {
            throw new Error(`请先选择或填写 ${CHANNEL_LABEL} 模型标识`);
        }

        const timeoutMs = resolveLlmTimeoutMs(request.timeoutMs, this.config.timeoutMs, 60_000);
        const url = `${apiBase}/models/${encodeURIComponent(rawModel)}:generateContent`;
        const headers = buildGeminiHeaders(this.config.apiKey);
        const { systemTexts, contents } = buildGeminiRequestParts(request.messages);

        if (contents.length === 0) {
            contents.push({
                role: 'user',
                parts: [{ text: systemTexts.length > 0 ? '请严格按照系统指令完成任务。' : ' ' }],
            });
        }

        const effectiveMaxTokens =
            typeof request.maxTokens === 'number' && Number.isFinite(request.maxTokens) && request.maxTokens > 0
                ? Math.round(request.maxTokens)
                : undefined;
        let thinkingConfig = resolveInitialGeminiThinkingConfig(
            rawModel,
            request.reasoningEffort,
            effectiveMaxTokens
        );

        const buildPayload = (
            activeThinking: GeminiThinkingConfig | undefined
        ): Record<string, unknown> => {
            const generationConfig: Record<string, unknown> = {};
            const temp = request.temperature;
            if (typeof temp === 'number' && Number.isFinite(temp)) {
                generationConfig.temperature = temp;
            }
            const maxTokens = request.maxTokens;
            if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
                generationConfig.maxOutputTokens = Math.round(maxTokens);
            }
            if (activeThinking !== undefined) {
                generationConfig.thinkingConfig = { ...activeThinking };
            }
            if (request.jsonMode) {
                generationConfig.responseMimeType = 'application/json';
            }

            const body: Record<string, unknown> = {
                contents,
                generationConfig,
            };
            if (systemTexts.length > 0) {
                body.systemInstruction = {
                    parts: [{ text: systemTexts.join('\n\n') }],
                };
            }
            return body;
        };

        const sendOnce = async (
            activeThinking: GeminiThinkingConfig | undefined
        ): Promise<GeminiGenerateContentResponse> => {
            const response = await executeLlmHttpRequest(
                this.http,
                url,
                {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(buildPayload(activeThinking)),
                    timeoutMs,
                    retries: 0,
                    signal: request.signal,
                }
            );
            return await parseJsonResponseSafely<GeminiGenerateContentResponse>(
                response,
                CHANNEL_LABEL
            );
        };

        try {
            let data: GeminiGenerateContentResponse;
            for (let attempt = 0; ; attempt++) {
                try {
                    data = await sendOnce(thinkingConfig);
                    break;
                } catch (err: unknown) {
                    if (
                        thinkingConfig !== undefined &&
                        attempt < 2 &&
                        isUnsupportedFieldHttpError(err, THINKING_UNSUPPORTED_KEYWORDS)
                    ) {
                        if (
                            'thinkingLevel' in thinkingConfig &&
                            thinkingConfig.thinkingLevel === 'MINIMAL'
                        ) {
                            thinkingConfig = { thinkingLevel: 'LOW' };
                            continue;
                        }
                        thinkingConfig = undefined;
                        continue;
                    }
                    throw err;
                }
            }

            if (data.promptFeedback?.blockReason) {
                throw new Error(
                    `${CHANNEL_LABEL} 请求被安全策略拦截 (${data.promptFeedback.blockReason}${
                        data.promptFeedback.blockReasonMessage
                            ? `: ${data.promptFeedback.blockReasonMessage}`
                            : ''
                    })`
                );
            }

            const payloadError = resolveCloudPayloadErrorMessage(data, true);
            if (payloadError) {
                throw new Error(`${CHANNEL_LABEL} 接口返回错误: ${payloadError}`);
            }
            const candidate = data.candidates?.[0];
            if (!candidate) {
                const fallbackError = resolveCloudPayloadErrorMessage(data, false);
                throw new Error(
                    fallbackError
                        ? `${CHANNEL_LABEL} 接口返回错误: ${fallbackError}`
                        : `${CHANNEL_LABEL} 响应中缺少 candidates 内容`
                );
            }
            if (candidate.finishReason && GEMINI_BLOCK_FINISH_REASONS.has(candidate.finishReason)) {
                throw new Error(
                    `${CHANNEL_LABEL} 输出被策略终止 (${candidate.finishReason}${
                        candidate.finishMessage ? `: ${candidate.finishMessage}` : ''
                    })`
                );
            }

            const parts = candidate.content?.parts ?? [];
            const text = parts
                .filter((p) => p && !p.thought && typeof p.text === 'string')
                .map((p) => p.text || '')
                .join('');

            if (!text.trim()) {
                const hasThought = parts.some((p) => p && p.thought);
                if (candidate.finishReason === 'MAX_TOKENS') {
                    throw new Error(
                        `${CHANNEL_LABEL} 输出达到 maxTokens 上限（MAX_TOKENS），正文为空；请调高预设 maxTokens 或降低思考预算`
                    );
                }
                if (hasThought) {
                    throw new Error(
                        `${CHANNEL_LABEL} 仅返回思考分片、未输出正文；请调高 maxTokens 或调整思考档位`
                    );
                }
            }

            return {
                text,
                finishReason: candidate.finishReason,
                model: rawModel,
                usage: data.usageMetadata
                    ? {
                          promptTokens: data.usageMetadata.promptTokenCount,
                          completionTokens: data.usageMetadata.candidatesTokenCount,
                          totalTokens: data.usageMetadata.totalTokenCount,
                      }
                    : undefined,
            };
        } catch (err: unknown) {
            throw normalizeLlmRequestError(err, CHANNEL_LABEL, timeoutMs, request.signal);
        }
    }

    public async testConnection(signal?: AbortSignal): Promise<LlmConnectionTestResult> {
        const apiBase = this.getApiBaseUrl();
        const apiKey = this.config.apiKey?.trim();
        const probeModel =
            (this.config.model || '').trim().replace(/^models\//i, '') || 'gemini-2.5-flash';
        return testLlmEndpointConnection({
            http: this.http,
            rawBaseUrl: this.config.baseUrl || '',
            channelLabel: CHANNEL_LABEL,
            modelsUrl: `${apiBase}/models`,
            fallbackPostUrl: `${apiBase}/models/${encodeURIComponent(probeModel)}:generateContent`,
            exampleUrl: 'https://generativelanguage.googleapis.com/v1beta',
            headers: apiKey ? { 'x-goog-api-key': apiKey } : undefined,
            signal,
        });
    }

    public async fetchModels(signal?: AbortSignal, forceRefresh = false): Promise<string[]> {
        const apiBase = this.getApiBaseUrl();
        if (!apiBase) {
            throw new Error(`请先填写 ${CHANNEL_LABEL} 服务地址 (Base URL)`);
        }

        const cacheKey = buildLlmModelCacheKey(apiBase, this.config.apiKey);
        const url = `${apiBase}/models`;
        const timeoutMs = resolveLlmTimeoutMs(undefined, this.config.timeoutMs, 15_000);

        return fetchLlmModelsCached({
            cache: this.modelCache,
            cacheKey,
            forceRefresh,
            logPrefix: '[GeminiNativeLlmClient]',
            channelLabel: CHANNEL_LABEL,
            signal,
            timeoutMs,
            loader: async () => {
                const allModels: Array<{ name?: string; supportedGenerationMethods?: string[] }> = [];
                let pageToken: string | undefined;
                const MAX_PAGES = 5;

                const listStartedAt = Date.now();
                const listBudgetMs = Math.min(timeoutMs, 20_000);
                for (let page = 0; page < MAX_PAGES; page++) {
                    const remainingBudgetMs = computeRemainingTimeoutMs(
                        listStartedAt,
                        listBudgetMs,
                        CHANNEL_LABEL,
                        '拉取模型列表超时'
                    );
                    const pageTimeoutMs = Math.min(timeoutMs, 15_000, remainingBudgetMs);
                    const params = new URLSearchParams({ pageSize: '1000' });
                    if (pageToken) {
                        params.set('pageToken', pageToken);
                    }
                    const pageUrl = `${url}?${params.toString()}`;
                    const response = await executeLlmHttpRequest(
                        this.http,
                        pageUrl,
                        {
                            method: 'GET',
                            headers: buildGeminiHeaders(this.config.apiKey, false),
                            timeoutMs: pageTimeoutMs,
                            retries: 0,
                            signal,
                        }
                    );
                    const data = await parseJsonResponseSafely<GeminiModelListResponse>(
                        response,
                        CHANNEL_LABEL
                    );
                    const payloadError = resolveCloudPayloadErrorMessage(data, true);
                    if (payloadError) {
                        throw new Error(`${CHANNEL_LABEL} 接口返回错误: ${payloadError}`);
                    }
                    if (Array.isArray(data?.models)) {
                        allModels.push(...data.models);
                    }
                    pageToken =
                        typeof data?.nextPageToken === 'string' && data.nextPageToken.trim()
                            ? data.nextPageToken.trim()
                            : undefined;
                    if (!pageToken) {
                        break;
                    }
                }

                const seen = new Set<string>();
                const out: string[] = [];
                for (const item of allModels) {
                    const methods = item?.supportedGenerationMethods;
                    if (
                        Array.isArray(methods) &&
                        methods.length > 0 &&
                        !methods.includes('generateContent')
                    ) {
                        continue;
                    }
                    const id = typeof item.name === 'string'
                        ? item.name.replace(/^models\//i, '').trim()
                        : '';
                    if (id && !seen.has(id)) {
                        seen.add(id);
                        out.push(id);
                    }
                }
                return out;
            },
        });
    }
}
