/**
 * 消息楼层生图组件 UI 门面协调器 (MessageDecorator)。
 *
 * @remarks
 * 执行两阶段幂等渲染：
 * - 阶段 A：委托 `floorCoordinator` 读取宿主上下文、提取指令与档案并计算目标/任务计划；
 * - 阶段 B：通过 `floor-dom-locator`、`archive-capsule-renderer` 与 `slot-renderer` 幂等修补 DOM，
 *   并在异步读图期间若正文容器被外部脚本重绘时完成重绑定（含多指令前序插槽补挂）。
 */

import type {
    Disposable,
} from '../types';
import { validateCurrentPresetAssets } from '../../pipeline/asset-sync-coordinator';
import {
    buildFloorSlotKey,
    floorCoordinator,
    type FloorDecorationPlan,
} from '../../pipeline/floor-coordinator';
import { generationOrchestrator } from '../../pipeline/generation-orchestrator';
import {
    buildRegenerationSubmitSpec,
    type ReplayMode,
    type SeedMode,
    type InpaintOverrideInput,
} from '../../pipeline/regeneration-planner';
import { sessionLifecycle } from '../../pipeline/session-lifecycle';
import { settingsStore } from '../../store/settings-store';
import { eventBus, type TaskStatusEventData } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { imageActionPanel } from '../media/image-action-panel';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { openArchiveConfirmModal } from '../modal/archive-confirm-modal';
import { renderArchiveCapsules } from './archive-capsule-renderer';
import {
    ensureCommandSlotElement,
    FloorObserverController,
    getMessageTextContainer,
    lockPreviouslyDecoratedSlots,
    mountToSlot,
    purgeMessageFloorDom,
    resolveSlotElement,
    type ObservedFloorState,
} from './floor-dom-locator';
import { replaceCommandsWithFloorSlots } from './floor-helpers';
import { applyDisplaySettingsToContainer, FloorSlotRenderer } from './slot-renderer';
import type { ProviderType, SlotMountTarget } from '@types';

interface PendingScheduledDecoration {
    readonly clearEpoch: number;
    readonly generation: number;
    readonly promise: Promise<void>;
    readonly resolvers: Array<() => void>;
    readonly canProceed?: () => boolean;
    readonly beforeDecorate?: () => void;
}

export class MessageDecorator implements Disposable {
    private readonly observerController = new FloorObserverController();
    private readonly slotRenderer: FloorSlotRenderer;
    private readonly promptedArchiveKeys = new Set<string>();
    private readonly pendingArchiveConfirmations = new Set<number>();
    private readonly inFlightDecorations = new Map<number, Promise<void>>();
    private readonly messageGenerations = new Map<number, number>();
    private readonly pendingScheduledDecorations = new Map<number, PendingScheduledDecoration>();

    private clearEpoch = 0;
    private openActionSeq = 0;
    private isDisposed = false;
    private scanTimer: ReturnType<typeof setTimeout> | null = null;
    private scheduledFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private unbindEventListener: (() => void) | null = null;
    private intersectionObserver: IntersectionObserver | null = null;

    public constructor() {
        this.slotRenderer = new FloorSlotRenderer({
            getClearEpoch: () => this.clearEpoch,
            isDisposed: () => this.isDisposed,
            captureMessageToken: (messageId) => this.captureMessageToken(messageId),
            isMessageTokenValid: (messageId, token) => this.isMessageTokenValid(messageId, token),
            runSuppressed: (messageId, fn) => this.observerController.runSuppressed(messageId, fn),
            syncObservedNodesIfTarget: (messageId) => this.syncObservedNodesIfTarget(messageId),
            resolveOrEnsureSlotElement: (messageId, instructionIndex) =>
                this.ensureSlotElementInLiveDom(messageId, instructionIndex),
            openImageActionPanel: (messageId, instructionIndex, imageId, displayUrl) =>
                this.openImageActionPanel(messageId, instructionIndex, imageId, displayUrl),
        });
        this.bind();
    }

    /** 绑定或恢复内部事件监听（幂等，用于插件重新激活） */
    public bind(): void {
        this.isDisposed = false;
        if (!this.unbindEventListener) {
            this.listenEvents();
        }
    }

    private captureMessageToken(messageId: number): { clearEpoch: number; generation: number } {
        return {
            clearEpoch: this.clearEpoch,
            generation: this.messageGenerations.get(messageId) ?? 0,
        };
    }

    private isMessageTokenValid(
        messageId: number,
        token: { clearEpoch: number; generation: number }
    ): boolean {
        return (
            this.clearEpoch === token.clearEpoch &&
            (this.messageGenerations.get(messageId) ?? 0) === token.generation
        );
    }

    private bumpMessageGeneration(messageId: number): void {
        this.messageGenerations.set(messageId, (this.messageGenerations.get(messageId) ?? 0) + 1);
    }

    private syncObservedNodesIfTarget(messageId: number): void {
        this.observerController.syncExpectedNodesIfTarget(messageId, () =>
            this.slotRenderer.getElementGroups()
        );
    }

    private registerObservedFloor(
        chatId: string,
        messageId: number,
        swipeId: number,
        mesElement: HTMLElement,
        mesText: HTMLElement,
        shouldWatch: boolean
    ): void {
        this.observerController.registerObservedFloor({
            chatId,
            messageId,
            swipeId,
            mesElement,
            mesText,
            shouldWatch,
            getElementGroups: () => this.slotRenderer.getElementGroups(),
            onCheckNeedsRecovery: (observed) => this.needsObserverRecovery(observed),
            onRecover: (observed) => {
                void this.performObserverRecovery(observed);
            },
        });
    }

