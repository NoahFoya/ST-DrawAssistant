/**
 * xAI Grok 原生绘图服务提供方适配器 (GrokProvider)。
 *
 * 基于 xAI 原生图像接口规范对接图像生成与编辑服务：
 * 1. 请求头携带 Authorization: Bearer 鉴权；
 * 2. 文生图请求 POST {baseUrl}/images/generations，按模型能力附带 aspect_ratio 与 resolution；
 * 3. 若存在 sourceImage（重绘/编辑底图），路由至 POST {baseUrl}/images/edits；
 * 4. 不发送 OpenAI 专属的 size / quality / style 字段，避免上游校验拒绝；
 * 5. 通过 GET {baseUrl}/models 发现 Grok 图像模型。
 */

import type {
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderType,
    ImageGenerationMetadata,
    GrokProviderConfig,
    DrawingPresetData,
} from '@types';
import {
    BaseGenerationProvider,
    type BaseProviderOptions,
} from '../base-provider';
import {
    buildBearerJsonHeaders,
    checkCloudEndpointHealth,
    CloudModelListCache,
    computeRemainingTimeoutMs,
    fetchCloudModelsWithCache,
    fetchSecondaryImageBlob,
    hashKeyFingerprint,
    mergeSafeCustomBodyJson,
    normalizeVersionedApiBaseUrl,
    parseCustomBodyObject,
    resolveCloudModelId,
    resolveCloudPayloadErrorMessage,
    resolveImageMimeFromOutputFormat,
    toCloudGenerationError,
} from '../cloud-provider-utils';
import {
    GROK_API_BASE,
    GROK_DEFAULT_ASPECT_RATIO,
    GROK_DEFAULT_QUALITY,
    GROK_DEFAULT_RESOLUTION,
    filterGrokImageModels,
    resolveGrokModelCapabilities,
} from '../../domain';
import {
    base64ToBlob,
    ensureValidImageBlob,
    HttpError,
    parseJsonResponseSafely,
    resolveValidatedSourceImage,
} from '../../util/http-client';

const GROK_DEFAULT_MODEL = 'grok-imagine-image';

export class GrokProvider extends BaseGenerationProvider {
    public readonly providerType: ProviderType = 'grok';
    public readonly name: string = 'xAI Grok';
    public override readonly supportsNegativePrompt = false;
    public override readonly supportsHealthPolling = false;

    private readonly _modelCache = new CloudModelListCache();

    public constructor(options: BaseProviderOptions = {}) {
        super(options);
    }

    public override clearAssetCache(): void {
        this._modelCache.clear();
    }

    private _getConfig(): GrokProviderConfig | undefined {
        return this._settingsStore?.getProviderConfig<GrokProviderConfig>('grok');
    }

    public getServerUrl(): string {
        const config = this._getConfig();
        return this.normalizeUrl(config?.serverUrl || GROK_API_BASE);
    }

    public getV1BaseUrl(): string {
        return normalizeVersionedApiBaseUrl(
            this.getServerUrl(),
            /\/(?:images\/(?:generations|edits)|models)$/i,
            'v1'
        );
    }

    private _buildHeaders(apiKey?: string, includeContentType = true): Record<string, string> {
        return buildBearerJsonHeaders(apiKey, includeContentType);
    }

