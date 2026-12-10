/**
 * AI 助手开放任务注册表 (`ai-task-registry.ts`)。
 *
 * @remarks
 * 本模块保持完全领域无关，不内置、不感知任何外部业务任务语义或数据结构；
 * 外部消费模块通过 `registerAiTask` / `AiTaskRegistry` 声明任务元信息、初始模板、支持的占位标记与示例上下文。
 */

import type {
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
    /** 首次注册或重置 AI 助手时自动补入统一预设池的初始模板 */
    readonly defaultPreset: AiPromptPreset;
    readonly supportedMarkers: readonly AiTaskMarkerSpec[];
    readonly buildSampleContext?: () => PromptRuntimeContext;
    readonly getSchemaSpec?: () => string;
}

const CORE_MARKER_SPECS: readonly AiTaskMarkerSpec[] = [
    { type: 'schema_spec', label: '数据结构规范 (@schema_spec)' },
    { type: 'task_instruction', label: '任务指令与备注 (@task_instruction)' },
    { type: 'reference_image', label: '参考图片 (多模态 @reference_image)' },
];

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

    public register(
        definition: AiTaskDefinition,
        options?: { readonly silent?: boolean }
    ): void {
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
        if (!options?.silent) {
            this.notifyChanged();
        }
    }

    /** 主动通知订阅者已注册任务集合发生变化 */
    public emitChanged(): void {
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

    /** 汇总核心内置占位符与所有已注册任务声明的动态占位标记（按 `type` 去重） */
    public listAllSupportedMarkers(): AiTaskMarkerSpec[] {
        const byType = new Map<string, AiTaskMarkerSpec>();
        for (const spec of CORE_MARKER_SPECS) {
            byType.set(spec.type, { ...spec });
        }
        for (const def of this.list()) {
            for (const spec of def.supportedMarkers) {
                if (spec?.type) {
                    byType.set(spec.type, { ...spec });
                }
            }
        }
        return Array.from(byType.values());
    }

    /** 构造预览用的运行时上下文示例（传入 `''` 返回空基础上下文；未传 `taskId` 时按已注册首个任务构造） */
    public buildSampleContext(taskId?: AiTaskId): PromptRuntimeContext {
        if (taskId === '') {
            return {};
        }
        const targetId = taskId ?? this.insertionOrder[0];
        const def = targetId ? this.definitions.get(targetId) : undefined;
        if (!def) {
            return {};
        }
        const schemaSpec = def.getSchemaSpec?.();
        const sample = def.buildSampleContext ? def.buildSampleContext() : {};
        return schemaSpec !== undefined && sample.schemaSpec === undefined
            ? { ...sample, schemaSpec }
            : sample;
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

/** 汇总核心及全部已注册任务声明的动态占位符 */
export function listAllAiMarkers(): AiTaskMarkerSpec[] {
    return globalAiTaskRegistry.listAllSupportedMarkers();
}

/** 构造预览用的运行时上下文示例 */
export function buildSampleRuntimeContext(taskId?: AiTaskId): PromptRuntimeContext {
    return globalAiTaskRegistry.buildSampleContext(taskId);
}