    private needsObserverRecovery(observedState: ObservedFloorState): boolean {
        if (this.isDisposed || !settingsStore.get('enabled')) {
            return false;
        }
        const check = floorCoordinator.isObservedFloorStillValid(
            observedState.chatId,
            observedState.messageId,
            observedState.swipeId
        );
        if (!check.valid || !check.rawMes) {
            return false;
        }
        const liveInfo = getMessageTextContainer(observedState.messageId);
        const liveMesDom = liveInfo?.messageDom ?? null;
        const liveMesText = liveInfo?.mesText ?? null;
        const hasContainerReplaced =
            !observedState.mesElement.isConnected ||
            !observedState.mesText.isConnected ||
            (liveMesDom !== null && liveMesDom !== observedState.mesElement) ||
            (liveMesText !== null && liveMesText !== observedState.mesText);
        let hasDetachedPluginNode = hasContainerReplaced;
        if (!hasDetachedPluginNode) {
            for (const node of observedState.expectedNodes) {
                if (!node.isConnected || !observedState.mesText.contains(node)) {
                    hasDetachedPluginNode = true;
                    break;
                }
            }
        }
        if (!hasDetachedPluginNode) {
            return false;
        }
        return floorCoordinator.hasDecoratableContent(check.rawMes);
    }

    private async performObserverRecovery(observed: ObservedFloorState): Promise<void> {
        if (this.isDisposed || !settingsStore.get('enabled')) {
            return;
        }
        if (this.observerController.getObservedFloor(observed.messageId) !== observed) {
            return;
        }

        const inFlight = this.inFlightDecorations.get(observed.messageId);
        if (inFlight) {
            await inFlight.catch(() => undefined);
            if (
                this.isDisposed ||
                this.observerController.getObservedFloor(observed.messageId) !== observed
            ) {
                return;
            }
        }

        const beforeCheck = floorCoordinator.isObservedFloorStillValid(
            observed.chatId,
            observed.messageId,
            observed.swipeId
        );
        if (!beforeCheck.valid) {
            return;
        }

        await this.scheduleDecorateMessage(observed.messageId);

        const afterCheck = floorCoordinator.isObservedFloorStillValid(
            observed.chatId,
            observed.messageId,
            observed.swipeId
        );
        if (this.isDisposed || !afterCheck.valid) {
            return;
        }

        if (
            settingsStore.get('enabled') &&
            settingsStore.get('autoGenerate') &&
            !this.pendingArchiveConfirmations.has(observed.messageId) &&
            !this.observerController.stabilityWaitMessages.has(observed.messageId) &&
            floorCoordinator.matchesPendingAutoGenerate(
                observed.chatId,
                observed.messageId,
                observed.swipeId
            )
        ) {
            this.triggerReadyButtons(observed.messageId);
        }
    }

    /** 等待目标 AI 楼层完成宿主生成并达到正文 DOM 稳定状态 */
    public waitForFloorDomStable(
        messageId: number,
        options?: {
            quietMs?: number;
            maxWaitMs?: number;
            signal?: AbortSignal;
            isAborted?: () => boolean;
            isHostGenerating?: () => boolean;
            waitForGenerationEnd?: () => Promise<void>;
        }
    ): Promise<boolean> {
        return this.observerController.waitForFloorDomStable(messageId, {
            ...options,
            isDisposed: this.isDisposed,
        });
    }

    /** 记录指定楼层与分支的一次性待自动生图意图 */
    public markPendingAutoGenerate(chatId: string, messageId: number, swipeId: number): void {
        floorCoordinator.markPendingAutoGenerate(chatId, messageId, swipeId);
    }

    /** 清除指定楼层（或全部）待自动生图标记 */
    public clearPendingAutoGenerate(messageId?: number): void {
        floorCoordinator.clearPendingAutoGenerate(messageId);
    }

