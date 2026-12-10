/**
 * AI 助手对外插件能力 API 门面 (`ai-assistant-api.ts`)。
 *
 * @remarks
 * 供插件内外部调用模块（如素材识图、楼层追踪或其他扩展能力）调用的唯一标准接口：
 * - 外部仅通过该 API 注册任务、检查模型通道、调用对话/任务、订阅通道变更或跳转配置页；
 * - AI 助手核心模块本身不感知、不直接导入任何调用方域逻辑。
 */

import type { TransportMode } from '@types';
import type {
    AiAssistantSettings,
    AiPromptPreset,
    AiTaskId,
    CompilePromptResult,
    LlmCapability,
    LlmChannelConfig,
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    LlmTransportSetting,
    PromptRuntimeContext,
    StPresetImportResult,
} from '../../domain';
import { eventBus } from '../../util/event-bus';
import {
    aiAssistantService,
    type AiAssistantService,
    type AiChannelStatusSnapshot,
} from './ai-assistant-service';
import type { AiTaskDefinition, AiTaskMarkerSpec } from './ai-task-registry';

export type { AiTaskDefinition, AiTaskMarkerSpec };

export interface AiAssistantExecuteTaskOptions {
    readonly signal?: AbortSignal;
    readonly jsonMode?: boolean;
    readonly scopeKey?: string;
    readonly presetOverride?: AiPromptPreset;
    readonly capability?: LlmCapability;
}

export interface AiAssistantPluginApi {
    /** 注册外部任务（含任务名称、所用通道、默认预设、支持占位标记与示例上下文） */
    registerTask(definition: AiTaskDefinition): void;
    /** 注销已注册任务 */
    unregisterTask(taskId: AiTaskId): boolean;
    /** 查询已注册任务定义 */
    getTask(taskId: AiTaskId): AiTaskDefinition | undefined;
    /** 列出所有已注册任务 */
    listTasks(): AiTaskDefinition[];
    /** 判断通道是否启用且关键连接字段完备 */
    isChannelReady(capability: LlmCapability): boolean;
    /** 获取指定通道状态快照 */
    getChannelStatus(capability: LlmCapability): AiChannelStatusSnapshot;
    /** 读取指定通道配置快照 */
    getChannelConfig(capability: LlmCapability): LlmChannelConfig;
    /** 读取 AI 助手完整配置快照（不含外部业务配置） */
    getSettingsSnapshot(): AiAssistantSettings;
    /** 更新指定通道配置 */
    updateChannelConfig(capability: LlmCapability, patch: Partial<LlmChannelConfig>): LlmChannelConfig;
    /** 解析通道实际传输方式 */
    resolveTransport(setting: LlmTransportSetting): TransportMode;
    /** 测试指定通道连通性 */
    testChannelConnection(
        capability: LlmCapability,
        options?: { readonly signal?: AbortSignal; readonly overrideConfig?: LlmChannelConfig }
    ): Promise<LlmConnectionTestResult>;
    /** 拉取并缓存模型列表 */
    fetchChannelModels(
        capability: LlmCapability,
        options?: {
            readonly forceRefresh?: boolean;
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
            readonly persistCache?: boolean;
        }
    ): Promise<string[]>;
    /** 使用指定通道发送原始对话/多模态请求 */
    runChat(
        capability: LlmCapability,
        request: LlmChatRequest,
        options?: {
            readonly overrideConfig?: LlmChannelConfig;
            readonly requireEnabled?: boolean;
            readonly scopeKey?: string;
        }
    ): Promise<LlmChatResponse>;
    /** 编译并执行已注册任务的激活提示词预设 */
    executeTask(
        taskId: AiTaskId,
        runtimeContext: PromptRuntimeContext,
        options?: AiAssistantExecuteTaskOptions
    ): Promise<LlmChatResponse>;
    listTaskPresets(taskId: AiTaskId): AiPromptPreset[];
    getActiveTaskPreset(taskId: AiTaskId): AiPromptPreset;
    setActiveTaskPreset(taskId: AiTaskId, presetId: string): void;
    saveTaskPreset(preset: AiPromptPreset, activate?: boolean): AiPromptPreset;
    createTaskPreset(taskId: AiTaskId, name: string, copyFrom?: AiPromptPreset): AiPromptPreset;
    renameTaskPreset(taskId: AiTaskId, presetId: string, nextName: string): AiPromptPreset;
    deleteTaskPreset(taskId: AiTaskId, presetId: string): boolean;
    restoreBuiltinTaskPreset(taskId: AiTaskId): AiPromptPreset;
    importStPresetForTask(taskId: AiTaskId, rawInput: unknown, presetName?: string): StPresetImportResult;
    importPromptPresetsJson(rawText: string, fallbackTaskId: AiTaskId): AiPromptPreset[];
    exportPromptPresets(presets: readonly AiPromptPreset[]): string;
    previewCompiledPreset(
        presetOrTaskId: AiPromptPreset | AiTaskId,
        runtimeContext?: PromptRuntimeContext
    ): CompilePromptResult;
    /** 引导打开「AI 助手」设置弹窗与指定子页签 */
    openSettings(subTab?: 'models' | 'prompts'): void;
    /** 订阅 AI 助手配置变化 */
    subscribeSettingsChanged(listener: () => void): () => void;
    /** 订阅已注册外部任务变化 */
    subscribeTasksChanged(listener: () => void): () => void;
    /** 中止指定作用域请求 */
    abortScope(scopeKey: string): void;
    /** 中止全部在途请求 */
    abortAll(): void;
}

