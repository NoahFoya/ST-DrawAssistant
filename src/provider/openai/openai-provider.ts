/**
 * OpenAI 兼容绘图服务提供方适配器 (OpenAIProvider)。
 *
 * 基于 OpenAI /v1/images/generations 规范对接图像生成服务：
 * 1. 请求头携带 Authorization: Bearer 鉴权；
 * 2. 仅发送正向提示词（该接口不支持 negative_prompt）；
 * 3. 支持解析 b64_json 与下载 url 图片数据；
 * 4. 通过 GET ${v1Base}/models 发现图像相关模型。
 */

import type {
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderType,
    ImageGenerationMetadata,
    OpenAIProviderConfig,
    DrawingPresetData,
} from '@types';
import {
    BaseGenerationProvider,
    type BaseProviderOptions,
} from '../base-provider';
import {
    base64ToBlob,
    ensureValidImageBlob,
    HttpError,
    parseJsonResponseSafely,
} from '../../util/http-client';
import {
    buildBearerJsonHeaders,
    checkCloudEndpointHealth,
    CloudModelListCache,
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
    filterOpenAIImageModels,
    isSiliconFlowService,
    resolveOpenAIModelCapabilities,
} from '../../domain';

/**
 * 将 width/height 组装为 OpenAI images/generations 的 size 字符串。
 *
 * @remarks
 * 仅在 width 和 height 均有效时返回 "WxH" 格式字符串。
 * 为空时由调用方省略该字段，由后端按其默认值处理。
 *
 * @param width 图像宽度像素
 * @param height 图像高度像素
 * @returns 形如 "1024x1024" 的尺寸字符串，无效时返回 undefined
 */
export function buildSizeString(width?: number, height?: number): string | undefined {
    if (width && height && width > 0 && height > 0) {
        return `${width}x${height}`;
    }
    return undefined;
}

/**
 * 解析 OpenAI 兼容服务的目标模型标识符。
 */
export function resolveOpenAIModel(
    parameters?: Record<string, unknown>,
    preset?: DrawingPresetData
): string {
    return resolveCloudModelId(parameters, preset, 'gpt-image-1');
}

/**
 * OpenAI 兼容绘图服务提供方实现类。
 */
export class OpenAIProvider extends BaseGenerationProvider {
    public readonly providerType: ProviderType = 'openai';
    public readonly name: string = 'OpenAI Compatible';
    public override readonly supportsNegativePrompt = false;
    public override readonly supportsHealthPolling = false;

    private readonly _modelCache = new CloudModelListCache();

    public constructor(options: BaseProviderOptions = {}) {
        super(options);
    }

    /**
     * 清空当前提供方内存中的资产缓存并中止在途资产拉取请求。
     */
    public override clearAssetCache(): void {
        this._modelCache.clear();
    }

    private _getConfig(): OpenAIProviderConfig | undefined {
        return this._settingsStore?.getProviderConfig<OpenAIProviderConfig>('openai');
    }

    /**
     * 获取 OpenAI 兼容服务基础地址。
     *
     * @remarks
     * 读取配置中心的 OpenAI 兼容服务地址，未配置时缺省为默认公共接口地址 (https://api.openai.com)。
     * 自动规整末尾斜杠以确保 URL 拼接的一致性。
     */
    public getServerUrl(): string {
        const config = this._getConfig();
        if (config?.serverUrl) {
            return this.normalizeUrl(config.serverUrl);
        }
        return 'https://api.openai.com';
    }

    /**
     * 获取规范化后的 OpenAI 兼容服务基础地址。
     *
     * @remarks
     * 规整用户输入服务地址：
     * - 若输入已包含版本路由（如 "https://api.openai.com/v1"），规整后直接返回；
     * - 若未包含版本路由（如 "https://api.openai.com"），自动追加 "/v1"；
     * 确保下游各接口拼接时不会发生双重 "/v1/v1" 导致 404 故障。
     */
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

