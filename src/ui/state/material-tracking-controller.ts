/**
 * 素材域 - AI 楼层特征自动追踪与变更回退控制器 (`MaterialTrackingController`)。
 *
 * @remarks
 * 从原 AI 助手页签剥离至素材管理域：
 * - 通过 `aiAssistantApi` 检查纯文本通道就绪状态、订阅通道变更与跳转模型配置；
 * - 管理 `settings.materialConfig.aiTracking`、手动触发与取消、变更历史日志与三级安全回退。
 */

import type { AiTrackingSettings } from '@types';
import { signal } from '@preact/signals';
import { resolveMaterialAiTracking } from '../../domain';
import { aiAssistantApi } from '../../pipeline/llm';
import {
    TextChannelNotConfiguredError,
    floorTrackerController,
    revertChangeLogEntry,
    revertChangeLogOp,
    runDnaTrackRecentFloorsTask,
} from '../../pipeline/material-ai';
import { aiChangeLogStore, settingsStore, type AiChangeLogEntry } from '../../store';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { Toast } from '../feedback/toast';
import type { Disposable } from '../types';

export interface MaterialTrackingFeedback {
    readonly tone: 'idle' | 'ok' | 'warn' | 'error';
    readonly message: string;
}

export class MaterialTrackingController implements Disposable {
    public readonly textChannelReady = signal<boolean>(aiAssistantApi.isChannelReady('text'));
    public readonly trackingPresetBound = signal<boolean>(this.isTrackingPresetBound());
    public readonly trackingRunning = signal<boolean>(false);
    public readonly trackingFeedback = signal<MaterialTrackingFeedback>({
        tone: 'idle',
        message: '',
    });
    public readonly changeLogEntries = signal<AiChangeLogEntry[]>(aiChangeLogStore.listEntries());

    private disposed = false;
    private abortCtrl: AbortController | null = null;
    private unlistenAiSettings: (() => void) | null = null;
    private unlistenAiTasks: (() => void) | null = null;
    private unlistenChangeLog: (() => void) | null = null;

    private isTrackingPresetBound(): boolean {
        if (typeof aiAssistantApi.getBoundPresetForTask !== 'function') {
            return true;
        }
        return Boolean(aiAssistantApi.getBoundPresetForTask('dna_track_recent_floors'));
    }

    public constructor() {
        const refreshAiState = () => {
            if (this.disposed) return;
            this.textChannelReady.value = aiAssistantApi.isChannelReady('text');
            this.trackingPresetBound.value = this.isTrackingPresetBound();
        };
        this.unlistenAiSettings = aiAssistantApi.subscribeSettingsChanged(refreshAiState);
        this.unlistenAiTasks = aiAssistantApi.subscribeTasksChanged?.(refreshAiState) ?? null;
        this.unlistenChangeLog = eventBus.on('ai-change-log:updated', () => {
            if (this.disposed) return;
            this.changeLogEntries.value = aiChangeLogStore.listEntries();
        });
    }

    public refresh(): void {
        if (this.disposed) return;
        this.textChannelReady.value = aiAssistantApi.isChannelReady('text');
        this.trackingPresetBound.value = this.isTrackingPresetBound();
        this.changeLogEntries.value = aiChangeLogStore.listEntries();
    }

    public openAiModelsSettings(): void {
        aiAssistantApi.openSettings('models');
    }

    public openAiBindingsSettings(): void {
        aiAssistantApi.openSettings('bindings');
    }

    public updateTracking(patch: Partial<AiTrackingSettings>): void {
        const currentMat = settingsStore.get('materialConfig');
        const nextTracking: AiTrackingSettings = {
            ...resolveMaterialAiTracking(currentMat),
            ...patch,
        };
        settingsStore.set('materialConfig', {
            ...currentMat,
            aiTracking: nextTracking,
        });
    }

    public cancelManualTracking(): void {
        if (this.abortCtrl) {
            this.abortCtrl.abort(new DOMException('用户取消追踪', 'AbortError'));
            this.abortCtrl = null;
        }
    }

    public async runManualTracking(): Promise<void> {
        if (this.trackingRunning.peek()) return;
        this.trackingRunning.value = true;
        this.trackingFeedback.value = { tone: 'idle', message: '' };
        floorTrackerController.abortPendingAutoRun();
        const controller = new AbortController();
        this.abortCtrl = controller;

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
            logger.warn('[MaterialTrackingController] 手动楼层追踪失败:', message);
            this.trackingFeedback.value = { tone: 'error', message };
            Toast.error(`楼层追踪失败: ${message}`);
        } finally {
            this.abortCtrl = null;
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

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.cancelManualTracking();
        if (this.unlistenAiSettings) {
            this.unlistenAiSettings();
            this.unlistenAiSettings = null;
        }
        if (this.unlistenAiTasks) {
            this.unlistenAiTasks();
            this.unlistenAiTasks = null;
        }
        if (this.unlistenChangeLog) {
            this.unlistenChangeLog();
            this.unlistenChangeLog = null;
        }
    }
}
