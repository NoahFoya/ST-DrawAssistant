/**
 * AI 助手设置页签无 DOM 响应式状态模型 (`AiAssistantState`)。
 *
 * @remarks
 * 严格遵循 `src/ui/state/**` 架构边界，且仅通过 `aiAssistantWorkbenchApi` 托管 AI 助手三大面板：
 * 1. 模型设置 (`models`)：管理纯文本推理模型 / 多模态推理模型的直连地址、鉴权、模型与超时；
 * 2. 提示词预设 (`prompts`)：管理独立统一的自由提示词预设池（自带请求参数 + 模块化条目），不感知也不变更任务绑定；
 * 3. 启用设置 (`bindings`)：管理已注册外部任务的启用开关、预设绑定，并预览当前启用任务所绑预设的实时编译结果。
 */

import { computed, signal, type Signal } from '@preact/signals';
import {
    duplicatePromptTextEntry,
    generatePromptEntryId,
    insertUniquePromptMarker,
    movePromptEntry,
    sanitizePromptRequestParams,
    toggleEntryEnabled,
    type AiAssistantSettings,
    type AiMessageRole,
    type AiPromptEntry,
    type AiPromptMarkerEntry,
    type AiPromptMarkerType,
    type AiPromptPreset,
    type AiPromptRequestParams,
    type AiPromptTextEntry,
    type AiTaskId,
    type CompilePromptResult,
    type LlmCapability,
    type LlmChannelConfig,
    type LlmConnectionTestResult,
} from '../../domain';
import {
    aiAssistantWorkbenchApi,
    type AiAssistantSubTabTarget,
    type AiTaskDefinition,
    type AiTaskMarkerDescriptor,
    type AiTaskMarkerSpec,
    type AiTaskReadiness,
} from '../../pipeline/llm';
import { logger } from '../../util/logger';
import { logConnectionFailure } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import type { Disposable } from '../types';

export type AiAssistantSubTab = AiAssistantSubTabTarget;

export interface ChannelTestFeedback {
    readonly status: 'idle' | 'testing' | 'ok' | 'error';
    readonly warning?: boolean;
    readonly latencyMs?: number;
    readonly message?: string;
    readonly transport?: 'direct';
    readonly targetUrl?: string;
    readonly serviceLabel?: string;
}

export interface PresetMarkerGapItem {
    readonly descriptor: AiTaskMarkerDescriptor;
    readonly status: 'missing' | 'disabled';
    readonly taskLabels: readonly string[];
}

const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';
const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';

function getCapabilityModelLabel(capability: LlmCapability): string {
    return capability === 'vision' ? '多模态推理模型' : '纯文本推理模型';
}

export class AiAssistantState implements Disposable {
    public readonly subTab = signal<AiAssistantSubTab>('models');
    public readonly aiSettingsSignal = signal<AiAssistantSettings>(
        aiAssistantWorkbenchApi.getSettingsSnapshot()
    );
    public readonly testFeedback = signal<Record<LlmCapability, ChannelTestFeedback>>({
        text: { status: 'idle' },
        vision: { status: 'idle' },
    });
    public readonly fetchingModels = signal<Record<LlmCapability, boolean>>({
        text: false,
        vision: false,
    });

    // ─── 自由提示词预设工作台与启用预览状态 ──────────────────────
    public readonly registeredTasks = signal<readonly AiTaskDefinition[]>(
        aiAssistantWorkbenchApi.listTasks()
    );
    public readonly selectedPresetId = signal<string>('');
    public readonly previewTaskId = signal<AiTaskId>(
        this.pickDefaultPreviewTaskId(aiAssistantWorkbenchApi.listTasks())
    );
    public readonly draftPreset: Signal<AiPromptPreset | null> = signal<AiPromptPreset | null>(null);
    public readonly presetDirty = signal<boolean>(false);
    public readonly expandedEntryIds = signal<ReadonlySet<string>>(new Set());

    /** 汇总全部可用动态占位符及其所属任务来源与默认配置 */
    public readonly availableMarkerDescriptors = computed<readonly AiTaskMarkerDescriptor[]>(() => {
        void this.registeredTasks.value;
        return aiAssistantWorkbenchApi.listAllMarkerDescriptors();
    });

