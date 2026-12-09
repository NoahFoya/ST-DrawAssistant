/**
 * 绘图服务提供方与通信协议接口定义。
 *
 * @remarks
 * 绘图服务提供方统一接口定义。
 * 主流程通过通用请求与提供方交互，具体协议细节由各提供方实现封装。
 */

import type { ImageGenerationMetadata } from './st/chat';
import type { PresetCategory, PresetItem } from './preset';
import type { NovelAIUcPreset, NovelAIV5Effort } from './providers/novelai';

/** 绘图服务提供方类型标识 */
export type ProviderType = 'sdwebui' | 'comfyui' | 'novelai' | 'openai' | 'gemini' | 'grok';

/** 请求传输模式：direct 为浏览器直连，relay 为宿主后端中继 */
export type TransportMode = 'direct' | 'relay';

/**
 * 单次调用的可选覆盖参数。
 */
export interface GenerationParameters {
    /** 指定使用的生图参数预设标识符 */
    drawingPresetId?: string;
    /** 指定使用的提示词预设标识符 */
    promptPresetId?: string;
    /** 源图像数据覆盖（局部重绘底图） */
    sourceImage?: Blob | string;
    /** 生图模式：文生图 txt2img 或 局部重绘 inpaint */
    mode?: 'txt2img' | 'inpaint';
    /** 局部重绘遮罩蒙版（Blob 二进制流或 Base64 字符串，白色重绘，黑色保留） */
    maskImage?: Blob | string;
    /** 重绘幅度 (去噪强度，0.10 ~ 1.00) */
    denoiseStrength?: number;
    /** 蒙版边缘羽化半径 (0 ~ 32) */
    maskBlur?: number;
    /** 指定的局部重绘预设标识符 */
    inpaintPresetId?: string;
    /** 指定的工作流预设标识符（复现历史工作流时作为 txt2img / inpaint 工作流回退标识） */
    workflowId?: string;
    /** 主模型覆盖 */
    baseModel?: string;
    /** 自定义模型标识覆盖（优先于 baseModel，适用于 NovelAI 与云端接口） */
    customModel?: string;
    /** 分立 CLIP 模型覆盖 */
    clipName?: string;
    /** VAE 模型覆盖 */
    vaeName?: string;
    /** 额外模型列表覆盖 */
    extraModels?: string[];
    /** CLIP 跳过层数覆盖 */
    clipSkip?: number;
    /** 高清修复参数覆盖 (SD-WebUI) */
    enableHires?: boolean;
    hiresUpscaler?: string;
    hiresScale?: number;
    hiresSteps?: number;
    hiresDenoise?: number;
    /** NovelAI 专属参数覆盖 */
    qualityToggle?: boolean;
    ucPreset?: NovelAIUcPreset;
    cfgRescale?: number;
    smeaMode?: string;
    decrisper?: boolean;
    variety?: boolean;
    v5Effort?: NovelAIV5Effort;
    straightAlpha?: boolean;
    /** 云端服务规格覆盖 */
    aspectRatio?: string;
    imageSize?: string;
    resolution?: string;
    quality?: string;
    style?: string;
    background?: string;
    outputFormat?: string;
    /** 来源图片资产 ID */
    parentImageId?: string;
    /** 随机种子覆盖 */
    seed?: number;
    /** 采样步数覆盖 */
    steps?: number;
    /** 提示词引导系数 CFG Scale 覆盖 */
    cfgScale?: number;
    /** 采样器名称覆盖 */
    samplerName?: string;
    /** 调度器名称覆盖 */
    scheduler?: string;
    /** 画幅宽度覆盖 */
    width?: number;
    /** 画幅高度覆盖 */
    height?: number;
    /** 附加变量字典 */
    variables?: Record<string, unknown>;
    [key: string]: unknown;
}

/** 触发并规范化后的运行时 LoRA 配置项 */
export interface ResolvedLoraSpec {
    /** LoRA 模型文件名或相对路径 */
    readonly modelName: string;
    /** 基础模型权重 */
    readonly modelWeight: number;
    /** 文本编码器 (CLIP) 权重 */
    readonly clipWeight: number;
    /** 触发词权重（仅含 ComfyUI-WeiLin 节点工作流使用） */
    readonly triggerWeight: number;
}

/** 供 NovelAI V4+ 等支持独立角色区块的提供方区分前置风格、正文与后置修饰 */
export interface PromptSegments {
    /** 已完成宏展开与标点整理的前置预设文本 */
    readonly prefix?: string;
    /** 已完成宏展开与标点整理的正文（完整保留原有标签与权重语法，可能含 [Base]/[Char] 区块标记） */
    readonly body: string;
    /** 已完成宏展开与标点整理的后置预设文本 */
    readonly suffix?: string;
}

