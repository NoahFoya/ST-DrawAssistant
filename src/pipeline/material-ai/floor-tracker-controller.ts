/**
 * AI 助手自动楼层追踪调度控制器 (`FloorTrackerController`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * - 不直接订阅全局宿主事件，由入口层在 `HostEventBridge` 回调中转发调用；
 * - 统计有效 AI 回复楼层数（排除用户楼层、系统消息及 `quiet` 消息），达到 `everyNFloors` 后防抖触发追踪；
 * - 通过 `floorCoordinator.getMessageSnapshot` 与生命周期代数双校验拦截过期异步响应；
 * - Swipe、编辑、删除消息及切换聊天时中止在途请求并标定关联日志为 `stale`；
 * - 经事件总线发出 `toast:show`（含撤销动作）与 `ui:open-ai-change-review`，保持 `pipeline -> ui` 零直接依赖。
 */

import type { AiTrackingSettings } from '../../domain';
import { resolveMaterialAiTracking } from '../../domain';
import { getHostActiveChatId, getHostChatMessage } from '../../host/host-context';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeLogStore,
    type SettingsStore,
} from '../../store';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { floorCoordinator } from '../floor-coordinator';
import {
    TaskChannelNotReadyError,
    TaskDisabledError,
    TaskPresetNotBoundError,
    type AiAssistantPluginApi,
} from '../llm';
import {
    revertChangeLogEntry,
    runDnaTrackRecentFloorsTask,
    type RevertOpOutcome,
    type RunDnaTrackOptions,
    type RunDnaTrackResult,
} from './dna-track-task';
import { isManualTrackingActive, normalizeTrackingChatKey } from './dna-track-types';

export interface FloorTrackerControllerDeps {
    readonly settings?: Pick<SettingsStore, 'get'>;
    readonly aiApi?: Pick<
        AiAssistantPluginApi,
        'assertTaskReady' | 'executeTask' | 'getTask' | 'registerTask'
    >;
    readonly changeLog?: Pick<AiChangeLogStore, 'markEntriesStaleFromFloor' | 'notifyChatChanged'> &
        Partial<
            Pick<
                AiChangeLogStore,
                'listEntries' | 'getEntry' | 'appendEntry' | 'updateOpStatus' | 'updateOpStatuses'
            >
        >;
    readonly getLifecycleGeneration?: () => number;
    readonly getMessageSnapshot?: (messageId: number) => {
        readonly chatId: string;
        readonly swipeId: number;
        readonly message: { readonly mes?: string; readonly is_user?: boolean; readonly is_system?: boolean };
    } | null;
    readonly getChatId?: () => string;
    readonly runTrack?: (options: RunDnaTrackOptions) => Promise<RunDnaTrackResult>;
    readonly revertEntry?: (entryId: string) => Promise<readonly RevertOpOutcome[]>;
}

export class FloorTrackerController {
    private readonly deps: FloorTrackerControllerDeps;
    private floorsSinceLastTrack = 0;
    private lastCountedMessageId: number | null = null;
    private debounceTimer: ReturnType<typeof setTimeout> | null = null;
    private pendingAbortCtrl: AbortController | null = null;
    private controllerGeneration = 0;

    public constructor(deps: FloorTrackerControllerDeps = {}) {
        this.deps = deps;
    }

    private isHostMasterEnabled(): boolean {
        const store = this.deps.settings ?? settingsStore;
        return store.get('enabled') !== false;
    }

    private getTrackingSettings(): AiTrackingSettings {
        const store = this.deps.settings ?? settingsStore;
        return resolveMaterialAiTracking(store.get('materialConfig'));
    }

    private getChatId(): string {
        return this.deps.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    }

    private getLifecycleGeneration(): number {
        return this.deps.getLifecycleGeneration?.() ?? floorCoordinator.getLifecycleGeneration();
    }

    private getMessageSnapshot(messageId: number) {
        if (this.deps.getMessageSnapshot) {
            return this.deps.getMessageSnapshot(messageId);
        }
        return floorCoordinator.getMessageSnapshot(messageId);
    }

