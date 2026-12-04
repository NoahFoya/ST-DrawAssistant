/**
 * OpenAI 兼容大模型对话与视觉协议客户端 (`OpenAICompatibleLlmClient`)。
 *
 * @remarks
 * 支持 `/chat/completions`（纯文本及 `image_url` Data URL 多模态消息）、
 * 可选 `reasoning_effort`（中转不支持时自动忽略并重试一次）、`/models` 枚举与连通性检测。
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
    type HttpClient,
} from '../../util/http-client';
import {
    buildBearerJsonHeaders,
    CloudModelListCache,
    normalizeVersionedApiBaseUrl,
} from '../cloud-provider-utils';
import {
    buildLlmModelCacheKey,
    executeLlmHttpRequest,
    fetchLlmModelsCached,
    formatLlmPingResult,
    isUnsupportedFieldHttpError,
    normalizeLlmRequestError,
    resolveLlmTimeoutMs,
    type LlmClient,
    type LlmClientContext,
} from './llm-client';

const CHANNEL_LABEL = 'OpenAI 兼容';

interface OpenAIChatCompletionResponse {
    model?: string;
    choices?: Array<{
        finish_reason?: string;
        message?: {
            content?: string | Array<{ type?: string; text?: string }>;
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
    content: string | Array<{ type?: string; text?: string }> | undefined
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
    private readonly transport: LlmClientContext['transport'];
    private readonly http: Pick<HttpClient, 'fetch' | 'fetchExternal' | 'fetchHost' | 'ping'>;
    private readonly modelCache = new CloudModelListCache();

    public constructor(context: LlmClientContext) {
        this.config = context.config;
        this.transport = context.transport;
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

        const buildPayload = (opts: {
            includeReasoningEffort: boolean;
            includeResponseFormat: boolean;
        }): Record<string, unknown> => {
            const payload: Record<string, unknown> = {
                model,
                messages: mapOpenAIMessages(request.messages),
                stream: false,
            };
            const temp = request.temperature ?? this.config.temperature;
            if (typeof temp === 'number' && Number.isFinite(temp)) {
                payload.temperature = temp;
            }
            const maxTokens = request.maxTokens ?? this.config.maxTokens;
            if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
                payload.max_tokens = Math.round(maxTokens);
            }
            const effort = request.reasoningEffort ?? this.config.reasoningEffort;
            if (opts.includeReasoningEffort && effort && effort !== 'default') {
                payload.reasoning_effort = effort;
            }
            if (opts.includeResponseFormat && request.jsonMode) {
                payload.response_format = { type: 'json_object' };
            }
            return payload;
        };

        let includeReasoningEffort = true;
        let includeResponseFormat = true;

        const sendOnce = async (): Promise<OpenAIChatCompletionResponse> => {
            const response = await executeLlmHttpRequest(
                this.http,
                url,
                {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(
                        buildPayload({ includeReasoningEffort, includeResponseFormat })
                    ),
                    timeoutMs,
                    retries: 0,
                    signal: request.signal,
                },
                this.transport
            );
            return (await response.json()) as OpenAIChatCompletionResponse;
        };

        try {
            let data: OpenAIChatCompletionResponse;
            try {
                data = await sendOnce();
            } catch (err: unknown) {
                const retryForReasoning =
                    includeReasoningEffort &&
                    isUnsupportedFieldHttpError(err, ['reasoning_effort', 'reasoning']);
                const retryForResponseFormat =
                    includeResponseFormat &&
                    Boolean(request.jsonMode) &&
                    isUnsupportedFieldHttpError(err, ['response_format', 'json_object']);

                if (!retryForReasoning && !retryForResponseFormat) {
                    throw err;
                }
                if (retryForReasoning) includeReasoningEffort = false;
                if (retryForResponseFormat) includeResponseFormat = false;
                data = await sendOnce();
            }

            const choice = data?.choices?.[0];
            if (!choice) {
                throw new Error(`${CHANNEL_LABEL} 响应中缺少 choices 内容`);
            }
            const text = extractOpenAITextContent(choice.message?.content);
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
        if (!apiBase) {
            return {
                ok: false,
                latencyMs: 0,
                message: '请先填写服务地址 (Base URL)',
            };
        }
        const pingResult = await this.http.ping(`${apiBase}/models`, {
            transport: this.transport,
            timeoutMs: 8000,
            headers: this.config.apiKey
                ? { Authorization: `Bearer ${this.config.apiKey}` }
                : undefined,
            signal,
        });
        return formatLlmPingResult(pingResult, CHANNEL_LABEL);
    }

    public async fetchModels(signal?: AbortSignal, forceRefresh = false): Promise<string[]> {
        const apiBase = this.getApiBaseUrl();
        if (!apiBase) {
            throw new Error(`请先填写 ${CHANNEL_LABEL} 服务地址 (Base URL)`);
        }

        const cacheKey = buildLlmModelCacheKey(apiBase, this.transport, this.config.apiKey);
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
                        headers: buildBearerJsonHeaders(this.config.apiKey),
                        timeoutMs: Math.min(timeoutMs, 15_000),
                        retries: 0,
                        signal,
                    },
                    this.transport
                );
                const raw = (await response.json()) as
                    | { data?: Array<{ id?: string }> }
                    | Array<{ id?: string }>;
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
