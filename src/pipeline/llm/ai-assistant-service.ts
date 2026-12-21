/**
 * AI 助手统一调度与模型直连服务 (`AiAssistantService`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 完全领域无关，仅管理双能力大模型配置/缓存、开放任务注册表、统一自由提示词预设池与任务绑定关系；
 * 2. 所有模型接口请求固定通过浏览器直连 (`direct`)；
 * 3. 从任务所绑定的提示词预设中直接读取 `params` (`temperature` / `maxTokens` / `reasoningEffort`) 动态传参，
 *    不回退读取模型配置中的采样参数；
 * 4. 管理连通性测试、模型列表拉取与任务请求的并发 `AbortController` 生命周期。
 */

import {
    compilePromptPreset,
    createBlankPromptPreset,
    generatePromptPresetId,
    normalizeAiPromptPreset,
    parseAiPromptPresetJson,
    sanitizePromptRequestParams,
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
    type PromptRuntimeContext,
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
    type AiTaskMarkerDescriptor,
    type AiTaskMarkerSpec,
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

export interface AiTaskReadiness {
    readonly taskId: AiTaskId;
    readonly registered: boolean;
    readonly enabled: boolean;
    readonly channelReady: boolean;
    readonly presetBound: boolean;
    readonly ready: boolean;
    readonly capability?: LlmCapability;
    readonly reason?: 'not_registered' | 'disabled' | 'channel_not_ready' | 'preset_not_bound';
}

/** 任务在「启用设置」中被关闭时抛出的可识别错误 */
export class TaskDisabledError extends Error {
    public readonly code = 'TASK_DISABLED';

    public constructor(taskLabel: string) {
        super(`功能「${taskLabel}」当前已关闭，请前往「AI 助手 → 启用设置」开启后再试`);
        this.name = 'TaskDisabledError';
    }
}

/** 所需能力模型尚未启用或配置不完整时抛出的可识别错误 */
export class TaskChannelNotReadyError extends Error {
    public readonly code = 'TASK_CHANNEL_NOT_READY';
    public readonly capability: LlmCapability;

    public constructor(capability: LlmCapability, message?: string) {
        const modelLabel = getCapabilityModelLabel(capability);
        super(message ?? `尚未启用或完整配置「${modelLabel}」，请前往「AI 助手 → 模型设置」完成配置`);
        this.name = 'TaskChannelNotReadyError';
        this.capability = capability;
    }
}

/** 目标任务尚未绑定有效提示词预设时抛出的可识别错误 */
export class TaskPresetNotBoundError extends Error {
    public readonly code = 'TASK_PRESET_NOT_BOUND';

    public constructor(taskLabel: string) {
        super(`任务「${taskLabel}」尚未绑定有效提示词预设，请前往「AI 助手 → 启用设置」绑定后再试`);
        this.name = 'TaskPresetNotBoundError';
    }
}

function getCapabilityModelLabel(capability: LlmCapability): string {
    return capability === 'vision' ? '多模态推理模型' : '纯文本推理模型';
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
        if (this.taskRegistry.list().length > 0) {
            this.seedRegisteredTaskDefaults();
        }
    }

    /** 注册外部业务模块的 AI 任务，并在完成首次补充默认预设后再通知订阅方 */
    public registerTask(definition: AiTaskDefinition): void {
        this.registerTasks([definition]);
    }

    /** 批量注册多个外部业务 AI 任务，统一完成初始预设写入后单次通知订阅方 */
    public registerTasks(definitions: readonly AiTaskDefinition[]): void {
        if (definitions.length === 0) {
            return;
        }
        for (const def of definitions) {
            this.taskRegistry.register(def, { silent: true });
        }
        this.seedTaskDefaultsForDefinitions(definitions);
        this.taskRegistry.emitChanged();
    }

    /** 注销外部业务模块的 AI 任务 */
    public unregisterTask(taskId: AiTaskId): boolean {
        return this.taskRegistry.unregister(taskId);
    }

    /** 获取指定已注册任务的基础信息 */
    public getTaskDefinition(taskId: AiTaskId): AiTaskDefinition | undefined {
        return this.taskRegistry.get(taskId);
    }

    /** 列出所有已注册任务 */
    public listRegisteredTasks(): AiTaskDefinition[] {
        return this.taskRegistry.list();
    }

    /** 汇总核心及所有已注册任务声明的动态占位符 */
    public listAllSupportedMarkers(): AiTaskMarkerSpec[] {
        return this.taskRegistry.listAllSupportedMarkers();
    }

    /** 汇总全部可用占位符及其所属任务来源与默认配置 */
    public listAllMarkerDescriptors(): AiTaskMarkerDescriptor[] {
        return this.taskRegistry.listAllMarkerDescriptors();
    }

    /** 订阅外部业务任务注册表变化 */
    public subscribeTasksChanged(listener: () => void): () => void {
        return this.taskRegistry.subscribe(listener);
    }

    /** 为尚未执行过初始化的全部已注册任务补入默认预设模板与初始绑定（仅补充缺项） */
    public seedRegisteredTaskDefaults(): void {
        this.seedTaskDefaultsForDefinitions(this.taskRegistry.list());
    }

    private seedTaskDefaultsForDefinitions(definitions: readonly AiTaskDefinition[]): void {
        if (definitions.length === 0) {
            return;
        }
        const current = this.getAiSettings();
        const seededSet = new Set(Array.isArray(current.seededTaskIds) ? current.seededTaskIds : []);
        const nextPresets = { ...(current.promptPresets || {}) };
        const nextActiveIds = { ...(current.activePromptPresetIds || {}) };
        const nextTaskEnabled = { ...(current.taskEnabled || {}) };
        const nextSeeded = [...seededSet];
        let changed = false;

        for (const def of definitions) {
            if (seededSet.has(def.taskId)) {
                continue;
            }
            seededSet.add(def.taskId);
            nextSeeded.push(def.taskId);
            changed = true;

            const tpl = structuredClone(def.defaultPreset);
            const normalizedTpl: AiPromptPreset = normalizeAiPromptPreset(tpl) ?? {
                id: tpl.id,
                name: tpl.name,
                ...(tpl.description ? { description: tpl.description } : {}),
                params: sanitizePromptRequestParams(tpl.params),
                entries: tpl.entries.map((entry) => ({ ...entry })),
            };

            if (!nextPresets[normalizedTpl.id]) {
                nextPresets[normalizedTpl.id] = normalizedTpl;
            }
            if (!nextActiveIds[def.taskId] || !nextPresets[nextActiveIds[def.taskId]]) {
                nextActiveIds[def.taskId] = normalizedTpl.id;
            }
            if (nextTaskEnabled[def.taskId] === undefined) {
                nextTaskEnabled[def.taskId] = true;
            }
        }

        if (changed) {
            this.store.set('aiAssistant', {
                ...current,
                promptPresets: nextPresets,
                activePromptPresetIds: nextActiveIds,
                taskEnabled: nextTaskEnabled,
                seededTaskIds: nextSeeded,
            });
        }
    }

    /** 判断指定模型是否已启用且配置完整 */
    public isChannelReady(capability: LlmCapability): boolean {
        return this.getChannelStatus(capability).ready;
    }

    /** 获取指定模型的就绪状态摘要 */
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

    /** 读取指定能力模型的配置快照 */
    public getChannelConfig(capability: LlmCapability): LlmChannelConfig {
        const ai = this.getAiSettings();
        return structuredClone(ai.channels[capability]);
    }

    /** 局部更新指定能力模型配置并同步持久层 */
    public updateChannelConfig(
        capability: LlmCapability,
        patch: Partial<LlmChannelConfig>
    ): LlmChannelConfig {
        const current = this.getAiSettings();
        const prevChannel = current.channels[capability];
        const endpointChanged =
            (patch.protocol !== undefined && patch.protocol !== prevChannel.protocol) ||
            (patch.baseUrl !== undefined &&
                patch.baseUrl.trim() !== (prevChannel.baseUrl || '').trim());
        const nextChannel: LlmChannelConfig = {
            ...prevChannel,
            ...patch,
            ...(endpointChanged && patch.cachedModels === undefined ? { cachedModels: [] } : {}),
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
            prevChannel.baseUrl.trim() !== nextChannel.baseUrl.trim() ||
            prevChannel.apiKey !== nextChannel.apiKey
        ) {
            this.clearChannelModelCache(capability);
        }
        return structuredClone(nextChannel);
    }

    /** 为指定能力模型创建浏览器直连协议客户端实例 */
    public createClientForChannel(
        capability: LlmCapability,
        overrideConfig?: LlmChannelConfig
    ): LlmClient {
        const config = overrideConfig ?? this.getChannelConfig(capability);
        return this.clientFactory({ config });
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
        const base = (config.baseUrl || '').trim().replace(/\/+$/, '');
        return `${config.protocol}::${base}::${hashKeyFingerprint(config.apiKey)}`;
    }

    /** 清空指定模型（或全部模型）的列表内存缓存 */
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

    /** 测试指定模型接口的直连连通性与延迟 */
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
            const result = await client.testConnection(controller.signal);
            if (controller.signal.aborted) {
                throw controller.signal.reason ?? new DOMException('连接测试已取消', 'AbortError');
            }
            return result;
        } catch (err: unknown) {
            if (controller.signal.aborted) {
                throw err;
            }
            const message = err instanceof Error ? err.message : String(err || '连接测试失败');
            logger.warn(`[AiAssistantService] ${capability} 模型连接测试异常:`, message);
            return {
                ok: false,
                latencyMs: 0,
                message,
            };
        } finally {
            release();
        }
    }

    /** 拉取指定能力模型的可用模型列表（支持缓存与并发去重），并按需写回设置缓存 */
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
            !options?.signal?.aborted &&
            models.length > 0
        ) {
            const latestCfg = this.getChannelConfig(capability);
            if (this.buildChannelModelCacheKey(latestCfg) === cacheKey) {
                const same =
                    models.length === latestCfg.cachedModels.length &&
                    models.every((m, idx) => m === latestCfg.cachedModels[idx]);
                if (!same) {
                    this.updateChannelConfig(capability, { cachedModels: models });
                }
            }
        }
        return models;
    }

    /** 使用指定模型执行对话请求（浏览器直连） */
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
        const modelLabel = getCapabilityModelLabel(capability);
        if (options?.requireEnabled !== false && !config.enabled) {
            throw new Error(
                `尚未启用「${modelLabel}」，请前往「AI 助手 → 模型设置」开启并配置`
            );
        }
        if (!(config.baseUrl || '').trim()) {
            throw new Error(
                `「${modelLabel}」未配置服务地址，请前往「AI 助手 → 模型设置」填写`
            );
        }
        const effectiveModel = (request.model || config.model || '').trim();
        if (!effectiveModel) {
            throw new Error(
                `「${modelLabel}」未选择或填写模型标识，请前往「AI 助手 → 模型设置」配置`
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

    // ─── 统一自由提示词预设池 ───────────────────────────────────

    /** 列出当前全部提示词预设（脱离任务与模型分区） */
    public listPresets(): AiPromptPreset[] {
        const map = this.getAiSettings().promptPresets || {};
        return Object.values(map).map((item) => structuredClone(item));
    }

    /** 按 ID 获取单个提示词预设 */
    public getPreset(presetId: string): AiPromptPreset | undefined {
        const preset = this.getAiSettings().promptPresets?.[presetId];
        return preset ? structuredClone(preset) : undefined;
    }

    /** 保存或更新统一预设池中的提示词预设（自动规整并严格按 marker 去重保证唯一性） */
    public savePreset(preset: AiPromptPreset): AiPromptPreset {
        const current = this.getAiSettings();
        const normalized = normalizeAiPromptPreset(preset) ?? {
            id: preset.id || generatePromptPresetId(),
            name: preset.name.trim() || '未命名预设',
            ...(preset.description ? { description: preset.description } : {}),
            params: sanitizePromptRequestParams(preset.params),
            entries: [],
        };
        const copy: AiPromptPreset = {
            ...normalized,
            name: preset.name.trim() || normalized.name || '未命名预设',
        };
        this.store.set('aiAssistant', {
            ...current,
            promptPresets: {
                ...current.promptPresets,
                [copy.id]: copy,
            },
        });
        return structuredClone(copy);
    }

    /** 基于已有预设拷贝，或创建与具体任务解耦的空白预设（不强制自带占位模块） */
    public createPreset(name: string, copyFrom?: AiPromptPreset): AiPromptPreset {
        const trimmedName = name.trim();
        if (!trimmedName) {
            throw new Error('预设名称不能为空');
        }
        const created: AiPromptPreset = copyFrom
            ? (normalizeAiPromptPreset({
                  ...copyFrom,
                  id: generatePromptPresetId(),
                  name: trimmedName,
              }) ?? createBlankPromptPreset({ name: trimmedName }))
            : createBlankPromptPreset({ name: trimmedName });
        return this.savePreset(created);
    }

    /** 重命名提示词预设 */
    public renamePreset(presetId: string, nextName: string): AiPromptPreset {
        const trimmedName = nextName.trim();
        if (!trimmedName) {
            throw new Error('预设名称不能为空');
        }
        const target = this.getPreset(presetId);
        if (!target) {
            throw new Error(`未找到待重命名的预设 (${presetId})`);
        }
        return this.savePreset({
            ...target,
            name: trimmedName,
        });
    }

    /** 删除提示词预设，同步解除引用该预设的任务绑定（允许删空至 0 套，不自动复活） */
    public deletePreset(presetId: string): boolean {
        const current = this.getAiSettings();
        if (!current.promptPresets?.[presetId]) {
            return false;
        }
        const nextPresets = { ...current.promptPresets };
        delete nextPresets[presetId];

        const nextActiveIds = { ...(current.activePromptPresetIds || {}) };
        for (const [taskId, boundId] of Object.entries(nextActiveIds)) {
            if (boundId === presetId) {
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

    /** 导入原生 AI 助手提示词预设 JSON 集合至统一预设池 */
    public importPromptPresetsJson(rawText: string): AiPromptPreset[] {
        const imported = parseAiPromptPresetJson(rawText);
        const current = this.getAiSettings();
        const nextPresets = { ...current.promptPresets };
        const savedList: AiPromptPreset[] = [];

        for (const item of imported) {
            const finalId = nextPresets[item.id] ? generatePromptPresetId() : item.id;
            const finalPreset: AiPromptPreset = {
                ...item,
                id: finalId,
            };
            nextPresets[finalId] = finalPreset;
            savedList.push(finalPreset);
        }

        this.store.set('aiAssistant', {
            ...current,
            promptPresets: nextPresets,
        });
        return savedList;
    }

    /** 导出提示词预设列表为 JSON 字符串 */
    public exportPromptPresets(presets: readonly AiPromptPreset[]): string {
        return serializeAiPromptPresets(presets);
    }

    // ─── 任务绑定（启用设置）与预设编译执行 ───────────────────────

    /** 获取指定任务当前绑定的有效提示词预设 ID（未绑定或目标预设已不存在时返回空字符串） */
    public getTaskPresetId(taskId: AiTaskId): string {
        const ai = this.getAiSettings();
        const boundId = ai.activePromptPresetIds?.[taskId];
        if (boundId && ai.promptPresets?.[boundId]) {
            return boundId;
        }
        return '';
    }

    /** 获取指定任务当前绑定的提示词预设快照（未绑定有效预设时返回 undefined） */
    public getBoundPresetForTask(taskId: AiTaskId): AiPromptPreset | undefined {
        const ai = this.getAiSettings();
        const boundId = ai.activePromptPresetIds?.[taskId];
        if (!boundId) {
            return undefined;
        }
        const preset = ai.promptPresets?.[boundId];
        return preset ? structuredClone(preset) : undefined;
    }

    /** 为指定任务绑定提示词预设（传空字符串时解除绑定） */
    public setTaskPresetId(taskId: AiTaskId, presetId: string): void {
        const current = this.getAiSettings();
        const cleanPresetId = (presetId || '').trim();
        const nextActiveIds = { ...(current.activePromptPresetIds || {}) };

        if (!cleanPresetId) {
            delete nextActiveIds[taskId];
        } else {
            if (!current.promptPresets?.[cleanPresetId]) {
                throw new Error(`未找到编号为 ${cleanPresetId} 的提示词预设`);
            }
            nextActiveIds[taskId] = cleanPresetId;
        }

        this.store.set('aiAssistant', {
            ...current,
            activePromptPresetIds: nextActiveIds,
        });
    }

    /** 使用指定任务示例或显式上下文预览编译提示词预设 */
    public previewCompiledPreset(
        preset: AiPromptPreset,
        sampleTaskId?: AiTaskId,
        runtimeContext?: PromptRuntimeContext
    ): CompilePromptResult {
        const def = sampleTaskId ? this.taskRegistry.get(sampleTaskId) : undefined;
        const baseContext = runtimeContext
            ? {
                  ...runtimeContext,
                  schemaSpec: runtimeContext.schemaSpec ?? def?.getSchemaSpec?.(),
              }
            : this.taskRegistry.buildSampleContext(sampleTaskId);
        return compilePromptPreset(preset, {
            ...baseContext,
            markerLabels: {
                ...this.taskRegistry.buildMarkerLabelMap(),
                ...(baseContext.markerLabels ?? {}),
            },
        });
    }

    /** 判断指定任务是否处于启用状态（未显式设为 false 时默认启用） */
    public isTaskEnabled(taskId: AiTaskId): boolean {
        const ai = this.getAiSettings();
        return ai.taskEnabled?.[taskId] !== false;
    }

    /** 切换指定任务在「启用设置」中的开关状态，保留其已绑定的提示词预设 */
    public setTaskEnabled(taskId: AiTaskId, enabled: boolean): void {
        const current = this.getAiSettings();
        const nextTaskEnabled = { ...(current.taskEnabled || {}) };
        nextTaskEnabled[taskId] = Boolean(enabled);
        this.store.set('aiAssistant', {
            ...current,
            taskEnabled: nextTaskEnabled,
        });
    }

    /** 聚合评估指定任务的注册、开关、模型与预设绑定就绪状态 */
    public getTaskReadiness(taskId: AiTaskId): AiTaskReadiness {
        const def = this.taskRegistry.get(taskId);
        if (!def) {
            return {
                taskId,
                registered: false,
                enabled: false,
                channelReady: false,
                presetBound: false,
                ready: false,
                reason: 'not_registered',
            };
        }
        const enabled = this.isTaskEnabled(taskId);
        const channelReady = this.isChannelReady(def.capability);
        const presetBound = Boolean(this.getBoundPresetForTask(taskId));
        let reason: AiTaskReadiness['reason'];
        if (!enabled) {
            reason = 'disabled';
        } else if (!channelReady) {
            reason = 'channel_not_ready';
        } else if (!presetBound) {
            reason = 'preset_not_bound';
        }
        return {
            taskId,
            registered: true,
            enabled,
            channelReady,
            presetBound,
            ready: Boolean(enabled && channelReady && presetBound),
            capability: def.capability,
            ...(reason ? { reason } : {}),
        };
    }

    /** 判断指定任务是否完整就绪可执行 */
    public isTaskReady(taskId: AiTaskId): boolean {
        return this.getTaskReadiness(taskId).ready;
    }

    /** 校验指定任务就绪条件，不满足时抛出语义化可识别异常 */
    public assertTaskReady(
        taskId: AiTaskId,
        options?: {
            readonly presetOverride?: AiPromptPreset;
            readonly capability?: LlmCapability;
        }
    ): {
        readonly def: AiTaskDefinition | undefined;
        readonly capability: LlmCapability;
        readonly preset: AiPromptPreset;
    } {
        const def = this.taskRegistry.get(taskId);
        const capability = options?.capability ?? def?.capability;
        if (!capability) {
            throw new Error(`未找到已注册的 AI 任务定义 (${taskId})，无法确定所需模型类型`);
        }

        const taskLabel = def?.label || taskId;
        if (!this.isTaskEnabled(taskId)) {
            throw new TaskDisabledError(taskLabel);
        }
        if (!this.isChannelReady(capability)) {
            throw new TaskChannelNotReadyError(capability);
        }

        const preset = options?.presetOverride ?? this.getBoundPresetForTask(taskId);
        if (!preset) {
            throw new TaskPresetNotBoundError(taskLabel);
        }

        return { def, capability, preset };
    }

    /** 编译并执行指定 AI 助手任务（严格读取任务已绑定预设的条目前序与请求参数） */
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
        const { def, capability, preset } = this.assertTaskReady(taskId, options);

        const compiled = compilePromptPreset(preset, {
            ...runtimeContext,
            schemaSpec: runtimeContext.schemaSpec ?? def?.getSchemaSpec?.(),
            markerLabels: {
                ...this.taskRegistry.buildMarkerLabelMap(),
                ...(runtimeContext.markerLabels ?? {}),
            },
        });
        if (compiled.messages.length === 0) {
            throw new Error(
                `预设「${preset.name}」编译后没有可用消息条目，请前往「AI 助手 → 提示词预设」至少启用一条有效条目`
            );
        }

        const params = sanitizePromptRequestParams(preset.params);
        return this.runChat(
            capability,
            {
                model: '',
                messages: compiled.messages,
                temperature: params.temperature,
                maxTokens: params.maxTokens,
                reasoningEffort: params.reasoningEffort,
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