    /** 兼容读取：全部可用占位符基础规范列表 */
    public readonly availableMarkers = computed<readonly AiTaskMarkerSpec[]>(() => {
        return this.availableMarkerDescriptors.value;
    });

    /** 当前正在编辑的草稿预设中已包含的占位符集合（严格去重） */
    public readonly draftMarkerSet = computed<ReadonlySet<string>>(() => {
        const draft = this.draftPreset.value;
        const set = new Set<string>();
        if (!draft) return set;
        for (const entry of draft.entries) {
            if (entry.kind === 'marker') {
                set.add(entry.marker);
            }
        }
        return set;
    });

    /** 当前正在编辑的预设已绑定（无论功能是否暂关）的全部任务列表 */
    public readonly boundTasksForDraft = computed<readonly AiTaskDefinition[]>(() => {
        const settings = this.aiSettingsSignal.value;
        const presetId = this.draftPreset.value?.id;
        const tasks = this.registeredTasks.value;
        if (!presetId) return [];
        return tasks.filter((def) => settings.activePromptPresetIds?.[def.taskId] === presetId);
    });

    /**
     * 检查当前草稿相对于其已绑定任务的推荐占位符缺口（缺失或已禁用），
     * 供工作台展示温和兼容性提醒与一键补齐操作（不强制锁死）。
     */
    public readonly recommendedMarkerGaps = computed<readonly PresetMarkerGapItem[]>(() => {
        const draft = this.draftPreset.value;
        const boundTasks = this.boundTasksForDraft.value;
        if (!draft || boundTasks.length === 0) return [];

        const descriptors = this.availableMarkerDescriptors.value;
        const descriptorMap = new Map<string, AiTaskMarkerDescriptor>();
        for (const item of descriptors) {
            descriptorMap.set(item.type, item);
        }

        const entryByMarker = new Map<string, AiPromptMarkerEntry>();
        for (const entry of draft.entries) {
            if (entry.kind === 'marker' && !entryByMarker.has(entry.marker)) {
                entryByMarker.set(entry.marker, entry);
            }
        }

        const gapMap = new Map<
            string,
            { descriptor: AiTaskMarkerDescriptor; status: 'missing' | 'disabled'; taskLabels: string[] }
        >();
        for (const task of boundTasks) {
            const taskName = task.shortLabel || task.label;
            for (const spec of task.supportedMarkers) {
                if (!spec.recommended) continue;
                const existing = entryByMarker.get(spec.type);
                const status: 'missing' | 'disabled' | null = !existing
                    ? 'missing'
                    : !existing.enabled
                      ? 'disabled'
                      : null;
                if (!status) continue;
                const desc =
                    descriptorMap.get(spec.type) ?? {
                        ...spec,
                        sourceTasks: [{ taskId: task.taskId, shortLabel: taskName, recommended: true }],
                    };
                const acc = gapMap.get(spec.type);
                if (acc) {
                    if (!acc.taskLabels.includes(taskName)) {
                        acc.taskLabels.push(taskName);
                    }
                } else {
                    gapMap.set(spec.type, { descriptor: desc, status, taskLabels: [taskName] });
                }
            }
        }
        return Array.from(gapMap.values());
    });

    /** 当前已启用任务在所选预览场景下的实时编译结果（仅预览该任务已绑定且任务已启用时的实际发送消息） */
    public readonly previewCompiled = computed<CompilePromptResult | null>(() => {
        void this.aiSettingsSignal.value;
        const tasks = this.registeredTasks.value;
        const sampleTaskId = this.previewTaskId.value;
        if (!sampleTaskId || !tasks.some((def) => def.taskId === sampleTaskId)) {
            return null;
        }
        if (!aiAssistantWorkbenchApi.isTaskEnabled(sampleTaskId)) {
            return null;
        }
        const boundPreset = aiAssistantWorkbenchApi.getBoundPresetForTask(sampleTaskId);
        if (!boundPreset) {
            return null;
        }
        return aiAssistantWorkbenchApi.previewCompiledPreset(boundPreset, sampleTaskId);
    });

    private disposed = false;
    private hasUserSelectedPreviewTask = false;
    private unlistenSettings: (() => void) | null = null;
    private unlistenTasks: (() => void) | null = null;
    private readonly uiAbortControllers = new Map<string, AbortController>();

