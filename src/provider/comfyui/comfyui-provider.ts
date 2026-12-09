/**
 * ComfyUI 绘图服务提供方适配器 (ComfyUIProvider)。
 *
 * 基于 ComfyUI API 对接服务端：
 * 1. 将提示词与参数注入工作流模板并提交至 POST /prompt；
 * 2. 解析服务端返回的 node_errors 节点校验异常；
 * 3. 轮询 GET /history/{prompt_id} 并在完成后从 GET /view 下载图片；
 * 4. 任务取消或超时时采用客户端丢弃策略，仅中止本地轮询，不向服务端发送队列删除或中断指令。
 */

import type {
    AppliedLoraMetadata,
    GenerationRequest,
    GenerationResult,
    ProviderHealthResult,
    ProviderType,
    ImageGenerationMetadata,
    ComfyUIProviderConfig,
    DrawingPresetData,
    ResolvedLoraSpec,
    TransportMode,
    WorkflowPresetData,
} from '@types';
import {
    BaseGenerationProvider,
    type BaseProviderOptions,
    type InFlightAssetSlot,
} from '../base-provider';
import { buildWorkflow, resolveSeed, type WorkflowVariables } from './workflow-builder';
import {
    assertSupportedNativeLoraFiles,
    collectWorkflowAnchorHints,
    hasWeilinNodeInGraph,
    injectNativeLoraNodes,
} from './lora-graph-injector';
import {
    applyTextLoraTagsToPrompt,
    sanitizeLoraPromptsPure,
} from '../../domain';
import { resolveAssetMatch } from '../../util/asset-matcher';
import {
    computeRemainingTimeoutMs,
    ensureValidImageBlob,
    HttpError,
    imageInputToBlob,
    parseJsonResponseSafely,
} from '../../util/http-client';
import { logger } from '../../util/logger';

interface ComfyPromptHistoryOutput {
    images?: Array<{ filename: string; subfolder?: string; type?: string }>;
}

interface ComfyPromptHistoryItem {
    status?: {
        status_str?: string;
        completed?: boolean;
        messages?: unknown[];
    };
    outputs?: Record<string, ComfyPromptHistoryOutput>;
}

/** 解析 ComfyUI 提交接口返回或 HttpError 中的 node_errors / error 详细校验信息 */
function formatComfySubmitError(payload: unknown): string | undefined {
    if (!payload || typeof payload !== 'object') {
        return typeof payload === 'string' && payload.trim() ? payload.trim() : undefined;
    }
    const obj = payload as {
        error?: { message?: string; details?: string } | string;
        node_errors?: Record<
            string,
            {
                errors?: Array<{ message?: string; details?: string } | string>;
                message?: string;
                class_type?: string;
            }
        >;
    };

    if (obj.node_errors && Object.keys(obj.node_errors).length > 0) {
        return Object.entries(obj.node_errors)
            .map(([nodeId, errObj]) => {
                let errorText = '';
                if (Array.isArray(errObj.errors)) {
                    errorText = errObj.errors
                        .map((e) =>
                            typeof e === 'object' && e?.message
                                ? `${e.message}${e.details ? ` (${e.details})` : ''}`
                                : String(e)
                        )
                        .join(', ');
                } else {
                    errorText = errObj.message || JSON.stringify(errObj);
                }
                return `节点 ${nodeId} (${errObj.class_type || 'Unknown'}): ${errorText}`;
            })
            .join('; ');
    }

    if (typeof obj.error === 'string' && obj.error.trim()) {
        return obj.error.trim();
    }
    if (obj.error && typeof obj.error === 'object' && obj.error.message) {
        return `${obj.error.message}${obj.error.details ? ` (${obj.error.details})` : ''}`;
    }
    return undefined;
}

/** 判定 ComfyUI 历史记录中是否已产出有效图像文件 */
function hasComfyImageOutputs(item?: ComfyPromptHistoryItem): boolean {
    if (!item?.outputs) return false;
    return Object.values(item.outputs).some(
        (nodeOut) =>
            Array.isArray(nodeOut?.images) &&
            nodeOut.images.some((img) => typeof img?.filename === 'string' && img.filename.trim().length > 0)
    );
}

/** ComfyUI 提供方初始化配置项 */
export interface ComfyUIProviderOptions extends BaseProviderOptions {
    /** 会话客户端唯一标识符（可选，缺省自动生成随机标识） */
    clientId?: string;
}

/** ComfyUI /object_info 单个节点的输入参数与元数据定义 */
interface ComfyNodeDef {
    input?: {
        required?: Record<string, unknown[]>;
        optional?: Record<string, unknown[]>;
    };
    output?: unknown[];
    output_name?: string[];
    name?: string;
    display_name?: string;
    description?: string;
    category?: string;
}

/** ComfyUI 服务端 /object_info 返回的完整节点字典 */
type ComfyObjectInfoMap = Record<string, ComfyNodeDef>;

/** /object_info/ 精简查询所需的 12 个核心节点类名 */
const REQUIRED_NODE_CLASSES = [
    'CheckpointLoaderSimple',
    'CheckpointLoader',
    'UNETLoader',
    'UnetLoaderGGUF',
    'DiffusionModelLoader',
    'VAELoader',
    'CLIPLoader',
    'DualCLIPLoader',
    'LoraLoader',
    'LoraLoaderModelOnly',
    'KSampler',
    'KSamplerAdvanced',
] as const;

/** LoRA 加载器节点类名 */
const LORA_NODE_CLASSES = ['LoraLoader', 'LoraLoaderModelOnly'] as const;

/** 分批并发拉取 /object_info/{class} 的每批最大并发数 */
const OBJECT_INFO_CONCURRENCY = 4;

/**
 * ComfyUI 绘图服务提供方实现类。
 */
export class ComfyUIProvider extends BaseGenerationProvider {
    public readonly providerType: ProviderType = 'comfyui';
    public readonly name: string = 'ComfyUI';
    public override readonly supportsInpaint = true;

    private _clientId: string;

    // /object_info 节点元数据缓存与并发请求复用
    private _objectInfoCache: {
        data: ComfyObjectInfoMap;
        serverUrl: string;
        transport: string;
        timestamp: number;
    } | null = null;
    private _inFlightObjectInfo?: InFlightAssetSlot<ComfyObjectInfoMap>;
    private _loraObjectInfoCache: {
        data: ComfyObjectInfoMap;
        serverUrl: string;
        transport: string;
        timestamp: number;
    } | null = null;
    private _inFlightLoraObjectInfo?: InFlightAssetSlot<ComfyObjectInfoMap>;
    private _assetCacheGen = 0;

    /** /object_info 节点元数据缓存有效期 (60 秒) */
    private static readonly OBJECT_INFO_CACHE_TTL_MS = 60_000;

