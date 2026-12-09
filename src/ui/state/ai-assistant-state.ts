/**
 * AI 助手设置页签无 DOM 响应式状态模型 (`AiAssistantState`)。
 *
 * @remarks
 * 严格遵循 `src/ui/state/**` 架构边界，不直接引用 DOM 或浏览器全局对象：
 * - 托管纯文本 / 多模态视觉双通道配置编辑、连通性测试反馈与模型列表拉取状态；
 * - 托管模块化提示词预设的任务切换、条目增删改排、`[单选]` 互斥、SillyTavern 预设导入与实时编译预览；
 * - 监听 `settings:updated` 同步配置快照并在销毁时中止全部在途请求。
 */

import type { TransportMode } from '@types';
import { computed, signal } from '@preact/signals';
import {
    generatePromptEntryId,
    movePromptEntry,
    toggleEntryEnabled,
    type AiAssistantSettings,
    type AiPromptEntry,
    type AiPromptPreset,
    type AiPromptSamplingOverride,
    type AiTaskId,
    type AiTrackingSettings,
    type LlmCapability,
    type LlmChannelConfig,
    type LlmConnectionTestResult,
} from '../../domain';
import { aiAssistantService } from '../../pipeline/llm/ai-assistant-service';
import {
    TextChannelNotConfiguredError,
    revertChangeLogEntry,
    revertChangeLogOp,
    runDnaTrackRecentFloorsTask,
} from '../../pipeline/llm/tasks/dna-track-task';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeLogEntry,
} from '../../store';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { logConnectionFailure } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import type { Disposable } from '../types';