    private listenEvents(): void {
        const unbindImageReady = eventBus.on('image:ready', async ({ imageId, destination, target }) => {
            if (destination === 'gallery' || !target || !floorCoordinator.isTargetActiveInHost(target)) {
                return;
            }
            const swipeId = target.swipeId ?? 0;
            const slotEntry = sessionLifecycle.getSlotEntry({ ...target, swipeId });
            await this.renderImageToFloor(
                target.messageId,
                imageId,
                target.instructionIndex,
                slotEntry?.imageUrl,
                target.chatId,
                swipeId
            );

            const buttonKey = buildFloorSlotKey(
                target.chatId,
                target.messageId,
                swipeId,
                target.instructionIndex
            );
            const button = this.slotRenderer.activeButtons.get(buttonKey);
            if (button) {
                const hideButtonOnDone = settingsStore.get('ui')?.floorButton?.hideOnDone ?? false;
                if (hideButtonOnDone) {
                    button.element.style.display = 'none';
                }
                button.setState('done');
            }
        });

        const unbindTaskStatus = eventBus.on('task:status', (eventData: TaskStatusEventData) => {
            if (!eventData.task || eventData.task.destination === 'gallery') {
                return;
            }
            const target = eventData.task.target;
            if (!target || !floorCoordinator.isTargetActiveInHost(target)) {
                return;
            }

            const swipeId = target.swipeId ?? 0;
            const buttonKey = buildFloorSlotKey(
                target.chatId,
                target.messageId,
                swipeId,
                target.instructionIndex
            );
            const button = this.slotRenderer.activeButtons.get(buttonKey);
            if (!button) {
                return;
            }

            if (eventData.status === 'failed') {
                button.element.style.display = '';
                button.setState('error', '生成失败，点击重试');
                this.removeSkeleton(target.messageId, target.instructionIndex, target.chatId, swipeId);
                const container = this.slotRenderer.activeImageContainers.get(buttonKey);
                container
                    ?.querySelector('.da-floor-image')
                    ?.classList.remove('da-floor-image--regenerating');
                if (eventData.task.error) {
                    Toast.error('生图任务失败，请点击重试或在「日志与统计」查看详情');
                }
            } else if (eventData.status === 'cancelled') {
                const container = this.slotRenderer.activeImageContainers.get(buttonKey);
                const hasImage = Boolean(container?.querySelector('.da-floor-image'));
                if (!hasImage) {
                    button.element.style.display = '';
                }
                button.setState(hasImage ? 'done' : 'ready');
                this.removeSkeleton(target.messageId, target.instructionIndex, target.chatId, swipeId);
                container
                    ?.querySelector('.da-floor-image')
                    ?.classList.remove('da-floor-image--regenerating');
                if (!eventData.silentToast) {
                    Toast.info('生图任务已取消');
                }
            } else if (eventData.status === 'generating') {
                button.setState('generating');
            } else if (eventData.status === 'pending') {
                button.setState('pending');
            }
        });

        const unbindFavChanged = eventBus.on('image:favorite-changed', ({ imageId, favorited }) => {
            for (const slotState of this.slotRenderer.activeSlotStates.values()) {
                if (slotState.imageId === imageId) {
                    slotState.favorited = favorited;
                    slotState.syncFavUI(favorited);
                }
            }
        });

        const unbindImageDeleted = eventBus.on('image:deleted', ({ imageId }) => {
            this.handleImageDeleted(imageId);
        });

        let lastHideOnDone = settingsStore.get('ui')?.floorButton?.hideOnDone ?? false;
        const isDecoratorRelevantKey = (key: string): boolean =>
            key === 'enabled' || key === 'autoGenerate' || key === 'ui' || key.startsWith('ui.');

        const unbindSettingsUpdated = eventBus.on('settings:updated', (payload) => {
            const payloadKey = typeof payload?.key === 'string' && payload.key ? payload.key : undefined;
            const payloadKeys = Array.isArray(payload?.keys) ? payload.keys : undefined;
            const isFullUpdate =
                !payload ||
                Boolean(payload.isReset) ||
                (!payloadKey && (!payloadKeys || payloadKeys.length === 0));
            const touchesDecorator =
                isFullUpdate ||
                (payloadKey !== undefined && isDecoratorRelevantKey(payloadKey)) ||
                Boolean(payloadKeys && payloadKeys.some(isDecoratorRelevantKey));
            if (!touchesDecorator) {
                return;
            }

            const enabled = settingsStore.get('enabled');
            const uiConfig = settingsStore.get('ui');
            const hideButtonOnDone = uiConfig?.floorButton?.hideOnDone ?? false;

            if (!enabled) {
                lastHideOnDone = hideButtonOnDone;
                this.observerController.disconnect();
                floorCoordinator.clearPendingAutoGenerate();
                return;
            }
            if (!settingsStore.get('autoGenerate')) {
                floorCoordinator.clearPendingAutoGenerate();
            }
            const displayCfg = uiConfig?.imageDisplay;
            for (const container of this.slotRenderer.activeImageContainers.values()) {
                applyDisplaySettingsToContainer(container, displayCfg);
            }

            for (const [slotKey, button] of this.slotRenderer.activeButtons.entries()) {
                const slotState = this.slotRenderer.activeSlotStates.get(slotKey);
                if (!slotState || !this.slotRenderer.activeImageContainers.has(slotKey)) {
                    continue;
                }
                const activeTask = generationOrchestrator.getActiveTaskByTarget(slotState.target);
                if (!activeTask && button.getState?.() !== 'error') {
                    button.element.style.display = hideButtonOnDone ? 'none' : '';
                }
            }

            if (lastHideOnDone && !hideButtonOnDone) {
                this.scheduleScanAllMessages(50);
            }
            lastHideOnDone = hideButtonOnDone;
        });

        this.unbindEventListener = () => {
            unbindImageReady();
            unbindTaskStatus();
            unbindFavChanged();
            unbindImageDeleted();
            unbindSettingsUpdated();
        };
    }

    /** 检测指定楼层是否包含角色或服装档案，并在满足自动检测条件时弹出即时确认面板 */
    public inspectAndShowArchiveModal(
        messageId: number,
        options?: { onFinished?: () => void }
    ): boolean {
        const pending = floorCoordinator.resolvePendingArchivesForModal(messageId);
        if (!pending) {
            return false;
        }
        const { signature, archives } = pending;
        if (!this.promptedArchiveKeys.has(signature)) {
            if (this.promptedArchiveKeys.size >= 200) {
                const first = this.promptedArchiveKeys.values().next().value;
                if (first) {
                    this.promptedArchiveKeys.delete(first);
                }
            }
            this.promptedArchiveKeys.add(signature);
            this.pendingArchiveConfirmations.add(messageId);

            let finishedCalled = false;
            const finishOnce = () => {
                if (finishedCalled) return;
                finishedCalled = true;
                this.pendingArchiveConfirmations.delete(messageId);
                options?.onFinished?.();
            };

            const sampleNames = archives
                .slice(0, 3)
                .map((a) => a.name)
                .join('、');
            const suffix = archives.length > 3 ? ` 等共 ${archives.length} 条` : '';

            void ConfirmDialog.confirm({
                title: '检测到素材档案',
                message: `当前消息中检测到 ${sampleNames}${suffix}，是否导入或更新至素材库？`,
                confirmText: '检视并导入',
                cancelText: '忽略',
            }).then((confirmed) => {
                if (confirmed) {
                    openArchiveConfirmModal({
                        items: archives,
                        onConfirmed: finishOnce,
                        onClose: finishOnce,
                    });
                } else {
                    finishOnce();
                }
            });
            return true;
        }
        return false;
    }

