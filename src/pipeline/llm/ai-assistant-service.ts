/**
 * AI 助手统一调度与通道连接服务 (`AiAssistantService`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 完全领域无关，仅管理双通道大模型配置/缓存、开放任务注册表与模块化提示词编译/执行；
 * 2. 从 `SettingsStore` 读取 `aiAssistant` 双通道配置与全局传输模式，解析 `'follow_global'`；
 * 3. 委托 `createLlmClient` 实例化具体协议客户端（`openai_compatible` / `gemini_native`）；
 * 4. 管理连通性测试、模型列表拉取与任务请求的并发 `AbortController` 生命周期。
 */

import type { TransportMode } from '@types';
import {
    compilePromptPreset,
    generatePromptPresetId,
    importSillyTavernPreset,
    parseAiPromptPresetJson,
    serializeAiPromptPresets,
    type AiAssistantSettings,
    type AiPromptPreset,
    type AiTaskId,
    type CompilePromptResult,
    type LlmCapability,
    type LlmChannelConfig,
    type LlmChatRequest,
    type LlmChatResponse,
    type LlmConnectionTestResult,
    type LlmTransportSetting,
    type PromptRuntimeContext,
    type StPresetImportResult,
} from '../../domain';
import { createLlmClient, type LlmClient, type LlmClientContext } from '../../provider/llm';
import {
    CloudModelListCache,
    hashKeyFingerprint,
    shareInFlightSlot,
} from '../../provider/cloud-provider-utils';
import { settingsStore as defaultSettingsStore, type SettingsStore } from '../../store';
import { logger } from '../../util/logger';
import {
    AiTaskRegistry,
    globalAiTaskRegistry,
    type AiTaskDefinition,
} from './ai-task-registry';

export interface AiAssistantServiceDeps {
    readonly store?: Pick<SettingsStore, 'get' | 'set' | 'getSettings'>;
    readonly clientFactory?: (context: LlmClientContext) => LlmClient;
    readonly taskRegistry?: AiTaskRegistry;
}

export interface AiChannelStatusSnapshot {
    readonly capability: LlmCapability;
    readonly enabled: boolean;
    readonly hasBaseUrl: boolean;
    readonly hasModel: boolean;
    readonly ready: boolean;
}

/** 将内部控制器与可选外部 AbortSignal 联动组合 */
function linkExternalAbortSignal(
    controller: AbortController,
    externalSignal?: AbortSignal
): () => void {
    if (!externalSignal) {
        return () => {};
    }
    if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
        return () => {};
    }
    const onAbort = () => controller.abort(externalSignal.reason);
    externalSignal.addEventListener('abort', onAbort, { once: true });
    return () => externalSignal.removeEventListener('abort', onAbort);
}

export class AiAssistantService {
    private readonly store: Pick<SettingsStore, 'get' | 'set' | 'getSettings'>;
    private readonly clientFactory: (context: LlmClientContext) => LlmClient;
    private readonly taskRegistry: AiTaskRegistry;
    private readonly activeControllers = new Map<string, AbortController>();
    private readonly modelCaches: Record<LlmCapability, CloudModelListCache> = {
        text: new CloudModelListCache(),
        vision: new CloudModelListCache(),
    };

    public constructor(deps: AiAssistantServiceDeps = {}) {
        this.store = deps.store ?? defaultSettingsStore;
        this.clientFactory = deps.clientFactory ?? createLlmClient;
        this.taskRegistry = deps.taskRegistry ?? globalAiTaskRegistry;
    }

    /** 注册外部业务模块的 AI 任务 */
    public registerTask(definition: AiTaskDefinition): void {
        this.taskRegistry.register(definition);
    }

    /** 注销外部业务模块的 AI 任务 */
    public unregisterTask(taskId: AiTaskId): boolean {
        return this.taskRegistry.unregister(taskId);
    }

    /** 获取指定已注册任务的元信息 */
    public getTaskDefinition(taskId: AiTaskId): AiTaskDefinition | undefined {
        return this.taskRegistry.get(taskId);
    }

    /** 列出所有已注册任务 */
    public listRegisteredTasks(): AiTaskDefinition[] {
        return this.taskRegistry.list();
    }

    /** 订阅外部业务任务注册表变化 */
    public subscribeTasksChanged(listener: () => void): () => void {
        return this.taskRegistry.subscribe(listener);
    }

