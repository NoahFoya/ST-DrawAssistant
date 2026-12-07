/**
 * 宿主楼层视口懒加载扫描与 DOM 重绘恢复协调器 (`floor-scanner.ts`)。
 *
 * @remarks
 * 管理 IntersectionObserver 懒加载扫描、删楼后全量锁定重同步、末条 AI 楼层缺失插槽补挂，
 * 以及第三方美化脚本冲刷 DOM 后的幂等观察与恢复流程。
 */

import { floorCoordinator } from '../../pipeline/floor-coordinator';
import { settingsStore } from '../../store/settings-store';
import {
    FloorObserverController,
    getMessageTextContainer,
    lockPreviouslyDecoratedSlots,
    type ObservedFloorState,
} from './floor-dom-locator';
import type { FloorSlotRenderer } from './slot-renderer';

export interface FloorScannerPorts {
    readonly isDisposed: () => boolean;
    readonly getClearEpoch: () => number;
    readonly observerController: FloorObserverController;
    readonly slotRenderer: FloorSlotRenderer;
    readonly inFlightDecorations: ReadonlyMap<number, Promise<void>>;
    readonly hasPendingScheduledDecoration: (messageId: number) => boolean;
    readonly hasPendingArchiveConfirmation: (messageId: number) => boolean;
    readonly scheduleDecorateMessage: (messageId: number) => Promise<void>;
    readonly decorateMessage: (messageId: number) => Promise<void>;
    readonly triggerReadyButtons: (messageId: number) => void;
    readonly clearCurrentButtons: (options?: { preserveFloorSlots?: boolean }) => void;
}

export class FloorScanner {
    private scanTimer: ReturnType<typeof setTimeout> | null = null;
    private intersectionObserver: IntersectionObserver | null = null;
    private readonly ports: FloorScannerPorts;

    public constructor(ports: FloorScannerPorts) {
        this.ports = ports;
    }

    public registerObservedFloor(
        chatId: string,
        messageId: number,
        swipeId: number,
        mesElement: HTMLElement,
        mesText: HTMLElement,
        shouldWatch: boolean
    ): void {
        this.ports.observerController.registerObservedFloor({
            chatId,
            messageId,
            swipeId,
            mesElement,
            mesText,
            shouldWatch,
            getElementGroups: () => this.ports.slotRenderer.getElementGroups(),
            onCheckNeedsRecovery: (observed) => this.needsObserverRecovery(observed),
            onRecover: (observed) => {
                void this.performObserverRecovery(observed);
            },
        });
    }

    private needsObserverRecovery(observedState: ObservedFloorState): boolean {
        if (this.ports.isDisposed() || !settingsStore.get('enabled')) {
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
        if (this.ports.isDisposed() || !settingsStore.get('enabled')) {
            return;
        }
        if (this.ports.observerController.getObservedFloor(observed.messageId) !== observed) {
            return;
        }

        const inFlight = this.ports.inFlightDecorations.get(observed.messageId);
        if (inFlight) {
            await inFlight.catch(() => undefined);
            if (
                this.ports.isDisposed() ||
                this.ports.observerController.getObservedFloor(observed.messageId) !== observed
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

        await this.ports.scheduleDecorateMessage(observed.messageId);

        const afterCheck = floorCoordinator.isObservedFloorStillValid(
            observed.chatId,
            observed.messageId,
            observed.swipeId
        );
        if (this.ports.isDisposed() || !afterCheck.valid) {
            return;
        }

        if (
            settingsStore.get('enabled') &&
            settingsStore.get('autoGenerate') &&
            !this.ports.hasPendingArchiveConfirmation(observed.messageId) &&
            !this.ports.observerController.stabilityWaitMessages.has(observed.messageId) &&
            floorCoordinator.matchesPendingAutoGenerate(
                observed.chatId,
                observed.messageId,
                observed.swipeId
            )
        ) {
            this.ports.triggerReadyButtons(observed.messageId);
        }
    }

    /** 宿主生成结束或中断回滚后校验末条 AI 楼层，若有效分支缺少渲染容器则补触发装饰 */
    public restoreLatestAiFloorIfMissingSlots(): void {
        if (
            this.ports.isDisposed() ||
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
            this.ports.inFlightDecorations.has(candidate.messageId) ||
            this.ports.hasPendingScheduledDecoration(candidate.messageId)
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
            candidate.expectArchiveBadges &&
            !textContainer.querySelector('.da-floor-archive-badges');
        if (missingCommandSlots || missingArchiveBadges) {
            void this.ports.scheduleDecorateMessage(candidate.messageId);
        }
    }

    /** 宿主删除消息后释放并同步其余幸存楼层 DOM */
    public async resyncAfterMessageDeleted(): Promise<void> {
        const { previouslyDecoratedEls, unlockHeights } = lockPreviouslyDecoratedSlots();

        try {
            this.ports.clearCurrentButtons({ preserveFloorSlots: true });
            const syncEpoch = this.ports.getClearEpoch();
            await this.scanAllMessages();

            if (
                this.ports.isDisposed() ||
                this.ports.getClearEpoch() !== syncEpoch ||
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
                            this.ports.decorateMessage(messageId).catch(() => {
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

    public scheduleScanAllMessages(delayMs = 200): void {
        if (this.ports.isDisposed()) {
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
                                    void this.ports.decorateMessage(messageId);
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
                    await this.ports.decorateMessage(messageId);
                }
            }
        }
    }

    public disconnectObserver(): void {
        if (this.intersectionObserver) {
            this.intersectionObserver.disconnect();
            this.intersectionObserver = null;
        }
    }

    public clearScanTimer(): void {
        if (this.scanTimer !== null) {
            clearTimeout(this.scanTimer);
            this.scanTimer = null;
        }
    }
}
