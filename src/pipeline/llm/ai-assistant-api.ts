/**
 * AI 助手对外插件能力 API 门面 (`ai-assistant-api.ts`)。
 *
 * @remarks
 * 供插件内外部调用模块（如素材识图、楼层追踪或其他扩展能力）调用的唯一标准接口：
 * - 外部仅通过该 API 注册任务、检查模型与任务绑定状态、调用直连对话/任务、订阅变更或跳转配置页；
 * - AI 助手核心模块本身不感知、不直接导入任何调用方域逻辑。
 */

import type {
    AiAssistantSettings,
    AiPromptPreset,
    AiTaskId,
    CompilePromptResult,
    LlmCapability,
    LlmChannelConfig,
    LlmChatResponse,
    LlmConnectionTestResult,
    PromptRuntimeContext,
} from '../../domain';
import { clearOpenAIModelCompatCache } from '../../provider/llm';
import { eventBus } from '../../util/event-bus';
import {
    TaskChannelNotReadyError,
    TaskDisabledError,
    TaskPresetNotBoundError,
    aiAssistantService,
    type AiAssistantService,
    type AiChannelStatusSnapshot,
    type AiTaskReadiness,
} from './ai-assistant-service';
import type {
    AiTaskDefinition,
    AiTaskMarkerDescriptor,
    AiTaskMarkerSpec,
} from './ai-task-registry';

export { TaskChannelNotReadyError, TaskDisabledError, TaskPresetNotBoundError };
export type {
    AiChannelStatusSnapshot,
    AiTaskDefinition,
    AiTaskMarkerDescriptor,
    AiTaskMarkerSpec,
    AiTaskReadiness,
};
export type AiAssistantSubTabTarget = 'models' | 'prompts' | 'bindings';

export interface AiAssistantExecuteTaskOptions {
    readonly signal?: AbortSignal;
    readonly jsonMode?: boolean;
    readonly scopeKey?: string;
    readonly presetOverride?: AiPromptPreset;
    readonly capability?: LlmCapability;
}

/**
 * 面向 AI 助手模块外部（如 `material-ai` 等业务模块）开放的任务调用门面。
 * 不暴露内部配置仓储修改、原始模型通道直呼或全局服务实例。
 */
export interface AiAssistantPluginApi {
    /** 注册外部任务（含任务名称、所需模型类型、初始模板、支持占位标记与示例上下文） */
    registerTask(definition: AiTaskDefinition): void;
    /** 批量注册外部任务并一次性完成初始预设补种与变更广播 */
    registerTasks?(definitions: readonly AiTaskDefinition[]): void;
    /** 注销已注册任务 */
    unregisterTask(taskId: AiTaskId): boolean;
    /** 查询已注册任务定义 */
    getTask(taskId: AiTaskId): AiTaskDefinition | undefined;
    /** 列出所有已注册任务 */
    listTasks(): AiTaskDefinition[];
    /** 幂等为已注册任务补入默认初始提示词预设与绑定 */
    seedRegisteredTaskDefaults(): void;
    /** 判断指定任务启用开关是否开启 */
    isTaskEnabled(taskId: AiTaskId): boolean;
    /** 判断指定任务是否完全就绪（开启、模型就绪且绑定有效预设） */
    isTaskReady(taskId: AiTaskId): boolean;
    /** 聚合返回任务启用、模型就绪与预设绑定详情 */
    getTaskReadiness(taskId: AiTaskId): AiTaskReadiness;
    /** 校验任务可执行条件（未就绪时抛出语义化异常） */
    assertTaskReady(
        taskId: AiTaskId,
        options?: Pick<AiAssistantExecuteTaskOptions, 'presetOverride' | 'capability'>
    ): void;
    /** 编译并执行已注册任务的绑定提示词预设 */
    executeTask(
        taskId: AiTaskId,
        runtimeContext: PromptRuntimeContext,
        options?: AiAssistantExecuteTaskOptions
    ): Promise<LlmChatResponse>;
    /** 引导打开「AI 助手」设置弹窗与指定子页签 */
    openSettings(subTab?: AiAssistantSubTabTarget): void;
    /** 订阅 AI 助手配置变化 */
    subscribeSettingsChanged(listener: () => void): () => void;
    /** 订阅已注册外部任务变化 */
    subscribeTasksChanged(listener: () => void): () => void;
    /** 中止指定作用域请求 */
    abortScope(scopeKey: string): void;
    /** 中止全部在途请求 */
    abortAll(): void;
}