    /** 判断指定通道是否已启用且配置完整 */
    public isChannelReady(capability: LlmCapability): boolean {
        return this.getChannelStatus(capability).ready;
    }

    /** 获取指定通道的就绪状态摘要 */
    public getChannelStatus(capability: LlmCapability): AiChannelStatusSnapshot {
        const cfg = this.getChannelConfig(capability);
        const hasBaseUrl = Boolean((cfg.baseUrl || '').trim());
        const hasModel = Boolean((cfg.model || '').trim());
        const enabled = Boolean(cfg.enabled);
        return {
            capability,
            enabled,
            hasBaseUrl,
            hasModel,
            ready: Boolean(enabled && hasBaseUrl && hasModel),
        };
    }

    /** 读取当前 AI 助手完整配置快照 */
    public getAiSettings(): AiAssistantSettings {
        return structuredClone(this.store.get('aiAssistant'));
    }

    /** 读取指定能力通道的配置快照 */
    public getChannelConfig(capability: LlmCapability): LlmChannelConfig {
        const ai = this.getAiSettings();
        return structuredClone(ai.channels[capability]);
    }

    /** 将通道传输设置解析为实际的 `direct` / `relay` 传输模式 */
    public resolveTransport(setting: LlmTransportSetting): TransportMode {
        if (setting === 'direct' || setting === 'relay') {
            return setting;
        }
        return this.store.get('transport') === 'relay' ? 'relay' : 'direct';
    }

    /** 局部更新指定能力通道配置并同步持久层 */
    public updateChannelConfig(
        capability: LlmCapability,
        patch: Partial<LlmChannelConfig>
    ): LlmChannelConfig {
        const current = this.getAiSettings();
        const prevChannel = current.channels[capability];
        const nextChannel: LlmChannelConfig = {
            ...prevChannel,
            ...patch,
        };
        const nextSettings: AiAssistantSettings = {
            ...current,
            channels: {
                ...current.channels,
                [capability]: nextChannel,
            },
        };
        this.store.set('aiAssistant', nextSettings);
        if (
            prevChannel.protocol !== nextChannel.protocol ||
            prevChannel.baseUrl !== nextChannel.baseUrl ||
            prevChannel.apiKey !== nextChannel.apiKey ||
            prevChannel.transport !== nextChannel.transport
        ) {
            this.clearChannelModelCache(capability);
        }
        return structuredClone(nextChannel);
    }

    /** 为指定通道创建协议客户端实例 */
    public createClientForChannel(
        capability: LlmCapability,
        overrideConfig?: LlmChannelConfig
    ): LlmClient {
        const config = overrideConfig ?? this.getChannelConfig(capability);
        const transport = this.resolveTransport(config.transport);
        return this.clientFactory({ config, transport });
    }

    private beginTrackedRequest(
        scopeKey: string,
        externalSignal?: AbortSignal
    ): { controller: AbortController; release: () => void } {
        const prev = this.activeControllers.get(scopeKey);
        if (prev) {
            prev.abort(new DOMException('已启动新请求，旧请求已取消', 'AbortError'));
        }
        const controller = new AbortController();
        this.activeControllers.set(scopeKey, controller);
        const unlink = linkExternalAbortSignal(controller, externalSignal);
        const release = () => {
            unlink();
            if (this.activeControllers.get(scopeKey) === controller) {
                this.activeControllers.delete(scopeKey);
            }
        };
        return { controller, release };
    }

    private buildChannelModelCacheKey(config: LlmChannelConfig): string {
        const transport = this.resolveTransport(config.transport);
        const base = (config.baseUrl || '').trim().replace(/\/+$/, '');
        return `${config.protocol}::${base}::${transport}::${hashKeyFingerprint(config.apiKey)}`;
    }

    /** 清空指定通道（或全部通道）的模型列表内存缓存并中止在途枚举请求 */
    public clearChannelModelCache(capability?: LlmCapability): void {
        if (capability) {
            this.modelCaches[capability].clear();
            return;
        }
        this.modelCaches.text.clear();
        this.modelCaches.vision.clear();
    }

    /** 中止指定作用域的在途请求 */
    public abortScope(scopeKey: string): void {
        if (scopeKey === 'models:text') {
            this.modelCaches.text.clear();
        } else if (scopeKey === 'models:vision') {
            this.modelCaches.vision.clear();
        }
        const ctrl = this.activeControllers.get(scopeKey);
        if (ctrl) {
            this.activeControllers.delete(scopeKey);
            ctrl.abort(new DOMException('请求已取消', 'AbortError'));
        }
    }

