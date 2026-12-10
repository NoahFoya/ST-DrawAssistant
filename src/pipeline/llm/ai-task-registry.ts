/**
 * AI 助手开放任务注册表 (`ai-task-registry.ts`)。
 *
 * @remarks
 * 本模块保持完全领域无关，不内置、不感知任何外部业务任务语义或数据结构；
 * 外部消费模块通过 `registerAiTask` / `AiTaskRegistry` 声明任务元信息、内置预设、支持的占位标记与示例上下文。
 */

import type {
    AiAssistantSettings,
    AiPromptMarkerType,
    AiPromptPreset,
    AiTaskId,
    LlmCapability,
    PromptRuntimeContext,
} from '../../domain';

export interface AiTaskMarkerSpec {
    readonly type: AiPromptMarkerType;
    readonly label: string;
    readonly description?: string;
}

export interface AiTaskDefinition {
    readonly taskId: AiTaskId;
    readonly capability: LlmCapability;
    readonly label: string;
    readonly shortLabel: string;
    readonly description: string;
    readonly defaultPreset: AiPromptPreset;
    readonly supportedMarkers: readonly AiTaskMarkerSpec[];
    /** 若任务支持导入 SillyTavern 对话预设 `chatHistory`，可声明目标占位标记名 */
    readonly chatHistoryMarker?: AiPromptMarkerType;
    readonly buildSampleContext?: () => PromptRuntimeContext;
    readonly getSchemaSpec?: () => string;
}

/**
 * 可独立实例化的 AI 助手开放任务注册中心。
 */
export class AiTaskRegistry {
    private readonly definitions = new Map<AiTaskId, AiTaskDefinition>();
    private readonly insertionOrder: AiTaskId[] = [];
    private readonly listeners = new Set<() => void>();

    public subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => {
            this.listeners.delete(listener);
        };
    }

    private notifyChanged(): void {
        for (const listener of [...this.listeners]) {
            listener();
        }
    }

    public register(definition: AiTaskDefinition): void {
        const key = (definition.taskId || '').trim();
        if (!key) {
            throw new Error('注册 AI 任务失败：taskId 不能为空');
        }
        if (!this.definitions.has(key)) {
            this.insertionOrder.push(key);
        }
        this.definitions.set(key, {
            ...definition,
            taskId: key,
            defaultPreset: structuredClone(definition.defaultPreset),
            supportedMarkers: definition.supportedMarkers.map((m) => ({ ...m })),
        });
        this.notifyChanged();
    }

    public unregister(taskId: AiTaskId): boolean {
        if (!this.definitions.delete(taskId)) {
            return false;
        }
        const idx = this.insertionOrder.indexOf(taskId);
        if (idx !== -1) {
            this.insertionOrder.splice(idx, 1);
        }
        this.notifyChanged();
        return true;
    }

    public clear(): void {
        if (this.definitions.size === 0 && this.insertionOrder.length === 0) {
            return;
        }
        this.definitions.clear();
        this.insertionOrder.length = 0;
        this.notifyChanged();
    }

    public has(taskId: AiTaskId): boolean {
        return this.definitions.has(taskId);
    }

    public get(taskId: AiTaskId): AiTaskDefinition | undefined {
        return this.definitions.get(taskId);
    }

    public list(): AiTaskDefinition[] {
        const result: AiTaskDefinition[] = [];
        for (const id of this.insertionOrder) {
            const def = this.definitions.get(id);
            if (def) result.push(def);
        }
        return result;
    }

    public getBuiltinPreset(taskId: AiTaskId): AiPromptPreset {
        const def = this.definitions.get(taskId);
        if (!def) {
            throw new Error(`未找到已注册的 AI 任务定义: ${taskId}`);
        }
        return structuredClone(def.defaultPreset);
    }

    public buildSampleContext(taskId: AiTaskId): PromptRuntimeContext {
        const def = this.definitions.get(taskId);
        const schemaSpec = def?.getSchemaSpec?.();
        const sample = def?.buildSampleContext ? def.buildSampleContext() : {};
        return schemaSpec !== undefined && sample.schemaSpec === undefined
            ? { ...sample, schemaSpec }
            : sample;
    }

    public listPresetsForTask(
        taskId: AiTaskId,
        aiSettings: AiAssistantSettings
    ): AiPromptPreset[] {
        const def = this.definitions.get(taskId);
        const customOrOverride = aiSettings.promptPresets || {};
        const result: AiPromptPreset[] = [];

        if (def) {
            const builtin = structuredClone(def.defaultPreset);
            const storedBuiltin = customOrOverride[builtin.id];
            const resolvedBuiltin =
                storedBuiltin && storedBuiltin.taskId === taskId
                    ? structuredClone(storedBuiltin)
                    : builtin;
            result.push(resolvedBuiltin);
        }

        const builtinId = def?.defaultPreset.id;
        for (const preset of Object.values(customOrOverride)) {
            if (!preset || preset.taskId !== taskId || preset.id === builtinId) {
                continue;
            }
            result.push(structuredClone(preset));
        }

        return result;
    }

    public resolveActivePresetForTask(
        taskId: AiTaskId,
        aiSettings: AiAssistantSettings
    ): AiPromptPreset {
        const list = this.listPresetsForTask(taskId, aiSettings);
        const activeId = aiSettings.activePromptPresetIds?.[taskId];
        if (activeId) {
            const matched = list.find((p) => p.id === activeId);
            if (matched) {
                return matched;
            }
        }
        if (list[0]) {
            return list[0];
        }
        return this.getBuiltinPreset(taskId);
    }
}

/** 全局默认 AI 任务开放注册表 */
export const globalAiTaskRegistry = new AiTaskRegistry();

/** 注册外部业务任务到全局 AI 助手任务表 */
export function registerAiTask(definition: AiTaskDefinition): void {
    globalAiTaskRegistry.register(definition);
}

/** 从全局任务表注销任务 */
export function unregisterAiTask(taskId: AiTaskId): boolean {
    return globalAiTaskRegistry.unregister(taskId);
}

/** 判断指定任务是否已注册 */
export function hasAiTask(taskId: AiTaskId): boolean {
    return globalAiTaskRegistry.has(taskId);
}

/** 获取指定任务的元信息定义 */
export function getAiTaskDefinition(taskId: AiTaskId): AiTaskDefinition | undefined {
    return globalAiTaskRegistry.get(taskId);
}

/** 列出当前所有已注册的 AI 任务 */
export function listAiTasks(): AiTaskDefinition[] {
    return globalAiTaskRegistry.list();
}

/** 获取指定任务内置默认提示词预设的深拷贝 */
export function getBuiltinPresetForTask(taskId: AiTaskId): AiPromptPreset {
    return globalAiTaskRegistry.getBuiltinPreset(taskId);
}

/** 构造预览用的运行时上下文示例 */
export function buildSampleRuntimeContext(taskId: AiTaskId): PromptRuntimeContext {
    return globalAiTaskRegistry.buildSampleContext(taskId);
}

/** 汇总指定任务当前可用的全部提示词预设 */
export function listPresetsForTask(
    taskId: AiTaskId,
    aiSettings: AiAssistantSettings
): AiPromptPreset[] {
    return globalAiTaskRegistry.listPresetsForTask(taskId, aiSettings);
}

/** 解析指定任务当前激活的提示词预设 */
export function resolveActivePresetForTask(
    taskId: AiTaskId,
    aiSettings: AiAssistantSettings
): AiPromptPreset {
    return globalAiTaskRegistry.resolveActivePresetForTask(taskId, aiSettings);
}