    private cancelScheduledDecoration(messageId?: number): void {
        if (typeof messageId === 'number') {
            const entry = this.pendingScheduledDecorations.get(messageId);
            if (entry) {
                this.pendingScheduledDecorations.delete(messageId);
                for (const resolve of entry.resolvers) {
                    resolve();
                }
            }
            return;
        }

        if (this.scheduledFlushTimer !== null) {
            clearTimeout(this.scheduledFlushTimer);
            this.scheduledFlushTimer = null;
        }
        if (this.pendingScheduledDecorations.size > 0) {
            const allEntries = Array.from(this.pendingScheduledDecorations.values());
            this.pendingScheduledDecorations.clear();
            for (const entry of allEntries) {
                for (const resolve of entry.resolvers) {
                    resolve();
                }
            }
        }
    }

    private flushScheduledDecorations(): void {
        if (this.pendingScheduledDecorations.size === 0) {
            return;
        }
        const entries = Array.from(this.pendingScheduledDecorations.entries());
        this.pendingScheduledDecorations.clear();

        for (const [messageId, entry] of entries) {
            const finish = () => {
                for (const resolve of entry.resolvers) {
                    resolve();
                }
            };
            const currentGeneration = this.messageGenerations.get(messageId) ?? 0;
            if (
                this.isDisposed ||
                entry.clearEpoch !== this.clearEpoch ||
                entry.generation !== currentGeneration
            ) {
                finish();
                continue;
            }
            if (entry.canProceed && !entry.canProceed()) {
                finish();
                continue;
            }
            try {
                entry.beforeDecorate?.();
            } catch (err) {
                logger.error(`楼层前置渲染校验异常 [#${messageId}]:`, err);
            }
            void this.decorateMessage(messageId)
                .catch((err) => {
                    logger.error(`楼层合批渲染异常 [#${messageId}]:`, err);
                })
                .finally(finish);
        }
    }

    /**
     * 按 messageId 将楼层装修请求合并至下一事件循环，待宿主同帧同步重绘脚本落地后统一装修。
     */
    public scheduleDecorateMessage(
        messageId: number,
        options?: {
            readonly canProceed?: () => boolean;
            readonly beforeDecorate?: () => void;
        }
    ): Promise<void> {
        if (this.isDisposed || typeof document === 'undefined') {
            return Promise.resolve();
        }
        const clearEpoch = this.clearEpoch;
        const generation = this.messageGenerations.get(messageId) ?? 0;
        const existing = this.pendingScheduledDecorations.get(messageId);
        if (
            existing &&
            existing.clearEpoch === clearEpoch &&
            existing.generation === generation &&
            !options?.canProceed &&
            !options?.beforeDecorate
        ) {
            return existing.promise;
        }
        if (existing) {
            this.pendingScheduledDecorations.delete(messageId);
            for (const resolve of existing.resolvers) {
                resolve();
            }
        }

        const resolvers: Array<() => void> = [];
        const promise = new Promise<void>((resolve) => {
            resolvers.push(resolve);
        });
        this.pendingScheduledDecorations.set(messageId, {
            clearEpoch,
            generation,
            promise,
            resolvers,
            canProceed: options?.canProceed,
            beforeDecorate: options?.beforeDecorate,
        });

        if (this.scheduledFlushTimer === null) {
            this.scheduledFlushTimer = setTimeout(() => {
                this.scheduledFlushTimer = null;
                this.flushScheduledDecorations();
            }, 0);
        }

        return promise;
    }

    /** 扫描并处理指定 ID 的消息楼层（单飞合并重入） */
    public decorateMessage(messageId: number): Promise<void> {
        const inFlight = this.inFlightDecorations.get(messageId);
        if (inFlight) {
            return inFlight;
        }

        let decorationPromise!: Promise<void>;
        decorationPromise = (async () => {
            try {
                await this.performDecorateMessage(messageId);
            } finally {
                if (this.inFlightDecorations.get(messageId) === decorationPromise) {
                    this.inFlightDecorations.delete(messageId);
                }
            }
        })();

        this.inFlightDecorations.set(messageId, decorationPromise);
        return decorationPromise;
    }

    /** 同步楼层正文中的档案胶囊与指令内联插槽（首次渲染与异步重绘恢复共用） */
    private syncFloorDomSkeleton(
        targetContainer: HTMLElement,
        plan: FloorDecorationPlan,
        suppress: (fn: () => void) => void
    ): Map<number, HTMLElement> {
        let slotsMap = new Map<number, HTMLElement>();
        suppress(() => {
            renderArchiveCapsules({
                container: targetContainer,
                archives: plan.archives,
                extractionCfg: plan.extractionCfg,
                onBadgeClick: (items) => {
                    openArchiveConfirmModal({ items });
                },
            });

            if (plan.commands.length === 0) {
                for (const slot of targetContainer.querySelectorAll(
                    '.da-floor-action-wrapper, .da-floor-image-container, .da-floor-image-skeleton, .da-floor-slot'
                )) {
                    slot.remove();
                }
                return;
            }

            slotsMap = replaceCommandsWithFloorSlots(targetContainer, plan.commands);
        });
        return slotsMap;
    }