/** 仅供 AI 助手设置中心工作台 UI 使用的配置、模型测活与自由预设管理门面 */
export interface AiAssistantWorkbenchApi {
    listTasks(): AiTaskDefinition[];
    listAllMarkers(): AiTaskMarkerSpec[];
    listAllMarkerDescriptors(): AiTaskMarkerDescriptor[];
    getSettingsSnapshot(): AiAssistantSettings;
    getChannelStatus(capability: LlmCapability): AiChannelStatusSnapshot;
    getChannelConfig(capability: LlmCapability): LlmChannelConfig;
    updateChannelConfig(capability: LlmCapability, patch: Partial<LlmChannelConfig>): LlmChannelConfig;
    testChannelConnection(
        capability: LlmCapability,
        options?: { readonly signal?: AbortSignal; readonly overrideConfig?: LlmChannelConfig }
    ): Promise<LlmConnectionTestResult>;
    fetchChannelModels(
        capability: LlmCapability,
        options?: {
            readonly forceRefresh?: boolean;
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
            readonly persistCache?: boolean;
        }
    ): Promise<string[]>;
    listPresets(): AiPromptPreset[];
    getPreset(presetId: string): AiPromptPreset | undefined;
    savePreset(preset: AiPromptPreset): AiPromptPreset;
    createPreset(name: string, copyFrom?: AiPromptPreset): AiPromptPreset;
    renamePreset(presetId: string, nextName: string): AiPromptPreset;
    deletePreset(presetId: string): boolean;
    importPromptPresetsJson(rawText: string): AiPromptPreset[];
    exportPromptPresets(presets: readonly AiPromptPreset[]): string;
    getTaskPresetId(taskId: AiTaskId): string;
    getBoundPresetForTask(taskId: AiTaskId): AiPromptPreset | undefined;
    setTaskPresetId(taskId: AiTaskId, presetId: string): void;
    isTaskEnabled(taskId: AiTaskId): boolean;
    setTaskEnabled(taskId: AiTaskId, enabled: boolean): void;
    isTaskReady(taskId: AiTaskId): boolean;
    getTaskReadiness(taskId: AiTaskId): AiTaskReadiness;
    previewCompiledPreset(
        preset: AiPromptPreset,
        sampleTaskId?: AiTaskId,
        runtimeContext?: PromptRuntimeContext
    ): CompilePromptResult;
    subscribeSettingsChanged(listener: () => void): () => void;
    subscribeTasksChanged(listener: () => void): () => void;
    abortScope(scopeKey: string): void;
}

function subscribeAiSettingsChanged(listener: () => void): () => void {
    return eventBus.on('settings:updated', (data) => {
        const hasKey = Boolean(data?.key);
        const hasKeysArray = Array.isArray(data?.keys);
        const touchesAi =
            (!hasKey && !hasKeysArray) ||
            data?.key === 'aiAssistant' ||
            (hasKeysArray && data.keys!.includes('aiAssistant'));
        if (touchesAi) {
            listener();
        }
    });
}

/** 基于 `AiAssistantService` 构建外部调用使用的标准化 API 门面 */
export function createAiAssistantApi(
    service: AiAssistantService = aiAssistantService
): AiAssistantPluginApi {
    return {
        registerTask: (definition) => service.registerTask(definition),
        registerTasks: (definitions) => service.registerTasks(definitions),
        unregisterTask: (taskId) => service.unregisterTask(taskId),
        getTask: (taskId) => service.getTaskDefinition(taskId),
        listTasks: () => service.listRegisteredTasks(),
        seedRegisteredTaskDefaults: () => service.seedRegisteredTaskDefaults(),
        isTaskEnabled: (taskId) => service.isTaskEnabled(taskId),
        isTaskReady: (taskId) => service.isTaskReady(taskId),
        getTaskReadiness: (taskId) => service.getTaskReadiness(taskId),
        assertTaskReady: (taskId, options) => {
            service.assertTaskReady(taskId, options);
        },
        executeTask: (taskId, runtimeContext, options) =>
            service.executeTaskPreset(taskId, runtimeContext, options),
        openSettings: (subTab = 'models') => {
            eventBus.emit('ui:open-settings-tab', {
                tabId: 'ai-assistant',
                subTab,
            });
        },
        subscribeSettingsChanged: subscribeAiSettingsChanged,
        subscribeTasksChanged: (listener) => service.subscribeTasksChanged(listener),
        abortScope: (scopeKey) => service.abortScope(scopeKey),
        abortAll: () => service.abortAll(),
    };
}