    public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult> {
        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 xAI Grok 服务地址',
            label: 'xAI Grok',
            example: GROK_API_BASE,
        });
        if (!urlCheck.ok) {
            return { status: 'error', message: urlCheck.message };
        }

        const v1Base = this.getV1BaseUrl();
        const config = this._getConfig();
        const transport = this.getTransport();

        return checkCloudEndpointHealth({
            httpClient: this._httpClient,
            modelsUrl: `${v1Base}/models`,
            fallbackPostUrl: `${v1Base}/images/generations`,
            transport,
            signal,
            headers: config?.apiKey?.trim()
                ? { Authorization: `Bearer ${config.apiKey.trim()}` }
                : undefined,
            okMessage: (ms) => `xAI Grok 服务响应正常 (${ms}ms)`,
            fallbackWarningMessage: (ms) =>
                `xAI Grok 生图接口可达 (${ms}ms)（服务端未开放 /models，请手动填写模型 ID）`,
            authMessagePrefix: 'xAI Grok API Key 无效或无权访问',
            formatFailure: (res, prefix) => this.formatPingFailure(res, prefix),
        });
    }

    public async fetchModels(signal?: AbortSignal, forceRefresh = false): Promise<string[]> {
        const v1Base = this.getV1BaseUrl();
        const config = this._getConfig();
        const transport = this.getTransport();
        const buildKey = (base: string, tr: typeof transport, apiKey?: string) =>
            `${base}::${tr}::${hashKeyFingerprint(apiKey)}`;
        const cacheKey = buildKey(v1Base, transport, config?.apiKey);
        const url = `${v1Base}/models`;

        return fetchCloudModelsWithCache({
            cache: this._modelCache,
            cacheKey,
            getLatestCacheKey: () =>
                buildKey(this.getV1BaseUrl(), this.getTransport(), this._getConfig()?.apiKey),
            forceRefresh,
            signal,
            logPrefix: '[GrokProvider]',
            urlForLog: url,
            rethrowTransportDiagnostic: (e) => this.rethrowTransportDiagnostic(e),
            shareInFlight: (getSlot, setSlot, key, force, fetcher, sig) =>
                this.shareInFlightAsset(getSlot, setSlot, key, force, fetcher, sig),
            loadModels: async (internalSignal) => {
                const response = await this.fetchWithTransport(
                    url,
                    {
                        method: 'GET',
                        headers: this._buildHeaders(config?.apiKey, false),
                        timeoutMs: 10000,
                        signal: internalSignal,
                    },
                    transport
                );
                const data = await parseJsonResponseSafely<
                    { data?: Array<{ id?: string }> } | Array<{ id?: string }>
                >(response, 'xAI Grok');
                const rawModels = Array.isArray(data) ? data : data.data ?? [];
                return filterGrokImageModels(rawModels);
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
            emptyMessage: '请先填写 xAI Grok 服务地址',
            label: 'xAI Grok',
            example: GROK_API_BASE,
        });
        if (!urlCheck.ok) {
            throw new Error(urlCheck.message);
        }

        const startTime = Date.now();
        const config = this._getConfig();
        const v1Base = this.getV1BaseUrl();
        const transport = this.getTransport();
        const params = request.parameters ?? {};
        const maxTimeoutMs = this.getTimeoutMs();

        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>(params);
        const resolvedModel = resolveCloudModelId(params, drawingPreset, GROK_DEFAULT_MODEL);
        const capabilities = resolveGrokModelCapabilities(resolvedModel);

        const resolvedAspectRatio = capabilities.supportsAspectRatio
            ? (typeof params.aspectRatio === 'string' && params.aspectRatio.trim()) ||
              (typeof drawingPreset?.aspectRatio === 'string' &&
                  drawingPreset.aspectRatio.trim()) ||
              GROK_DEFAULT_ASPECT_RATIO
            : undefined;

        const resolvedResolution = capabilities.supportsResolution
            ? (typeof params.resolution === 'string' && params.resolution.trim()) ||
              (typeof drawingPreset?.resolution === 'string' &&
                  drawingPreset.resolution.trim()) ||
              GROK_DEFAULT_RESOLUTION
            : undefined;

        const rawQuality = capabilities.supportsQuality
            ? (typeof params.quality === 'string' && params.quality.trim()) ||
              (typeof drawingPreset?.quality === 'string' && drawingPreset.quality.trim()) ||
              GROK_DEFAULT_QUALITY
            : undefined;
        const resolvedQuality =
            rawQuality && capabilities.supportedQualities.includes(rawQuality.toLowerCase())
                ? rawQuality.toLowerCase()
                : capabilities.supportsQuality
                  ? GROK_DEFAULT_QUALITY
                  : undefined;

        const isEdit = Boolean(request.sourceImage);
        const requestBody: Record<string, unknown> = {
            model: resolvedModel,
            prompt: request.prompt,
            n: 1,
            response_format: 'b64_json',
        };

        if (resolvedAspectRatio && resolvedAspectRatio.toLowerCase() !== 'auto') {
            requestBody['aspect_ratio'] = resolvedAspectRatio;
        }
        if (resolvedResolution) {
            requestBody['resolution'] = resolvedResolution;
        }
        if (resolvedQuality && resolvedQuality !== 'auto') {
            requestBody['quality'] = resolvedQuality;
        }

        if (request.sourceImage) {
            const validated = await resolveValidatedSourceImage(request.sourceImage, {
                signal,
                timeoutMs: maxTimeoutMs,
                transport,
            });
            requestBody['image'] = {
                url: `data:${validated.mimeType};base64,${validated.base64}`,
                type: 'image_url',
            };
        }

        const customObj = parseCustomBodyObject(
            params.customBodyJson ?? drawingPreset?.customBodyJson,
            '[GrokProvider]'
        );
        mergeSafeCustomBodyJson(
            requestBody,
            customObj,
            new Set(['prompt', 'n', ...(isEdit ? ['image'] : [])])
        );

        const generateUrl = isEdit
            ? `${v1Base}/images/edits`
            : `${v1Base}/images/generations`;
        const postTimeoutMs = request.sourceImage
            ? computeRemainingTimeoutMs(startTime, maxTimeoutMs, 'xAI Grok')
            : maxTimeoutMs;

        let response: Response;
        try {
            response = await this.fetchWithTransport(
                generateUrl,
                {
                    method: 'POST',
                    headers: this._buildHeaders(config?.apiKey),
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
                    'xAI Grok 请求被限速，请稍后重试',
                    'xAI Grok 原生生图失败'
                );
            }
            throw err;
        }

        const responseData = await parseJsonResponseSafely<{
            data?: Array<{ b64_json?: string; url?: string }>;
            images?: Array<{ b64_json?: string; url?: string } | string>;
            error?: unknown;
        }>(response, 'xAI Grok');

        const earlyGatewayErr = resolveCloudPayloadErrorMessage(responseData, true);
        if (earlyGatewayErr) {
            throw new Error(`xAI Grok 原生生图失败: ${earlyGatewayErr}`);
        }

        const rawFirst = responseData.data?.[0] ?? responseData.images?.[0];
        const firstImage =
            typeof rawFirst === 'string'
                ? rawFirst.startsWith('http')
                    ? { url: rawFirst }
                    : { b64_json: rawFirst }
                : rawFirst;
        if (!firstImage) {
            const payloadErr = resolveCloudPayloadErrorMessage(responseData, false);
            if (payloadErr) {
                throw new Error(`xAI Grok 原生生图失败: ${payloadErr}`);
            }
            throw new Error('xAI Grok 返回结果中未包含图像数据');
        }

        let blob: Blob;
        if (typeof firstImage.b64_json === 'string' && firstImage.b64_json.trim()) {
            const mime = resolveImageMimeFromOutputFormat(firstImage.b64_json);
            blob = base64ToBlob(firstImage.b64_json, mime);
        } else if (firstImage.url) {
            blob = await fetchSecondaryImageBlob({
                imageUrl: firstImage.url,
                startTime,
                maxTimeoutMs,
                serviceLabel: 'xAI Grok',
                transport,
                signal,
                fetchWithTransport: (u, init, t) => this.fetchWithTransport(u, init, t),
                onHttpError: (err) =>
                    this.formatProviderHttpError(err, 'xAI Grok 图像 URL 下载失败'),
            });
        } else {
            throw new Error('xAI Grok 响应中不含有效图像字段（b64_json 或 url）');
        }

        blob = await ensureValidImageBlob(blob, 'xAI Grok 服务');

        const finalModel =
            typeof requestBody['model'] === 'string' && requestBody['model'].trim()
                ? requestBody['model'].trim()
                : resolvedModel;
        const finalAspectRatio =
            typeof requestBody['aspect_ratio'] === 'string' && requestBody['aspect_ratio'].trim()
                ? requestBody['aspect_ratio'].trim()
                : resolvedAspectRatio;
        const finalResolution =
            typeof requestBody['resolution'] === 'string' && requestBody['resolution'].trim()
                ? requestBody['resolution'].trim()
                : resolvedResolution;
        const finalQuality =
            typeof requestBody['quality'] === 'string' && requestBody['quality'].trim()
                ? requestBody['quality'].trim()
                : resolvedQuality;

        const durationMs = Date.now() - startTime;
        const metadata: ImageGenerationMetadata = {
            prompt: request.prompt,
            negativePrompt: undefined,
            engine: 'grok',
            mode: isEdit ? 'img2img' : 'txt2img',
            durationMs,
            baseModel: finalModel,
            aspectRatio: finalAspectRatio,
            resolution: finalResolution,
            quality: finalQuality,
        };

        return { blob, metadata };
    }
}