    private clearDebounceTimer(): void {
        if (this.debounceTimer !== null) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
    }

    private abortInFlightRequest(reason = '楼层状态变动，取消在途追踪请求'): void {
        if (this.pendingAbortCtrl) {
            this.pendingAbortCtrl.abort(new DOMException(reason, 'AbortError'));
            this.pendingAbortCtrl = null;
        }
    }

    /** 宿主收到 AI 回复消息 (`MESSAGE_RECEIVED`) */
    public handleMessageReceived(payload: {
        readonly messageId: number;
        readonly type?: unknown;
    }): void {
        if (!this.isHostMasterEnabled()) {
            return;
        }
        const tracking = this.getTrackingSettings();
        if (!tracking.enabled || tracking.mode === 'manual') {
            return;
        }

        // 排除静默指令 (`quiet`)、用户消息与系统通知消息，不计入 AI 回复层数
        if (payload.type === 'quiet') {
            return;
        }

        const msg = getHostChatMessage(payload.messageId);
        const snapshot = this.getMessageSnapshot(payload.messageId);
        const effectiveMsg = snapshot?.message ?? msg;
        if (effectiveMsg?.is_user || effectiveMsg?.is_system) {
            return;
        }
        if (
            effectiveMsg &&
            'extra' in effectiveMsg &&
            (effectiveMsg as { extra?: { type?: unknown } }).extra?.type === 'quiet'
        ) {
            return;
        }

        if (this.lastCountedMessageId !== payload.messageId) {
            this.floorsSinceLastTrack += 1;
            this.lastCountedMessageId = payload.messageId;
        }

        const everyN = Math.max(1, Math.round(tracking.everyNFloors || 1));
        if (this.floorsSinceLastTrack < everyN) {
            return;
        }

        const debounceMs = Math.max(0, Math.round(tracking.debounceMs ?? 1500));
        this.scheduleDebouncedTrack(payload.messageId, debounceMs);
    }

    /** 宿主发送用户消息 (`MESSAGE_SENT`)：不计入 AI 计数 */
    public handleMessageSent(): void {
        // 明确不计入 `everyNFloors` AI 计数；保留入口以便后续需要时扩展用户触发钩子
    }

    /** 候选分支切换 (`MESSAGE_SWIPED`)：取消在途追踪与防抖，校准计数并标记涉事日志为 stale */
    public handleMessageSwiped(payload: { readonly messageId: number }): void {
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('候选分支已切换 (Swipe)');
        if (this.lastCountedMessageId === payload.messageId) {
            this.floorsSinceLastTrack = Math.max(0, this.floorsSinceLastTrack - 1);
            this.lastCountedMessageId = null;
        }
        const changeLog = this.deps.changeLog ?? aiChangeLogStore;
        changeLog.markEntriesStaleFromFloor(Math.max(0, payload.messageId));
    }

    /** 消息被编辑 (`MESSAGE_EDITED`)：取消在途追踪与防抖，并标记涉事日志为 stale */
    public handleMessageEdited(payload: { readonly messageId: number }): void {
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('楼层消息已被编辑');
        const changeLog = this.deps.changeLog ?? aiChangeLogStore;
        changeLog.markEntriesStaleFromFloor(Math.max(0, payload.messageId));
    }

    /** 消息被删除 (`MESSAGE_DELETED`)：取消在途追踪与防抖，重置计数并标记涉事日志为 stale */
    public handleMessageDeleted(payload: {
        readonly deletedIndex?: number;
        readonly remainingCount?: number;
    }): void {
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('楼层消息已删除');
        this.floorsSinceLastTrack = 0;
        this.lastCountedMessageId = null;

        const fromIdx =
            typeof payload.deletedIndex === 'number'
                ? Math.max(0, payload.deletedIndex)
                : 0;
        const changeLog = this.deps.changeLog ?? aiChangeLogStore;
        changeLog.markEntriesStaleFromFloor(fromIdx);
    }

    /** 聊天切换或载入 (`CHAT_CHANGED` / `CHAT_LOADED`) */
    public handleChatChanged(): void {
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('当前聊天会话已切换');
        this.floorsSinceLastTrack = 0;
        this.lastCountedMessageId = null;
        const changeLog = this.deps.changeLog ?? aiChangeLogStore;
        changeLog.notifyChatChanged();
    }