/** 基于 `AiAssistantService` 构建设置工作台专属控制门面 */
export function createAiAssistantWorkbenchApi(
    service: AiAssistantService = aiAssistantService
): AiAssistantWorkbenchApi {
    return {
        listTasks: () => service.listRegisteredTasks(),
        listAllMarkers: () => service.listAllSupportedMarkers(),
        listAllMarkerDescriptors: () => service.listAllMarkerDescriptors(),
        getSettingsSnapshot: () => service.getAiSettings(),
        getChannelStatus: (capability) => service.getChannelStatus(capability),
        getChannelConfig: (capability) => service.getChannelConfig(capability),
        updateChannelConfig: (capability, patch) => service.updateChannelConfig(capability, patch),
        testChannelConnection: (capability, options) => service.testChannelConnection(capability, options),
        fetchChannelModels: (capability, options) => service.fetchChannelModels(capability, options),
        listPresets: () => service.listPresets(),
        getPreset: (presetId) => service.getPreset(presetId),
        savePreset: (preset) => service.savePreset(preset),
        createPreset: (name, copyFrom) => service.createPreset(name, copyFrom),
        renamePreset: (presetId, nextName) => service.renamePreset(presetId, nextName),
        deletePreset: (presetId) => service.deletePreset(presetId),
        importPromptPresetsJson: (rawText) => service.importPromptPresetsJson(rawText),
        exportPromptPresets: (presets) => service.exportPromptPresets(presets),
        getTaskPresetId: (taskId) => service.getTaskPresetId(taskId),
        getBoundPresetForTask: (taskId) => service.getBoundPresetForTask(taskId),
        setTaskPresetId: (taskId, presetId) => service.setTaskPresetId(taskId, presetId),
        isTaskEnabled: (taskId) => service.isTaskEnabled(taskId),
        setTaskEnabled: (taskId, enabled) => service.setTaskEnabled(taskId, enabled),
        isTaskReady: (taskId) => service.isTaskReady(taskId),
        getTaskReadiness: (taskId) => service.getTaskReadiness(taskId),
        previewCompiledPreset: (preset, sampleTaskId, runtimeContext) =>
            service.previewCompiledPreset(preset, sampleTaskId, runtimeContext),
        subscribeSettingsChanged: subscribeAiSettingsChanged,
        subscribeTasksChanged: (listener) => service.subscribeTasksChanged(listener),
        abortScope: (scopeKey) => service.abortScope(scopeKey),
    };
}

/** 插件内 AI 助手模块对外开放调用的标准 API 实例 */
export const aiAssistantApi: AiAssistantPluginApi = createAiAssistantApi(aiAssistantService);

/** 插件内 AI 助手设置台专用的工作台 API 实例 */
export const aiAssistantWorkbenchApi: AiAssistantWorkbenchApi =
    createAiAssistantWorkbenchApi(aiAssistantService);

/**
 * 绑定全局配置出厂重置同步监听（清理模型与兼容缓存并重种初始预设），返回幂等解绑函数。
 */
export function bindAiAssistantResetSync(): () => void {
    return eventBus.on('settings:updated', (payload) => {
        if (
            payload?.isReset &&
            (!payload.keys || payload.keys.includes('aiAssistant'))
        ) {
            aiAssistantService.clearChannelModelCache();
            clearOpenAIModelCompatCache();
            aiAssistantApi.seedRegisteredTaskDefaults();
        }
    });
}
