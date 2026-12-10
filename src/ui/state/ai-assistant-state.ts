/**
 * AI 助手设置页签无 DOM 响应式状态模型 (`AiAssistantState`)。
 *
 * @remarks
 * 严格遵循 `src/ui/state/**` 架构边界，且仅通过 `aiAssistantApi` 托管通道与开放任务工作台：
 * - 托管纯文本 / 多模态视觉双通道配置编辑、连通性测试反馈与模型列表拉取状态；
 * - 托管已注册 AI 任务的提示词预设切换、条目增删改排、`[单选]` 互斥、SillyTavern 预设导入与实时编译预览；
 * - 对外部业务模块（素材、楼层追踪等）保持零感知、零耦合。
 */

import type { TransportMode } from '@types';
import { computed, signal, type Signal } from '@preact/signals';
import {
    generatePromptEntryId,
    movePromptEntry,
    toggleEntryEnabled,
    type AiAssistantSettings,
    type AiPromptEntry,
    type AiPromptPreset,
    type AiPromptSamplingOverride,
    type AiTaskId,
    type CompilePromptResult,
    type LlmCapability,
    type LlmChannelConfig,
    type LlmConnectionTestResult,
} from '../../domain';
import { aiAssistantApi, type AiTaskDefinition } from '../../pipeline/llm';
import { logger } from '../../util/logger';
import { logConnectionFailure } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import type { Disposable } from '../types';

export type AiAssistantSubTab = 'models' | 'prompts';

export interface ChannelTestFeedback {
    readonly status: 'idle' | 'testing' | 'ok' | 'error';
    readonly warning?: boolean;
    readonly latencyMs?: number;
    readonly message?: string;
    readonly transport?: TransportMode;
    readonly targetUrl?: string;
    readonly serviceLabel?: string;
}

const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';
const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';

export class AiAssistantState implements Disposable {
    public readonly subTab = signal<AiAssistantSubTab>('models');
    public readonly aiSettingsSignal = signal<AiAssistantSettings>(
        aiAssistantApi.getSettingsSnapshot()
    );
    public readonly testFeedback = signal<Record<LlmCapability, ChannelTestFeedback>>({
        text: { status: 'idle' },
        vision: { status: 'idle' },
    });
    public readonly fetchingModels = signal<Record<LlmCapability, boolean>>({
        text: false,
        vision: false,
    });

    // ─── 开放任务提示词预设工作台状态 ─────────────────────────
    public readonly registeredTasks = signal<readonly AiTaskDefinition[]>(
        aiAssistantApi.listTasks()
    );
    public readonly activeTaskId = signal<AiTaskId>(
        aiAssistantApi.listTasks()[0]?.taskId ?? ''
    );
    public readonly draftPreset: Signal<AiPromptPreset | null>;
    public readonly presetDirty = signal<boolean>(false);
    public readonly expandedEntryIds = signal<ReadonlySet<string>>(new Set());
    public readonly collapsedGroups = signal<ReadonlySet<string>>(new Set());
    public readonly stImportWarnings = signal<readonly string[]>([]);

    /** 当前草稿在示例上下文下的实时编译预览 */
    public readonly previewCompiled = computed<CompilePromptResult | null>(() => {
        const draft = this.draftPreset.value;
        return draft ? aiAssistantApi.previewCompiledPreset(draft) : null;
    });

    private disposed = false;
    private unlistenSettings: (() => void) | null = null;
    private unlistenTasks: (() => void) | null = null;

    public constructor() {
        const initialTaskId = this.activeTaskId.peek();
        this.draftPreset = signal<AiPromptPreset | null>(
            initialTaskId ? aiAssistantApi.getActiveTaskPreset(initialTaskId) : null
        );
        this.unlistenSettings = aiAssistantApi.subscribeSettingsChanged(() => {
            if (this.disposed) return;
            this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
            const curTaskId = this.activeTaskId.peek();
            if (curTaskId && !this.presetDirty.peek() && aiAssistantApi.getTask(curTaskId)) {
                this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(curTaskId);
            }
        });
        this.unlistenTasks = aiAssistantApi.subscribeTasksChanged(() => {
            if (this.disposed) return;
            this.syncRegisteredTasks();
        });
    }