    /** 中止全部 AI 助手在途请求 */
    public abortAll(): void {
        this.clearChannelModelCache();
        for (const [key, ctrl] of this.activeControllers.entries()) {
            this.activeControllers.delete(key);
            ctrl.abort(new DOMException('服务已停止，请求已取消', 'AbortError'));
        }
    }

    /** 测试指定能力通道的服务连通性与延迟 */
    public async testChannelConnection(
        capability: LlmCapability,
        options?: {
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
        }
    ): Promise<LlmConnectionTestResult> {
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const scopeKey = `test:${capability}`;
        const { controller, release } = this.beginTrackedRequest(scopeKey, options?.signal);
        try {
            const client = this.createClientForChannel(capability, config);
            return await client.testConnection(controller.signal);
        } catch (err: unknown) {
            if (controller.signal.aborted) {
                throw err;
            }
            const message = err instanceof Error ? err.message : String(err || '连接测试失败');
            logger.warn(`[AiAssistantService] ${capability} 通道连接测试异常:`, message);
            return {
                ok: false,
                latencyMs: 0,
                message,
            };
        } finally {
            release();
        }
    }

    /** 拉取指定能力通道的可用模型列表（支持通道级短时缓存、单飞去重），并按需写回设置缓存 */
    public async fetchChannelModels(
        capability: LlmCapability,
        options?: {
            readonly forceRefresh?: boolean;
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
            readonly persistCache?: boolean;
        }
    ): Promise<string[]> {
        if (options?.signal?.aborted) {
            throw options.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const forceRefresh = options?.forceRefresh ?? false;
        const cache = this.modelCaches[capability];
        const cacheKey = this.buildChannelModelCacheKey(config);

        const cached = cache.getFresh(cacheKey, forceRefresh);
        if (cached) {
            return cached;
        }

        const reqGen = cache.currentGeneration;
        const models = await shareInFlightSlot(
            () => cache.inFlight,
            (slot) => {
                cache.inFlight = slot;
            },
            cacheKey,
            forceRefresh,
            async (internalSignal) => {
                const client = this.createClientForChannel(capability, config);
                const fetched = await client.fetchModels(internalSignal, true);
                const latestCfg = options?.overrideConfig ?? this.getChannelConfig(capability);
                cache.commit(
                    reqGen,
                    cacheKey,
                    this.buildChannelModelCacheKey(latestCfg),
                    fetched
                );
                return fetched;
            },
            options?.signal
        );

        if (
            options?.persistCache !== false &&
            !options?.overrideConfig &&
            models.length > 0
        ) {
            const latestCfg = this.getChannelConfig(capability);
            const same =
                models.length === latestCfg.cachedModels.length &&
                models.every((m, idx) => m === latestCfg.cachedModels[idx]);
            if (!same) {
                this.updateChannelConfig(capability, { cachedModels: models });
            }
        }
        return models;
    }

    /** 使用指定能力通道执行模型对话请求 */
    public async runChat(
        capability: LlmCapability,
        request: LlmChatRequest,
        options?: {
            readonly overrideConfig?: LlmChannelConfig;
            readonly requireEnabled?: boolean;
            readonly scopeKey?: string;
        }
    ): Promise<LlmChatResponse> {
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        if (options?.requireEnabled !== false && !config.enabled) {
            throw new Error(
                `尚未启用「${channelLabel}」模型通道，请前往「AI 助手 → 模型与接口」开启并配置`
            );
        }
        if (!(config.baseUrl || '').trim()) {
            throw new Error(
                `「${channelLabel}」模型通道未配置服务地址，请前往「AI 助手 → 模型与接口」填写`
            );
        }
        const effectiveModel = (request.model || config.model || '').trim();
        if (!effectiveModel) {
            throw new Error(
                `「${channelLabel}」模型通道未选择或填写模型标识，请前往「AI 助手 → 模型与接口」配置`
            );
        }

        const scopeKey = options?.scopeKey ?? `chat:${capability}`;
        const { controller, release } = this.beginTrackedRequest(scopeKey, request.signal);
        try {
            const client = this.createClientForChannel(capability, config);
            return await client.chat({
                ...request,
                model: effectiveModel,
                signal: controller.signal,
            });
        } finally {
            release();
        }
    }

    /** 列出指定任务的全部可用提示词预设（含内置默认基线与用户保存/自定义版本） */
    public listTaskPresets(taskId: AiTaskId): AiPromptPreset[] {
        return this.taskRegistry.listPresetsForTask(taskId, this.getAiSettings());
    }

    /** 解析指定任务当前激活的提示词预设 */
    public getActiveTaskPreset(taskId: AiTaskId): AiPromptPreset {
        return this.taskRegistry.resolveActivePresetForTask(taskId, this.getAiSettings());
    }

    /** 切换指定任务当前激活的提示词预设 */
    public setActiveTaskPreset(taskId: AiTaskId, presetId: string): void {
        const current = this.getAiSettings();
        const available = this.taskRegistry.listPresetsForTask(taskId, current);
        if (!available.some((p) => p.id === presetId)) {
            throw new Error(`未找到适用于当前任务的提示词预设 (${presetId})`);
        }
        this.store.set('aiAssistant', {
            ...current,
            activePromptPresetIds: {
                ...current.activePromptPresetIds,
                [taskId]: presetId,
            },
        });
    }

    /** 保存或更新提示词预设，并按需激活 */
    public saveTaskPreset(preset: AiPromptPreset, activate = true): AiPromptPreset {
        const current = this.getAiSettings();
        const copy = structuredClone(preset);
        this.store.set('aiAssistant', {
            ...current,
            promptPresets: {
                ...current.promptPresets,
                [copy.id]: copy,
            },
            activePromptPresetIds: activate
                ? {
                      ...current.activePromptPresetIds,
                      [copy.taskId]: copy.id,
                  }
                : current.activePromptPresetIds,
        });
        return structuredClone(copy);
    }

    /** 基于模板或已有预设创建新的自定义预设并激活 */
    public createTaskPreset(
        taskId: AiTaskId,
        name: string,
        copyFrom?: AiPromptPreset
    ): AiPromptPreset {
        const trimmedName = name.trim();
        if (!trimmedName) {
            throw new Error('预设名称不能为空');
        }
        const source = copyFrom
            ? structuredClone(copyFrom)
            : this.taskRegistry.getBuiltinPreset(taskId);
        const created: AiPromptPreset = {
            ...source,
            id: generatePromptPresetId(taskId),
            name: trimmedName,
            taskId,
            builtin: false,
        };
        return this.saveTaskPreset(created, true);
    }

    /** 重命名已保存的自定义预设（或将内置基线另存/更新名称后保存） */
    public renameTaskPreset(
        taskId: AiTaskId,
        presetId: string,
        nextName: string
    ): AiPromptPreset {
        const trimmedName = nextName.trim();
        if (!trimmedName) {
            throw new Error('预设名称不能为空');
        }
        const available = this.listTaskPresets(taskId);
        const target = available.find((p) => p.id === presetId);
        if (!target) {
            throw new Error(`未找到待重命名的预设 (${presetId})`);
        }
        const renamed: AiPromptPreset = {
            ...target,
            name: trimmedName,
        };
        return this.saveTaskPreset(renamed, true);
    }

    /** 删除用户自定义提示词预设（内置基线预设不可删除，仅可恢复默认） */
    public deleteTaskPreset(taskId: AiTaskId, presetId: string): boolean {
        const builtinId = this.taskRegistry.get(taskId)?.defaultPreset.id;
        if (builtinId && presetId === builtinId) {
            return false;
        }
        const current = this.getAiSettings();
        if (!current.promptPresets?.[presetId]) {
            return false;
        }
        const nextPresets = { ...current.promptPresets };
        delete nextPresets[presetId];
        const nextActiveIds = { ...current.activePromptPresetIds };
        if (nextActiveIds[taskId] === presetId) {
            if (builtinId) {
                nextActiveIds[taskId] = builtinId;
            } else {
                delete nextActiveIds[taskId];
            }
        }
        this.store.set('aiAssistant', {
            ...current,
            promptPresets: nextPresets,
            activePromptPresetIds: nextActiveIds,
        });
        return true;
    }

    /** 将指定任务的内置预设恢复为出厂默认内容并激活 */
    public restoreBuiltinTaskPreset(taskId: AiTaskId): AiPromptPreset {
        const builtin = this.taskRegistry.getBuiltinPreset(taskId);
        const current = this.getAiSettings();
        const nextPresets = { ...current.promptPresets };
        delete nextPresets[builtin.id];
        this.store.set('aiAssistant', {
            ...current,
            promptPresets: nextPresets,
            activePromptPresetIds: {
                ...current.activePromptPresetIds,
                [taskId]: builtin.id,
            },
        });
        return builtin;
    }

    /** 从 SillyTavern 对话预设转换导入为当前任务的提示词预设并激活 */
    public importStPresetForTask(
        taskId: AiTaskId,
        rawInput: unknown,
        presetName?: string
    ): StPresetImportResult {
        const def = this.taskRegistry.get(taskId);
        const result = importSillyTavernPreset(rawInput, {
            taskId,
            presetName,
            chatHistoryMarker: def?.chatHistoryMarker,
        });
        this.saveTaskPreset(result.preset, true);
        return result;
    }

    /** 从原生 AI 助手 JSON 文件导入单个或批量预设并激活匹配项 */
    public importPromptPresetsJson(rawText: string, fallbackTaskId: AiTaskId): AiPromptPreset[] {
        const imported = parseAiPromptPresetJson(rawText, fallbackTaskId);
        const current = this.getAiSettings();
        const nextPresets = { ...current.promptPresets };
        const nextActiveIds = { ...current.activePromptPresetIds };

        const savedList: AiPromptPreset[] = [];
        for (const item of imported) {
            const builtinId = this.taskRegistry.get(item.taskId)?.defaultPreset.id;
            const finalId =
                builtinId && item.id === builtinId
                    ? generatePromptPresetId(item.taskId)
                    : item.id;
            const finalPreset: AiPromptPreset = {
                ...item,
                id: finalId,
                builtin: false,
            };
            nextPresets[finalPreset.id] = finalPreset;
            if (!savedList.some((p) => p.taskId === finalPreset.taskId)) {
                nextActiveIds[finalPreset.taskId] = finalPreset.id;
            }
            savedList.push(finalPreset);
        }

        this.store.set('aiAssistant', {
            ...current,
            promptPresets: nextPresets,
            activePromptPresetIds: nextActiveIds,
        });
        return savedList;
    }

    /** 导出提示词预设列表为 JSON 字符串 */
    public exportPromptPresets(presets: readonly AiPromptPreset[]): string {
        return serializeAiPromptPresets(presets);
    }

    /** 预览提示词预设在示例或指定运行时上下文下的编译结果 */
    public previewCompiledPreset(
        presetOrTaskId: AiPromptPreset | AiTaskId,
        runtimeContext?: PromptRuntimeContext
    ): CompilePromptResult {
        const preset =
            typeof presetOrTaskId === 'string'
                ? this.getActiveTaskPreset(presetOrTaskId)
                : presetOrTaskId;
        const def = this.taskRegistry.get(preset.taskId);
        const baseContext = runtimeContext
            ? {
                  ...runtimeContext,
                  schemaSpec: runtimeContext.schemaSpec ?? def?.getSchemaSpec?.(),
              }
            : this.taskRegistry.buildSampleContext(preset.taskId);
        return compilePromptPreset(preset, baseContext);
    }

    /** 编译并执行指定 AI 助手任务预设 */
    public async executeTaskPreset(
        taskId: AiTaskId,
        runtimeContext: PromptRuntimeContext,
        options?: {
            readonly signal?: AbortSignal;
            readonly jsonMode?: boolean;
            readonly scopeKey?: string;
            readonly presetOverride?: AiPromptPreset;
            readonly capability?: LlmCapability;
        }
    ): Promise<LlmChatResponse> {
        const def = this.taskRegistry.get(taskId);
        const capability = options?.capability ?? def?.capability;
        if (!capability) {
            throw new Error(`未找到已注册的 AI 任务定义 (${taskId})，无法确定模型通道`);
        }
        const preset = options?.presetOverride ?? this.getActiveTaskPreset(taskId);
        const compiled = compilePromptPreset(preset, {
            ...runtimeContext,
            schemaSpec: runtimeContext.schemaSpec ?? def?.getSchemaSpec?.(),
        });
        return this.runChat(
            capability,
            {
                model: '',
                messages: compiled.messages,
                temperature: preset.sampling?.temperature,
                maxTokens: preset.sampling?.maxTokens,
                reasoningEffort: preset.sampling?.reasoningEffort,
                jsonMode: options?.jsonMode ?? true,
                signal: options?.signal,
            },
            {
                scopeKey: options?.scopeKey ?? `task:${taskId}`,
            }
        );
    }
}

/** 全局默认 AI 助手服务实例 */
export const aiAssistantService = new AiAssistantService();