    /** 解析实时 DOM 插槽；若正文被外部脚本重绘丢失，按最新计划重构整层骨架并回挂既有视觉/按钮组件 */
    private ensureSlotElementInLiveDom(
        messageId: number,
        instructionIndex: number
    ): HTMLElement | null {
        const directSlot = resolveSlotElement(messageId, instructionIndex);
        if (directSlot) {
            return directSlot;
        }

        const liveInfo = getMessageTextContainer(messageId);
        const freshPlan = floorCoordinator.planMessageDecoration(messageId);
        if (
            !liveInfo ||
            !freshPlan ||
            !freshPlan.slotPlans.some((p) => p.instructionIndex === instructionIndex)
        ) {
            return null;
        }

        const liveTextContainer = liveInfo.mesText;
        const suppress = (fn: () => void) => this.observerController.runSuppressed(messageId, fn);
        const replacedSlots = this.syncFloorDomSkeleton(liveTextContainer, freshPlan, suppress);
        let targetSlot: HTMLElement | null = null;

        suppress(() => {
            for (const slotPlan of freshPlan.slotPlans) {
                const idx = slotPlan.instructionIndex;
                const slotEl = ensureCommandSlotElement(
                    liveTextContainer,
                    replacedSlots,
                    idx,
                    suppress
                );
                if (idx === instructionIndex) {
                    targetSlot = slotEl;
                }

                const existingImgContainer = this.slotRenderer.activeImageContainers.get(
                    slotPlan.slotKey
                );
                if (existingImgContainer) {
                    mountToSlot(slotEl, existingImgContainer, 'visual');
                    if (slotPlan.activeTask) {
                        existingImgContainer
                            .querySelector('.da-floor-image')
                            ?.classList.add('da-floor-image--regenerating');
                    }
                } else {
                    const existingSkeleton = this.slotRenderer.activeSkeletons.get(slotPlan.slotKey);
                    if (existingSkeleton) {
                        mountToSlot(slotEl, existingSkeleton, 'visual');
                    }
                }

                const existingButton = this.slotRenderer.activeButtons.get(slotPlan.slotKey);
                if (existingButton) {
                    const shouldHide = Boolean(
                        existingImgContainer && freshPlan.hideButtonOnDone && !slotPlan.activeTask
                    );
                    existingButton.element.style.display = shouldHide ? 'none' : '';
                    mountToSlot(slotEl, existingButton.element, 'button');
                }
            }
        });

        return targetSlot;
    }

    private async performDecorateMessage(messageId: number): Promise<void> {
        if (this.isDisposed || typeof document === 'undefined') {
            return;
        }
        const plan = floorCoordinator.planMessageDecoration(messageId);
        if (!plan) {
            return;
        }
        const containerInfo = getMessageTextContainer(messageId);
        if (!containerInfo) {
            return;
        }

        const targetContainer = containerInfo.mesText;
        const token = this.captureMessageToken(messageId);
        const suppress = (fn: () => void) => this.observerController.runSuppressed(messageId, fn);
        const slotsMap = this.syncFloorDomSkeleton(targetContainer, plan, suppress);

        if (plan.commands.length === 0) {
            if (floorCoordinator.matchesPendingAutoGenerate(plan.chatId, messageId, plan.swipeId)) {
                floorCoordinator.clearPendingAutoGenerate(messageId);
            }
            this.registerObservedFloor(
                plan.chatId,
                messageId,
                plan.swipeId,
                containerInfo.messageDom,
                targetContainer,
                plan.archives.length > 0
            );
            return;
        }

        let hasReadySlot = false;
        for (const slotPlan of plan.slotPlans) {
            const { cmd, target, slotKey, slotEntry, activeTask } = slotPlan;
            const hasSlotEntry = Boolean(slotEntry?.imageId || slotEntry?.imageUrl);

            let liveMesText = getMessageTextContainer(messageId)?.mesText ?? targetContainer;
            let slotElement = ensureCommandSlotElement(
                liveMesText,
                slotsMap,
                cmd.instructionIndex,
                suppress
            );

            let hasRenderedImage = false;
            if (hasSlotEntry) {
                await this.slotRenderer.renderImage(
                    messageId,
                    slotEntry!.imageId,
                    cmd.instructionIndex,
                    slotEntry!.imageUrl,
                    plan.chatId,
                    plan.swipeId
                );
                if (!this.isMessageTokenValid(messageId, token)) {
                    return;
                }
                liveMesText = getMessageTextContainer(messageId)?.mesText ?? liveMesText;
                slotElement = ensureCommandSlotElement(
                    liveMesText,
                    slotsMap,
                    cmd.instructionIndex,
                    suppress
                );
                hasRenderedImage = this.slotRenderer.activeImageContainers.has(slotKey);
                if (hasRenderedImage && activeTask) {
                    slotElement
                        .querySelector('.da-floor-image')
                        ?.classList.add('da-floor-image--regenerating');
                }
            } else if (activeTask) {
                this.renderSkeletonToFloor(
                    messageId,
                    cmd.instructionIndex,
                    plan.chatId,
                    plan.swipeId
                );
            }

            if (!hasRenderedImage && !activeTask) {
                hasReadySlot = true;
            }

            this.slotRenderer.mountActionButtonForSlot({
                chatId: plan.chatId,
                messageId,
                swipeId: plan.swipeId,
                target,
                cmd,
                slotKey,
                slotElement,
                hasRenderedImage,
                activeTask,
                hideButtonOnDone: plan.hideButtonOnDone,
            });
        }

        if (
            !hasReadySlot &&
            floorCoordinator.matchesPendingAutoGenerate(plan.chatId, messageId, plan.swipeId)
        ) {
            floorCoordinator.clearPendingAutoGenerate(messageId);
        }

        const finalInfo = getMessageTextContainer(messageId);
        const finalMesDom = finalInfo?.messageDom ?? containerInfo.messageDom;
        const finalMesText = finalInfo?.mesText ?? targetContainer;
        this.registerObservedFloor(
            plan.chatId,
            messageId,
            plan.swipeId,
            finalMesDom,
            finalMesText,
            true
        );
    }