    private syncRegisteredTasks(): void {
        const list = aiAssistantApi.listTasks();
        this.registeredTasks.value = list;
        const curTaskId = this.activeTaskId.peek();
        const stillExists = curTaskId ? list.some((def) => def.taskId === curTaskId) : false;

        if (!stillExists) {
            const nextId = list[0]?.taskId ?? '';
            this.activeTaskId.value = nextId;
            this.draftPreset.value = nextId ? aiAssistantApi.getActiveTaskPreset(nextId) : null;
            this.presetDirty.value = false;
            this.expandedEntryIds.value = new Set();
            this.collapsedGroups.value = new Set();
            this.stImportWarnings.value = [];
            return;
        }

        if (!this.presetDirty.peek() && curTaskId) {
            this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(curTaskId);
        }
    }

    public activate(): void {
        if (this.disposed) return;
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.syncRegisteredTasks();
    }

    public deactivate(): void {
        aiAssistantApi.abortAll();
    }

    public navigateToSubTab(sub: string): void {
        if (sub === 'models' || sub === 'prompts') {
            this.subTab.value = sub;
        }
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
        aiAssistantApi.abortAll();
    }

    // ─── 双能力通道管理 ───────────────────────────────────────

    /** 更新指定能力通道字段（切换协议且当前地址仍为默认地址时自动切换示例地址） */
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
            patch.apiKey !== undefined ||
            patch.transport !== undefined
        ) {
            this.setFeedback(capability, { status: 'idle' });
        }

        aiAssistantApi.updateChannelConfig(capability, nextPatch as Partial<LlmChannelConfig>);
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
    }

    private setFeedback(capability: LlmCapability, next: ChannelTestFeedback): void {
        this.testFeedback.value = {
            ...this.testFeedback.peek(),
            [capability]: next,
        };
    }

    /** 执行指定能力通道的服务连通性测试 */
    public async testChannelConnection(capability: LlmCapability): Promise<void> {
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        const serviceLabel = `AI 助手 · ${channelLabel}`;
        const channel = this.aiSettingsSignal.peek().channels[capability];
        const resolvedTransport = aiAssistantApi.resolveTransport(channel.transport);
        const targetUrl = (channel.baseUrl || '').trim();
        this.setFeedback(capability, { status: 'testing' });

        try {
            const res: LlmConnectionTestResult =
                await aiAssistantApi.testChannelConnection(capability);
            if (this.disposed) return;

            if (res.ok) {
                this.setFeedback(capability, {
                    status: 'ok',
                    warning: res.warning,
                    latencyMs: res.latencyMs,
                    message: res.message,
                    transport: resolvedTransport,
                    targetUrl,
                    serviceLabel,
                });
                if (res.warning) {
                    Toast.warning(
                        res.message || `${channelLabel}通道基本可达 (${res.latencyMs}ms)`
                    );
                } else {
                    Toast.success(`${channelLabel}通道连接成功 (${res.latencyMs}ms)`);
                }
            } else {
                const errMsg = res.message || '连接失败';
                logConnectionFailure({
                    scope: 'AiAssistant',
                    serviceLabel,
                    transport: resolvedTransport,
                    url: targetUrl,
                    message: errMsg,
                });
                this.setFeedback(capability, {
                    status: 'error',
                    latencyMs: res.latencyMs,
                    message: errMsg,
                    transport: resolvedTransport,
                    targetUrl,
                    serviceLabel,
                });
                Toast.error(`${channelLabel}通道连接失败: ${errMsg}`);
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
                this.setFeedback(capability, { status: 'idle' });
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '连接测试失败');
            logConnectionFailure({
                scope: 'AiAssistant',
                serviceLabel,
                transport: resolvedTransport,
                url: targetUrl,
                message: msg,
                rawError: err,
            });
            this.setFeedback(capability, {
                status: 'error',
                message: msg,
                transport: resolvedTransport,
                targetUrl,
                serviceLabel,
            });
            Toast.error(`${channelLabel}通道连接失败: ${msg}`);
        }
    }

    /** 从服务端拉取指定通道的可用模型列表并缓存 */
    public async fetchChannelModels(capability: LlmCapability): Promise<void> {
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        this.fetchingModels.value = {
            ...this.fetchingModels.peek(),
            [capability]: true,
        };

        try {
            const models = await aiAssistantApi.fetchChannelModels(capability, {
                forceRefresh: true,
                persistCache: true,
            });
            if (this.disposed) return;

            const currentCfg = aiAssistantApi.getChannelConfig(capability);
            if (models.length > 0 && !(currentCfg.model || '').trim()) {
                aiAssistantApi.updateChannelConfig(capability, { model: models[0] });
            }
            this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();

            if (models.length > 0) {
                Toast.success(`已拉取 ${models.length} 个${channelLabel}可用模型`);
            } else {
                Toast.info('服务端未提供模型列表或列表为空，请在下方手动填写模型标识');
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '模型拉取失败');
            logger.warn(`[AiAssistantState] ${capability} 拉取模型异常:`, msg);
            Toast.error(`拉取${channelLabel}模型失败: ${msg}`);
        } finally {
            if (!this.disposed) {
                this.fetchingModels.value = {
                    ...this.fetchingModels.peek(),
                    [capability]: false,
                };
            }
        }
    }

    // ─── 提示词预设工作台交互 ─────────────────────────────────

    public getPresetsForActiveTask(): AiPromptPreset[] {
        const taskId = this.activeTaskId.value;
        if (!taskId || !aiAssistantApi.getTask(taskId)) {
            return [];
        }
        return aiAssistantApi.listTaskPresets(taskId);
    }

    public selectTask(taskId: AiTaskId): void {
        if (this.activeTaskId.peek() === taskId || !aiAssistantApi.getTask(taskId)) {
            return;
        }
        this.activeTaskId.value = taskId;
        this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        this.stImportWarnings.value = [];
    }

    public selectPreset(presetId: string): void {
        const taskId = this.activeTaskId.peek();
        if (!taskId) return;
        aiAssistantApi.setActiveTaskPreset(taskId, presetId);
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        this.stImportWarnings.value = [];
    }

    public saveDraftPreset(): void {
        const draft = this.draftPreset.peek();
        if (!draft) return;
        const saved = aiAssistantApi.saveTaskPreset(draft, true);
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = saved;
        this.presetDirty.value = false;
        Toast.success(`已保存提示词预设「${saved.name}」`);
    }

    public resetDraftToSaved(): void {
        const taskId = this.activeTaskId.peek();
        if (!taskId) return;
        this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        Toast.info('已撤回未保存的编辑内容');
    }

    public createNewPreset(name: string, copyCurrent = true): AiPromptPreset {
        const taskId = this.activeTaskId.peek();
        if (!taskId) {
            throw new Error('当前无已注册 AI 任务，无法新建预设');
        }
        const currentDraft = this.draftPreset.peek() ?? undefined;
        const created = aiAssistantApi.createTaskPreset(
            taskId,
            name,
            copyCurrent ? currentDraft : undefined
        );
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = created;
        this.presetDirty.value = false;
        Toast.success(`已另存提示词预设「${created.name}」`);
        return created;
    }

    public renameActivePreset(nextName: string): void {
        const currentDraft = this.draftPreset.peek();
        if (!currentDraft) return;
        const renamed = aiAssistantApi.saveTaskPreset(
            {
                ...currentDraft,
                name: nextName.trim(),
            },
            true
        );
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = renamed;
        this.presetDirty.value = false;
        Toast.success(`已重命名为「${renamed.name}」`);
    }

    public deleteActivePreset(): boolean {
        const taskId = this.activeTaskId.peek();
        const currentDraft = this.draftPreset.peek();
        if (!taskId || !currentDraft) return false;
        const deleted = aiAssistantApi.deleteTaskPreset(taskId, currentDraft.id);
        if (!deleted) {
            Toast.info('内置默认预设不可删除，如需还原请使用「恢复内置默认」');
            return false;
        }
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        Toast.success('已删除自定义预设并切换回内置默认');
        return true;
    }

    public restoreBuiltinDefault(): void {
        const taskId = this.activeTaskId.peek();
        if (!taskId) return;
        const restored = aiAssistantApi.restoreBuiltinTaskPreset(taskId);
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = restored;
        this.presetDirty.value = false;
        this.stImportWarnings.value = [];
        Toast.success(`已恢复「${restored.name}」为出厂默认内容`);
    }

    public importStPresetText(rawText: string, presetName?: string): void {
        const taskId = this.activeTaskId.peek();
        if (!taskId) return;
        const res = aiAssistantApi.importStPresetForTask(taskId, rawText, presetName);
        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.draftPreset.value = res.preset;
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        this.stImportWarnings.value = res.warnings;
        Toast.success(
            `已导入酒馆预设「${res.preset.name}」：共 ${res.stats.totalEntries} 条（启用 ${res.stats.enabledEntries} 条）`
        );
    }

    public importAiPresetTexts(rawTexts: readonly string[]): void {
        const fallbackTaskId = this.activeTaskId.peek();
        if (!fallbackTaskId) return;
        let totalImported = 0;
        let lastTaskId = fallbackTaskId;

        for (const text of rawTexts) {
            const list = aiAssistantApi.importPromptPresetsJson(text, fallbackTaskId);
            totalImported += list.length;
            if (list[0]) {
                lastTaskId = list[0].taskId;
            }
        }

        this.aiSettingsSignal.value = aiAssistantApi.getSettingsSnapshot();
        this.activeTaskId.value = lastTaskId;
        this.draftPreset.value = aiAssistantApi.getActiveTaskPreset(lastTaskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        Toast.success(`已导入 ${totalImported} 套 AI 助手提示词预设`);
    }

    public buildExportActivePayload(): { filename: string; content: string } | null {
        const current = this.draftPreset.peek();
        if (!current) return null;
        const safeName = current.name.replace(/[^\w\u4e00-\u9fff-]+/g, '_');
        return {
            filename: `ai-preset-${safeName || current.taskId}.json`,
            content: aiAssistantApi.exportPromptPresets([current]),
        };
    }

    public buildExportTaskAllPayload(): { filename: string; content: string } | null {
        const taskId = this.activeTaskId.peek();
        if (!taskId) return null;
        const list = aiAssistantApi.listTaskPresets(taskId);
        return {
            filename: `ai-presets-${taskId}-all.json`,
            content: aiAssistantApi.exportPromptPresets(list),
        };
    }

    public clearStImportWarnings(): void {
        this.stImportWarnings.value = [];
    }

    // ─── 条目与采样草稿编辑 ────────────────────────────────────

    private updateDraft(mutator: (prev: AiPromptPreset) => AiPromptPreset): void {
        const prev = this.draftPreset.peek();
        if (!prev) return;
        this.draftPreset.value = mutator(prev);
        this.presetDirty.value = true;
    }

    public updateDraftSampling(nextSampling: AiPromptSamplingOverride | undefined): void {
        this.updateDraft((prev) => {
            if (!nextSampling || Object.keys(nextSampling).length === 0) {
                const { sampling: _removed, ...rest } = prev;
                void _removed;
                return rest;
            }
            return {
                ...prev,
                sampling: nextSampling,
            };
        });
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

    public addEntry(): void {
        const newEntry: AiPromptEntry = {
            id: generatePromptEntryId('entry'),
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

    public duplicateEntry(entryId: string): void {
        const prev = this.draftPreset.peek();
        if (!prev) return;
        const idx = prev.entries.findIndex((e) => e.id === entryId);
        if (idx === -1) return;
        const src = prev.entries[idx];
        const copy: AiPromptEntry = {
            ...src,
            id: generatePromptEntryId('entry'),
            name: `${src.name} (副本)`,
        };
        const nextEntries = [...prev.entries];
        nextEntries.splice(idx + 1, 0, copy);
        this.draftPreset.value = { ...prev, entries: nextEntries };
        this.presetDirty.value = true;

        const nextSet = new Set(this.expandedEntryIds.peek());
        nextSet.add(copy.id);
        this.expandedEntryIds.value = nextSet;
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

    public updateEntry(
        entryId: string,
        patch: Partial<Omit<AiPromptEntry, 'marker'>> & { marker?: AiPromptEntry['marker'] | null }
    ): void {
        this.updateDraft((prev) => ({
            ...prev,
            entries: prev.entries.map((entry) => {
                if (entry.id !== entryId) return entry;
                const nextMarker = patch.marker === null ? undefined : (patch.marker ?? entry.marker);
                const updated: AiPromptEntry = {
                    ...entry,
                    ...(patch.name !== undefined ? { name: patch.name } : {}),
                    ...(patch.role !== undefined ? { role: patch.role } : {}),
                    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
                    ...(patch.content !== undefined ? { content: patch.content } : {}),
                };
                if (nextMarker) {
                    return { ...updated, marker: nextMarker };
                }
                const { marker: _removed, ...withoutMarker } = updated;
                void _removed;
                return withoutMarker;
            }),
        }));
    }

    public appendSnippetToEntry(entryId: string, snippet: string): void {
        const draft = this.draftPreset.peek();
        if (!draft) return;
        const entry = draft.entries.find((e) => e.id === entryId);
        if (!entry) return;
        const sep = entry.content && !entry.content.endsWith('\n') ? '\n' : '';
        this.updateEntry(entryId, { content: `${entry.content}${sep}${snippet}` });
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
        this.collapsedGroups.value = new Set();
    }

    public collapseAllEntries(): void {
        this.expandedEntryIds.value = new Set();
    }

    public toggleGroupCollapsed(groupName: string): void {
        const next = new Set(this.collapsedGroups.peek());
        if (next.has(groupName)) {
            next.delete(groupName);
        } else {
            next.add(groupName);
        }
        this.collapsedGroups.value = next;
    }
}
