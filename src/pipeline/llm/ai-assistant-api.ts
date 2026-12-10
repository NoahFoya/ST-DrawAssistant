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
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    PromptRuntimeContext,
} from '../../domain';
import { clearOpenAIModelCompatCache } from '../../provider/llm';
import { eventBus } from '../../util/event-bus';
import {
    aiAssistantService,
    type AiAssistantService,
    type AiChannelStatusSnapshot,
} from './ai-assistant-service';
import type { AiTaskDefinition, AiTaskMarkerSpec } from './ai-task-registry';

export type { AiTaskDefinition, AiTaskMarkerSpec };
export type AiAssistantSubTabTarget = 'models' | 'prompts' | 'bindings';

export interface AiAssistantExecuteTaskOptions {
    readonly signal?: AbortSignal;
    readonly jsonMode?: boolean;
    readonly scopeKey?: string;
    readonly presetOverride?: AiPromptPreset;
    readonly capability?: LlmCapability;
}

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
    /** 汇总核心及全部已注册任务声明的动态占位符 */
    listAllMarkers(): AiTaskMarkerSpec[];
    /** 幂等为已注册任务补入默认初始提示词预设与绑定 */
    seedRegisteredTaskDefaults(): void;
    /** 判断指定能力模型是否启用且关键连接字段完备 */
    isChannelReady(capability: LlmCapability): boolean;
    /** 获取指定模型状态快照 */
    getChannelStatus(capability: LlmCapability): AiChannelStatusSnapshot;
    /** 读取指定模型配置快照 */
    getChannelConfig(capability: LlmCapability): LlmChannelConfig;
    /** 读取 AI 助手完整配置快照（不含外部业务配置） */
    getSettingsSnapshot(): AiAssistantSettings;
    /** 更新指定模型配置 */
    updateChannelConfig(capability: LlmCapability, patch: Partial<LlmChannelConfig>): LlmChannelConfig;
    /** 测试指定模型直连连通性 */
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
    /** 使用指定模型发送直连对话/多模态请求 */
    runChat(
        capability: LlmCapability,
        request: LlmChatRequest,
        options?: {
            readonly overrideConfig?: LlmChannelConfig;
            readonly requireEnabled?: boolean;
            readonly scopeKey?: string;
        }
    ): Promise<LlmChatResponse>;
    /** 编译并执行已注册任务的绑定提示词预设 */
    executeTask(
        taskId: AiTaskId,
        runtimeContext: PromptRuntimeContext,
        options?: AiAssistantExecuteTaskOptions
    ): Promise<LlmChatResponse>;
    /** 统一预设池管理（不区分任务与通道） */
    listPresets(): AiPromptPreset[];
    getPreset(presetId: string): AiPromptPreset | undefined;
    savePreset(preset: AiPromptPreset): AiPromptPreset;
    createPreset(name: string, copyFrom?: AiPromptPreset): AiPromptPreset;
    renamePreset(presetId: string, nextName: string): AiPromptPreset;
    deletePreset(presetId: string): boolean;
    importPromptPresetsJson(rawText: string): AiPromptPreset[];
    exportPromptPresets(presets: readonly AiPromptPreset[]): string;
    /** 任务预设绑定管理（启用设置） */
    getTaskPresetId(taskId: AiTaskId): string;
    getBoundPresetForTask(taskId: AiTaskId): AiPromptPreset | undefined;
    setTaskPresetId(taskId: AiTaskId, presetId: string): void;
    /** 在示例或显式上下文下预览编译结果 */
    previewCompiledPreset(
        preset: AiPromptPreset,
        sampleTaskId?: AiTaskId,
        runtimeContext?: PromptRuntimeContext
    ): CompilePromptResult;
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
        listAllMarkers: () => service.listAllSupportedMarkers(),
        seedRegisteredTaskDefaults: () => service.seedRegisteredTaskDefaults(),
        isChannelReady: (capability) => service.isChannelReady(capability),
        getChannelStatus: (capability) => service.getChannelStatus(capability),
        getChannelConfig: (capability) => service.getChannelConfig(capability),
        getSettingsSnapshot: () => service.getAiSettings(),
        updateChannelConfig: (capability, patch) => service.updateChannelConfig(capability, patch),
        testChannelConnection: (capability, options) => service.testChannelConnection(capability, options),
        fetchChannelModels: (capability, options) => service.fetchChannelModels(capability, options),
        runChat: (capability, request, options) => service.runChat(capability, request, options),
        executeTask: (taskId, runtimeContext, options) =>
            service.executeTaskPreset(taskId, runtimeContext, options),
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
        previewCompiledPreset: (preset, sampleTaskId, runtimeContext) =>
            service.previewCompiledPreset(preset, sampleTaskId, runtimeContext),
        openSettings: (subTab = 'models') => {
            eventBus.emit('ui:open-settings-tab', {
                tabId: 'ai-assistant',
                subTab,
            });
        },
        subscribeSettingsChanged: (listener) =>
            eventBus.on('settings:updated', (data) => {
                const hasKey = Boolean(data?.key);
                const hasKeysArray = Array.isArray(data?.keys);
                const touchesAi =
                    (!hasKey && !hasKeysArray) ||
                    data?.key === 'aiAssistant' ||
                    (hasKeysArray && data.keys!.includes('aiAssistant'));
                if (touchesAi) {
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

// 当全局配置触发出厂重置并清除了 AI 助手状态时，同步清理通道及兼容缓存并重种初始预设
eventBus.on('settings:updated', (payload) => {
    if (
        payload?.isReset &&
        (!payload.keys || payload.keys.includes('aiAssistant'))
    ) {
        aiAssistantService.clearChannelModelCache();
        clearOpenAIModelCompatCache();
        aiAssistantApi.seedRegisteredTaskDefaults();
    }
});