    public constructor(options: ComfyUIProviderOptions = {}) {
        super(options);
        this._clientId = options.clientId ?? `st-da-${Math.random().toString(36).substring(2, 10)}`;
    }

    /**
     * 获取 ComfyUI 服务基础地址。
     *
     * @remarks
     * 读取配置中心的 ComfyUI 服务地址，未配置时缺省为默认本地地址 (http://127.0.0.1:8188)。
     * 自动规整末尾斜杠以确保 URL 拼接的一致性。
     */
    public getServerUrl(): string {
        const config = this._settingsStore?.getProviderConfig<ComfyUIProviderConfig>('comfyui');
        if (config?.serverUrl) {
            return this.normalizeUrl(config.serverUrl);
        }
        return 'http://127.0.0.1:8188';
    }

    /**
     * 检查 ComfyUI 服务连通性。
     *
     * @param signal 中止信号
     */
    public async checkHealth(signal?: AbortSignal): Promise<ProviderHealthResult> {
        const urlCheck = this.validateServerUrl(this.getServerUrl(), {
            emptyMessage: '请先填写 ComfyUI 服务地址',
            label: 'ComfyUI 服务',
            example: 'http://127.0.0.1:8188',
        });
        if (!urlCheck.ok) {
            return { status: 'error', message: urlCheck.message };
        }

        const serverUrl = urlCheck.url;
        const transport = this.getTransport();
        const probeUrl = `${serverUrl}/system_stats`;

        const pingResult = await this._httpClient.ping(probeUrl, {
            transport,
            signal,
            timeoutMs: 5000,
        });

        if (pingResult.ok) {
            return {
                status: 'ok',
                latencyMs: pingResult.latencyMs,
                message: `ComfyUI 响应正常 (${pingResult.latencyMs}ms)`,
            };
        }

        return this.formatPingFailure(pingResult);
    }

    /**
     * 清空当前提供方内存中的资产缓存并中止在途资产拉取请求。
     */
    public clearAssetCache(): void {
        this._assetCacheGen += 1;
        this._objectInfoCache = null;
        this._loraObjectInfoCache = null;
        if (this._inFlightObjectInfo) {
            const slot = this._inFlightObjectInfo;
            this._inFlightObjectInfo = undefined;
            slot.controller.abort(new DOMException('Asset cache cleared', 'AbortError'));
        }
        if (this._inFlightLoraObjectInfo) {
            const slot = this._inFlightLoraObjectInfo;
            this._inFlightLoraObjectInfo = undefined;
            slot.controller.abort(new DOMException('Asset cache cleared', 'AbortError'));
        }
    }

    private isCacheFresh(
        entry: { data: ComfyObjectInfoMap; serverUrl: string; transport: string; timestamp: number } | null,
        serverUrl: string,
        transport: string
    ): entry is { data: ComfyObjectInfoMap; serverUrl: string; transport: string; timestamp: number } {
        return Boolean(
            entry &&
                entry.serverUrl === serverUrl &&
                entry.transport === transport &&
                Date.now() - entry.timestamp < ComfyUIProvider.OBJECT_INFO_CACHE_TTL_MS
        );
    }

    /**
     * 按类名分批（每批最多 4 并发）请求 GET /object_info/{class}。
     * 单节点 HTTP 200 `{}` 视为合法空；仅在 404/405/501/异常或目标节点全空时标记回退全量查询。
     */
    private async fetchNodeObjectInfoSubset(
        nodeClasses: readonly string[],
        serverUrl: string,
        transport: TransportMode,
        internalSignal: AbortSignal
    ): Promise<{ data?: ComfyObjectInfoMap; shouldFallback: boolean }> {
        const merged: ComfyObjectInfoMap = {};

        for (let i = 0; i < nodeClasses.length; i += OBJECT_INFO_CONCURRENCY) {
            if (internalSignal.aborted) {
                throw internalSignal.reason ?? new DOMException('Aborted', 'AbortError');
            }
            const batch = nodeClasses.slice(i, i + OBJECT_INFO_CONCURRENCY);
            let batchNeedsFallback = false;

            await Promise.all(
                batch.map(async (nodeClass) => {
                    const nodeUrl = `${serverUrl}/object_info/${encodeURIComponent(nodeClass)}`;
                    try {
                        const response = await this.fetchWithTransport(
                            nodeUrl,
                            { method: 'GET', timeoutMs: 30000, signal: internalSignal },
                            transport
                        );
                        const raw = (await response.json()) as ComfyObjectInfoMap | null | undefined;
                        if (raw && typeof raw === 'object') {
                            for (const [key, def] of Object.entries(raw)) {
                                if (def && typeof def === 'object' && !(key in merged)) {
                                    merged[key] = def;
                                }
                            }
                        }
                    } catch (err: unknown) {
                        if (
                            internalSignal.aborted ||
                            (err instanceof DOMException &&
                                (err.name === 'AbortError' || err.name === 'TimeoutError'))
                        ) {
                            throw err;
                        }
                        this.rethrowTransportDiagnostic(err);
                        batchNeedsFallback = true;
                    }
                })
            );

            if (batchNeedsFallback) {
                return { shouldFallback: true };
            }
        }

        const hasAnyTargetNode = nodeClasses.some((cls) => Boolean(merged[cls]));
        if (!hasAnyTargetNode || Object.keys(merged).length === 0) {
            return { shouldFallback: true };
        }
        return { data: merged, shouldFallback: false };
    }

    private async fetchFullObjectInfo(
        serverUrl: string,
        transport: TransportMode,
        internalSignal: AbortSignal
    ): Promise<ComfyObjectInfoMap> {
        const url = `${serverUrl}/object_info`;
        let response: Response;
        try {
            response = await this.fetchWithTransport(
                url,
                { method: 'GET', timeoutMs: 30000, signal: internalSignal },
                transport
            );
        } catch (err: unknown) {
            this.rethrowTransportDiagnostic(err);
            throw err;
        }
        return await parseJsonResponseSafely<ComfyObjectInfoMap>(response, 'ComfyUI');
    }

