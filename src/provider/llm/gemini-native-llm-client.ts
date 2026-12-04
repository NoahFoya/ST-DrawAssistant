/**
 * Google Gemini 原生对话与多模态视觉协议客户端 (`GeminiNativeLlmClient`)。
 *
 * @remarks
 * 沿用项目既有 `x-goog-api-key` 请求头鉴权方式：
 * 1. 请求 `POST {apiBase}/models/{model}:generateContent`，支持 `systemInstruction` 与 `inlineData` 图片；
 * 2. 将 `reasoningEffort` 映射为 `thinkingConfig.thinkingBudget`（中转不支持时自动忽略并重试一次）；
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
    httpClient as defaultHttpClient,
    type HttpClient,
} from '../../util/http-client';
import {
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
}

function mapReasoningEffortToThinkingBudget(
    effort: LlmReasoningEffort | undefined
): number | undefined {
    switch (effort) {
        case 'none':
            return 0;
        case 'low':
            return 1024;
        case 'medium':
            return 4096;
        case 'high':
            return 8192;
        case 'max':
            return 24576;
        case 'default':
        case undefined:
            return undefined;
    }
}

function buildGeminiHeaders(apiKey?: string): Record<string, string> {
    const headers: Record<string, string> = {
        'Content-Type': 'application/json',
    };
    if (apiKey && apiKey.trim()) {
        headers['x-goog-api-key'] = apiKey.trim();
    }
    return headers;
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
            contents.push({ role: 'user', parts: [{ text: systemTexts.join('\n\n') || ' ' }] });
        }

        const thinkingBudget = mapReasoningEffortToThinkingBudget(
            request.reasoningEffort ?? this.config.reasoningEffort
        );

        const buildPayload = (includeThinkingConfig: boolean): Record<string, unknown> => {
            const generationConfig: Record<string, unknown> = {};
            const temp = request.temperature ?? this.config.temperature;
            if (typeof temp === 'number' && Number.isFinite(temp)) {
                generationConfig.temperature = temp;
            }
            const maxTokens = request.maxTokens ?? this.config.maxTokens;
            if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0) {
                generationConfig.maxOutputTokens = Math.round(maxTokens);
            }
            if (includeThinkingConfig && thinkingBudget !== undefined) {
                generationConfig.thinkingConfig = { thinkingBudget };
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

        const sendOnce = async (includeThinkingConfig: boolean): Promise<GeminiGenerateContentResponse> => {
            const response = await executeLlmHttpRequest(
                this.http,
                url,
                {
                    method: 'POST',
                    headers,
                    body: JSON.stringify(buildPayload(includeThinkingConfig)),
                    timeoutMs,
                    retries: 0,
                    signal: request.signal,
                },
                this.transport
            );
            return (await response.json()) as GeminiGenerateContentResponse;
        };

        try {
            let data: GeminiGenerateContentResponse;
            try {
                data = await sendOnce(thinkingBudget !== undefined);
            } catch (err: unknown) {
                if (
                    thinkingBudget !== undefined &&
                    isUnsupportedFieldHttpError(err, ['thinkingconfig', 'thinkingbudget', 'thinking'])
                ) {
                    data = await sendOnce(false);
                } else {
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

            const candidate = data.candidates?.[0];
            if (!candidate) {
                throw new Error(`${CHANNEL_LABEL} 响应中缺少 candidates 内容`);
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
            headers: this.config.apiKey?.trim()
                ? { 'x-goog-api-key': this.config.apiKey.trim() }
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
            logPrefix: '[GeminiNativeLlmClient]',
            channelLabel: CHANNEL_LABEL,
            signal,
            timeoutMs,
            loader: async () => {
                const response = await executeLlmHttpRequest(
                    this.http,
                    url,
                    {
                        method: 'GET',
                        headers: buildGeminiHeaders(this.config.apiKey),
                        timeoutMs: Math.min(timeoutMs, 15_000),
                        retries: 0,
                        signal,
                    },
                    this.transport
                );
                const data = (await response.json()) as GeminiModelListResponse;
                const seen = new Set<string>();
                const out: string[] = [];
                for (const item of data?.models ?? []) {
                    if (
                        Array.isArray(item.supportedGenerationMethods) &&
                        !item.supportedGenerationMethods.includes('generateContent')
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
