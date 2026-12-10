/**
 * OpenAI 兼容大模型对话与视觉协议客户端 (`OpenAICompatibleLlmClient`)。
 *
 * @remarks
 * 支持 `/chat/completions`（纯文本及 `image_url` Data URL 多模态消息）、
 * 模块级有界模型参数兼容缓存与有界降级重试、`models` 枚举与连通性检测。
 */

import type {
    LlmChannelConfig,
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    LlmMessage,
} from '../../domain';
import {
    httpClient as defaultHttpClient,
    parseJsonResponseSafely,
    type HttpClient,
} from '../../util/http-client';
import {
    buildBearerJsonHeaders,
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

const CHANNEL_LABEL = 'OpenAI 兼容';
const OPENAI_COMPAT_CACHE_MAX_ENTRIES = 128;
const MAX_DEGRADE_RETRIES = 5;

interface OpenAIModelCompatProfile {
    tokenParamMode: 'max_tokens' | 'max_completion_tokens' | 'omit';
    omitTemperature: boolean;
    omitReasoningEffort: boolean;
    omitResponseFormat: boolean;
}

const openAIModelCompatCache = new Map<string, OpenAIModelCompatProfile>();

function buildCompatCacheKey(apiBase: string, model: string): string {
    return `${apiBase}::${model}`;
}

function readCompatProfile(key: string): OpenAIModelCompatProfile {
    const cached = openAIModelCompatCache.get(key);
    if (cached) {
        openAIModelCompatCache.delete(key);
        openAIModelCompatCache.set(key, cached);
        return { ...cached };
    }
    return {
        tokenParamMode: 'max_tokens',
        omitTemperature: false,
        omitReasoningEffort: false,
        omitResponseFormat: false,
    };
}

function writeCompatProfile(key: string, profile: OpenAIModelCompatProfile): void {
    if (openAIModelCompatCache.has(key)) {
        openAIModelCompatCache.delete(key);
    } else if (openAIModelCompatCache.size >= OPENAI_COMPAT_CACHE_MAX_ENTRIES) {
        const oldestKey = openAIModelCompatCache.keys().next().value;
        if (oldestKey !== undefined) {
            openAIModelCompatCache.delete(oldestKey);
        }
    }
    openAIModelCompatCache.set(key, { ...profile });
}

/** 清空 OpenAI 兼容客户端模块级参数兼容缓存 */
export function clearOpenAIModelCompatCache(): void {
    openAIModelCompatCache.clear();
}

interface OpenAIChatCompletionResponse {
    model?: string;
    choices?: Array<{
        finish_reason?: string;
        message?: {
            content?: string | Array<{ type?: string; text?: string }> | null;
            reasoning_content?: string | null;
        };
    }>;
    usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        total_tokens?: number;
    };
}

function mapOpenAIMessages(messages: readonly LlmMessage[]): Array<Record<string, unknown>> {
    return messages.map((msg) => {
        if (typeof msg.content === 'string') {
            return { role: msg.role, content: msg.content };
        }
        return {
            role: msg.role,
            content: msg.content.map((part) => {
                if (part.type === 'text') {
                    return { type: 'text', text: part.text };
                }
                return {
                    type: 'image_url',
                    image_url: { url: part.dataUrl },
                };
            }),
        };
    });
}

function extractOpenAITextContent(
    content: string | Array<{ type?: string; text?: string }> | null | undefined
): string {
    if (typeof content === 'string') {
        return content;
    }
    if (Array.isArray(content)) {
        return content
            .filter((part) => part && (part.type === 'text' || typeof part.text === 'string'))
            .map((part) => part.text || '')
            .join('');
    }
    return '';
}

