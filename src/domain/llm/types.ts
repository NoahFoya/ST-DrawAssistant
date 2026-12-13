/**
 * AI 助手双能力模型配置与通用模块化提示词预设领域类型定义。
 *
 * @remarks
 * 本模块保持完全领域无关（不引用任何业务消费域类型），
 * 职责划分：
 * 1. `LlmChannelConfig`：仅管理模型服务连接地址、鉴权、模型标识与网络超时（固定浏览器直连）；
 * 2. `AiPromptPreset`：独立且与具体任务/通道解耦的提示词预设，直接持有请求参数 (`params`) 与消息条目 (`entries`)；
 * 3. `AiAssistantSettings`：通过 `activePromptPresetIds` 与 `taskEnabled` 管理已注册外部任务的预设绑定与启用状态。
 */

/** 支持的 AI 助手底层大模型通信协议 */
export type LlmProtocol = 'openai_compatible' | 'gemini_native';

/** 模型能力标识（纯文本推理模型 / 多模态推理模型） */
export type LlmCapability = 'text' | 'vision';

/** 推理强度控制档位 */
export type LlmReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high' | 'max';

/** AI 助手开放任务标识（由业务调用方注册具体任务 ID） */
export type AiTaskId = string;

/** 单能力模型连接配置（仅负责连接、鉴权、模型选择与超时） */
export interface LlmChannelConfig {
    readonly enabled: boolean;
    readonly protocol: LlmProtocol;
    readonly baseUrl: string;
    /** 仅在内存与运行时表单持有；持久化至宿主配置或导出备份时由 SecretVault 置空并隔离保存 */
    readonly apiKey: string;
    readonly model: string;
    readonly cachedModels: readonly string[];
    readonly timeoutMs: number;
}

/** 对话消息角色 */
export type AiMessageRole = 'system' | 'user' | 'assistant';

/** 模块化提示词预设的动态上下文占位标记类型（核心内置与外部任务扩展标记统一按字符串表示） */
export type AiPromptMarkerType = string;

/** 普通静态提示词条目（可重复添加、自定义命名与复制） */
export interface AiPromptTextEntry {
    readonly id: string;
    readonly kind: 'prompt';
    /** 提示词条目名称 */
    readonly name: string;
    readonly role: AiMessageRole;
    readonly enabled: boolean;
    readonly content: string;
}

/** 动态上下文占位槽条目（单套预设内按 `marker` 严格唯一，名称与用途源自任务注册中心） */
export interface AiPromptMarkerEntry {
    readonly id: string;
    readonly kind: 'marker';
    /** 动态上下文占位标记键（如 `schema_spec` / `task_instruction` / `reference_image`） */
    readonly marker: AiPromptMarkerType;
    readonly role: AiMessageRole;
    readonly enabled: boolean;
    /** 可选外层包装模板（支持 `{{marker_content}}`）或图片附带说明文字 */
    readonly wrapper?: string;
}

/** 模块化提示词单条条目（静态提示词块与动态占位槽判别联合） */
export type AiPromptEntry = AiPromptTextEntry | AiPromptMarkerEntry;

/** 提示词预设直接持有的模型请求参数 */
export interface AiPromptRequestParams {
    readonly temperature: number;
    readonly maxTokens: number;
    readonly reasoningEffort: LlmReasoningEffort;
}

/** 通用模块化提示词预设（脱离目标任务与模型通道区分） */
export interface AiPromptPreset {
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly params: AiPromptRequestParams;
    readonly entries: readonly AiPromptEntry[];
}

/** 插件配置中心内 `settings.aiAssistant` 根节点结构 */
export interface AiAssistantSettings {
    readonly channels: Readonly<Record<LlmCapability, LlmChannelConfig>>;
    /** 各任务当前绑定的提示词预设 ID 映射 */
    readonly activePromptPresetIds: Readonly<Record<string, string>>;
    /** 各已注册任务的独立启用状态映射（未显式设 false 时默认启用） */
    readonly taskEnabled?: Readonly<Record<string, boolean>>;
    /** 用户保存或编辑后的统一提示词预设集合 */
    readonly promptPresets: Readonly<Record<string, AiPromptPreset>>;
    /** 已执行过首次默认预设写入的外部任务 ID 列表（用于防止用户删空后重载自动复活） */
    readonly seededTaskIds: readonly string[];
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

/** 模型连通性测试结果 */
export interface LlmConnectionTestResult {
    readonly ok: boolean;
    readonly latencyMs: number;
    readonly message: string;
    readonly warning?: boolean;
    readonly isAuthError?: boolean;
    readonly isTransportDiagnostic?: boolean;
}