    private scheduleDebouncedTrack(triggerMessageId: number, debounceMs: number): void {
        this.clearDebounceTimer();
        const capturedGen = this.controllerGeneration;
        this.debounceTimer = setTimeout(() => {
            this.debounceTimer = null;
            if (this.controllerGeneration !== capturedGen) {
                return;
            }
            void this.executeScheduledRun(triggerMessageId);
        }, debounceMs);
    }

    /** 用户手动发起追踪时暂停当前聊天的后台定时防抖与在途自动请求，避免竞态冲突 */
    public abortPendingAutoRun(targetChatId?: string): void {
        if (
            targetChatId !== undefined &&
            normalizeTrackingChatKey(this.getChatId()) !== normalizeTrackingChatKey(targetChatId)
        ) {
            return;
        }
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('用户已发起手动追踪，暂停后台自动调度');
    }

    /** 执行已调度的追踪任务，并在完成后校验快照一致性防过期写入 */
    public async executeScheduledRun(triggerMessageId: number): Promise<void> {
        if (!this.isHostMasterEnabled()) {
            return;
        }
        const tracking = this.getTrackingSettings();
        if (!tracking.enabled || tracking.mode === 'manual') {
            return;
        }

        const capturedChatId = this.getChatId();
        if (isManualTrackingActive(capturedChatId)) {
            return;
        }
        const capturedLifecycleGen = this.getLifecycleGeneration();
        const capturedControllerGen = this.controllerGeneration;
        const initialSnapshot = this.getMessageSnapshot(triggerMessageId);
        const initialSwipeId = initialSnapshot?.swipeId;
        const initialText = initialSnapshot?.message?.mes;

        this.abortInFlightRequest('启动新一轮自动追踪');
        const controller = new AbortController();
        this.pendingAbortCtrl = controller;
        // 任务启动时即扣减本轮已计入层数，防止并发等待期间新到达楼层在完成回调中被清零
        const consumedFloors = this.floorsSinceLastTrack;
        this.floorsSinceLastTrack = Math.max(0, this.floorsSinceLastTrack - consumedFloors);

        const isStillValidContext = (): boolean => {
            if (controller.signal.aborted) return false;
            if (this.controllerGeneration !== capturedControllerGen) return false;
            if (this.getLifecycleGeneration() !== capturedLifecycleGen) return false;
            if (normalizeTrackingChatKey(this.getChatId()) !== normalizeTrackingChatKey(capturedChatId)) return false;

            if (initialSnapshot) {
                const latestSnap = this.getMessageSnapshot(triggerMessageId);
                if (!latestSnap) return false;
                if (latestSnap.swipeId !== initialSwipeId) return false;
                if (latestSnap.message?.mes !== initialText) return false;
            }
            return true;
        };

        try {
            const runFn = this.deps.runTrack ?? runDnaTrackRecentFloorsTask;
            const res = await runFn({
                source: tracking.mode === 'confirm' ? 'confirm' : 'auto',
                dryRun: tracking.mode === 'confirm',
                signal: controller.signal,
                ...(this.deps.aiApi ? { aiApi: this.deps.aiApi } : {}),
                ...(this.deps.settings ? { settings: this.deps.settings } : {}),
                ...(this.deps.changeLog ? { changeLog: this.deps.changeLog as AiChangeLogStore } : {}),
                ...(this.deps.getChatId ? { getChatId: this.deps.getChatId } : {}),
            });

            if (!isStillValidContext()) {
                return;
            }

            if (tracking.mode === 'confirm') {
                if (res.status === 'preview' && res.plannedPreviews && res.plannedPreviews.length > 0) {
                    eventBus.emit('ui:open-ai-change-review', {
                        summary: res.summary,
                        floorRange: res.floorRange,
                        previews: res.plannedPreviews,
                        floorFingerprints: res.floorFingerprints,
                        chatId: capturedChatId,
                    });
                }
                return;
            }

            if (res.status === 'applied' && res.entry) {
                const entryId = res.entry.id;
                const opCount = res.entry.ops.length;
                const revertFn = this.deps.revertEntry ?? ((id: string) => revertChangeLogEntry(id));

                eventBus.emit('toast:show', {
                    type: 'success',
                    duration: 6500,
                    message: `AI 自动追踪已更新 ${opCount} 项角色档案 (#${res.floorRange.from}-#${res.floorRange.to})`,
                    action: {
                        label: '撤销',
                        onClick: async () => {
                            if (this.getChatId() !== capturedChatId) {
                                eventBus.emit('toast:show', {
                                    type: 'warn',
                                    message: '当前聊天会话已切换，无法跨聊天撤销原追踪修改',
                                });
                                return;
                            }
                            try {
                                const rawOutcomes = await revertFn(entryId);
                                const outcomes = Array.isArray(rawOutcomes) ? rawOutcomes : [];
                                const revertedCount = outcomes.filter(
                                    (o) => o.status === 'reverted'
                                ).length;
                                const conflictCount = outcomes.filter(
                                    (o) => o.status === 'conflict'
                                ).length;
                                const skippedCount = outcomes.filter(
                                    (o) => o.status === 'skipped'
                                ).length;

                                if (conflictCount > 0 && revertedCount > 0) {
                                    eventBus.emit('toast:show', {
                                        type: 'warn',
                                        message: `已撤销 ${revertedCount} 项追踪修改，另有 ${conflictCount} 项因手动修改发生冲突`,
                                    });
                                } else if (conflictCount > 0) {
                                    eventBus.emit('toast:show', {
                                        type: 'warn',
                                        message: `目标档案已被手动修改，${conflictCount} 项变更未覆盖`,
                                    });
                                } else if (revertedCount > 0) {
                                    eventBus.emit('toast:show', {
                                        type: 'info',
                                        message: '已撤销本轮 AI 自动追踪修改',
                                    });
                                } else if (skippedCount > 0) {
                                    eventBus.emit('toast:show', {
                                        type: 'info',
                                        message: '该批次追踪变更此前已处理',
                                    });
                                } else {
                                    eventBus.emit('toast:show', {
                                        type: 'warn',
                                        message: '未找到对应的追踪变更记录或无可撤销项',
                                    });
                                }
                            } catch (err: unknown) {
                                logger.warn('[FloorTrackerController] 撤销追踪修改失败:', err);
                                eventBus.emit('toast:show', {
                                    type: 'error',
                                    message: `撤销失败: ${
                                        err instanceof Error ? err.message : String(err || '未知错误')
                                    }`,
                                });
                            }
                        },
                    },
                });
            }
        } catch (err: unknown) {
            if (err instanceof DOMException && err.name === 'AbortError') {
                return;
            }
            if (err instanceof TaskDisabledError) {
                logger.info('[FloorTrackerController] 任务开关已关闭，自动追踪已跳过:', err.message);
                return;
            }
            if (err instanceof TaskChannelNotReadyError) {
                logger.warn('[FloorTrackerController] 纯文本模型未配置，自动追踪已跳过:', err.message);
                return;
            }
            if (err instanceof TaskPresetNotBoundError) {
                logger.warn('[FloorTrackerController] 任务未绑定提示词预设，自动追踪已跳过:', err.message);
                return;
            }
            logger.warn('[FloorTrackerController] 自动楼层追踪异常:', err);
        } finally {
            if (this.pendingAbortCtrl === controller) {
                this.pendingAbortCtrl = null;
            }
        }
    }

    /** 释放定时器与在途请求资源 */
    public dispose(): void {
        this.controllerGeneration += 1;
        this.clearDebounceTimer();
        this.abortInFlightRequest('插件已停用或卸载');
        this.floorsSinceLastTrack = 0;
        this.lastCountedMessageId = null;
    }

    /** 供单测与诊断观测当前累计状态 */
    public getPendingFloorCount(): number {
        return this.floorsSinceLastTrack;
    }
}

/** 全局默认楼层自动追踪控制器实例 */
export const floorTrackerController = new FloorTrackerController();