    /**
     * 获取 ComfyUI 服务端的 /object_info 节点元数据字典。
     *
     * @remarks
     * 1. 优先按 12 个必要节点类名通过 `/object_info/{class}` 精确分批（4 并发）拉取；
     * 2. 仅在 404/405/501/异常或 12 节点全空/缺失时回退全量 `GET /object_info`；
     * 3. 支持并发单飞复用与 60 秒短时 TTL 缓存。
     *
     * @param signal 中止信号
     * @param forceRefresh 是否强制忽略缓存拉取最新数据
     */
    public async fetchObjectInfo(
        signal?: AbortSignal,
        forceRefresh = false
    ): Promise<ComfyObjectInfoMap> {
        const serverUrl = this.getServerUrl();
        const transport = this.getTransport();
        const cacheKey = `${serverUrl}::${transport}`;

        // 1. 检查有效缓存（地址和协议一致，且未过期）
        if (!forceRefresh && this.isCacheFresh(this._objectInfoCache, serverUrl, transport)) {
            return this._objectInfoCache.data;
        }

        // 2. 发起或复用在途网络请求
        const reqGen = this._assetCacheGen;
        return this.shareInFlightAsset(
            () => this._inFlightObjectInfo,
            (slot) => {
                this._inFlightObjectInfo = slot;
            },
            cacheKey,
            forceRefresh,
            async (internalSignal) => {
                const probe = await this.fetchNodeObjectInfoSubset(
                    REQUIRED_NODE_CLASSES,
                    serverUrl,
                    transport,
                    internalSignal
                );
                const data = probe.shouldFallback || !probe.data
                    ? await this.fetchFullObjectInfo(serverUrl, transport, internalSignal)
                    : probe.data;
                if (
                    reqGen === this._assetCacheGen &&
                    this.getServerUrl() === serverUrl &&
                    this.getTransport() === transport
                ) {
                    this._objectInfoCache = {
                        data,
                        serverUrl,
                        transport,
                        timestamp: Date.now(),
                    };
                }
                return data;
            },
            signal
        );
    }

    /**
     * 仅拉取 LoRA 加载器节点（`LoraLoader` / `LoraLoaderModelOnly`），命中完整 `/object_info` 缓存时直接复用。
     */
    private async fetchLoraObjectInfo(signal?: AbortSignal): Promise<ComfyObjectInfoMap> {
        const serverUrl = this.getServerUrl();
        const transport = this.getTransport();
        const cacheKey = `${serverUrl}::${transport}::lora`;

        if (this.isCacheFresh(this._objectInfoCache, serverUrl, transport)) {
            return this._objectInfoCache.data;
        }
        if (this.isCacheFresh(this._loraObjectInfoCache, serverUrl, transport)) {
            return this._loraObjectInfoCache.data;
        }

        const reqGen = this._assetCacheGen;
        return this.shareInFlightAsset(
            () => this._inFlightLoraObjectInfo,
            (slot) => {
                this._inFlightLoraObjectInfo = slot;
            },
            cacheKey,
            false,
            async (internalSignal) => {
                const probe = await this.fetchNodeObjectInfoSubset(
                    LORA_NODE_CLASSES,
                    serverUrl,
                    transport,
                    internalSignal
                );
                const data = probe.shouldFallback || !probe.data
                    ? await this.fetchFullObjectInfo(serverUrl, transport, internalSignal)
                    : probe.data;
                if (
                    reqGen === this._assetCacheGen &&
                    this.getServerUrl() === serverUrl &&
                    this.getTransport() === transport
                ) {
                    const cacheEntry = {
                        data,
                        serverUrl,
                        transport,
                        timestamp: Date.now(),
                    };
                    if (probe.shouldFallback || !probe.data) {
                        this._objectInfoCache = cacheEntry;
                    } else {
                        this._loraObjectInfoCache = cacheEntry;
                    }
                }
                return data;
            },
            signal
        );
    }

    /**
     * 获取 ComfyUI 服务端支持的主模型列表。
     *
     * @param signal 中止信号
     * @returns 可用模型文件名数组
     */
    public async fetchModels(signal?: AbortSignal): Promise<string[]> {
        const cat = await this.fetchCategorizedModels(signal);
        return Array.from(new Set([...cat.checkpoints, ...cat.unets]));
    }

    /**
     * 获取按类别分组的 ComfyUI 服务端支持的主模型列表。
     *
     * @param signal 中止信号
     * @returns 包含 checkpoints 与 unets 的分类模型列表
     */
    public async fetchCategorizedModels(
        signal?: AbortSignal
    ): Promise<{ checkpoints: string[]; unets: string[] }> {
        const data = await this.fetchObjectInfo(signal);

        const checkpoints = new Set<string>();
        const unets = new Set<string>();

        // 1. Checkpoint 模型 (CheckpointLoader / CheckpointLoaderSimple)
        const simpleCkpt = data?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
        if (Array.isArray(simpleCkpt)) {
            for (const name of simpleCkpt) {
                if (typeof name === 'string' && name.trim()) checkpoints.add(name.trim());
            }
        }
        const fullCkpt = data?.CheckpointLoader?.input?.required?.ckpt_name?.[0];
        if (Array.isArray(fullCkpt)) {
            for (const name of fullCkpt) {
                if (typeof name === 'string' && name.trim()) checkpoints.add(name.trim());
            }
        }

        // 2. UNet / 扩散模型 (UNETLoader / UnetLoaderGGUF / DiffusionModelLoader)
        const unetNames = data?.UNETLoader?.input?.required?.unet_name?.[0];
        if (Array.isArray(unetNames)) {
            for (const name of unetNames) {
                if (typeof name === 'string' && name.trim()) unets.add(name.trim());
            }
        }
        const ggufNames = data?.UnetLoaderGGUF?.input?.required?.unet_name?.[0];
        if (Array.isArray(ggufNames)) {
            for (const name of ggufNames) {
                if (typeof name === 'string' && name.trim()) unets.add(name.trim());
            }
        }
        const diffNames = data?.DiffusionModelLoader?.input?.required?.unet_name?.[0];
        if (Array.isArray(diffNames)) {
            for (const name of diffNames) {
                if (typeof name === 'string' && name.trim()) unets.add(name.trim());
            }
        }

        return {
            checkpoints: Array.from(checkpoints),
            unets: Array.from(unets),
        };
    }

    /**
     * 获取 ComfyUI 服务端已加载的 VAE 模型列表。
     *
     * @param signal 中止信号
     * @returns 可用 VAE 模型名称数组
     */
    public async fetchVaes(signal?: AbortSignal): Promise<string[]> {
        const data = await this.fetchObjectInfo(signal);

        const vaeSet = new Set<string>();
        const vaeNames = data?.VAELoader?.input?.required?.vae_name?.[0];
        if (Array.isArray(vaeNames)) {
            for (const name of vaeNames) {
                if (typeof name === 'string' && name.trim()) {
                    vaeSet.add(name.trim());
                }
            }
        }

        return Array.from(vaeSet);
    }