/**
 * 主流程发起的通用绘图请求数据。
 *
 * @remarks
 * 用于封装单次生图的即时请求内容（提示词、触发的 LoRA、可选底图与蒙版等）。
 * 尺寸、步数、采样器、模型及工作流模板等常规超参数由各 Provider 每次生成时从配置中心加载其激活的参数预设；
 * parameters 仅用于指令中极少数的单次覆盖项（如指定种子、局部重绘等），无需传递常规超参数字典。
 */
export interface GenerationRequest {
    /** 正向提示词文本（已完成宏展开、预设拼接与标点整理） */
    readonly prompt: string;
    /** 负向提示词文本（已完成宏展开、预设合并与标点整理） */
    readonly negativePrompt?: string;
    /** 预设拼接与标点整理前的原始正向提示词 */
    readonly rawPrompt?: string;
    /** 预设合并与标点整理前的原始负向提示词 */
    readonly rawNegativePrompt?: string;
    /** 已分段的预处理结果（用于保留前缀/正文/后缀边界，使支持角色独立区块的后端可仅将预设并入主体画面） */
    readonly promptSegments?: PromptSegments;
    /** 当次命中触发条件的有效 LoRA 结构化列表（由各支持的提供方按各自协议落地） */
    readonly loras?: readonly ResolvedLoraSpec[];
    /** 局部重绘时的底图数据（Blob 二进制流或 Base64 字符串） */
    readonly sourceImage?: Blob | string;
    /** 局部重绘遮罩蒙版（Blob 二进制流或 Base64 字符串，白色重绘，黑色保留） */
    readonly maskImage?: Blob | string;
    /** 本次预处理实际命中的提示词预设 ID（含轮询抽取结果） */
    readonly resolvedPromptPresetId?: string;
    /** 本次预处理实际命中的提示词预设名称（含轮询抽取结果） */
    readonly resolvedPromptPresetName?: string;
    /** 本次任务实际使用的生图参数预设 ID */
    readonly resolvedDrawingPresetId?: string;
    /** 本次任务实际使用的生图参数预设名称 */
    readonly resolvedDrawingPresetName?: string;
    /** 单次调用的可选覆盖参数，常规超参数优先从预设加载 */
    readonly parameters?: GenerationParameters;
}

/**
 * 绘图服务提供方返回的生成结果。
 *
 * @remarks
 * 包含生成的二进制图像数据与本次生成实际生效的技术参数快照。
 */
export interface GenerationResult {
    /** 图像二进制 Blob 数据 */
    readonly blob: Blob;
    /** 图像生成技术参数快照，用于写入资产记录与详情展示 */
    readonly metadata: ImageGenerationMetadata;
    /** 运行时瞬态：ComfyUI 本次实际注入并提交至 /prompt 的工作流 API JSON（仅用于元数据无损写回，不污染存储索引） */
    readonly comfyPromptGraph?: Record<string, unknown>;
}

/** 绘图服务提供方健康状态检查结果 */
export interface ProviderHealthResult {
    /** 连通状态 */
    readonly status: 'ok' | 'error';
    /** 是否存在需用户留意的非阻断警告（如检测返回 401 但接口可达、或无 /models 时生图接口可达） */
    readonly warning?: boolean;
    /** 响应耗时，单位毫秒 */
    readonly latencyMs?: number;
    /** 状态说明或版本信息 */
    readonly message?: string;
    /** 当原地址不可达但补全标准后缀后可达时，提供待用户确认应用的建议完整地址 */
    readonly suggestedUrl?: string;
}

/** 绘图服务提供方本地持久化资产缓存模型 */
export interface ProviderAssetCache {
    /** 检查点主模型列表 */
    readonly checkpoints?: string[];
    /** ComfyUI UNet 模型列表 */
    readonly unets?: string[];
    /** VAE 模型列表 */
    readonly vaes?: string[];
    /** CLIP 模型列表 */
    readonly clips?: string[];
    /** LoRA 模型列表 */
    readonly loras?: string[];
    /** 采样器列表 */
    readonly samplers?: string[];
    /** 调度器列表 */
    readonly schedulers?: string[];
    /** 缓存最后更新时间戳 (毫秒) */
    readonly updatedAt?: number;
}

/** 单个服务商/接口配置独立暂存的连接信息与资产缓存快照 */
export interface CommonServiceProfile {
    /** 服务端基础接口地址 */
    readonly serverUrl?: string;
    /** 访问认证密钥 */
    readonly apiKey?: string;
    /** 该服务商最近一次拉取的模型与资产缓存 */
    readonly assetCache?: ProviderAssetCache;
}

