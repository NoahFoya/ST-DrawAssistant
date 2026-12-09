/**
 * AI 助手双能力模型通道、模块化提示词预设与楼层追踪领域类型定义。
 *
 * @remarks
 * 本模块仅包含纯 TypeScript 类型与接口声明，不依赖浏览器宿主、存储或请求实现，
 * 同时为后续多配置与多协议扩展保留配置结构兼容性。
 */

/** 支持的 AI 助手底层大模型通信协议 */
export type LlmProtocol = 'openai_compatible' | 'gemini_native';

/** 模型通道传输方式设置（follow_global 表示沿用全局连接方式） */
export type LlmTransportSetting = 'follow_global' | 'direct' | 'relay';

/** 模型能力通道标识（纯文本 / 多模态视觉） */
export type LlmCapability = 'text' | 'vision';

/** 推理强度控制档位 */
export type LlmReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high' | 'max';

/** AI 助手内置任务标识 */
export type AiTaskId =
    | 'archive_from_image'
    | 'archive_refine_from_image'
    | 'dna_track_recent_floors';

/** 楼层特征追踪触发与执行模式 */
export type AiTrackingMode = 'manual' | 'confirm' | 'auto';

/** 单能力模型通道配置 */
export interface LlmChannelConfig {
    readonly enabled: boolean;
    readonly protocol: LlmProtocol;
    readonly baseUrl: string;
    /** 仅在内存与运行时表单持有；持久化至宿主配置或导出备份时由 SecretVault 置空并隔离保存 */
    readonly apiKey: string;
    readonly model: string;
    readonly cachedModels: readonly string[];
    readonly transport: LlmTransportSetting;
    readonly timeoutMs: number;
    readonly temperature: number;
    readonly maxTokens: number;
    readonly reasoningEffort: LlmReasoningEffort;
}

/** 对话消息角色 */
export type AiMessageRole = 'system' | 'user' | 'assistant';

/** 模块化提示词预设的动态上下文占位标记类型 */
export type AiPromptMarkerType =
    | 'schema_spec'
    | 'reference_image'
    | 'existing_archive'
    | 'session_materials'
    | 'recent_floors'
    | 'recent_changes'
    | 'card_info'
    | 'task_instruction';

/** 模块化提示词单条消息条目 */
export interface AiPromptEntry {
    readonly id: string;
    /** 条目名称，支持 `[分组] 名称 [单选]` / `[多选]` 约定 */
    readonly name: string;
    readonly role: AiMessageRole;
    readonly enabled: boolean;
    /** 指定为动态标记时，由编译器按运行时上下文自动填充 */
    readonly marker?: AiPromptMarkerType;
    readonly content: string;
}

/** 提示词预设可选的采样参数覆盖配置 */
export interface AiPromptSamplingOverride {
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly reasoningEffort?: LlmReasoningEffort;
}

/** 面向特定任务的模块化提示词预设 */
export interface AiPromptPreset {
    readonly id: string;
    readonly name: string;
    readonly taskId: AiTaskId;
    readonly builtin?: boolean;
    readonly description?: string;
    readonly sampling?: AiPromptSamplingOverride;
    readonly entries: readonly AiPromptEntry[];
}

/** 近期楼层角色特征追踪配置 */
export interface AiTrackingSettings {
    readonly enabled: boolean;
    readonly mode: AiTrackingMode;
    readonly windowFloors: number;
    readonly everyNFloors: number;
    readonly debounceMs: number;
    readonly allowNewOutfits: boolean;
    readonly onlyMatchedCharacters: boolean;
    readonly includeCardInfo: boolean;
}

/** 插件配置中心内 `settings.aiAssistant` 根节点结构 */
export interface AiAssistantSettings {
    readonly channels: Readonly<Record<LlmCapability, LlmChannelConfig>>;
    /** 各任务当前选中的提示词预设 ID 映射 */
    readonly activePromptPresetIds: Readonly<Record<string, string>>;
    /** 用户保存或自定义修改后的提示词预设集合 */
    readonly promptPresets: Readonly<Record<string, AiPromptPreset>>;
    readonly tracking: AiTrackingSettings;
}

/** 多模态消息内容分片 */
export type LlmContentPart =
    | {
          readonly type: 'text';
          readonly text: string;
      }
    | {
          readonly type: 'image';
          readonly mimeType: string;
          readonly base64: string;
          readonly dataUrl: string;
      };

/** 标准对话补全消息 */
export interface LlmMessage {
    readonly role: AiMessageRole;
    readonly content: string | readonly LlmContentPart[];
}

/** 大模型对话请求参数 */
export interface LlmChatRequest {
    readonly model: string;
    readonly messages: readonly LlmMessage[];
    readonly temperature?: number;
    readonly maxTokens?: number;
    readonly reasoningEffort?: LlmReasoningEffort;
    readonly jsonMode?: boolean;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
}

/** 大模型对话响应结果 */
export interface LlmChatResponse {
    readonly text: string;
    readonly finishReason?: string;
    readonly model?: string;
    readonly usage?: {
        readonly promptTokens?: number;
        readonly completionTokens?: number;
        readonly totalTokens?: number;
    };
}

/** 模型通道连通性测试结果 */
export interface LlmConnectionTestResult {
    readonly ok: boolean;
    readonly latencyMs: number;
    readonly message: string;
    readonly warning?: boolean;
    readonly isAuthError?: boolean;
    readonly isTransportDiagnostic?: boolean;
}