/** 基于 `AiAssistantService` 构建外部调用使用的标准化 API 门面 */
export function createAiAssistantApi(
    service: AiAssistantService = aiAssistantService
): AiAssistantPluginApi {
    return {
        registerTask: (definition) => service.registerTask(definition),
        unregisterTask: (taskId) => service.unregisterTask(taskId),
        getTask: (taskId) => service.getTaskDefinition(taskId),
        listTasks: () => service.listRegisteredTasks(),
        isChannelReady: (capability) => service.isChannelReady(capability),
        getChannelStatus: (capability) => service.getChannelStatus(capability),
        getChannelConfig: (capability) => service.getChannelConfig(capability),
        getSettingsSnapshot: () => service.getAiSettings(),
        updateChannelConfig: (capability, patch) => service.updateChannelConfig(capability, patch),
        resolveTransport: (setting) => service.resolveTransport(setting),
        testChannelConnection: (capability, options) => service.testChannelConnection(capability, options),
        fetchChannelModels: (capability, options) => service.fetchChannelModels(capability, options),
        runChat: (capability, request, options) => service.runChat(capability, request, options),
        executeTask: (taskId, runtimeContext, options) =>
            service.executeTaskPreset(taskId, runtimeContext, options),
        listTaskPresets: (taskId) => service.listTaskPresets(taskId),
        getActiveTaskPreset: (taskId) => service.getActiveTaskPreset(taskId),
        setActiveTaskPreset: (taskId, presetId) => service.setActiveTaskPreset(taskId, presetId),
        saveTaskPreset: (preset, activate) => service.saveTaskPreset(preset, activate),
        createTaskPreset: (taskId, name, copyFrom) => service.createTaskPreset(taskId, name, copyFrom),
        renameTaskPreset: (taskId, presetId, nextName) =>
            service.renameTaskPreset(taskId, presetId, nextName),
        deleteTaskPreset: (taskId, presetId) => service.deleteTaskPreset(taskId, presetId),
        restoreBuiltinTaskPreset: (taskId) => service.restoreBuiltinTaskPreset(taskId),
        importStPresetForTask: (taskId, rawInput, presetName) =>
            service.importStPresetForTask(taskId, rawInput, presetName),
        importPromptPresetsJson: (rawText, fallbackTaskId) =>
            service.importPromptPresetsJson(rawText, fallbackTaskId),
        exportPromptPresets: (presets) => service.exportPromptPresets(presets),
        previewCompiledPreset: (presetOrTaskId, runtimeContext) =>
            service.previewCompiledPreset(presetOrTaskId, runtimeContext),
        openSettings: (subTab = 'models') => {
            eventBus.emit('ui:open-settings-tab', {
                tabId: 'ai-assistant',
                subTab,
            });
        },
        subscribeSettingsChanged: (listener) =>
            eventBus.on('settings:updated', (data) => {
                if (
                    !data.key ||
                    data.isReset ||
                    data.key === 'aiAssistant' ||
                    data.keys?.includes('aiAssistant')
                ) {
                    listener();
                }
            }),
        subscribeTasksChanged: (listener) => service.subscribeTasksChanged(listener),
        abortScope: (scopeKey) => service.abortScope(scopeKey),
        abortAll: () => service.abortAll(),
    };
}

/** 插件内统一调用的全局 AI 助手 API 实例 */
export const aiAssistantApi: AiAssistantPluginApi = createAiAssistantApi(aiAssistantService);
