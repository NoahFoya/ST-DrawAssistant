/**
 * 消息楼层生图组件 UI 门面协调器 (`MessageDecorator`)。
 *
 * @remarks
 * 执行两阶段幂等渲染：
 * - 阶段 A：委托 `floorCoordinator` 读取宿主上下文、提取指令与档案并计算目标/任务计划；
 * - 阶段 B：协同 `floor-dom-locator`、`archive-capsule-renderer`、`slot-renderer`、
 *   `floor-scanner`、`floor-event-bindings` 与 `floor-regen-submitter` 幂等修补 DOM 与响应异步重绘。
 */

import type { SlotMountTarget } from '@types';
import { floorCoordinator, type FloorDecorationPlan } from '../../pipeline/floor-coordinator';
import { logger } from '../../util/logger';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { imageActionPanel } from '../media/image-action-panel';
import { openArchiveConfirmModal } from '../modal/archive-confirm-modal';
import type { Disposable } from '../types';
import { renderArchiveCapsules } from './archive-capsule-renderer';
import {
    ensureCommandSlotElement,
    FloorObserverController,
    getMessageTextContainer,
    mountToSlot,
    purgeMessageFloorDom,
    resolveSlotElement,
} from './floor-dom-locator';
import { bindFloorDecoratorEvents } from './floor-event-bindings';
import { replaceCommandsWithFloorSlots } from './floor-helpers';
import { FloorRegenSubmitter, type FloorRegenSpecOptions } from './floor-regen-submitter';
import { FloorScanner } from './floor-scanner';
import { FloorSlotRenderer } from './slot-renderer';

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
    private readonly regenSubmitter: FloorRegenSubmitter;
    private readonly scanner: FloorScanner;
    private readonly promptedArchiveKeys = new Set<string>();
    private readonly pendingArchiveConfirmations = new Set<number>();
    private readonly inFlightDecorations = new Map<number, Promise<void>>();
    private readonly messageGenerations = new Map<number, number>();
    private readonly pendingScheduledDecorations = new Map<number, PendingScheduledDecoration>();

    private clearEpoch = 0;
    private isDisposed = false;
    private scheduledFlushTimer: ReturnType<typeof setTimeout> | null = null;
    private unbindEventListener: (() => void) | null = null;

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

        this.regenSubmitter = new FloorRegenSubmitter({
            isDisposed: () => this.isDisposed,
            getSlotImageContainer: (slotKey) => this.slotRenderer.activeImageContainers.get(slotKey),
            renderSkeleton: (messageId, instructionIndex, chatId, swipeId) =>
                this.renderSkeletonToFloor(messageId, instructionIndex, chatId, swipeId),
            removeSkeleton: (messageId, instructionIndex, chatId, swipeId) =>
                this.removeSkeleton(messageId, instructionIndex, chatId, swipeId),
            submitFloorRegenWithSpec: (target, options) =>
                this.submitFloorRegenWithSpec(target, options),
        });

        this.scanner = new FloorScanner({
            isDisposed: () => this.isDisposed,
            getClearEpoch: () => this.clearEpoch,
            observerController: this.observerController,
            slotRenderer: this.slotRenderer,
            inFlightDecorations: this.inFlightDecorations,
            hasPendingScheduledDecoration: (messageId) =>
                this.pendingScheduledDecorations.has(messageId),
            hasPendingArchiveConfirmation: (messageId) =>
                this.pendingArchiveConfirmations.has(messageId),
            scheduleDecorateMessage: (messageId) => this.scheduleDecorateMessage(messageId),
            decorateMessage: (messageId) => this.decorateMessage(messageId),
            triggerReadyButtons: (messageId) => this.triggerReadyButtons(messageId),
            clearCurrentButtons: (options) => this.clearCurrentButtons(options),
        });
        this.bind();
    }

    /** 绑定核心内部事件监听（幂等） */
    public bind(): void {
        this.isDisposed = false;
        if (!this.unbindEventListener) {
            this.unbindEventListener = bindFloorDecoratorEvents({
                slotRenderer: this.slotRenderer,
                observerController: this.observerController,
                renderImageToFloor: (
                    messageId,
                    imageId,
                    instructionIndex,
                    serverImageUrl,
                    chatId,
                    swipeId
                ) =>
                    this.renderImageToFloor(
                        messageId,
                        imageId,
                        instructionIndex,
                        serverImageUrl,
                        chatId,
                        swipeId
                    ),
                removeSkeleton: (messageId, instructionIndex, chatId, swipeId) =>
                    this.removeSkeleton(messageId, instructionIndex, chatId, swipeId),
                handleImageDeleted: (imageId) => this.handleImageDeleted(imageId),
                scheduleScanAllMessages: (delayMs) => this.scheduleScanAllMessages(delayMs),
            });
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

    /** 按 messageId 将楼层装修请求合并至下一事件循环，待宿主同帧同步重绘脚本落地后统一装修 */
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
                    const existingSkeleton = this.slotRenderer.activeSkeletons.get(
                        slotPlan.slotKey
                    );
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
            this.scanner.registerObservedFloor(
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
        this.scanner.registerObservedFloor(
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
        if (typeof document !== 'undefined' && !resolveSlotElement(messageId, instructionIndex)) {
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
        return this.regenSubmitter.openImageActionPanel(
            messageId,
            instructionIndex,
            imageId,
            displayUrl
        );
    }

    private async submitFloorRegenWithSpec(
        target: SlotMountTarget,
        options: FloorRegenSpecOptions
    ): Promise<boolean> {
        return this.regenSubmitter.submitFloorRegenWithSpec(target, options);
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
        this.scanner.restoreLatestAiFloorIfMissingSlots();
    }

    /** 宿主删除消息后释放并同步其余幸存楼层 DOM */
    public async resyncAfterMessageDeleted(): Promise<void> {
        return this.scanner.resyncAfterMessageDeleted();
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
        this.scanner.disconnectObserver();

        this.slotRenderer.clearAll(options);
        this.promptedArchiveKeys.clear();
    }

    public scheduleScanAllMessages(delayMs = 200): void {
        this.scanner.scheduleScanAllMessages(delayMs);
    }

    public async scanAllMessages(): Promise<void> {
        return this.scanner.scanAllMessages();
    }

    /** 释放所有已挂载的楼层组件与事件监听 */
    public dispose(): void {
        this.isDisposed = true;
        this.regenSubmitter.bumpOpenActionSeq();
        this.cancelScheduledDecoration();
        this.scanner.clearScanTimer();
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