    /**
     * 检查 OpenAI 兼容服务连通性。
     *
     * @remarks
     * 优先请求 GET ${v1Base}/models 验证；若网关未提供 /models (404/405/501)，直接对 /images/generations 发轻量 POST 检查。
     *
     * @param signal 中止信号
     */
    public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult> {
        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 OpenAI 兼容服务地址',
            label: 'OpenAI 兼容服务',
            example: 'https://api.openai.com/v1',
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
            okMessage: (ms) => `OpenAI 兼容服务响应正常 (${ms}ms)`,
            fallbackWarningMessage: (ms) =>
                `OpenAI 兼容生图接口可达 (${ms}ms)（服务端未开放 /models，请手动填写模型 ID）`,
            authMessagePrefix: 'OpenAI 兼容服务 API Key 无效或无权访问',
            formatFailure: (res, prefix) => this.formatPingFailure(res, prefix),
        });
    }

    /**
     * 获取 OpenAI 兼容服务的图像相关模型列表。
     *
     * @remarks
     * 请求 GET ${v1Base}/models，过滤 id 含图像关键词的条目。
     * 支持并发请求复用与 60 秒短时内存缓存，避免重复请求。
     * 若后端不支持该接口则静默返回空数组（代理或传输故障仍显式抛出）。
     *
     * @param signal 中止信号
     * @param forceRefresh 是否强制忽略缓存拉取最新数据
     * @returns 图像模型标识数组
     */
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
            logPrefix: '[OpenAIProvider]',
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
                >(response, 'OpenAI 兼容服务');
                // 支持 { data: [...] } 与扁平数组两种响应格式
                const rawModels = Array.isArray(data) ? data : data.data ?? [];
                return filterOpenAIImageModels(rawModels);
            },
        });
    }

    /**
     * 执行 OpenAI 兼容图像生成任务。
     *
     * @remarks
     * 向 /v1/images/generations 接口提交生图请求，优先解析响应中的 b64_json 图像数据，
     * 若服务端仅返回 url 则通过 HTTP 客户端执行二次拉取并转换为 Blob。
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

        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 OpenAI 兼容服务地址',
            label: 'OpenAI 兼容服务',
            example: 'https://api.openai.com/v1',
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

        // 1. 读取激活预设与调用参数（优先使用队列快照固定的 drawingPresetId）
        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>(params);

        const resolvedPrompt = request.prompt;
        const resolvedModel = resolveOpenAIModel(params, drawingPreset);
        const capabilities = resolveOpenAIModelCapabilities(resolvedModel);
        const isSiliconFlow = isSiliconFlowService(config?.serviceId, v1Base);
        const hasExplicitParamDims =
            (typeof params.width === 'number' && Number.isFinite(params.width) && params.width > 0) ||
            (typeof params.height === 'number' && Number.isFinite(params.height) && params.height > 0);
        const rawAspectRatio =
            (typeof params.aspectRatio === 'string' && params.aspectRatio.trim()) ||
            (!hasExplicitParamDims && typeof drawingPreset?.aspectRatio === 'string'
                ? drawingPreset.aspectRatio.trim()
                : '') ||
            '';
        const isAutoSize =
            capabilities.supportsAutoSize &&
            !isSiliconFlow &&
            rawAspectRatio.toLowerCase() === 'auto';

        const resolvedWidth = isAutoSize
            ? undefined
            : ((params.width ?? drawingPreset?.width) as number | undefined);
        const resolvedHeight = isAutoSize
            ? undefined
            : ((params.height ?? drawingPreset?.height) as number | undefined);
        const sizeStr = isAutoSize
            ? capabilities.family === 'gpt-image'
                ? 'auto'
                : undefined
            : buildSizeString(resolvedWidth, resolvedHeight);

        const rawQuality = (params.quality ?? drawingPreset?.quality) as string | undefined;
        const resolvedQuality =
            capabilities.supportsQuality &&
            typeof rawQuality === 'string' &&
            capabilities.qualityOptions.includes(rawQuality)
                ? rawQuality
                : undefined;
        const resolvedStyle = capabilities.supportsStyle
            ? ((params.style ?? drawingPreset?.style) as string | undefined)
            : undefined;
        const resolvedBackground = capabilities.supportsBackground
            ? ((params.background ?? drawingPreset?.background) as string | undefined)
            : undefined;
        const resolvedOutputFormat = capabilities.supportsOutputFormat
            ? ((params.outputFormat ?? drawingPreset?.outputFormat) as string | undefined)
            : undefined;

        // 2. 装配标准生成请求体（接口不支持独立的负向提示词字段，仅发送正向提示词）
        const requestBody: Record<string, unknown> = {
            prompt: resolvedPrompt,
        };
        if (isSiliconFlow) {
            requestBody['batch_size'] = 1;
        } else {
            requestBody['n'] = 1;
        }

        if (capabilities.sendResponseFormatB64) {
            requestBody['response_format'] = 'b64_json';
        }

        if (resolvedModel) requestBody['model'] = resolvedModel;
        if (sizeStr) {
            if (isSiliconFlow) {
                requestBody['image_size'] = sizeStr;
            } else {
                requestBody['size'] = sizeStr;
            }
        }
        if (resolvedQuality) requestBody['quality'] = resolvedQuality;
        if (resolvedStyle) requestBody['style'] = resolvedStyle;
        if (resolvedBackground && resolvedBackground !== 'auto') {
            requestBody['background'] = resolvedBackground;
        }
        if (resolvedOutputFormat) requestBody['output_format'] = resolvedOutputFormat;

        // 3. 自定义 JSON 请求体安全合并与参数兼容前置校验
        const customObj = parseCustomBodyObject(
            params.customBodyJson ?? drawingPreset?.customBodyJson,
            '[OpenAIProvider]'
        );
        mergeSafeCustomBodyJson(
            requestBody,
            customObj,
            new Set(['prompt', isSiliconFlow ? 'batch_size' : 'n'])
        );

        const effectiveOutputFormat =
            typeof requestBody['output_format'] === 'string' && requestBody['output_format'].trim()
                ? requestBody['output_format'].trim()
                : resolvedOutputFormat || undefined;
        const effectiveBackground =
            typeof requestBody['background'] === 'string' && requestBody['background'].trim()
                ? requestBody['background'].trim()
                : resolvedBackground || undefined;
        if (
            effectiveBackground?.toLowerCase() === 'transparent' &&
            effectiveOutputFormat?.toLowerCase() === 'jpeg'
        ) {
            throw new Error(
                'OpenAI GPT Image 透明背景 (transparent) 与 JPEG 输出格式不兼容，请改用 png 或 webp'
            );
        }

        // 4. 发起 HTTP 图像生成请求
        const generateUrl = `${v1Base}/images/generations`;
        let response: Response;
        try {
            response = await this.fetchWithTransport(
                generateUrl,
                {
                    method: 'POST',
                    headers: this._buildHeaders(config?.apiKey),
                    body: JSON.stringify(requestBody),
                    timeoutMs: maxTimeoutMs,
                    signal,
                    retries: 0, // 生图为非幂等计费操作，禁止底层网络重试以防重复扣费
                },
                transport
            );
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                throw toCloudGenerationError(
                    err,
                    'OpenAI 兼容服务请求被限速，请稍后重试',
                    'OpenAI 兼容服务生图失败'
                );
            }
            throw err;
        }

        const responseData = await parseJsonResponseSafely<{
            data?: Array<{ b64_json?: string; url?: string }>;
            images?: Array<{ b64_json?: string; url?: string } | string>;
            error?: unknown;
        }>(response, 'OpenAI 兼容服务');

        const earlyGatewayErr = resolveCloudPayloadErrorMessage(responseData, true);
        if (earlyGatewayErr) {
            throw new Error(`OpenAI 兼容服务生图失败: ${earlyGatewayErr}`);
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
                throw new Error(`OpenAI 兼容服务生图失败: ${payloadErr}`);
            }
            throw new Error('OpenAI 兼容服务返回结果中未包含图像数据');
        }

        // 5. 解析响应图像数据
        let blob: Blob;

        // 优先解析 b64_json 避免 URL 过期；无 b64_json 时拉取 url 字段指向的图像
        if (typeof firstImage.b64_json === 'string' && firstImage.b64_json.trim()) {
            const mime = resolveImageMimeFromOutputFormat(
                firstImage.b64_json,
                effectiveOutputFormat
            );
            blob = base64ToBlob(firstImage.b64_json, mime);
        } else if (firstImage.url) {
            blob = await fetchSecondaryImageBlob({
                imageUrl: firstImage.url,
                startTime,
                maxTimeoutMs,
                serviceLabel: 'OpenAI 兼容服务',
                transport,
                signal,
                fetchWithTransport: (u, init, t) => this.fetchWithTransport(u, init, t),
                onHttpError: (err) =>
                    this.formatProviderHttpError(err, 'OpenAI 兼容服务图像 URL 下载失败'),
            });
        } else {
            throw new Error('OpenAI 兼容服务响应中不含有效图像字段（b64_json 或 url）');
        }

        blob = await ensureValidImageBlob(blob, 'OpenAI 兼容服务');

        // 6. 装配生成元数据（若 customBodyJson 覆写了 model、size、quality 或 style，则同步到最终元数据）
        const finalModel =
            typeof requestBody['model'] === 'string' && requestBody['model'].trim()
                ? requestBody['model'].trim()
                : resolvedModel;
        let finalWidth = resolvedWidth;
        let finalHeight = resolvedHeight;
        let finalAspectRatio = isAutoSize ? 'auto' : undefined;
        const effectiveSizeStr =
            typeof requestBody['image_size'] === 'string'
                ? requestBody['image_size']
                : requestBody['size'];
        if (typeof effectiveSizeStr === 'string') {
            const trimmedSize = effectiveSizeStr.trim();
            const sizeMatch = /^(\d+)\s*[xX×]\s*(\d+)$/.exec(trimmedSize);
            if (sizeMatch) {
                finalWidth = Number(sizeMatch[1]);
                finalHeight = Number(sizeMatch[2]);
                finalAspectRatio = undefined;
            } else if (trimmedSize.toLowerCase() === 'auto') {
                finalWidth = undefined;
                finalHeight = undefined;
                finalAspectRatio = 'auto';
            }
        }
        const finalQuality =
            typeof requestBody['quality'] === 'string' && requestBody['quality'].trim()
                ? requestBody['quality'].trim()
                : resolvedQuality || undefined;
        const finalStyle =
            typeof requestBody['style'] === 'string' && requestBody['style'].trim()
                ? requestBody['style'].trim()
                : resolvedStyle || undefined;
        const finalBackground = effectiveBackground;
        const finalOutputFormat = effectiveOutputFormat;

        const durationMs = Date.now() - startTime;
        const metadata: ImageGenerationMetadata = {
            prompt: resolvedPrompt,
            // OpenAI /v1/images/generations 协议无负向提示词字段，执行元数据如实记录为 undefined
            negativePrompt: undefined,
            engine: 'openai',
            mode: 'txt2img',
            durationMs,
            baseModel: finalModel,
            width: finalWidth,
            height: finalHeight,
            aspectRatio: finalAspectRatio,
            quality: finalQuality,
            style: finalStyle,
            background: finalBackground,
            outputFormat: finalOutputFormat,
        };

        return {
            blob,
            metadata,
        };
    }
}
