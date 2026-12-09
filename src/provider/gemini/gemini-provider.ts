/**
 * Google Gemini 原生绘图服务提供方适配器 (GeminiProvider)。
 *
 * 基于 Gemini 原生 REST API 规范对接图像生成服务：
 * 1. 请求头携带 x-goog-api-key 鉴权；
 * 2. 请求 POST {baseUrl}/models/{model}:generateContent，使用 responseModalities: ["IMAGE"] 与 imageConfig；
 * 3. 若请求包含 sourceImage（重绘/参考图），自动编码为 inlineData 随文本提示词一并提交；
 * 4. 遇 SAFETY / IMAGE_SAFETY / RECITATION / PROHIBITED_CONTENT 等拦截直接抛出明确错误且不重试；
 * 5. 通过 GET {baseUrl}/models 发现支持 generateContent 的 Gemini 图像模型。
 */

import type {
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderType,
    ImageGenerationMetadata,
    GeminiProviderConfig,
    DrawingPresetData,
} from '@types';
import {
    BaseGenerationProvider,
    type BaseProviderOptions,
} from '../base-provider';
import {
    buildGeminiHeaders,
    checkCloudEndpointHealth,
    CloudModelListCache,
    computeRemainingTimeoutMs,
    fetchCloudModelsWithCache,
    hashKeyFingerprint,
    mergeSafeCustomBodyJson,
    normalizeVersionedApiBaseUrl,
    parseCustomBodyObject,
    resolveCloudModelId,
    resolveCloudPayloadErrorMessage,
    toCloudGenerationError,
} from '../cloud-provider-utils';
import {
    GEMINI_API_BASE,
    GEMINI_DEFAULT_ASPECT_RATIO,
    filterGeminiImageModels,
    resolveGeminiModelCapabilities,
    type GeminiModelListItem,
} from '../../domain';
import {
    base64ToBlob,
    ensureValidImageBlob,
    HttpError,
    parseJsonResponseSafely,
    resolveValidatedSourceImage,
} from '../../util/http-client';

const GEMINI_DEFAULT_MODEL = 'gemini-2.5-flash-image';

const BLOCK_FINISH_REASONS = new Set([
    'SAFETY',
    'IMAGE_SAFETY',
    'RECITATION',
    'PROHIBITED_CONTENT',
    'BLOCKLIST',
    'SPII',
    'IMAGE_PROHIBITED_CONTENT',
]);

interface GeminiInlineDataPart {
    inlineData?: { mimeType?: string; data?: string };
    inline_data?: { mime_type?: string; data?: string };
    text?: string;
}

interface GeminiGenerateContentResponse {
    candidates?: Array<{
        content?: { parts?: GeminiInlineDataPart[] };
        finishReason?: string;
        finishMessage?: string;
    }>;
    promptFeedback?: {
        blockReason?: string;
        blockReasonMessage?: string;
    };
}

export class GeminiProvider extends BaseGenerationProvider {
    public readonly providerType: ProviderType = 'gemini';
    public readonly name: string = 'Google Gemini';
    public override readonly supportsNegativePrompt = false;
    public override readonly supportsHealthPolling = false;

    private readonly _modelCache = new CloudModelListCache();

    public constructor(options: BaseProviderOptions = {}) {
        super(options);
    }

    public override clearAssetCache(): void {
        this._modelCache.clear();
    }

    private _getConfig(): GeminiProviderConfig | undefined {
        return this._settingsStore?.getProviderConfig<GeminiProviderConfig>('gemini');
    }

    public getServerUrl(): string {
        const config = this._getConfig();
        return this.normalizeUrl(config?.serverUrl || GEMINI_API_BASE);
    }

    /**
     * 解析规范化后的 Gemini API 基础路径。
     * 若未包含版本路由（如 /v1beta、/v1），默认追加 /v1beta。
     */
    public getApiBaseUrl(): string {
        return normalizeVersionedApiBaseUrl(
            this.getServerUrl(),
            /\/models(?:\/.*)?$/i,
            'v1beta'
        );
    }