/** 绘图服务提供方在配置中心统一持久化的连接与预设引用数据 */
export interface ProviderStoredConfig {
    /** 当前生效的服务端基础接口地址 */
    readonly serverUrl?: string;
    /** 当前生效的访问认证密钥 */
    readonly apiKey?: string;
    /** 当前选用的服务商模板标识 */
    readonly serviceId?: string;
    /** 当前激活的生图参数预设 ID */
    readonly activeDrawingPresetId?: string;
    /** 当前生效的服务端资产本地持久化缓存 */
    readonly assetCache?: ProviderAssetCache;
    /** 各服务商切换时暂存的连接信息与模型缓存映射字典 */
    readonly serviceProfiles?: Record<string, CommonServiceProfile>;
}

/**
 * 绘图服务提供方标准接口。
 *
 * @remarks
 * 包含 SD-WebUI、ComfyUI、NovelAI、OpenAI 兼容、Google Gemini 及 xAI Grok 等具体实现。
 */
export interface GenerationProvider {
    /** 绘图服务提供方唯一类型标识 */
    readonly providerType: ProviderType;
    /** 绘图服务提供方显示名称 */
    readonly name: string;
    /** 是否支持负向提示词（缺省为 true；不支持的服务端如 OpenAI /v1/images/generations 设为 false） */
    readonly supportsNegativePrompt?: boolean;
    /** 是否支持局部重绘 (Inpaint)（缺省为 false；仅 ComfyUI / SdWebUI 为 true） */
    readonly supportsInpaint?: boolean;
    /** 是否支持周期性健康状态轮询（纯鉴权云端服务设为 false） */
    readonly supportsHealthPolling?: boolean;

    /**
     * 获取当前生效的服务端基础地址 (可选能力)
     */
    getServerUrl?(): string;

    /**
     * 执行图像生成
     * @param request 通用绘图请求
     * @param signal 中止信号
     */
    generate(
        request: GenerationRequest,
        signal?: AbortSignal
    ): Promise<GenerationResult>;

    /**
     * 检查后端服务连通性
     * @param signal 中止信号
     */
    checkHealth?(signal?: AbortSignal): Promise<ProviderHealthResult>;

    /**
     * 获取后端支持的模型列表
     * @param signal 中止信号
     */
    fetchModels?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 获取按类别分组的主模型列表 (可选)
     * @param signal 中止信号
     */
    fetchCategorizedModels?(
        signal?: AbortSignal
    ): Promise<{ checkpoints: string[]; unets: string[] }>;

    /**
     * 获取后端支持的 VAE 编解码器列表 (可选)
     * @param signal 中止信号
     */
    fetchVaes?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 获取后端支持的 CLIP 文本编码器列表 (可选)
     * @param signal 中止信号
     */
    fetchClips?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 获取后端支持的采样器算法列表 (可选)
     * @param signal 中止信号
     */
    fetchSamplers?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 获取后端支持的采样调度器规则列表 (可选)
     * @param signal 中止信号
     */
    fetchSchedulers?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 获取后端已就绪的 LoRA 模型列表 (可选)
     * @param signal 中止信号
     */
    fetchLoras?(signal?: AbortSignal): Promise<string[]>;

    /**
     * 清理后端资产或对象元数据内存缓存 (可选能力)
     *
     * @remarks
     * 用户在设置面板显式点击“获取模型列表”时调用，
     * 清空当前提供方实例的内存资产缓存与在途请求状态，
     * 确保下一次资产读取直接向服务端发起真实网络请求。
     */
    clearAssetCache?(): void;
}

/** 绘图服务提供方注册与检索中心接口 */
export interface ProviderRegistry {
    /** 根据类型标识获取已注册的绘图服务提供方实例 */
    getProvider(type: ProviderType): GenerationProvider | undefined;
    /** 注册绘图服务提供方实例 */
    registerProvider(provider: GenerationProvider): void;
    /** 获取所有已就绪的绘图服务提供方标识列表 */
    getAvailableTypes(): ProviderType[];
}

/**
 * 提供方运行期配置、预设与告警通知抽象端口。
 *
 * @remarks
 * 使 `src/provider` 仅依赖类型抽象而非具体 `SettingsStore` 实现。
 */
export interface ProviderRuntimePort {
    get?(key: 'transport'): TransportMode;
    get?(key: 'taskTimeoutMs'): number | undefined;
    getProviderConfig<T = ProviderStoredConfig>(providerType: ProviderType): T | undefined;
    getPreset?<T = Record<string, unknown>>(
        category: PresetCategory,
        id: string,
        providerType?: string
    ): PresetItem<T> | undefined;
    resolveDrawingPreset?<T = Record<string, unknown>>(
        providerType: ProviderType,
        options?: {
            explicitPresetId?: string;
        }
    ): { presetId?: string; preset?: T };
    onWarning?(
        message: string,
        context?: {
            readonly source?: string;
            readonly strippedTags?: readonly string[];
        }
    ): void;
}