    public constructor() {
        this.syncSelectionFromPool();
        this.unlistenSettings = aiAssistantWorkbenchApi.subscribeSettingsChanged(() => {
            if (this.disposed) return;
            this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
            this.syncSelectionFromPool(this.selectedPresetId.peek());
        });
        this.unlistenTasks = aiAssistantWorkbenchApi.subscribeTasksChanged(() => {
            if (this.disposed) return;
            this.syncRegisteredTasks();
        });
    }

    private pickDefaultPreviewTaskId(tasks: readonly AiTaskDefinition[]): AiTaskId {
        if (tasks.length === 0) return '';
        const firstEnabledAndBound = tasks.find(
            (def) =>
                aiAssistantWorkbenchApi.isTaskEnabled(def.taskId) &&
                Boolean(aiAssistantWorkbenchApi.getBoundPresetForTask(def.taskId))
        );
        if (firstEnabledAndBound) {
            return firstEnabledAndBound.taskId;
        }
        const firstEnabled = tasks.find((def) => aiAssistantWorkbenchApi.isTaskEnabled(def.taskId));
        return firstEnabled?.taskId ?? tasks[0].taskId;
    }

    private syncSelectionFromPool(preferredId?: string): void {
        const presets = aiAssistantWorkbenchApi.listPresets();
        if (presets.length === 0) {
            this.selectedPresetId.value = '';
            this.draftPreset.value = null;
            this.presetDirty.value = false;
            this.expandedEntryIds.value = new Set();
            return;
        }

        const currentId = this.selectedPresetId.peek();
        const candidateId =
            preferredId && presets.some((p) => p.id === preferredId)
                ? preferredId
                : currentId && presets.some((p) => p.id === currentId)
                  ? currentId
                  : presets[0].id;

        if (candidateId === currentId && this.presetDirty.peek() && this.draftPreset.peek()) {
            return;
        }

        const targetChanged = candidateId !== currentId;
        this.selectedPresetId.value = candidateId;
        this.draftPreset.value = aiAssistantWorkbenchApi.getPreset(candidateId) ?? null;
        this.presetDirty.value = false;
        if (targetChanged) {
            this.expandedEntryIds.value = new Set();
        }
    }

    private syncRegisteredTasks(): void {
        const list = aiAssistantWorkbenchApi.listTasks();
        this.registeredTasks.value = list;
        const curPreview = this.previewTaskId.peek();
        if (curPreview && !list.some((def) => def.taskId === curPreview)) {
            this.hasUserSelectedPreviewTask = false;
            this.previewTaskId.value = this.pickDefaultPreviewTaskId(list);
        } else if (!curPreview && !this.hasUserSelectedPreviewTask && list.length > 0) {
            this.previewTaskId.value = this.pickDefaultPreviewTaskId(list);
        } else if (
            curPreview &&
            !this.hasUserSelectedPreviewTask &&
            !aiAssistantWorkbenchApi.isTaskEnabled(curPreview)
        ) {
            this.previewTaskId.value = this.pickDefaultPreviewTaskId(list);
        }
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.syncSelectionFromPool(this.selectedPresetId.peek());
    }

    private beginUiRequest(scopeKey: string): {
        controller: AbortController;
        release: () => void;
    } {
        const prev = this.uiAbortControllers.get(scopeKey);
        if (prev) {
            prev.abort(new DOMException('已启动新操作，旧请求已取消', 'AbortError'));
        }
        const controller = new AbortController();
        this.uiAbortControllers.set(scopeKey, controller);
        const release = () => {
            if (this.uiAbortControllers.get(scopeKey) === controller) {
                this.uiAbortControllers.delete(scopeKey);
            }
        };
        return { controller, release };
    }

    private abortUiRequests(): void {
        for (const [scopeKey, controller] of this.uiAbortControllers.entries()) {
            this.uiAbortControllers.delete(scopeKey);
            controller.abort(new DOMException('设置面板已关闭或切换，取消面板内连接检测与拉取请求', 'AbortError'));
        }
    }

    public activate(): void {
        if (this.disposed) return;
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.syncRegisteredTasks();
    }

    public deactivate(): void {
        this.abortUiRequests();
    }

    public hasUnsavedChanges(): boolean {
        return this.presetDirty.peek();
    }