    /** 触发指定楼层中所有就绪状态生图按钮的原生点击事件 */
    public triggerReadyButtons(messageId: number): void {
        const messageDom = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
        if (!messageDom) {
            return;
        }

        const buttons = messageDom.querySelectorAll<HTMLButtonElement>('.da-floor-action-btn');
        if (buttons.length > 0) {
            floorCoordinator.clearPendingAutoGenerate(messageId);
        }
        for (const btn of buttons) {
            if (btn.getAttribute('data-state') === 'ready') {
                btn.click();
            }
        }
    }

    public renderSkeletonToFloor(
        messageId: number,
        instructionIndex = 0,
        chatId?: string,
        swipeId?: number
    ): void {
        this.slotRenderer.renderSkeleton(messageId, instructionIndex, chatId, swipeId);
    }

    public removeSkeleton(
        messageId: number,
        instructionIndex = 0,
        chatId?: string,
        swipeId?: number
    ): void {
        this.slotRenderer.removeSkeleton(messageId, instructionIndex, chatId, swipeId);
    }

    public async renderImageToFloor(
        messageId: number,
        imageId?: string,
        instructionIndex = 0,
        serverImageUrl?: string,
        chatId?: string,
        swipeId?: number
    ): Promise<void> {
        if (
            typeof document !== 'undefined' &&
            !resolveSlotElement(messageId, instructionIndex)
        ) {
            const plan = floorCoordinator.planMessageDecoration(messageId);
            if (plan?.slotPlans.some((p) => p.instructionIndex === instructionIndex)) {
                await this.decorateMessage(messageId);
            }
        }
        return this.slotRenderer.renderImage(
            messageId,
            imageId,
            instructionIndex,
            serverImageUrl,
            chatId,
            swipeId
        );
    }

    /** 打开楼层图像编辑与操作面板 */
    public async openImageActionPanel(
        messageId: number,
        instructionIndex: number,
        imageId?: string,
        displayUrl?: string
    ): Promise<void> {
        if (this.isDisposed) return;
        const seq = ++this.openActionSeq;
        const { imageStorage } = await import('../../store/image-storage');
        const record = imageId ? await imageStorage.getImageRecord(imageId) : undefined;
        if (this.isDisposed || seq !== this.openActionSeq) return;
        const coords = floorCoordinator.resolveSlotCoordinates(messageId);
        const rawPrompt = floorCoordinator.extractSlotRawPrompt(messageId, instructionIndex);

        imageActionPanel.open({
            source: 'floor',
            messageId,
            instructionIndex,
            imageId,
            imageUrl: displayUrl,
            prompt: record?.metadata?.rawPrompt || rawPrompt || '',
            negativePrompt: record?.metadata?.rawNegativePrompt ?? '',
            record,
            defaultReplayMode: 'current',
            onSubmitRegenerate: async (decision) => {
                return await this.submitFloorRegenWithSpec(
                    {
                        chatId: coords.chatId,
                        messageId,
                        swipeId: coords.swipeId,
                        instructionIndex,
                    },
                    {
                        record,
                        fallbackRawPrompt: rawPrompt,
                        fallbackRawNegativePrompt: record?.metadata?.rawNegativePrompt,
                        replayMode: decision.replayMode,
                        seedMode: decision.seedMode,
                        editedPrompt: decision.prompt,
                        editedNegativePrompt: decision.negativePrompt,
                    }
                );
            },
            onSubmitInpaint: async (inpaintData, decision) => {
                return await this.submitFloorRegenWithSpec(
                    {
                        chatId: coords.chatId,
                        messageId,
                        swipeId: coords.swipeId,
                        instructionIndex,
                    },
                    {
                        record,
                        fallbackRawPrompt: rawPrompt,
                        fallbackRawNegativePrompt: record?.metadata?.rawNegativePrompt,
                        replayMode: decision.replayMode,
                        seedMode: decision.seedMode,
                        editedPrompt: inpaintData.prompt,
                        editedNegativePrompt: inpaintData.negativePrompt,
                        inpaint: {
                            initImage: inpaintData.initImage,
                            maskImage: inpaintData.maskImage,
                            width: inpaintData.width,
                            height: inpaintData.height,
                            denoiseStrength: inpaintData.denoiseStrength,
                            maskBlur: inpaintData.maskBlur,
                        },
                    }
                );
            },
        });
    }

    /** 处理宿主候选分支滑动切换 */
    public async handleMessageSwiped(
        messageId: number,
        swipeId?: number,
        options?: { skipSwipeCancel?: boolean; preserveFloorSlots?: boolean }
    ): Promise<void> {
        const { cancelledCount } = floorCoordinator.processSwipeChange(
            messageId,
            swipeId,
            options
        );
        if (cancelledCount > 0) {
            Toast.info(`已取消上一分支的 ${cancelledCount} 个未完成生图任务`);
        }

        this.handleMessageDeleted(
            messageId,
            options?.preserveFloorSlots ? { preserveFloorSlots: true } : undefined
        );
        await this.scheduleDecorateMessage(messageId);
    }

