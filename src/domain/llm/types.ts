/**
 * AI 助手双能力模型通道与模块化提示词预设领域类型定义。
 *
 * @remarks
 * 本模块保持完全领域无关（不引用任何业务消费域类型），
 * 任务标识 (`AiTaskId`) 与占位标记 (`AiPromptMarkerType`) 均为开放可扩展字符串。
 */

/** 支持的 AI 助手底层大模型通信协议 */
export type LlmProtocol = 'openai_compatible' | 'gemini_native';

/** 模型通道传输方式设置（follow_global 表示沿用全局连接方式） */
export type LlmTransportSetting = 'follow_global' | 'direct' | 'relay';

/** 模型能力通道标识（纯文本 / 多模态视觉） */
export type LlmCapability = 'text' | 'vision';

/** 推理强度控制档位 */
export type LlmReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high' | 'max';

/** AI 助手开放任务标识（由业务调用方注册具体任务 ID） */
export type AiTaskId = string;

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

/** 模块化提示词预设的动态上下文占位标记类型（核心内置与外部任务扩展标记统一按字符串表示） */
export type AiPromptMarkerType = string;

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

/** 插件配置中心内 `settings.aiAssistant` 根节点结构（仅持有通道配置与提示词预设，不含外部业务参数） */
export interface AiAssistantSettings {
    readonly channels: Readonly<Record<LlmCapability, LlmChannelConfig>>;
    /** 各任务当前选中的提示词预设 ID 映射 */
    readonly activePromptPresetIds: Readonly<Record<string, string>>;
    /** 用户保存或自定义修改后的提示词预设集合 */
    readonly promptPresets: Readonly<Record<string, AiPromptPreset>>;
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