    /**
     * 获取 ComfyUI 服务端已加载的 CLIP 编码器模型列表。
     *
     * @param signal 中止信号
     * @returns 可用 CLIP 模型名称数组
     */
    public async fetchClips(signal?: AbortSignal): Promise<string[]> {
        const data = await this.fetchObjectInfo(signal);

        const clipSet = new Set<string>();
        const clipNames = data?.CLIPLoader?.input?.required?.clip_name?.[0];
        if (Array.isArray(clipNames)) {
            for (const name of clipNames) {
                if (typeof name === 'string' && name.trim()) {
                    clipSet.add(name.trim());
                }
            }
        }
        const dualClipNames = data?.DualCLIPLoader?.input?.required?.clip_name1?.[0];
        if (Array.isArray(dualClipNames)) {
            for (const name of dualClipNames) {
                if (typeof name === 'string' && name.trim()) {
                    clipSet.add(name.trim());
                }
            }
        }

        return Array.from(clipSet);
    }

    /** 从 /object_info 元数据中提取可用的 LoRA 模型文件名清单 */
    private extractLorasFromObjectInfo(data: ComfyObjectInfoMap): string[] {
        const loras = new Set<string>();

        const list1 = data?.LoraLoader?.input?.required?.lora_name?.[0];
        if (Array.isArray(list1)) {
            for (const name of list1) {
                if (typeof name === 'string' && name.trim()) {
                    loras.add(name.trim());
                }
            }
        }
        const list2 = data?.LoraLoaderModelOnly?.input?.required?.lora_name?.[0];
        if (Array.isArray(list2)) {
            for (const name of list2) {
                if (typeof name === 'string' && name.trim()) {
                    loras.add(name.trim());
                }
            }
        }

        return Array.from(loras);
    }

    /**
     * 获取 ComfyUI 服务端已载入的 LoRA 模型列表。
     *
     * @param signal 中止信号
     * @returns 可用 LoRA 模型文件名数组
     */
    public async fetchLoras(signal?: AbortSignal): Promise<string[]> {
        const data = await this.fetchObjectInfo(signal);
        return this.extractLorasFromObjectInfo(data);
    }

    /**
     * 获取 ComfyUI 服务端支持的采样算法列表。
     *
     * @param signal 中止信号
     * @returns 可用采样算法名称数组
     */
    public async fetchSamplers(signal?: AbortSignal): Promise<string[]> {
        const data = await this.fetchObjectInfo(signal);
        const samplers = new Set<string>();

        const ksamplerSamplers = data?.KSampler?.input?.required?.sampler_name?.[0];
        if (Array.isArray(ksamplerSamplers)) {
            for (const name of ksamplerSamplers) {
                if (typeof name === 'string' && name.trim()) {
                    samplers.add(name.trim());
                }
            }
        }
        const customSamplers = data?.KSamplerAdvanced?.input?.required?.sampler_name?.[0];
        if (Array.isArray(customSamplers)) {
            for (const name of customSamplers) {
                if (typeof name === 'string' && name.trim()) {
                    samplers.add(name.trim());
                }
            }
        }

        return Array.from(samplers);
    }

    /**
     * 获取 ComfyUI 服务端支持的调度器列表。
     *
     * @param signal 中止信号
     * @returns 可用调度器名称数组
     */
    public async fetchSchedulers(signal?: AbortSignal): Promise<string[]> {
        const data = await this.fetchObjectInfo(signal);
        const schedulers = new Set<string>();

        const ksamplerSchedulers = data?.KSampler?.input?.required?.scheduler?.[0];
        if (Array.isArray(ksamplerSchedulers)) {
            for (const name of ksamplerSchedulers) {
                if (typeof name === 'string' && name.trim()) {
                    schedulers.add(name.trim());
                }
            }
        }
        const customSchedulers = data?.KSamplerAdvanced?.input?.required?.scheduler?.[0];
        if (Array.isArray(customSchedulers)) {
            for (const name of customSchedulers) {
                if (typeof name === 'string' && name.trim()) {
                    schedulers.add(name.trim());
                }
            }
        }

        return Array.from(schedulers);
    }

    /**
     * 上传二进制图像文件至 ComfyUI 服务端。
     *
     * @param blob 待上传的图片二进制 Blob
     * @param fileName 上传文件名 (如 st_inpaint_init_xxx.png)
     * @param imageType 目标目录类型，默认为 'input'
     * @param signal 中止信号
     * @returns 服务端确认的文件名
     */
    private assertInpaintTransportSupported(transport: string): void {
        // 官方 SillyTavern /proxy/:url(*) 仅解析 JSON/urlencoded 并通过 JSON.stringify 转发，不支持 multipart/form-data 文件表单
        if (transport === 'relay') {
            throw new Error(
                'ComfyUI 局部重绘不支持「酒馆代理 (`relay`)」模式：上传底图与蒙版需提交 multipart/form-data 文件表单，官方 SillyTavern /proxy/ 仅转发 JSON 请求。请前往「插件设置 -> 连接方式」切换为「浏览器直连」，并为 ComfyUI 启动参数添加 --enable-cors-header *。'
            );
        }
    }

    private async _isPromptPresentInQueue(
        serverUrl: string,
        promptId: string,
        transport: TransportMode,
        timeoutMs: number,
        signal?: AbortSignal
    ): Promise<boolean | undefined> {
        try {
            const resp = await this.fetchWithTransport(
                `${serverUrl}/queue`,
                {
                    method: 'GET',
                    timeoutMs: Math.min(5000, timeoutMs),
                    retries: 0,
                    signal,
                },
                transport
            );
            const data = await parseJsonResponseSafely<{
                queue_running?: unknown[];
                queue_pending?: unknown[];
            }>(resp, 'ComfyUI');
            if (
                !data ||
                !Array.isArray(data.queue_running) ||
                !Array.isArray(data.queue_pending)
            ) {
                return undefined;
            }
            const hasPrompt = (entries: unknown[]): boolean =>
                entries.some((entry) => Array.isArray(entry) && entry[1] === promptId);
            return hasPrompt(data.queue_running) || hasPrompt(data.queue_pending);
        } catch {
            return undefined;
        }
    }

    public async uploadImageBlob(
        blob: Blob,
        fileName: string,
        imageType = 'input',
        signal?: AbortSignal,
        timeoutMs = 30000
    ): Promise<string> {
        const serverUrl = this.getServerUrl();
        const transport = this.getTransport();
        this.assertInpaintTransportSupported(transport);
        const formData = new FormData();
        formData.append('image', blob, fileName);
        formData.append('type', imageType);
        formData.append('overwrite', 'true');

        const uploadUrl = `${serverUrl}/upload/image`;
        let response: Response;
        try {
            response = await this.fetchWithTransport(
                uploadUrl,
                {
                    method: 'POST',
                    body: formData,
                    timeoutMs,
                    retries: 0,
                    signal,
                },
                transport
            );
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                throw this.formatProviderHttpError(err, 'ComfyUI 上传重绘底图/蒙版失败');
            }
            throw err;
        }