export class OpenAICompatibleLlmClient implements LlmClient {
    public readonly protocol = 'openai_compatible' as const;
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
        return normalizeVersionedApiBaseUrl(
            rawUrl,
            /\/(?:chat\/completions|models)(?:\/.*)?$/i,
            'v1'
        );
    }

    public async chat(request: LlmChatRequest): Promise<LlmChatResponse> {
        const apiBase = this.getApiBaseUrl();
        if (!apiBase) {
            throw new Error(`请先填写 ${CHANNEL_LABEL} 服务地址 (Base URL)`);
        }
        const model = (request.model || this.config.model || '').trim();
        if (!model) {
            throw new Error(`请先选择或填写 ${CHANNEL_LABEL} 模型标识`);
        }

        const timeoutMs = resolveLlmTimeoutMs(request.timeoutMs, this.config.timeoutMs, 60_000);
        const url = `${apiBase}/chat/completions`;
        const headers = buildBearerJsonHeaders(this.config.apiKey);

        const compatKey = buildCompatCacheKey(apiBase, model);
        const compat = readCompatProfile(compatKey);
        const temp = request.temperature;
        const hasTemp = typeof temp === 'number' && Number.isFinite(temp);
        const rawMaxTokens = request.maxTokens;
        const hasMaxTokens =
            typeof rawMaxTokens === 'number' && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0;
        const effort = request.reasoningEffort;
        const hasEffort = Boolean(effort && effort !== 'default');
        const hasJsonMode = Boolean(request.jsonMode);

        const buildPayload = (): Record<string, unknown> => {
            const payload: Record<string, unknown> = {
                model,
                messages: mapOpenAIMessages(request.messages),
                stream: false,
            };
            if (hasTemp && !compat.omitTemperature) {
                payload.temperature = temp;
            }
            if (hasMaxTokens && rawMaxTokens !== undefined && compat.tokenParamMode !== 'omit') {
                const roundedTokens = Math.round(rawMaxTokens);
                if (compat.tokenParamMode === 'max_completion_tokens') {
                    payload.max_completion_tokens = roundedTokens;
                } else {
                    payload.max_tokens = roundedTokens;
                }
            }
            if (hasEffort && !compat.omitReasoningEffort) {
                payload.reasoning_effort = effort;
            }
            if (hasJsonMode && !compat.omitResponseFormat) {
                payload.response_format = { type: 'json_object' };
            }
            return payload;
        };

        const sendOnce = async (): Promise<OpenAIChatCompletionResponse> => {
            const response = await executeLlmHttpRequest(
                this.http,
                url,
                {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(buildPayload()),
                    timeoutMs,
                    retries: 0,
                    signal: request.signal,
                }
            );
            return await parseJsonResponseSafely<OpenAIChatCompletionResponse>(
                response,
                CHANNEL_LABEL
            );
        };

        try {
            let data: OpenAIChatCompletionResponse;
            for (let attempt = 0; ; attempt++) {
                try {
                    data = await sendOnce();
                    break;
                } catch (err: unknown) {
                    if (attempt >= MAX_DEGRADE_RETRIES) {
                        throw err;
                    }
                    let changed = false;
                    if (
                        hasMaxTokens &&
                        compat.tokenParamMode === 'max_tokens' &&
                        isUnsupportedFieldHttpError(err, ['max_tokens'])
                    ) {
                        compat.tokenParamMode = 'max_completion_tokens';
                        changed = true;
                    } else if (
                        hasMaxTokens &&
                        compat.tokenParamMode === 'max_completion_tokens' &&
                        isUnsupportedFieldHttpError(err, ['max_completion_tokens', 'max_tokens'])
                    ) {
                        compat.tokenParamMode = 'omit';
                        changed = true;
                    }
                    if (
                        hasTemp &&
                        !compat.omitTemperature &&
                        isUnsupportedFieldHttpError(err, ['temperature'])
                    ) {
                        compat.omitTemperature = true;
                        changed = true;
                    }
                    if (
                        hasEffort &&
                        !compat.omitReasoningEffort &&
                        isUnsupportedFieldHttpError(err, ['reasoning_effort', 'reasoning'])
                    ) {
                        compat.omitReasoningEffort = true;
                        changed = true;
                    }
                    if (
                        hasJsonMode &&
                        !compat.omitResponseFormat &&
                        isUnsupportedFieldHttpError(err, ['response_format', 'json_object', 'json mode'])
                    ) {
                        compat.omitResponseFormat = true;
                        changed = true;
                    }
                    if (!changed) {
                        throw err;
                    }
                    writeCompatProfile(compatKey, compat);
                }
            }

            const payloadError = resolveCloudPayloadErrorMessage(data, true);
            if (payloadError) {
                throw new Error(`${CHANNEL_LABEL} 接口返回错误: ${payloadError}`);
            }
            const choice = data?.choices?.[0];
            if (!choice) {
                const fallbackError = resolveCloudPayloadErrorMessage(data, false);
                throw new Error(
                    fallbackError
                        ? `${CHANNEL_LABEL} 接口返回错误: ${fallbackError}`
                        : `${CHANNEL_LABEL} 响应中缺少 choices 内容`
                );
            }
            const text = extractOpenAITextContent(choice.message?.content);
            const reasoningText =
                typeof choice.message?.reasoning_content === 'string'
                    ? choice.message.reasoning_content.trim()
                    : '';
            if (!text.trim() && (choice.finish_reason === 'length' || reasoningText.length > 0)) {
                const reasonDetail =
                    choice.finish_reason === 'length'
                        ? '输出达到最大 Token 上限 (finish_reason=length)'
                        : '推理过程未产出正文内容';
                throw new Error(
                    `${CHANNEL_LABEL} 返回正文为空（${reasonDetail}），建议在「提示词预设」调大最大输出 Token 后重试`
                );
            }
            return {
                text,
                finishReason: choice.finish_reason,
                model: data.model || model,
                usage: data.usage
                    ? {
                          promptTokens: data.usage.prompt_tokens,
                          completionTokens: data.usage.completion_tokens,
                          totalTokens: data.usage.total_tokens,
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
        return testLlmEndpointConnection({
            http: this.http,
            rawBaseUrl: this.config.baseUrl || '',
            channelLabel: CHANNEL_LABEL,
            modelsUrl: `${apiBase}/models`,
            fallbackPostUrl: `${apiBase}/chat/completions`,
            exampleUrl: 'https://api.openai.com/v1',
            headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined,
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
            logPrefix: '[OpenAICompatibleLlmClient]',
            channelLabel: CHANNEL_LABEL,
            signal,
            timeoutMs,
            loader: async () => {
                const response = await executeLlmHttpRequest(
                    this.http,
                    url,
                    {
                        method: 'GET',
                        headers: buildBearerJsonHeaders(this.config.apiKey, false),
                        timeoutMs: Math.min(timeoutMs, 15_000),
                        retries: 0,
                        signal,
                    }
                );
                const raw = await parseJsonResponseSafely<
                    { data?: Array<{ id?: string }> } | Array<{ id?: string }>
                >(response, CHANNEL_LABEL);
                const payloadError = resolveCloudPayloadErrorMessage(raw, true);
                if (payloadError) {
                    throw new Error(`${CHANNEL_LABEL} 接口返回错误: ${payloadError}`);
                }
                const entries = Array.isArray(raw) ? raw : raw?.data ?? [];
                const seen = new Set<string>();
                const out: string[] = [];
                for (const item of entries) {
                    const id = typeof item?.id === 'string' ? item.id.trim() : '';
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