    /** 处理消息正文重新编辑事件（基于协调器内部数据源判定结构变更，不查询已被清空的 DOM） */
    public async handleMessageEdited(messageId: number): Promise<void> {
        const { isStructureChanged } = floorCoordinator.evaluateAndHandleMessageEdit(messageId);

        this.handleMessageDeleted(
            messageId,
            isStructureChanged ? undefined : { preserveFloorSlots: true }
        );
        await this.scheduleDecorateMessage(messageId);
        if (!this.isDisposed) {
            this.inspectAndShowArchiveModal(messageId);
        }
    }

    /** 宿主生成结束或中断回滚后校验末条 AI 楼层，若有效分支缺少渲染容器则补触发装饰 */
    public restoreLatestAiFloorIfMissingSlots(): void {
        if (
            this.isDisposed ||
            typeof document === 'undefined' ||
            !settingsStore.get('enabled')
        ) {
            return;
        }
        const candidate = floorCoordinator.findLatestAiFloorDecorationCandidate();
        if (!candidate) {
            return;
        }
        if (
            this.inFlightDecorations.has(candidate.messageId) ||
            this.pendingScheduledDecorations.has(candidate.messageId)
        ) {
            return;
        }
        const textContainer = getMessageTextContainer(candidate.messageId)?.mesText;
        if (!textContainer) {
            return;
        }
        const missingCommandSlots =
            candidate.expectCommandSlots &&
            textContainer.querySelectorAll('.da-floor-slot').length === 0;
        const missingArchiveBadges =
            candidate.expectArchiveBadges && !textContainer.querySelector('.da-floor-archive-badges');
        if (missingCommandSlots || missingArchiveBadges) {
            void this.scheduleDecorateMessage(candidate.messageId);
        }
    }

    /** 宿主删除消息后释放并同步其余幸存楼层 DOM */
    public async resyncAfterMessageDeleted(): Promise<void> {
        const { previouslyDecoratedEls, unlockHeights } = lockPreviouslyDecoratedSlots();

        try {
            this.clearCurrentButtons({ preserveFloorSlots: true });
            const syncEpoch = this.clearEpoch;
            await this.scanAllMessages();

            if (
                this.isDisposed ||
                this.clearEpoch !== syncEpoch ||
                typeof document === 'undefined' ||
                !settingsStore.get('enabled')
            ) {
                return;
            }

            const resyncTasks: Promise<void>[] = [];
            for (const mesEl of previouslyDecoratedEls) {
                if (!mesEl.isConnected) {
                    continue;
                }
                this.intersectionObserver?.unobserve(mesEl);
                const mesIdAttr = mesEl.getAttribute('mesid');
                if (mesIdAttr !== null) {
                    const messageId = parseInt(mesIdAttr, 10);
                    if (!Number.isNaN(messageId)) {
                        resyncTasks.push(
                            this.decorateMessage(messageId).catch(() => {
                                // 单个楼层重同步失败不阻断其余楼层恢复
                            })
                        );
                    }
                }
            }
            await Promise.all(resyncTasks);
        } finally {
            unlockHeights();
        }
    }

    /** 清理指定楼层或全部楼层的所有已挂载按钮与容器实例 */
    public handleMessageDeleted(
        messageId?: number,
        options?: { preserveFloorSlots?: boolean }
    ): void {
        if (typeof messageId !== 'number') {
            this.clearCurrentButtons(options);
            return;
        }

        this.bumpMessageGeneration(messageId);
        this.cancelScheduledDecoration(messageId);
        this.inFlightDecorations.delete(messageId);
        floorCoordinator.clearPendingAutoGenerate(messageId);
        this.pendingArchiveConfirmations.delete(messageId);
        this.observerController.unregisterFloor(messageId);

        this.slotRenderer.purgeMessageSlots(messageId);
        purgeMessageFloorDom(
            messageId,
            (fn) => this.observerController.runSuppressed(messageId, fn),
            options
        );
    }

    public handleImageDeleted(imageId: string): void {
        this.slotRenderer.handleImageDeleted(imageId);
    }

    public getActiveButtonCount(): number {
        return this.slotRenderer.activeButtons.size;
    }

    public getActiveContainerCount(): number {
        return this.slotRenderer.activeImageContainers.size;
    }

    public getActiveSkeletonCount(): number {
        return this.slotRenderer.activeSkeletons.size;
    }

    public clearCurrentButtons(options?: { preserveFloorSlots?: boolean }): void {
        this.clearEpoch += 1;
        this.cancelScheduledDecoration();
        this.observerController.clearAllState();
        floorCoordinator.clearPendingAutoGenerate();
        this.pendingArchiveConfirmations.clear();
        this.messageGenerations.clear();
        this.inFlightDecorations.clear();
        if (this.intersectionObserver) {
            this.intersectionObserver.disconnect();
            this.intersectionObserver = null;
        }

        this.slotRenderer.clearAll(options);
        this.promptedArchiveKeys.clear();
    }

    public scheduleScanAllMessages(delayMs = 200): void {
        if (this.isDisposed) {
            return;
        }
        if (this.scanTimer !== null) {
            clearTimeout(this.scanTimer);
            this.scanTimer = null;
        }

        this.scanTimer = setTimeout(() => {
            this.scanTimer = null;
            void this.scanAllMessages();
        }, delayMs);
    }

