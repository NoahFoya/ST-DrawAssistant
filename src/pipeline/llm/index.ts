/**
 * AI 助手核心管线对外封装出口 (`src/pipeline/llm`)。
 *
 * @remarks
 * 严格对外隐藏内部服务单例与任务注册表，仅导出供调用侧使用的 `aiAssistantApi`、
 * 供设置台使用的 `aiAssistantWorkbenchApi` 以及标准类型与错误类定义。
 */

export {
    TaskChannelNotReadyError,
    TaskDisabledError,
    TaskPresetNotBoundError,
    aiAssistantApi,
    aiAssistantWorkbenchApi,
    bindAiAssistantResetSync,
    createAiAssistantApi,
    createAiAssistantWorkbenchApi,
    type AiAssistantExecuteTaskOptions,
    type AiAssistantPluginApi,
    type AiAssistantSubTabTarget,
    type AiAssistantWorkbenchApi,
    type AiChannelStatusSnapshot,
    type AiTaskDefinition,
    type AiTaskMarkerDescriptor,
    type AiTaskMarkerSpec,
    type AiTaskReadiness,
} from './ai-assistant-api';
