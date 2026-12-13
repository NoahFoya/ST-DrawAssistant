/**
 * AI 助手开放任务注册表 (`ai-task-registry.ts`)。
 *
 * @remarks
 * 本模块保持完全领域无关，不内置、不感知任何外部业务任务语义或数据结构；
 * 外部消费模块通过 `aiAssistantApi.registerTask` / `AiTaskRegistry` 声明任务元信息、初始模板、支持的占位标记与示例上下文。
 */

import type {
    AiMessageRole,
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
    /** 添加占位时的建议默认消息角色（未指定时默认 'user'） */
    readonly defaultRole?: AiMessageRole;
    /** 添加占位时的建议默认外层包装模板或附图说明 */
    readonly defaultWrapper?: string;
    /** 绑定任务时若预设缺失或禁用此占位，是否在工作台给出推荐补齐提醒 */
    readonly recommended?: boolean;
}

/** 聚合任务来源与元数据的占位符完整描述（供工作台展示唯一性、用途及适用范围） */
export interface AiTaskMarkerDescriptor extends AiTaskMarkerSpec {
    readonly sourceTasks: readonly {
        readonly taskId: AiTaskId;
        readonly shortLabel: string;
        readonly recommended?: boolean;
    }[];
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
    {
        type: 'schema_spec',
        label: '数据结构规范',
        description: '运行期自动注入目标任务要求的 JSON 字段结构与输出约束。',
        defaultRole: 'system',
        recommended: true,
    },
    {
        type: 'task_instruction',
        label: '任务指令与补充说明',
        description: '运行期注入当前任务触发策略、识别范围与用户附加要求。',
        defaultRole: 'user',
        recommended: true,
    },
    {
        type: 'reference_image',
        label: '参考图片（多模态）',
        description: '运行期附带当前参考图片；非图像任务执行时自动整条省略。',
        defaultRole: 'user',
        recommended: true,
    },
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

    /** 汇总核心内置占位符与所有已注册任务声明的动态占位标记（含所属任务来源与默认配置） */
    public listAllMarkerDescriptors(): AiTaskMarkerDescriptor[] {
        interface MutableAcc {
            spec: AiTaskMarkerSpec;
            fromCore: boolean;
            sourceTasks: Array<{ taskId: AiTaskId; shortLabel: string; recommended?: boolean }>;
        }
        const byType = new Map<string, MutableAcc>();

        for (const core of CORE_MARKER_SPECS) {
            byType.set(core.type, {
                spec: { ...core },
                fromCore: true,
                sourceTasks: [],
            });
        }

        for (const def of this.list()) {
            for (const incoming of def.supportedMarkers) {
                const key = (incoming?.type || '').trim();
                if (!key) continue;
                const existing = byType.get(key);
                if (!existing) {
                    byType.set(key, {
                        spec: { ...incoming, type: key },
                        fromCore: false,
                        sourceTasks: [
                            {
                                taskId: def.taskId,
                                shortLabel: def.shortLabel || def.label,
                                recommended: incoming.recommended,
                            },
                        ],
                    });
                    continue;
                }

                // 若当前仅由核心基础默认提供且任务显式补全元数据，则在单一声明下优先采用任务元信息；
                // 多任务共享核心占位时保留中性核心标题并合并补充字段。
                const isFirstTaskOverCore = existing.fromCore && existing.sourceTasks.length === 0;
                const isMultiTaskShared = existing.sourceTasks.length >= 1 && existing.fromCore;
                existing.spec = {
                    ...existing.spec,
                    ...(!isMultiTaskShared && isFirstTaskOverCore
                        ? { label: incoming.label }
                        : {}),
                    ...(incoming.description && !existing.spec.description
                        ? { description: incoming.description }
                        : {}),
                    ...(incoming.defaultRole && !existing.spec.defaultRole
                        ? { defaultRole: incoming.defaultRole }
                        : {}),
                    ...(incoming.defaultWrapper !== undefined &&
                    existing.spec.defaultWrapper === undefined
                        ? { defaultWrapper: incoming.defaultWrapper }
                        : {}),
                    ...(incoming.recommended !== undefined && existing.spec.recommended === undefined
                        ? { recommended: incoming.recommended }
                        : {}),
                };
                if (!existing.sourceTasks.some((t) => t.taskId === def.taskId)) {
                    existing.sourceTasks.push({
                        taskId: def.taskId,
                        shortLabel: def.shortLabel || def.label,
                        recommended: incoming.recommended,
                    });
                }
            }
        }

        return Array.from(byType.values()).map((acc) => ({
            ...acc.spec,
            sourceTasks: acc.sourceTasks,
        }));
    }

    /** 汇总核心内置占位符与所有已注册任务声明的动态占位标记（按 `type` 去重） */
    public listAllSupportedMarkers(): AiTaskMarkerSpec[] {
        return this.listAllMarkerDescriptors();
    }

    /** 构建 `marker -> 可读名称` 映射表供编译器预览显示 */
    public buildMarkerLabelMap(): Record<string, string> {
        const labels: Record<string, string> = {};
        for (const item of this.listAllMarkerDescriptors()) {
            const clean = item.label.replace(/\s*\(@[^)]+\)\s*$/, '').trim() || item.type;
            labels[item.type] = `${clean} (@${item.type})`;
        }
        return labels;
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