    public async scanAllMessages(): Promise<void> {
        if (typeof document === 'undefined' || !settingsStore.get('enabled')) {
            return;
        }

        const messageDoms = document.querySelectorAll('#chat .mes[mesid]');
        if (messageDoms.length === 0) {
            return;
        }

        if (typeof IntersectionObserver !== 'undefined') {
            if (this.intersectionObserver) {
                this.intersectionObserver.disconnect();
            }
            this.intersectionObserver = new IntersectionObserver(
                (entries) => {
                    for (const entry of entries) {
                        if (entry.isIntersecting) {
                            const target = entry.target as HTMLElement;
                            this.intersectionObserver?.unobserve(target);
                            const mesIdAttr = target.getAttribute('mesid');
                            if (mesIdAttr !== null) {
                                const messageId = parseInt(mesIdAttr, 10);
                                if (!Number.isNaN(messageId)) {
                                    void this.decorateMessage(messageId);
                                }
                            }
                        }
                    }
                },
                { root: null, rootMargin: '200px 0px' }
            );

            for (let i = 0; i < messageDoms.length; i++) {
                this.intersectionObserver.observe(messageDoms[i]);
            }
            return;
        }

        for (let i = 0; i < messageDoms.length; i++) {
            const mesIdAttr = messageDoms[i].getAttribute('mesid');
            if (mesIdAttr !== null) {
                const messageId = parseInt(mesIdAttr, 10);
                if (!Number.isNaN(messageId)) {
                    await this.decorateMessage(messageId);
                }
            }
        }
    }

    /** 依据重绘决策构建规范提交参数并回传至楼层队列（同时支持原参数复现与当前配置重绘） */
    private async submitFloorRegenWithSpec(
        target: SlotMountTarget,
        options: {
            record?: import('@types').StoredImageRecord;
            fallbackRawPrompt?: string;
            fallbackRawNegativePrompt?: string;
            replayMode: ReplayMode;
            seedMode: SeedMode;
            editedPrompt: string;
            editedNegativePrompt?: string;
            inpaint?: InpaintOverrideInput;
        }
    ): Promise<boolean> {
        let spec: ReturnType<typeof buildRegenerationSubmitSpec>;
        try {
            spec = buildRegenerationSubmitSpec(options);
        } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error(`[MessageDecorator] 楼层重绘参数校验阻断: ${msg}`);
            Toast.error(msg);
            return false;
        }
        const targetProvider =
            spec.providerType ?? (settingsStore.get('activeProvider') as ProviderType);

        if (options.replayMode === 'current') {
            const check = validateCurrentPresetAssets(targetProvider);
            if (!check.valid) {
                const confirmed = await ConfirmDialog.confirm({
                    title: '模型缺失确认',
                    message: `当前生图参数预设引用的部分模型未在服务端检测到：\n- ${check.missing.join('\n- ')}\n\n是否仍继续尝试生图？`,
                    confirmText: '继续生图',
                    cancelText: '取消',
                });
                if (!confirmed) {
                    return false;
                }
            }
        }

        const extraParams: Record<string, unknown> = { ...(spec.parameters ?? {}) };
        if (spec.sourceImage !== undefined) {
            extraParams.sourceImage = spec.sourceImage;
        }
        if (spec.maskImage !== undefined) {
            extraParams.maskImage = spec.maskImage;
        }

        return await this.submitSlotTaskWithFeedback(target, {
            rawPrompt: spec.rawPrompt,
            negativePrompt: spec.parameters?.negativePrompt as string | undefined,
            providerType: targetProvider,
            sourceImageId: spec.sourceImageId,
            extraParams: Object.keys(extraParams).length > 0 ? extraParams : undefined,
        });
    }

    /** 公共楼层提交与视觉反馈封装 */
    private async submitSlotTaskWithFeedback(
        target: SlotMountTarget,
        submitArgs: Omit<Parameters<typeof floorCoordinator.submitSlotTask>[0], 'target'>
    ): Promise<boolean> {
        const swipeId = target.swipeId ?? 0;
        const containerKey = buildFloorSlotKey(
            target.chatId,
            target.messageId,
            swipeId,
            target.instructionIndex
        );
        const container = this.slotRenderer.activeImageContainers.get(containerKey);
        const imgEl = container?.querySelector('.da-floor-image');
        if (imgEl) {
            imgEl.classList.add('da-floor-image--regenerating');
        } else {
            this.renderSkeletonToFloor(
                target.messageId,
                target.instructionIndex,
                target.chatId,
                swipeId
            );
        }

        try {
            await floorCoordinator.submitSlotTask({
                target,
                ...submitArgs,
            });
            return true;
        } catch (err: unknown) {
            const errMessage = err instanceof Error ? err.message : String(err);
            logger.error(`[MessageDecorator] 重新生成任务提交失败: ${errMessage}`);
            this.removeSkeleton(target.messageId, target.instructionIndex, target.chatId, swipeId);
            imgEl?.classList.remove('da-floor-image--regenerating');
            Toast.error('重新生成任务提交失败，请前往「日志与统计」查看详情');
            return false;
        }
    }

    /** 释放所有已挂载的楼层组件与事件监听 */
    public dispose(): void {
        this.isDisposed = true;
        this.openActionSeq += 1;
        this.cancelScheduledDecoration();
        if (this.scanTimer !== null) {
            clearTimeout(this.scanTimer);
            this.scanTimer = null;
        }
        if (this.unbindEventListener) {
            this.unbindEventListener();
            this.unbindEventListener = null;
        }
        this.clearCurrentButtons();
        imageActionPanel.dispose();
    }
}

/** 全局楼层消息装饰器单例 */
export const messageDecorator = new MessageDecorator();