    public saveUnsavedChanges(): boolean {
        if (this.presetDirty.peek()) {
            this.saveDraftPreset();
        }
        return true;
    }

    public discardUnsavedChanges(): void {
        if (this.disposed) return;
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.syncSelectionFromPool(this.selectedPresetId.peek());
    }

    public navigateToSubTab(sub: string): void {
        if (sub === 'models' || sub === 'prompts' || sub === 'bindings') {
            this.subTab.value = sub;
        }
    }

    public goToModelsTab(): void {
        this.subTab.value = 'models';
    }

    public goToPromptsTab(): void {
        this.subTab.value = 'prompts';
    }

    public goToBindingsTab(): void {
        this.subTab.value = 'bindings';
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.unlistenTasks) {
            this.unlistenTasks();
            this.unlistenTasks = null;
        }
        this.abortUiRequests();
    }

    // ─── 双能力模型设置管理 ───────────────────────────────────

    /** 更新指定能力模型连接字段（切换协议且当前地址仍为默认示例地址时自动切换对应默认地址） */
    public updateChannel(
        capability: LlmCapability,
        patch: Partial<LlmChannelConfig>
    ): void {
        const prev = this.aiSettingsSignal.peek().channels[capability];
        const nextPatch: Record<string, unknown> = { ...patch };

        if (patch.protocol && patch.protocol !== prev.protocol) {
            const trimmedUrl = (prev.baseUrl || '').trim();
            if (
                !trimmedUrl ||
                trimmedUrl === DEFAULT_OPENAI_URL ||
                trimmedUrl === DEFAULT_GEMINI_URL
            ) {
                nextPatch.baseUrl =
                    patch.protocol === 'gemini_native' ? DEFAULT_GEMINI_URL : DEFAULT_OPENAI_URL;
            }
        }

        if (
            patch.protocol !== undefined ||
            patch.baseUrl !== undefined ||
            patch.apiKey !== undefined
        ) {
            this.setFeedback(capability, { status: 'idle' });
        }

        aiAssistantWorkbenchApi.updateChannelConfig(capability, nextPatch as Partial<LlmChannelConfig>);
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
    }

    private setFeedback(capability: LlmCapability, next: ChannelTestFeedback): void {
        this.testFeedback.value = {
            ...this.testFeedback.peek(),
            [capability]: next,
        };
    }

    /** 执行指定能力模型的服务连通性测试（浏览器直连） */
    public async testChannelConnection(capability: LlmCapability): Promise<void> {
        const modelLabel = getCapabilityModelLabel(capability);
        const serviceLabel = `AI 助手 · ${modelLabel}`;
        const channel = this.aiSettingsSignal.peek().channels[capability];
        const targetUrl = (channel.baseUrl || '').trim();
        const { controller, release } = this.beginUiRequest(`test:${capability}`);
        this.setFeedback(capability, { status: 'testing' });

        try {
            const res: LlmConnectionTestResult = await aiAssistantWorkbenchApi.testChannelConnection(
                capability,
                { signal: controller.signal }
            );
            if (this.disposed || controller.signal.aborted) {
                if (!this.disposed) {
                    this.setFeedback(capability, { status: 'idle' });
                }
                return;
            }

            if (res.ok) {
                this.setFeedback(capability, {
                    status: 'ok',
                    warning: res.warning,
                    latencyMs: res.latencyMs,
                    message: res.message,
                    transport: 'direct',
                    targetUrl,
                    serviceLabel,
                });
                if (res.warning) {
                    Toast.warning(
                        res.message || `${modelLabel}基本可达 (${res.latencyMs}ms)`
                    );
                } else {
                    Toast.success(`${modelLabel}连接成功 (${res.latencyMs}ms)`);
                }
            } else {
                const errMsg = res.message || '连接失败';
                logConnectionFailure({
                    scope: 'AiAssistant',
                    serviceLabel,
                    transport: 'direct',
                    url: targetUrl,
                    message: errMsg,
                });
                this.setFeedback(capability, {
                    status: 'error',
                    latencyMs: res.latencyMs,
                    message: errMsg,
                    transport: 'direct',
                    targetUrl,
                    serviceLabel,
                });
                Toast.error(`${modelLabel}连接失败: ${errMsg}`);
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
                this.setFeedback(capability, { status: 'idle' });
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '连接测试失败');
            logConnectionFailure({
                scope: 'AiAssistant',
                serviceLabel,
                transport: 'direct',
                url: targetUrl,
                message: msg,
                rawError: err,
            });
            this.setFeedback(capability, {
                status: 'error',
                message: msg,
                transport: 'direct',
                targetUrl,
                serviceLabel,
            });
            Toast.error(`${modelLabel}连接失败: ${msg}`);
        } finally {
            release();
        }
    }

    /** 从服务端拉取指定能力模型的可用模型列表并缓存 */
    public async fetchChannelModels(capability: LlmCapability): Promise<void> {
        const modelLabel = getCapabilityModelLabel(capability);
        const beforeCfg = this.aiSettingsSignal.peek().channels[capability];
        const requestEndpointKey = `${beforeCfg.protocol}::${(beforeCfg.baseUrl || '').trim()}::${(beforeCfg.apiKey || '').trim()}`;
        const { controller, release } = this.beginUiRequest(`models:${capability}`);
        this.fetchingModels.value = {
            ...this.fetchingModels.peek(),
            [capability]: true,
        };

        try {
            const models = await aiAssistantWorkbenchApi.fetchChannelModels(capability, {
                forceRefresh: true,
                persistCache: true,
                signal: controller.signal,
            });
            if (this.disposed || controller.signal.aborted) return;

            const currentCfg = aiAssistantWorkbenchApi.getChannelConfig(capability);
            const latestEndpointKey = `${currentCfg.protocol}::${(currentCfg.baseUrl || '').trim()}::${(currentCfg.apiKey || '').trim()}`;
            if (
                models.length > 0 &&
                latestEndpointKey === requestEndpointKey &&
                !(currentCfg.model || '').trim()
            ) {
                aiAssistantWorkbenchApi.updateChannelConfig(capability, { model: models[0] });
            }
            this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();

            if (models.length > 0) {
                Toast.success(`已拉取 ${models.length} 个${modelLabel}候选模型`);
            } else {
                Toast.info('服务端未提供模型列表或列表为空，请在下方手动填写模型标识');
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '模型拉取失败');
            logger.warn(`[AiAssistantState] ${capability} 拉取模型异常:`, msg);
            Toast.error(`拉取${modelLabel}列表失败: ${msg}`);
        } finally {
            release();
            if (!this.disposed) {
                this.fetchingModels.value = {
                    ...this.fetchingModels.peek(),
                    [capability]: false,
                };
            }
        }
    }

    // ─── 统一自由提示词预设工作台交互 ─────────────────────────

    public getPresets(): AiPromptPreset[] {
        return aiAssistantWorkbenchApi.listPresets();
    }

    public selectPresetForEdit(presetId: string): void {
        if (!presetId) return;
        const target = aiAssistantWorkbenchApi.getPreset(presetId);
        if (!target) return;
        this.selectedPresetId.value = target.id;
        this.draftPreset.value = target;
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
    }

    public saveDraftPreset(): void {
        const draft = this.draftPreset.peek();
        if (!draft) return;
        const saved = aiAssistantWorkbenchApi.savePreset(draft);
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.selectedPresetId.value = saved.id;
        this.draftPreset.value = saved;
        this.presetDirty.value = false;
        Toast.success(`已保存提示词预设「${saved.name}」`);
    }

    public resetDraftToSaved(): void {
        const curId = this.selectedPresetId.peek();
        if (!curId) return;
        this.draftPreset.value = aiAssistantWorkbenchApi.getPreset(curId) ?? null;
        this.presetDirty.value = false;
        Toast.info('已撤回未保存的编辑内容');
    }

    public createNewPreset(name: string, copyCurrent = false): AiPromptPreset {
        const currentDraft = this.draftPreset.peek() ?? undefined;
        const created = aiAssistantWorkbenchApi.createPreset(
            name,
            copyCurrent ? currentDraft : undefined
        );
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.selectedPresetId.value = created.id;
        this.draftPreset.value = created;
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set(
            copyCurrent ? [] : created.entries.map((entry) => entry.id)
        );
        Toast.success(`已创建提示词预设「${created.name}」`);
        return created;
    }

    public renameActivePreset(nextName: string): void {
        const currentDraft = this.draftPreset.peek();
        if (!currentDraft) return;
        const renamed = aiAssistantWorkbenchApi.savePreset({
            ...currentDraft,
            name: nextName.trim(),
        });
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.selectedPresetId.value = renamed.id;
        this.draftPreset.value = renamed;
        this.presetDirty.value = false;
        Toast.success(`已重命名为「${renamed.name}」`);
    }

    public deleteActivePreset(): boolean {
        const currentDraft = this.draftPreset.peek();
        if (!currentDraft) return false;
        const deleted = aiAssistantWorkbenchApi.deletePreset(currentDraft.id);
        if (!deleted) {
            return false;
        }
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        this.presetDirty.value = false;
        const remaining = aiAssistantWorkbenchApi.listPresets();
        this.syncSelectionFromPool(remaining[0]?.id);
        Toast.success(
            remaining.length > 0
                ? `已删除预设「${currentDraft.name}」`
                : `已删除预设「${currentDraft.name}」，当前预设池为空`
        );
        return true;
    }

    public importAiPresetTexts(rawTexts: readonly string[]): void {
        let totalImported = 0;
        let firstImportedId: string | undefined;

        for (const text of rawTexts) {
            const list = aiAssistantWorkbenchApi.importPromptPresetsJson(text);
            totalImported += list.length;
            if (!firstImportedId && list[0]) {
                firstImportedId = list[0].id;
            }
        }

        const preserveDirtyDraft = this.presetDirty.peek() && Boolean(this.draftPreset.peek());
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        if (!preserveDirtyDraft) {
            this.presetDirty.value = false;
            this.syncSelectionFromPool(firstImportedId);
            Toast.success(`已导入 ${totalImported} 套提示词预设`);
        } else {
            Toast.success(`已导入 ${totalImported} 套提示词预设（已保留当前未保存草稿）`);
        }
    }

    public buildExportActivePayload(): { filename: string; content: string } | null {
        const current = this.draftPreset.peek();
        if (!current) return null;
        const safeName = current.name.replace(/[^\w\u4e00-\u9fff-]+/g, '_');
        return {
            filename: `ai-preset-${safeName || current.id}.json`,
            content: aiAssistantWorkbenchApi.exportPromptPresets([current]),
        };
    }

    public buildExportAllPayload(): { filename: string; content: string } | null {
        const list = aiAssistantWorkbenchApi.listPresets();
        if (list.length === 0) return null;
        return {
            filename: 'ai-presets-all.json',
            content: aiAssistantWorkbenchApi.exportPromptPresets(list),
        };
    }

    public setPreviewTaskId(taskId: AiTaskId): void {
        this.hasUserSelectedPreviewTask = true;
        this.previewTaskId.value = taskId;
    }

    // ─── 任务绑定与启用设置管理 ───────────────────────────────

    public isTaskEnabled(taskId: AiTaskId): boolean {
        return aiAssistantWorkbenchApi.isTaskEnabled(taskId);
    }

    public setTaskEnabled(taskId: AiTaskId, enabled: boolean): void {
        aiAssistantWorkbenchApi.setTaskEnabled(taskId, enabled);
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
        const currentPreview = this.previewTaskId.peek();
        if (!enabled && currentPreview === taskId) {
            const fallback = this.registeredTasks
                .peek()
                .find((def) => def.taskId !== taskId && aiAssistantWorkbenchApi.isTaskEnabled(def.taskId));
            if (fallback) {
                this.previewTaskId.value = fallback.taskId;
            }
        } else if (enabled && (!currentPreview || !aiAssistantWorkbenchApi.isTaskEnabled(currentPreview))) {
            this.previewTaskId.value = taskId;
        }
    }

    public isTaskReady(taskId: AiTaskId): boolean {
        return aiAssistantWorkbenchApi.isTaskReady(taskId);
    }

    public getTaskReadiness(taskId: AiTaskId): AiTaskReadiness {
        return aiAssistantWorkbenchApi.getTaskReadiness(taskId);
    }

    public getTaskBoundPresetId(taskId: AiTaskId): string {
        return aiAssistantWorkbenchApi.getTaskPresetId(taskId);
    }

    public setTaskPresetBinding(taskId: AiTaskId, presetId: string): void {
        aiAssistantWorkbenchApi.setTaskPresetId(taskId, presetId);
        this.aiSettingsSignal.value = aiAssistantWorkbenchApi.getSettingsSnapshot();
    }

    // ─── 请求参数与条目草稿编辑 ───────────────────────────────

    private updateDraft(mutator: (prev: AiPromptPreset) => AiPromptPreset): void {
        const prev = this.draftPreset.peek();
        if (!prev) return;
        this.draftPreset.value = mutator(prev);
        this.presetDirty.value = true;
    }

    public updateDraftParams(patch: Partial<AiPromptRequestParams>): void {
        this.updateDraft((prev) => ({
            ...prev,
            params: sanitizePromptRequestParams({
                ...prev.params,
                ...patch,
            }),
        }));
    }

    public toggleEntry(entryId: string, nextEnabled?: boolean): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: toggleEntryEnabled(prev.entries, entryId, nextEnabled),
        }));
    }

    public moveEntry(fromIndex: number, toIndex: number): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: movePromptEntry(prev.entries, fromIndex, toIndex),
        }));
    }

    /** 使用指定任务示例对当前编辑器中的未保存草稿进行试编译预览（不改动任何绑定或存储） */
    public previewDraftForTask(taskId: AiTaskId): CompilePromptResult | null {
        const draft = this.draftPreset.peek();
        if (!draft) return null;
        return aiAssistantWorkbenchApi.previewCompiledPreset(draft, taskId);
    }

    public addEntry(): void {
        const newEntry: AiPromptTextEntry = {
            id: generatePromptEntryId('entry'),
            kind: 'prompt',
            name: '新提示词条目',
            role: 'system',
            enabled: true,
            content: '',
        };
        this.updateDraft((prev) => ({
            ...prev,
            entries: [...prev.entries, newEntry],
        }));
        const nextSet = new Set(this.expandedEntryIds.peek());
        nextSet.add(newEntry.id);
        this.expandedEntryIds.value = nextSet;
    }

    /**
     * 按唯一性约束向当前预设添加一个动态上下文占位槽。
     * 若预设内已存在该 `marker`，拒绝重复插入并展开已有条目方便定位。
     */
    public addMarkerEntry(marker: AiPromptMarkerType): boolean {
        const prev = this.draftPreset.peek();
        if (!prev) return false;

        const descriptor = this.availableMarkerDescriptors
            .peek()
            .find((item) => item.type === marker);
        const result = insertUniquePromptMarker(prev.entries, {
            marker,
            role: descriptor?.defaultRole ?? 'user',
            wrapper: descriptor?.defaultWrapper,
            enabled: true,
        });

        if (result.duplicate) {
            const existing = prev.entries.find(
                (entry) => entry.kind === 'marker' && entry.marker === marker
            );
            if (existing) {
                const nextSet = new Set(this.expandedEntryIds.peek());
                nextSet.add(existing.id);
                this.expandedEntryIds.value = nextSet;
            }
            Toast.info('当前预设已包含该占位槽（每套预设限用 1 个）');
            return false;
        }
        if (!result.inserted) {
            return false;
        }

        const insertedId = result.inserted.id;
        this.updateDraft((draft) => ({
            ...draft,
            entries: result.entries,
        }));
        const nextSet = new Set(this.expandedEntryIds.peek());
        nextSet.add(insertedId);
        this.expandedEntryIds.value = nextSet;
        return true;
    }

    /** 一键补齐并启用当前所绑功能声明的推荐占位槽（保持每项唯一） */
    public fixMissingRecommendedMarkers(): number {
        const gaps = this.recommendedMarkerGaps.peek();
        const prev = this.draftPreset.peek();
        if (!prev || gaps.length === 0) return 0;

        let nextEntries: AiPromptEntry[] = prev.entries.map((entry) => ({ ...entry }));
        const addedIds: string[] = [];
        let changedCount = 0;

        for (const gap of gaps) {
            if (gap.status === 'disabled') {
                nextEntries = nextEntries.map((entry) => {
                    if (
                        entry.kind === 'marker' &&
                        entry.marker === gap.descriptor.type &&
                        !entry.enabled
                    ) {
                        changedCount += 1;
                        return { ...entry, enabled: true };
                    }
                    return entry;
                });
            } else {
                const insertedRes = insertUniquePromptMarker(nextEntries, {
                    marker: gap.descriptor.type,
                    role: gap.descriptor.defaultRole ?? 'user',
                    wrapper: gap.descriptor.defaultWrapper,
                    enabled: true,
                });
                nextEntries = insertedRes.entries;
                if (insertedRes.inserted) {
                    changedCount += 1;
                    addedIds.push(insertedRes.inserted.id);
                }
            }
        }

        if (changedCount === 0) return 0;
        this.updateDraft((draft) => ({
            ...draft,
            entries: nextEntries,
        }));
        if (addedIds.length > 0) {
            const nextSet = new Set(this.expandedEntryIds.peek());
            for (const id of addedIds) nextSet.add(id);
            this.expandedEntryIds.value = nextSet;
        }
        Toast.success(`已补齐并启用 ${changedCount} 项推荐占位槽`);
        return changedCount;
    }

    public duplicateEntry(entryId: string): boolean {
        const prev = this.draftPreset.peek();
        if (!prev) return false;
        const res = duplicatePromptTextEntry(prev.entries, entryId);
        if (!res.copied) {
            return false;
        }
        const copiedId = res.copied.id;
        this.updateDraft((draft) => ({
            ...draft,
            entries: res.entries,
        }));

        const nextSet = new Set(this.expandedEntryIds.peek());
        nextSet.add(copiedId);
        this.expandedEntryIds.value = nextSet;
        return true;
    }

    public removeEntry(entryId: string): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: prev.entries.filter((e) => e.id !== entryId),
        }));
        const nextSet = new Set(this.expandedEntryIds.peek());
        if (nextSet.delete(entryId)) {
            this.expandedEntryIds.value = nextSet;
        }
    }

    public updatePromptEntry(
        entryId: string,
        patch: Partial<Pick<AiPromptTextEntry, 'name' | 'role' | 'enabled' | 'content'>>
    ): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: prev.entries.map((entry) => {
                if (entry.id !== entryId || entry.kind !== 'prompt') return entry;
                return {
                    ...entry,
                    ...(patch.name !== undefined ? { name: patch.name } : {}),
                    ...(patch.role !== undefined ? { role: patch.role } : {}),
                    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
                    ...(patch.content !== undefined ? { content: patch.content } : {}),
                };
            }),
        }));
    }

    public updateMarkerEntry(
        entryId: string,
        patch: Partial<Pick<AiPromptMarkerEntry, 'role' | 'enabled' | 'wrapper'>>
    ): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: prev.entries.map((entry) => {
                if (entry.id !== entryId || entry.kind !== 'marker') return entry;
                const nextWrapper = patch.wrapper !== undefined ? patch.wrapper : entry.wrapper;
                const updated: AiPromptMarkerEntry = {
                    id: entry.id,
                    kind: 'marker',
                    marker: entry.marker,
                    role: (patch.role ?? entry.role) as AiMessageRole,
                    enabled: patch.enabled ?? entry.enabled,
                    ...(nextWrapper ? { wrapper: nextWrapper } : {}),
                };
                return updated;
            }),
        }));
    }

    public insertMarkerTokenInEntry(entryId: string): void {
        const draft = this.draftPreset.peek();
        if (!draft) return;
        const entry = draft.entries.find((e) => e.id === entryId);
        if (!entry || entry.kind !== 'marker') return;
        const curWrapper = entry.wrapper || '';
        if (curWrapper.includes('{{marker_content}}')) return;
        const sep = curWrapper && !curWrapper.endsWith('\n') ? '\n' : '';
        this.updateMarkerEntry(entryId, { wrapper: `${curWrapper}${sep}{{marker_content}}` });
    }

    public toggleEntryExpanded(entryId: string): void {
        const next = new Set(this.expandedEntryIds.peek());
        if (next.has(entryId)) {
            next.delete(entryId);
        } else {
            next.add(entryId);
        }
        this.expandedEntryIds.value = next;
    }

    public expandAllEntries(): void {
        const draft = this.draftPreset.peek();
        if (!draft) return;
        const all = draft.entries.map((e) => e.id);
        this.expandedEntryIds.value = new Set(all);
    }

    public collapseAllEntries(): void {
        this.expandedEntryIds.value = new Set();
    }
}