    public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult> {
        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 Gemini 服务地址',
            label: 'Gemini 服务',
            example: GEMINI_API_BASE,
        });
        if (!urlCheck.ok) {
            return { status: 'error', message: urlCheck.message };
        }

        const apiBase = this.getApiBaseUrl();
        const config = this._getConfig();
        const transport = this.getTransport();
        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>({});
        const probeModel = resolveCloudModelId(
            undefined,
            drawingPreset,
            GEMINI_DEFAULT_MODEL
        ).replace(/^models\//, '');

        return checkCloudEndpointHealth({
            httpClient: this._httpClient,
            modelsUrl: `${apiBase}/models`,
            fallbackPostUrl: `${apiBase}/models/${encodeURIComponent(probeModel)}:generateContent`,
            transport,
            signal,
            headers: config?.apiKey?.trim()
                ? { 'x-goog-api-key': config.apiKey.trim() }
                : undefined,
            okMessage: (ms) => `Gemini 原生服务响应正常 (${ms}ms)`,
            fallbackWarningMessage: (ms) =>
                `Gemini 生图接口可达 (${ms}ms)（服务端未开放 /models，请手动填写模型 ID）`,
            authMessagePrefix: 'Gemini API Key 无效或无权访问',
            formatFailure: (res, prefix) => this.formatPingFailure(res, prefix),
        });
    }

    public async fetchModels(signal?: AbortSignal, forceRefresh = false): Promise<string[]> {
        const apiBase = this.getApiBaseUrl();
        const config = this._getConfig();
        const transport = this.getTransport();
        const buildKey = (base: string, tr: typeof transport, apiKey?: string) =>
            `${base}::${tr}::${hashKeyFingerprint(apiKey)}`;
        const cacheKey = buildKey(apiBase, transport, config?.apiKey);
        const baseModelsUrl = `${apiBase}/models`;

        return fetchCloudModelsWithCache({
            cache: this._modelCache,
            cacheKey,
            getLatestCacheKey: () =>
                buildKey(this.getApiBaseUrl(), this.getTransport(), this._getConfig()?.apiKey),
            forceRefresh,
            signal,
            logPrefix: '[GeminiProvider]',
            urlForLog: baseModelsUrl,
            rethrowTransportDiagnostic: (e) => this.rethrowTransportDiagnostic(e),
            shareInFlight: (getSlot, setSlot, key, force, fetcher, sig) =>
                this.shareInFlightAsset(getSlot, setSlot, key, force, fetcher, sig),
            loadModels: async (internalSignal) => {
                const allModels: GeminiModelListItem[] = [];
                let pageToken: string | undefined;
                const MAX_PAGES = 5;
                const listStartTime = Date.now();
                const listBudgetMs = 20_000;

                for (let page = 0; page < MAX_PAGES; page++) {
                    const remainingListMs = computeRemainingTimeoutMs(
                        listStartTime,
                        listBudgetMs,
                        'Gemini'
                    );
                    const params = new URLSearchParams({ pageSize: '1000' });
                    if (pageToken) {
                        params.set('pageToken', pageToken);
                    }
                    const pageUrl = `${baseModelsUrl}?${params.toString()}`;
                    const response = await this.fetchWithTransport(
                        pageUrl,
                        {
                            method: 'GET',
                            headers: buildGeminiHeaders(config?.apiKey, false),
                            timeoutMs: Math.min(10_000, remainingListMs),
                            signal: internalSignal,
                        },
                        transport
                    );

                    const data = await parseJsonResponseSafely<{
                        models?: GeminiModelListItem[];
                        nextPageToken?: string;
                    }>(response, 'Gemini 原生服务');
                    if (Array.isArray(data.models)) {
                        allModels.push(...data.models);
                    }
                    pageToken =
                        typeof data.nextPageToken === 'string' && data.nextPageToken.trim()
                            ? data.nextPageToken.trim()
                            : undefined;
                    if (!pageToken) {
                        break;
                    }
                }

                return filterGeminiImageModels(allModels);
            },
        });
    }

    public async generate(
        request: GenerationRequest,
        signal?: AbortSignal
    ): Promise<GenerationResult> {
        if (signal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 Gemini 服务地址',
            label: 'Gemini 服务',
            example: GEMINI_API_BASE,
        });
        if (!urlCheck.ok) {
            throw new Error(urlCheck.message);
        }

        const startTime = Date.now();
        const config = this._getConfig();
        if (urlCheck.url === GEMINI_API_BASE && !config?.apiKey?.trim()) {
            throw new Error('未配置 Gemini API Key，请在设置中填写');
        }
        const apiBase = this.getApiBaseUrl();
        const transport = this.getTransport();
        const params = request.parameters ?? {};
        const maxTimeoutMs = this.getTimeoutMs();

        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>(params);
        const resolvedModel = resolveCloudModelId(
            params,
            drawingPreset,
            GEMINI_DEFAULT_MODEL
        ).replace(/^models\//, '');
        const capabilities = resolveGeminiModelCapabilities(resolvedModel);

        const resolvedAspectRatio =
            (typeof params.aspectRatio === 'string' && params.aspectRatio.trim()) ||
            (typeof drawingPreset?.aspectRatio === 'string' && drawingPreset.aspectRatio.trim()) ||
            GEMINI_DEFAULT_ASPECT_RATIO;
        const isAutoAspectRatio = resolvedAspectRatio.toLowerCase() === 'auto';

        const rawImageSize =
            (typeof params.imageSize === 'string' && params.imageSize.trim()) ||
            (typeof drawingPreset?.imageSize === 'string' && drawingPreset.imageSize.trim()) ||
            undefined;
        const isAutoImageSize = Boolean(rawImageSize && rawImageSize.toLowerCase() === 'auto');
        let resolvedImageSize: string | undefined;
        let metadataImageSize: string | undefined;
        if (capabilities.supportsImageSize) {
            if (isAutoImageSize) {
                resolvedImageSize = undefined;
                metadataImageSize = 'auto';
            } else if (rawImageSize && capabilities.supportedImageSizes.includes(rawImageSize)) {
                resolvedImageSize = rawImageSize;
                metadataImageSize = rawImageSize;
            } else if (rawImageSize && capabilities.supportedImageSizes.includes('1K')) {
                resolvedImageSize = '1K';
                metadataImageSize = '1K';
            } else if (!capabilities.allowsDefaultEmptyImageSize) {
                resolvedImageSize = capabilities.supportedImageSizes.includes('1K')
                    ? '1K'
                    : capabilities.supportedImageSizes[0];
                metadataImageSize = resolvedImageSize;
            }
        }

        // 1. 构建 contents[0].parts（含可选的参考底图 inlineData）
        const parts: Array<Record<string, unknown>> = [{ text: request.prompt }];
        if (request.sourceImage) {
            const validated = await resolveValidatedSourceImage(request.sourceImage, {
                signal,
                timeoutMs: maxTimeoutMs,
                transport,
            });
            parts.push({
                inlineData: {
                    mimeType: validated.mimeType,
                    data: validated.base64,
                },
            });
        }

        const imageConfig: Record<string, unknown> = {};
        if (!isAutoAspectRatio) {
            imageConfig['aspectRatio'] = resolvedAspectRatio;
        }
        if (resolvedImageSize) {
            imageConfig['imageSize'] = resolvedImageSize;
        }

        const generationConfig: Record<string, unknown> = {
            responseModalities: ['IMAGE'],
        };
        if (Object.keys(imageConfig).length > 0) {
            generationConfig['imageConfig'] = imageConfig;
        }

        const requestBody: Record<string, unknown> = {
            contents: [{ parts }],
            generationConfig,
        };

        // 2. 可选自定义 JSON 扩展安全合并（保护核心 contents、IMAGE 响应模态以及 generationConfig / imageConfig 嵌套结构）
        const customObj = parseCustomBodyObject(
            params.customBodyJson ?? drawingPreset?.customBodyJson,
            '[GeminiProvider]'
        );
        if (customObj) {
            mergeSafeCustomBodyJson(
                requestBody,
                customObj,
                new Set(['contents', 'generationConfig'])
            );
            const customGenCfg = customObj['generationConfig'];
            if (
                customGenCfg &&
                typeof customGenCfg === 'object' &&
                !Array.isArray(customGenCfg)
            ) {
                const genCfgObj = customGenCfg as Record<string, unknown>;
                const baseGenCfg = requestBody['generationConfig'] as Record<string, unknown>;
                mergeSafeCustomBodyJson(
                    baseGenCfg,
                    genCfgObj,
                    new Set(['imageConfig', 'responseModalities'])
                );
                const customModalities = genCfgObj['responseModalities'];
                if (Array.isArray(customModalities) && customModalities.includes('IMAGE')) {
                    baseGenCfg['responseModalities'] = customModalities;
                } else {
                    baseGenCfg['responseModalities'] = ['IMAGE'];
                }
                const customImgCfg = genCfgObj['imageConfig'];
                if (
                    customImgCfg &&
                    typeof customImgCfg === 'object' &&
                    !Array.isArray(customImgCfg)
                ) {
                    const baseImgCfg =
                        (baseGenCfg['imageConfig'] as Record<string, unknown> | undefined) ?? {};
                    baseGenCfg['imageConfig'] = baseImgCfg;
                    mergeSafeCustomBodyJson(baseImgCfg, customImgCfg as Record<string, unknown>);
                }
            }
        }

        // 3. 发起原生 generateContent 请求
        const generateUrl = `${apiBase}/models/${encodeURIComponent(resolvedModel)}:generateContent`;
        const postTimeoutMs = request.sourceImage
            ? computeRemainingTimeoutMs(startTime, maxTimeoutMs, 'Gemini')
            : maxTimeoutMs;
        let response: Response;
        try {
            response = await this.fetchWithTransport(
                generateUrl,
                {
                    method: 'POST',
                    headers: buildGeminiHeaders(config?.apiKey, true),
                    body: JSON.stringify(requestBody),
                    timeoutMs: postTimeoutMs,
                    signal,
                    retries: 0,
                },
                transport
            );
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                throw toCloudGenerationError(
                    err,
                    'Gemini 请求被限速，请稍后重试',
                    'Gemini 原生生图失败'
                );
            }
            throw err;
        }

        const payload = await parseJsonResponseSafely<
            GeminiGenerateContentResponse & { error?: unknown }
        >(response, 'Gemini 原生服务');

        const earlyGatewayErr = resolveCloudPayloadErrorMessage(payload, true);
        if (earlyGatewayErr) {
            throw new Error(`Gemini 原生生图失败: ${earlyGatewayErr}`);
        }

        if (payload.promptFeedback?.blockReason) {
            const msg = payload.promptFeedback.blockReasonMessage
                ? ` (${payload.promptFeedback.blockReasonMessage})`
                : '';
            throw new Error(
                `Gemini 请求被安全策略拦截: ${payload.promptFeedback.blockReason}${msg}`
            );
        }

        const candidate = payload.candidates?.[0];
        if (!candidate) {
            const payloadErr = resolveCloudPayloadErrorMessage(payload, false);
            if (payloadErr) {
                throw new Error(`Gemini 原生生图失败: ${payloadErr}`);
            }
            throw new Error('Gemini 响应中未包含任何候选项 (candidates 为空)');
        }

        const responseParts = candidate.content?.parts ?? [];
        let inlineB64: string | undefined;
        let inlineMime = 'image/png';
        for (const part of responseParts) {
            const camel = part.inlineData;
            const snake = part.inline_data;
            if (camel?.data) {
                inlineB64 = camel.data;
                inlineMime = camel.mimeType || 'image/png';
                break;
            }
            if (snake?.data) {
                inlineB64 = snake.data;
                inlineMime = snake.mime_type || 'image/png';
                break;
            }
        }

        if (!inlineB64) {
            const reason = candidate.finishReason;
            if (reason && BLOCK_FINISH_REASONS.has(reason)) {
                const detail = candidate.finishMessage ? ` (${candidate.finishMessage})` : '';
                throw new Error(`Gemini 生图被拦截 (finishReason: ${reason})${detail}`);
            }
            const textHint = responseParts
                .map((p) => p.text)
                .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
                .join(' ')
                .slice(0, 160);
            throw new Error(
                `Gemini 未返回图像数据 (finishReason: ${reason || 'unknown'})${textHint ? `: ${textHint}` : ''}`
            );
        }

        let blob = base64ToBlob(inlineB64, inlineMime);
        blob = await ensureValidImageBlob(blob, 'Gemini 原生服务');

        const finalImageCfg = (
            (requestBody['generationConfig'] as Record<string, unknown> | undefined)?.[
                'imageConfig'
            ] as Record<string, unknown> | undefined
        );
        const finalAspectRatio =
            typeof finalImageCfg?.['aspectRatio'] === 'string' &&
            finalImageCfg['aspectRatio'].trim()
                ? finalImageCfg['aspectRatio'].trim()
                : resolvedAspectRatio;
        const finalImageSize =
            typeof finalImageCfg?.['imageSize'] === 'string' &&
            finalImageCfg['imageSize'].trim()
                ? finalImageCfg['imageSize'].trim()
                : metadataImageSize;

        const durationMs = Date.now() - startTime;
        const metadata: ImageGenerationMetadata = {
            prompt: request.prompt,
            negativePrompt: undefined,
            engine: 'gemini',
            mode: request.sourceImage ? 'img2img' : 'txt2img',
            durationMs,
            baseModel: resolvedModel,
            aspectRatio: finalAspectRatio,
            imageSize: finalImageSize,
        };

        return { blob, metadata };
    }
}