        const data = await parseJsonResponseSafely<{ name?: string }>(response, 'ComfyUI');
        return data.name || fileName;
    }

    /**
     * 解析本次生图任务采用的工作流模板（显式入参优先，缺省读取预设绑定模板）。
     */
    private resolveWorkflowTemplate(
        params: Record<string, unknown>,
        drawingPreset: DrawingPresetData | undefined,
        isInpaintMode: boolean
    ): { rawWorkflow: Record<string, unknown>; resolvedWorkflowId?: string } {
        let rawWorkflow: Record<string, unknown> | undefined;
        let resolvedWorkflowId: string | undefined;

        if (params.workflow) {
            resolvedWorkflowId = (isInpaintMode
                ? (params.inpaintPresetId ?? params.workflowId ?? drawingPreset?.inpaintPresetId)
                : (params.txt2imgWorkflowId ?? params.workflowId ?? drawingPreset?.txt2imgWorkflowId)) as string | undefined;
            if (typeof params.workflow === 'string') {
                try {
                    rawWorkflow = JSON.parse(params.workflow);
                } catch {
                    throw new Error('ComfyUI 工作流 JSON 格式解析失败');
                }
            } else if (typeof params.workflow === 'object' && params.workflow !== null) {
                rawWorkflow = params.workflow as Record<string, unknown>;
            }
        } else if (this._settingsStore) {
            resolvedWorkflowId = isInpaintMode
                ? ((params.inpaintPresetId ?? params.workflowId ?? drawingPreset?.inpaintPresetId) as string | undefined)
                : ((params.txt2imgWorkflowId as string | undefined) ??
                  (params.workflowId as string | undefined) ??
                  drawingPreset?.txt2imgWorkflowId);

            if (!resolvedWorkflowId) {
                throw new Error(
                    isInpaintMode
                        ? '当前预设未选择局部重绘工作流，请前往「ComfyUI → 工作流模板」导入或选择包含蒙版节点的工作流'
                        : '当前预设未配置文生图工作流，请在设置中绑定'
                );
            }

            const workflowPreset = this._settingsStore.getPreset?.<WorkflowPresetData>(
                'workflows',
                resolvedWorkflowId
            );
            if (workflowPreset?.data?.workflow) {
                rawWorkflow = workflowPreset.data.workflow;
            } else {
                throw new Error(`缺少有效的工作流模板：绑定的工作流预设不存在或已失效 (ID: ${resolvedWorkflowId})`);
            }
        }

        if (!rawWorkflow || Object.keys(rawWorkflow).length === 0) {
            throw new Error('缺少有效的工作流模板，请在设置中选择或在请求参数中传入');
        }

        return { rawWorkflow, resolvedWorkflowId };
    }

    /**
     * 依据工作流是否包含 WeiLin 节点完成提示词清洗、标签转译或原生 `/object_info` LoRA 解析与元数据生成。
     */
    private async prepareWorkflowLoras(
        rawWorkflow: Record<string, unknown>,
        request: GenerationRequest,
        signal?: AbortSignal
    ): Promise<{
        isWeilinWorkflow: boolean;
        promptText: string;
        negativePromptText: string;
        resolvedNativeLoras: ResolvedLoraSpec[];
        supportsLoraLoader: boolean;
        supportsLoraLoaderModelOnly: boolean;
        appliedLoraMetadata: AppliedLoraMetadata[];
    }> {
        const isWeilinWorkflow = hasWeilinNodeInGraph(rawWorkflow);
        const requestedLoras = request.loras ?? [];

        if (isWeilinWorkflow) {
            const sanitized = sanitizeLoraPromptsPure(request.prompt, request.negativePrompt, {
                allowLora: false,
                allowWlr: true,
                sourceLabel: 'ComfyUI WeiLin 工作流',
                guidance: 'WeiLin 节点仅支持正向提示词中的 <wlr:...> 语法，已剥离不兼容的 <lora:...> 或负向 LoRA 标签',
            });
            this.reportLoraWarning(sanitized.warningMessage, 'ComfyUI WeiLin 工作流', sanitized.strippedTags);
            return {
                isWeilinWorkflow: true,
                promptText: applyTextLoraTagsToPrompt(sanitized.positivePrompt, requestedLoras, 'wlr'),
                negativePromptText: sanitized.negativePrompt,
                resolvedNativeLoras: [],
                supportsLoraLoader: true,
                supportsLoraLoaderModelOnly: true,
                appliedLoraMetadata: requestedLoras.map((lora) => ({
                    modelName: lora.modelName,
                    modelWeight: lora.modelWeight,
                    clipWeight: lora.clipWeight,
                    triggerWeight: lora.triggerWeight,
                })),
            };
        }

        const sanitized = sanitizeLoraPromptsPure(request.prompt, request.negativePrompt, {
            allowLora: false,
            allowWlr: false,
            sourceLabel: 'ComfyUI 原生工作流',
            guidance: '原生工作流通过 LoRA 模型管理自动拼接节点，正文中手写的 <lora:...>/<wlr:...> 不生效',
        });
        this.reportLoraWarning(sanitized.warningMessage, 'ComfyUI 原生工作流', sanitized.strippedTags);

        let resolvedNativeLoras: ResolvedLoraSpec[] = [];
        let supportsLoraLoader = true;
        let supportsLoraLoaderModelOnly = true;

        if (requestedLoras.length > 0) {
            assertSupportedNativeLoraFiles(requestedLoras);

            const objectInfo = await this.fetchLoraObjectInfo(signal);
            supportsLoraLoader = Boolean(objectInfo?.LoraLoader);
            supportsLoraLoaderModelOnly = Boolean(objectInfo?.LoraLoaderModelOnly);
            if (!supportsLoraLoader && !supportsLoraLoaderModelOnly) {
                throw new Error(
                    'ComfyUI 服务端 /object_info 未检测到内置 LoraLoader 或 LoraLoaderModelOnly 节点，无法动态加载 LoRA'
                );
            }

            const serverLoras = this.extractLorasFromObjectInfo(objectInfo);
            if (serverLoras.length === 0) {
                throw new Error(
                    `ComfyUI 服务端可用 LoRA 列表为空，未找到 LoRA 模型 "${requestedLoras[0].modelName}"。请确认文件已放入 ComfyUI/models/loras 目录并点击「测试连接/同步模型」。`
                );
            }

            resolvedNativeLoras = requestedLoras.map((lora) => {
                const matchRes = resolveAssetMatch(lora.modelName, serverLoras);
                if (matchRes.status === 'missing') {
                    throw new Error(
                        `ComfyUI 服务端未找到 LoRA 模型 "${lora.modelName}"，请确认文件位于 ComfyUI/models/loras 目录并点击「测试连接/同步模型」刷新列表`
                    );
                }
                if (matchRes.status === 'ambiguous') {
                    throw new Error(
                        `ComfyUI 服务端存在多个同名 LoRA 文件 (${matchRes.candidates.join(', ')})，请在 LoRA 模型管理中重新选择含完整子目录路径的模型 "${lora.modelName}"`
                    );
                }
                return {
                    ...lora,
                    modelName: matchRes.value,
                };
            });
        }

        return {
            isWeilinWorkflow: false,
            promptText: sanitized.positivePrompt,
            negativePromptText: sanitized.negativePrompt,
            resolvedNativeLoras,
            supportsLoraLoader,
            supportsLoraLoaderModelOnly,
            appliedLoraMetadata: resolvedNativeLoras.map((lora) => ({
                modelName: lora.modelName,
                modelWeight: lora.modelWeight,
                clipWeight: lora.clipWeight,
            })),
        };
    }

    /**
     * 执行 ComfyUI 图像生成任务。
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
            emptyMessage: '请先填写 ComfyUI 服务地址',
            label: 'ComfyUI 服务',
            example: 'http://127.0.0.1:8188',
        });
        if (!urlCheck.ok) {
            throw new Error(urlCheck.message);
        }

        const startTime = Date.now();
        const transport = this.getTransport();
        const serverUrl = urlCheck.url;
        const params = request.parameters ?? {};
        const maxTimeoutMs = this.getTimeoutMs();

        // 1. 读取激活的生图参数预设（优先使用队列快照固定的 drawingPresetId）
        const drawingPreset = this.resolveDrawingPreset<DrawingPresetData>(params);

        const isInpaintMode = params.mode === 'inpaint';

        // 2. 加载工作流模板
        const { rawWorkflow, resolvedWorkflowId } = this.resolveWorkflowTemplate(
            params,
            drawingPreset,
            isInpaintMode
        );

        // 3. 检测当前工作流是否含 WeiLin 节点并处理提示词与 LoRA 加载策略
        const {
            isWeilinWorkflow,
            promptText,
            negativePromptText,
            resolvedNativeLoras,
            supportsLoraLoader,
            supportsLoraLoaderModelOnly,
            appliedLoraMetadata,
        } = await this.prepareWorkflowLoras(rawWorkflow, request, signal);

        const anchorHints = collectWorkflowAnchorHints(rawWorkflow);
        const resolvedBaseModel = (params.baseModel ?? drawingPreset?.baseModel) as string | undefined;
        const extraModels = (params.extraModels ?? drawingPreset?.extraModels ?? []) as string[];
        const resolvedSeed = resolveSeed(params.seed as number | undefined ?? drawingPreset?.seed);

        let uploadedInitImageName: string | undefined;
        let uploadedMaskImageName: string | undefined;

        if (isInpaintMode) {
            this.assertInpaintTransportSupported(transport);
            const sourceImage = request.sourceImage;
            const maskImage = request.maskImage;

            if (!sourceImage) {
                throw new Error('局部重绘模式下必须提供底图数据');
            }
            if (!maskImage) {
                throw new Error('局部重绘模式下必须提供遮罩蒙版数据');
            }

            const uploadFetchTimeoutMs = computeRemainingTimeoutMs(startTime, maxTimeoutMs, 'ComfyUI');
            const [rawSourceBlob, rawMaskBlob] = await Promise.all([
                imageInputToBlob(sourceImage, { signal, timeoutMs: uploadFetchTimeoutMs, transport }),
                imageInputToBlob(maskImage, { signal, timeoutMs: uploadFetchTimeoutMs, transport }),
            ]);
            const [sourceBlob, maskBlob] = await Promise.all([
                ensureValidImageBlob(rawSourceBlob, 'ComfyUI 重绘底图'),
                ensureValidImageBlob(rawMaskBlob, 'ComfyUI 重绘蒙版'),
            ]);

            const timestamp = Date.now();
            const randSuffix = Math.random().toString(36).slice(2, 6);
            const sourceFileName = `st_inpaint_init_${timestamp}_${randSuffix}.png`;
            const maskFileName = `st_inpaint_mask_${timestamp}_${randSuffix}.png`;
            const uploadPostTimeoutMs = computeRemainingTimeoutMs(startTime, maxTimeoutMs, 'ComfyUI');

            [uploadedInitImageName, uploadedMaskImageName] = await Promise.all([
                this.uploadImageBlob(sourceBlob, sourceFileName, 'input', signal, uploadPostTimeoutMs),
                this.uploadImageBlob(maskBlob, maskFileName, 'input', signal, uploadPostTimeoutMs),
            ]);
        }

        const variables: WorkflowVariables = {
            basemodel_name: resolvedBaseModel,
            model_name: resolvedBaseModel,
            unet_name: (params.unetName ?? resolvedBaseModel) as string | undefined,
            clip_name: (params.clipName ?? drawingPreset?.clipName ?? '') as string,
            vae_name: (params.vaeName ?? drawingPreset?.vaeName ?? '') as string,

            prompt: promptText,
            negative_prompt: negativePromptText,

            seed: resolvedSeed,
            steps: (params.steps ?? drawingPreset?.steps ?? 28) as number,
            cfg: (params.cfgScale ?? drawingPreset?.cfgScale ?? 6) as number,
            sampler_name: (params.samplerName ?? drawingPreset?.samplerName ?? 'euler_ancestral') as string,
            scheduler: (params.scheduler ?? drawingPreset?.scheduler ?? 'normal') as string,
            denoise: isInpaintMode
                ? ((params.denoiseStrength ?? 0.75) as number)
                : ((params.denoise ?? 1.0) as number),
            width: isInpaintMode
                ? (params.width as number | undefined)
                : ((params.width ?? drawingPreset?.width ?? 832) as number),
            height: isInpaintMode
                ? (params.height as number | undefined)
                : ((params.height ?? drawingPreset?.height ?? 1216) as number),
            batch_size: (params.batchSize ?? 1) as number | undefined,
        };

        if (isInpaintMode && uploadedInitImageName) {
            variables['input_image'] = uploadedInitImageName;
            variables['inpaint_image'] = uploadedInitImageName;
            if (uploadedMaskImageName) {
                variables['inpaint_mask'] = uploadedMaskImageName;
                variables['mask_image'] = uploadedMaskImageName;
            }
            variables['mask_blur'] = (params.maskBlur ?? 4) as number;
        }

        if (Array.isArray(extraModels)) {
            extraModels.forEach((mName, idx) => {
                if (typeof mName === 'string' && mName.trim()) {
                    variables[`extramodel_name${idx + 1}`] = mName.trim();
                }
            });
        }

        if (params.variables && typeof params.variables === 'object') {
            for (const [k, v] of Object.entries(params.variables as Record<string, unknown>)) {
                if (typeof v === 'string' || typeof v === 'number') {
                    variables[k] = v;
                }
            }
        }

        let injectedWorkflow = buildWorkflow(rawWorkflow, variables);

        // 提交前校验分立模型工作流是否已选择所需的外置 CLIP / VAE 模型，避免将空字符串直接发往服务端
        for (const node of Object.values(injectedWorkflow)) {
            if (!node || typeof node !== 'object') continue;
            const nodeObj = node as { class_type?: unknown; inputs?: Record<string, unknown> };
            const classType = typeof nodeObj.class_type === 'string' ? nodeObj.class_type : '';
            const inputs = nodeObj.inputs;
            if (!inputs || typeof inputs !== 'object') continue;

            if (classType === 'CLIPLoader') {
                const clipVal = typeof inputs.clip_name === 'string' ? inputs.clip_name.trim() : '';
                if (!clipVal) {
                    throw new Error('当前 UNet 工作流尚未选择 CLIP 模型，请前往「ComfyUI → 模型配置」指定 CLIP 模型文件');
                }
            } else if (classType === 'DualCLIPLoader') {
                const clip1 = typeof inputs.clip_name1 === 'string' ? inputs.clip_name1.trim() : '';
                const clip2 = typeof inputs.clip_name2 === 'string' ? inputs.clip_name2.trim() : '';
                if (!clip1 || !clip2) {
                    throw new Error('当前 UNet 工作流尚未完整选择双 CLIP 模型，请前往「ComfyUI → 模型配置」或在工作流蓝图中指定');
                }
            } else if (classType === 'VAELoader') {
                const vaeVal = typeof inputs.vae_name === 'string' ? inputs.vae_name.trim() : '';
                if (!vaeVal) {
                    throw new Error('当前 UNet 工作流尚未选择 VAE 模型，请前往「ComfyUI → 模型配置」指定 VAE 模型文件');
                }
            }
        }

        // 原生工作流下，于完成占位符替换与常规字段校验后动态串联 LoraLoader / LoraLoaderModelOnly 节点
        if (!isWeilinWorkflow && resolvedNativeLoras.length > 0) {
            injectedWorkflow = injectNativeLoraNodes(injectedWorkflow, resolvedNativeLoras, {
                anchorHints,
                supportsLoraLoader,
                supportsLoraLoaderModelOnly,
            });
        }

        // 4. 提交工作流至 POST /prompt 接口并校验 node_errors（传输诊断故障直接抛出原引导）
        const promptPayload = {
            client_id: this._clientId,
            prompt: injectedWorkflow,
        };

        const promptTimeoutMs = computeRemainingTimeoutMs(startTime, maxTimeoutMs, 'ComfyUI');
        let submitResponse: Response;
        try {
            submitResponse = await this.fetchWithTransport(
                `${serverUrl}/prompt`,
                {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(promptPayload),
                    timeoutMs: promptTimeoutMs,
                    retries: 0,
                    signal,
                },
                transport
            );
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                throw this.formatProviderHttpError(err, 'ComfyUI 工作流校验失败', formatComfySubmitError);
            }
            throw err;
        }

        const submitResult = await parseJsonResponseSafely<{
            prompt_id?: string;
            error?: unknown;
            node_errors?: Record<string, unknown>;
        }>(submitResponse, 'ComfyUI');

        const submitErrDetail = formatComfySubmitError(submitResult);
        if (submitErrDetail) {
            throw new Error(`ComfyUI 工作流校验失败: ${submitErrDetail}`);
        }

        const promptId = submitResult.prompt_id;
        if (!promptId) {
            throw new Error('ComfyUI 未返回有效任务标识 (prompt_id)');
        }

        // 5. 轮询 GET /history/{prompt_id} 等待任务执行完成，收到中止信号时仅客户端退出（不发服务端中断）
        const pollIntervalMs = 1000;
        const maxConsecutiveNetworkErrors = 5;
        let consecutiveNetworkErrors = 0;
        let consecutiveEmptyHistoryPolls = 0;
        let promptHistory: ComfyPromptHistoryItem | undefined;

        while (true) {
            if (signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }

            const remainingPollMs = maxTimeoutMs - (Date.now() - startTime);
            if (remainingPollMs <= 0) {
                throw new Error(`ComfyUI 生图执行超时 (超过 ${Math.round(maxTimeoutMs / 1000)} 秒)`);
            }

            await this.sleep(Math.min(pollIntervalMs, remainingPollMs), signal);

            const pollTimeoutMs = maxTimeoutMs - (Date.now() - startTime);
            if (pollTimeoutMs <= 0) {
                throw new Error(`ComfyUI 生图执行超时 (超过 ${Math.round(maxTimeoutMs / 1000)} 秒)`);
            }

            let historyData: Record<string, ComfyPromptHistoryItem> | undefined;
            try {
                const historyResponse = await this.fetchWithTransport(
                    `${serverUrl}/history/${promptId}`,
                    { method: 'GET', timeoutMs: pollTimeoutMs, retries: 0, signal },
                    transport
                );
                if (historyResponse.ok) {
                    historyData = await parseJsonResponseSafely<Record<string, ComfyPromptHistoryItem>>(
                        historyResponse,
                        'ComfyUI'
                    );
                }
                consecutiveNetworkErrors = 0;
            } catch (err: unknown) {
                if (signal?.aborted) {
                    throw err;
                }
                if (err instanceof HttpError) {
                    this.rethrowTransportDiagnostic(err);
                    if (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429) {
                        throw new Error(`ComfyUI 轮询任务状态失败 (HTTP ${err.status})`);
                    }
                }
                consecutiveNetworkErrors++;
                if (consecutiveNetworkErrors >= maxConsecutiveNetworkErrors) {
                    throw new Error(
                        `ComfyUI 服务连接中断（连续 ${consecutiveNetworkErrors} 次轮询不可达），请检查 ComfyUI 服务是否正常运行`
                    );
                }
                logger.warn(
                    `[ComfyUI] 轮询任务状态网络瞬断 (${consecutiveNetworkErrors}/${maxConsecutiveNetworkErrors})，稍后重试 (prompt_id: ${promptId}):`,
                    err
                );
                continue;
            }

            if (historyData) {
                const currentHistory = historyData[promptId];

                if (currentHistory) {
                    consecutiveEmptyHistoryPolls = 0;
                    if (currentHistory.status?.status_str === 'error') {
                        let errorDetails = '';
                        if (Array.isArray(currentHistory.status.messages)) {
                            const errMessages: string[] = [];
                            for (const msgItem of currentHistory.status.messages) {
                                if (Array.isArray(msgItem)) {
                                    const [event, payload] = msgItem;
                                    if (event === 'execution_error' && typeof payload === 'object' && payload !== null) {
                                        const p = payload as Record<string, unknown>;
                                        const nodeInfo = p.node_id ? `节点 ${p.node_id} (${p.node_type || 'Unknown'}): ` : '';
                                        const exMsg = p.exception_message || p.exception_type || JSON.stringify(p);
                                        errMessages.push(`${nodeInfo}${exMsg}`);
                                    }
                                } else if (typeof msgItem === 'string') {
                                    errMessages.push(msgItem);
                                }
                            }
                            if (errMessages.length > 0) {
                                errorDetails = errMessages.join('; ');
                            }
                        }
                        if (!errorDetails) {
                            errorDetails = '未知节点执行异常';
                        }
                        throw new Error(`ComfyUI 执行失败: ${errorDetails}`);
                    }

                    if (hasComfyImageOutputs(currentHistory)) {
                        promptHistory = currentHistory;
                        break;
                    }

                    // 任务已完成但无图像输出节点，立刻报错避免空转等到超时
                    if (
                        currentHistory.status?.completed === true ||
                        currentHistory.status?.status_str === 'success'
                    ) {
                        throw new Error('ComfyUI 执行完成，但未检索到有效图像输出');
                    }
                } else {
                    consecutiveEmptyHistoryPolls++;
                    // 每 15 轮空历史检查一次 /queue 并复核 /history，若服务端已重启丢弃任务则提前报错退出
                    if (consecutiveEmptyHistoryPolls > 0 && consecutiveEmptyHistoryPolls % 15 === 0) {
                        const queued = await this._isPromptPresentInQueue(
                            serverUrl,
                            promptId,
                            transport,
                            pollTimeoutMs,
                            signal
                        );
                        if (queued === false) {
                            try {
                                const recheckResp = await this.fetchWithTransport(
                                    `${serverUrl}/history/${promptId}`,
                                    { method: 'GET', timeoutMs: Math.min(3000, pollTimeoutMs), retries: 0, signal },
                                    transport
                                );
                                const recheckData = await parseJsonResponseSafely<
                                    Record<string, ComfyPromptHistoryItem>
                                >(recheckResp, 'ComfyUI');
                                if (recheckData[promptId]) {
                                    if (hasComfyImageOutputs(recheckData[promptId])) {
                                        promptHistory = recheckData[promptId];
                                        break;
                                    }
                                    continue;
                                }
                            } catch (recheckErr: unknown) {
                                if (signal?.aborted) {
                                    throw recheckErr;
                                }
                            }
                            throw new Error('ComfyUI 任务已不在执行或排队队列中（服务端可能已重启或任务被清除）');
                        }
                    }
                }
            }
        }

        // 6. 检索输出图像并请求 /view 获取图像二进制
        let targetImage: { filename: string; subfolder?: string; type?: string } | undefined;
        let fallbackImage: { filename: string; subfolder?: string; type?: string } | undefined;

        const outputs = promptHistory?.outputs || {};
        for (const nodeOutput of Object.values(outputs)) {
            if (Array.isArray(nodeOutput.images)) {
                for (const img of nodeOutput.images) {
                    if (img && typeof img.filename === 'string' && img.filename.trim().length > 0) {
                        const imgType = img.type || 'output';
                        if (imgType === 'output') {
                            targetImage = img;
                            break;
                        }
                        if (!fallbackImage || (fallbackImage.type === 'temp' && imgType !== 'temp')) {
                            fallbackImage = img;
                        }
                    }
                }
                if (targetImage) {
                    break;
                }
            }
        }

        const chosenImage = targetImage || fallbackImage;
        if (!chosenImage) {
            throw new Error('ComfyUI 执行完成，但未检索到有效图像输出');
        }

        const viewParams = new URLSearchParams({
            filename: chosenImage.filename.trim(),
            subfolder: chosenImage.subfolder || '',
            type: chosenImage.type || 'output',
        });
        const viewUrl = `${serverUrl}/view?${viewParams.toString()}`;

        const remainingViewMs = maxTimeoutMs - (Date.now() - startTime);
        if (remainingViewMs <= 0) {
            throw new Error(`ComfyUI 生图执行超时 (超过 ${Math.round(maxTimeoutMs / 1000)} 秒)`);
        }

        let viewResponse: Response;
        try {
            viewResponse = await this.fetchWithTransport(
                viewUrl,
                { method: 'GET', timeoutMs: remainingViewMs, signal },
                transport
            );
        } catch (err: unknown) {
            if (err instanceof HttpError) {
                this.rethrowTransportDiagnostic(err);
                throw new Error(`ComfyUI 图像下载失败 (/view HTTP ${err.status})`);
            }
            throw err;
        }
        const blob = await ensureValidImageBlob(await viewResponse.blob(), 'ComfyUI');

        // 7. 装配生成元数据
        const toFiniteNumber = (val: unknown): number | undefined => {
            if (val === undefined || val === null || val === '') return undefined;
            const num = Number(val);
            return Number.isFinite(num) ? num : undefined;
        };
        const durationMs = Date.now() - startTime;
        const metadata: ImageGenerationMetadata = {
            prompt: String(variables.prompt ?? promptText),
            negativePrompt: String(variables.negative_prompt ?? negativePromptText) || undefined,
            seed: toFiniteNumber(variables.seed) ?? resolvedSeed,
            sampler: (variables.sampler_name as string | undefined) || undefined,
            scheduler: (variables.scheduler as string | undefined) || undefined,
            steps: toFiniteNumber(variables.steps),
            cfgScale: toFiniteNumber(variables.cfg),
            engine: 'comfyui',
            durationMs,
            workflowId: resolvedWorkflowId,
            promptId,
            filename: chosenImage.filename.trim(),
            baseModel: resolvedBaseModel,
            clipName: (variables.clip_name as string | undefined) || undefined,
            vaeName: (variables.vae_name as string | undefined) || undefined,
            extraModels: extraModels.length > 0 ? extraModels : undefined,
            loras: appliedLoraMetadata.length > 0 ? appliedLoraMetadata : undefined,
            width: toFiniteNumber(variables.width),
            height: toFiniteNumber(variables.height),
            mode: isInpaintMode ? 'inpaint' : 'txt2img',
            denoiseStrength: isInpaintMode ? ((params.denoiseStrength ?? 0.75) as number) : undefined,
            maskBlur: isInpaintMode ? ((params.maskBlur ?? 4) as number) : undefined,
            parentImageId: (params as { parentImageId?: string }).parentImageId,
        };

        return {
            blob,
            metadata,
            comfyPromptGraph: injectedWorkflow,
        };
    }
}