export type AiAssistantSubTab = 'models' | 'prompts' | 'tracking';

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
        settingsStore.get('aiAssistant')
    );
    public readonly testFeedback = signal<Record<LlmCapability, ChannelTestFeedback>>({
        text: { status: 'idle' },
        vision: { status: 'idle' },
    });
    public readonly fetchingModels = signal<Record<LlmCapability, boolean>>({
        text: false,
        vision: false,
    });

    // ─── 提示词预设工作台状态 (1B) ────────────────────────────
    public readonly activeTaskId = signal<AiTaskId>('archive_from_image');
    public readonly draftPreset = signal<AiPromptPreset>(
        aiAssistantService.getActiveTaskPreset('archive_from_image')
    );
    public readonly presetDirty = signal<boolean>(false);
    public readonly expandedEntryIds = signal<ReadonlySet<string>>(new Set());
    public readonly collapsedGroups = signal<ReadonlySet<string>>(new Set());
    public readonly stImportWarnings = signal<readonly string[]>([]);

    /** 当前草稿在示例上下文下的实时编译预览 */
    public readonly previewCompiled = computed(() =>
        aiAssistantService.previewCompiledPreset(this.draftPreset.value)
    );

    // ─── 楼层特征追踪与日志状态 (3A) ──────────────────────────
    public readonly trackingRunning = signal<boolean>(false);
    public readonly trackingFeedback = signal<{
        readonly tone: 'idle' | 'ok' | 'warn' | 'error';
        readonly message: string;
    }>({ tone: 'idle', message: '' });
    public readonly changeLogEntries = signal<AiChangeLogEntry[]>(aiChangeLogStore.listEntries());

    private disposed = false;
    private unlistenSettings: (() => void) | null = null;
    private unlistenChangeLog: (() => void) | null = null;
    private trackingAbortCtrl: AbortController | null = null;

    public constructor() {
        this.unlistenSettings = eventBus.on('settings:updated', (data) => {
            if (this.disposed) return;
            if (
                !data.key ||
                data.isReset ||
                data.key === 'aiAssistant' ||
                data.keys?.includes('aiAssistant')
            ) {
                this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
                if (!this.presetDirty.peek()) {
                    this.draftPreset.value = aiAssistantService.getActiveTaskPreset(
                        this.activeTaskId.peek()
                    );
                }
            }
        });
        this.unlistenChangeLog = eventBus.on('ai-change-log:updated', () => {
            if (this.disposed) return;
            this.changeLogEntries.value = aiChangeLogStore.listEntries();
        });
    }

    public activate(): void {
        if (this.disposed) return;
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.changeLogEntries.value = aiChangeLogStore.listEntries();
        if (!this.presetDirty.peek()) {
            this.draftPreset.value = aiAssistantService.getActiveTaskPreset(
                this.activeTaskId.peek()
            );
        }
    }

    public deactivate(): void {
        this.cancelManualTracking();
        aiAssistantService.abortAll();
    }

    public navigateToSubTab(sub: string): void {
        if (sub === 'models' || sub === 'prompts' || sub === 'tracking') {
            this.subTab.value = sub;
        }
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelManualTracking();
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.unlistenChangeLog) {
            this.unlistenChangeLog();
            this.unlistenChangeLog = null;
        }
        aiAssistantService.abortAll();
    }

    // ─── 双能力通道管理 (1A) ──────────────────────────────────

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

        aiAssistantService.updateChannelConfig(capability, nextPatch as Partial<LlmChannelConfig>);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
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
        const resolvedTransport = aiAssistantService.resolveTransport(channel.transport);
        const targetUrl = (channel.baseUrl || '').trim();
        this.setFeedback(capability, { status: 'testing' });

        try {
            const res: LlmConnectionTestResult =
                await aiAssistantService.testChannelConnection(capability);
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
            const models = await aiAssistantService.fetchChannelModels(capability, {
                forceRefresh: true,
                persistCache: true,
            });
            if (this.disposed) return;

            const currentCfg = settingsStore.get('aiAssistant').channels[capability];
            if (models.length > 0 && !(currentCfg.model || '').trim()) {
                aiAssistantService.updateChannelConfig(capability, { model: models[0] });
            }
            this.aiSettingsSignal.value = settingsStore.get('aiAssistant');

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

    // ─── 提示词预设工作台交互 (1B) ────────────────────────────

    public getPresetsForActiveTask(): AiPromptPreset[] {
        return aiAssistantService.listTaskPresets(this.activeTaskId.value);
    }

    public selectTask(taskId: AiTaskId): void {
        if (this.activeTaskId.peek() === taskId) {
            return;
        }
        this.activeTaskId.value = taskId;
        this.draftPreset.value = aiAssistantService.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        this.stImportWarnings.value = [];
    }

    public selectPreset(presetId: string): void {
        const taskId = this.activeTaskId.peek();
        aiAssistantService.setActiveTaskPreset(taskId, presetId);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = aiAssistantService.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        this.stImportWarnings.value = [];
    }

    public saveDraftPreset(): void {
        const saved = aiAssistantService.saveTaskPreset(this.draftPreset.peek(), true);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = saved;
        this.presetDirty.value = false;
        Toast.success(`已保存提示词预设「${saved.name}」`);
    }

    public resetDraftToSaved(): void {
        this.draftPreset.value = aiAssistantService.getActiveTaskPreset(this.activeTaskId.peek());
        this.presetDirty.value = false;
        Toast.info('已撤回未保存的编辑内容');
    }

    public createNewPreset(name: string, copyCurrent = true): AiPromptPreset {
        const taskId = this.activeTaskId.peek();
        const created = aiAssistantService.createTaskPreset(
            taskId,
            name,
            copyCurrent ? this.draftPreset.peek() : undefined
        );
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = created;
        this.presetDirty.value = false;
        Toast.success(`已另存提示词预设「${created.name}」`);
        return created;
    }

    public renameActivePreset(nextName: string): void {
        const taskId = this.activeTaskId.peek();
        const currentDraft = this.draftPreset.peek();
        const renamed = aiAssistantService.saveTaskPreset(
            {
                ...currentDraft,
                name: nextName.trim(),
            },
            true
        );
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = renamed;
        this.presetDirty.value = false;
        void taskId;
        Toast.success(`已重命名为「${renamed.name}」`);
    }

    public deleteActivePreset(): boolean {
        const taskId = this.activeTaskId.peek();
        const currentId = this.draftPreset.peek().id;
        const deleted = aiAssistantService.deleteTaskPreset(taskId, currentId);
        if (!deleted) {
            Toast.info('内置默认预设不可删除，如需还原请使用「恢复内置默认」');
            return false;
        }
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = aiAssistantService.getActiveTaskPreset(taskId);
        this.presetDirty.value = false;
        Toast.success('已删除自定义预设并切换回内置默认');
        return true;
    }

    public restoreBuiltinDefault(): void {
        const taskId = this.activeTaskId.peek();
        const restored = aiAssistantService.restoreBuiltinTaskPreset(taskId);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.draftPreset.value = restored;
        this.presetDirty.value = false;
        this.stImportWarnings.value = [];
        Toast.success(`已恢复「${restored.name}」为出厂默认内容`);
    }

    public importStPresetText(rawText: string, presetName?: string): void {
        const taskId = this.activeTaskId.peek();
        const res = aiAssistantService.importStPresetForTask(taskId, rawText, presetName);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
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
        let totalImported = 0;
        let lastTaskId = fallbackTaskId;

        for (const text of rawTexts) {
            const list = aiAssistantService.importPromptPresetsJson(text, fallbackTaskId);
            totalImported += list.length;
            if (list[0]) {
                lastTaskId = list[0].taskId;
            }
        }

        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
        this.activeTaskId.value = lastTaskId;
        this.draftPreset.value = aiAssistantService.getActiveTaskPreset(lastTaskId);
        this.presetDirty.value = false;
        this.expandedEntryIds.value = new Set();
        this.collapsedGroups.value = new Set();
        Toast.success(`已导入 ${totalImported} 套 AI 助手提示词预设`);
    }

    public buildExportActivePayload(): { filename: string; content: string } {
        const current = this.draftPreset.peek();
        const safeName = current.name.replace(/[^\w\u4e00-\u9fff-]+/g, '_');
        return {
            filename: `ai-preset-${safeName || current.taskId}.json`,
            content: aiAssistantService.exportPromptPresets([current]),
        };
    }

    public buildExportTaskAllPayload(): { filename: string; content: string } {
        const taskId = this.activeTaskId.peek();
        const list = aiAssistantService.listTaskPresets(taskId);
        return {
            filename: `ai-presets-${taskId}-all.json`,
            content: aiAssistantService.exportPromptPresets(list),
        };
    }

    public clearStImportWarnings(): void {
        this.stImportWarnings.value = [];
    }

    // ─── 条目与采样草稿编辑 ────────────────────────────────────

    private updateDraft(mutator: (prev: AiPromptPreset) => AiPromptPreset): void {
        this.draftPreset.value = mutator(this.draftPreset.peek());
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
        const entry = this.draftPreset.peek().entries.find((e) => e.id === entryId);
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
        const all = this.draftPreset.peek().entries.map((e) => e.id);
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

    // ─── 楼层追踪配置与变更回退 (3A) ──────────────────────────

    public updateTracking(patch: Partial<AiTrackingSettings>): void {
        const current = settingsStore.get('aiAssistant');
        const nextTracking: AiTrackingSettings = {
            ...current.tracking,
            ...patch,
        };
        settingsStore.set('aiAssistant', {
            ...current,
            tracking: nextTracking,
        });
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
    }

    public cancelManualTracking(): void {
        if (this.trackingAbortCtrl) {
            this.trackingAbortCtrl.abort(new DOMException('用户取消追踪', 'AbortError'));
            this.trackingAbortCtrl = null;
        }
    }

    public async runManualTracking(): Promise<void> {
        if (this.trackingRunning.peek()) return;
        this.trackingRunning.value = true;
        this.trackingFeedback.value = { tone: 'idle', message: '' };
        const controller = new AbortController();
        this.trackingAbortCtrl = controller;

        try {
            const res = await runDnaTrackRecentFloorsTask({
                source: 'manual',
                signal: controller.signal,
            });
            if (this.disposed) return;

            this.changeLogEntries.value = aiChangeLogStore.listEntries();
            if (res.status === 'skipped') {
                this.trackingFeedback.value = { tone: 'warn', message: res.summary };
                Toast.info(res.summary);
            } else if (res.status === 'noop') {
                this.trackingFeedback.value = {
                    tone: 'ok',
                    message: `${res.summary}（本轮无需修改档案）`,
                };
                Toast.info('分析完成：近期剧情无需调整角色或服装档案');
            } else if (res.entry) {
                const count = res.entry.ops.length;
                const msg = `已完成追踪 (#${res.floorRange.from}-#${res.floorRange.to})：应用 ${count} 项变更 · ${res.summary}`;
                this.trackingFeedback.value = { tone: 'ok', message: msg };
                Toast.success(msg);
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
                this.trackingFeedback.value = { tone: 'warn', message: '已取消本轮追踪分析' };
                Toast.info('已取消本轮追踪分析');
                return;
            }
            const message =
                err instanceof TextChannelNotConfiguredError
                    ? err.message
                    : err instanceof Error
                      ? err.message
                      : String(err || '楼层追踪失败');
            logger.warn('[AiAssistantState] 手动楼层追踪失败:', message);
            this.trackingFeedback.value = { tone: 'error', message };
            Toast.error(`楼层追踪失败: ${message}`);
        } finally {
            this.trackingAbortCtrl = null;
            if (!this.disposed) {
                this.trackingRunning.value = false;
            }
        }
    }

    public async revertSingleOp(entryId: string, opId: string): Promise<void> {
        const res = await revertChangeLogOp(entryId, opId);
        if (this.disposed) return;
        this.changeLogEntries.value = aiChangeLogStore.listEntries();
        if (res.status === 'reverted') {
            Toast.success('已回退该条 AI 修改');
        } else if (res.status === 'conflict') {
            Toast.warning(res.detail || '检测到后续修改冲突，已跳过回退');
        }
    }

    public async revertBatchEntry(entryId: string): Promise<void> {
        const outcomes = await revertChangeLogEntry(entryId);
        if (this.disposed) return;
        this.changeLogEntries.value = aiChangeLogStore.listEntries();
        const revertedCount = outcomes.filter((o) => o.status === 'reverted').length;
        const conflictCount = outcomes.filter((o) => o.status === 'conflict').length;
        if (conflictCount > 0) {
            Toast.warning(`已回退 ${revertedCount} 项，${conflictCount} 项因后续修改冲突跳过`);
        } else if (revertedCount > 0) {
            Toast.success(`已撤销本批全部 ${revertedCount} 项 AI 修改`);
        }
    }

    public clearChangeLogs(): void {
        aiChangeLogStore.clearAll();
        this.changeLogEntries.value = [];
        Toast.info('已清空当前会话 AI 追踪历史日志');
    }
}
