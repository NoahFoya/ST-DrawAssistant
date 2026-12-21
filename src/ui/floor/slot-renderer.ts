/**
 * 楼层插槽图片、骨架屏与交互动作按钮渲染器 (`slot-renderer.ts`)。
 *
 * @remarks
 * 集中承载阶段 B（幂等 DOM 修补）与交互控件生命周期：
 * - 骨架屏挂载与移除；
 * - 生成图像首次挂载与后台预载平滑替换（含 8s 超时安全释放）；
 * - IndexedDB 损坏/缺失 URL 回退重建、原生拖出、右键/长按与角落编辑入口；
 * - Lightbox 历史图片翻页对照与设为当前回调；
 * - 动作按钮状态同步（ready / pending / generating / done / error）与重新生成。
 */

import type { DrawingTask, ProviderType, SlotMountTarget } from '@types';
import { validateCurrentPresetAssets } from '../../pipeline/asset-sync-coordinator';
import {
    buildFloorSlotKey,
    floorCoordinator,
    matchesFloorSlotMessage,
    type ExtractedFloorCommand,
} from '../../pipeline/floor-coordinator';
import { generationOrchestrator } from '../../pipeline/generation-orchestrator';
import { sessionLifecycle } from '../../pipeline/session-lifecycle';
import { imageStorage } from '../../store/image-storage';
import { settingsStore } from '../../store/settings-store';
import { urlPool } from '../../store/url-pool';
import { logger } from '../../util/logger';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { mediaAssetResolver } from '../media/media-asset-resolver';
import { FloorActionButton } from './floor-action-button';
import {
    buildFloorCleanupSelector,
    getMessageTextContainer,
    mountToSlot,
    resolveSlotElement,
} from './floor-dom-locator';
import {
    applyDisplaySettingsToContainer,
    buildFloorSlotImageCard,
    type FloorSlotState,
} from './floor-image-dom';
import { openFloorSlotLightbox } from './floor-lightbox-adapter';

export type { FloorSlotState, FloorSlotDisplayConfig } from './floor-image-dom';
export { applyDisplaySettingsToContainer };

export interface SlotRendererHooks {
    readonly getClearEpoch: () => number;
    readonly isDisposed: () => boolean;
    readonly captureMessageToken: (messageId: number) => { clearEpoch: number; generation: number };
    readonly isMessageTokenValid: (
        messageId: number,
        token: { clearEpoch: number; generation: number }
    ) => boolean;
    readonly runSuppressed: (messageId: number, fn: () => void) => void;
    readonly syncObservedNodesIfTarget: (messageId: number) => void;
    readonly resolveOrEnsureSlotElement?: (
        messageId: number,
        instructionIndex: number
    ) => HTMLElement | null;
    readonly openImageActionPanel: (
        messageId: number,
        instructionIndex: number,
        imageId?: string,
        displayUrl?: string
    ) => Promise<void>;
}

export class FloorSlotRenderer {
    public readonly activeButtons = new Map<string, FloorActionButton>();
    public readonly activeImageContainers = new Map<string, HTMLElement>();
    public readonly activeSlotStates = new Map<string, FloorSlotState>();
    public readonly activeSkeletons = new Map<string, HTMLElement>();
    private readonly activeSlotCleanups = new Map<string, () => void>();
    private readonly activePreloadCleanups = new Map<string, () => void>();
    private readonly inFlightRenders = new Map<string, Promise<void>>();

    public constructor(private readonly hooks: SlotRendererHooks) {}

    public getElementGroups(): Array<Map<string, HTMLElement>> {
        const buttonElements = new Map<string, HTMLElement>();
        for (const [key, btn] of this.activeButtons.entries()) {
            buttonElements.set(key, btn.element);
        }
        return [buttonElements, this.activeImageContainers, this.activeSkeletons];
    }

    /** 在楼层容器内挂载骨架屏 */
    public renderSkeleton(
        messageId: number,
        instructionIndex = 0,
        chatId?: string,
        swipeId?: number
    ): void {
        if (typeof document === 'undefined') {
            return;
        }

        const coords = floorCoordinator.resolveSlotCoordinates(messageId, chatId, swipeId);
        const containerKey = buildFloorSlotKey(
            coords.chatId,
            messageId,
            coords.swipeId,
            instructionIndex
        );

        const messageDom = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
        if (!messageDom) {
            return;
        }

        const slotElement = messageDom.querySelector(
            `.da-floor-slot[data-instruction-index="${instructionIndex}"]`
        ) as HTMLElement | null;
        if (!slotElement) {
            return;
        }

        const existingContainer = this.activeImageContainers.get(containerKey);
        if (existingContainer && existingContainer.isConnected && slotElement.contains(existingContainer)) {
            return;
        }

        const existingSkeleton = this.activeSkeletons.get(containerKey);
        if (existingSkeleton) {
            if (!existingSkeleton.isConnected || !slotElement.contains(existingSkeleton)) {
                this.hooks.runSuppressed(messageId, () => {
                    mountToSlot(slotElement, existingSkeleton, 'visual');
                    this.hooks.syncObservedNodesIfTarget(messageId);
                });
            }
            return;
        }

        const skeleton = document.createElement('div');
        skeleton.className = 'da-floor-image-skeleton st-da-root';
        skeleton.setAttribute('data-slot-skeleton', containerKey);

        const iconSpan = document.createElement('span');
        iconSpan.textContent = '正在生成图像...';
        skeleton.appendChild(iconSpan);

        this.hooks.runSuppressed(messageId, () => {
            mountToSlot(slotElement, skeleton, 'visual');
            this.activeSkeletons.set(containerKey, skeleton);
            this.hooks.syncObservedNodesIfTarget(messageId);
        });
    }

    /** 移除指定楼层容器的骨架屏 */
    public removeSkeleton(
        messageId: number,
        instructionIndex = 0,
        chatId?: string,
        swipeId?: number
    ): void {
        const coords = floorCoordinator.resolveSlotCoordinates(messageId, chatId, swipeId);
        const containerKey = buildFloorSlotKey(
            coords.chatId,
            messageId,
            coords.swipeId,
            instructionIndex
        );

        const skeleton = this.activeSkeletons.get(containerKey);
        if (skeleton) {
            this.hooks.runSuppressed(messageId, () => {
                skeleton.remove();
                this.activeSkeletons.delete(containerKey);
                this.hooks.syncObservedNodesIfTarget(messageId);
            });
        }
    }

    /** 串行渲染指定插槽的生成图像或空白重置 */
    public async renderImage(
        messageId: number,
        imageId?: string,
        instructionIndex = 0,
        serverImageUrl?: string,
        chatId?: string,
        swipeId?: number
    ): Promise<void> {
        if (typeof document === 'undefined') {
            return;
        }

        const coords = floorCoordinator.resolveSlotCoordinates(messageId, chatId, swipeId);
        const containerKey = buildFloorSlotKey(
            coords.chatId,
            messageId,
            coords.swipeId,
            instructionIndex
        );
        const token = this.hooks.captureMessageToken(messageId);

        const prevRender = this.inFlightRenders.get(containerKey) ?? Promise.resolve();
        const renderPromise = prevRender
            .catch(() => undefined)
            .then(() =>
                this.performRenderImage(
                    messageId,
                    imageId,
                    instructionIndex,
                    serverImageUrl,
                    coords.chatId,
                    coords.swipeId,
                    containerKey,
                    token
                )
            );
        this.inFlightRenders.set(containerKey, renderPromise);
        try {
            await renderPromise;
        } finally {
            if (this.inFlightRenders.get(containerKey) === renderPromise) {
                this.inFlightRenders.delete(containerKey);
            }
        }
    }

    private isStillActiveTarget(
        messageId: number,
        effectiveChatId: string,
        effectiveSwipeId: number,
        token: { clearEpoch: number; generation: number }
    ): boolean {
        if (!this.hooks.isMessageTokenValid(messageId, token)) {
            return false;
        }
        return floorCoordinator.isTargetActiveInHost({
            chatId: effectiveChatId,
            messageId,
            swipeId: effectiveSwipeId,
            instructionIndex: 0,
        });
    }

    private async performRenderImage(
        messageId: number,
        imageId: string | undefined,
        instructionIndex: number,
        serverImageUrl: string | undefined,
        effectiveChatId: string,
        effectiveSwipeId: number,
        containerKey: string,
        token: { clearEpoch: number; generation: number }
    ): Promise<void> {
        const isActive = () =>
            this.isStillActiveTarget(messageId, effectiveChatId, effectiveSwipeId, token);

        if (!isActive()) {
            return;
        }

        const containerInfo = getMessageTextContainer(messageId);
        if (!containerInfo) {
            return;
        }
        const { messageDom } = containerInfo;

        let displayUrl = serverImageUrl;
        if (!displayUrl && imageId) {
            displayUrl = await mediaAssetResolver.resolveDisplayUrl({
                imageId,
                scope: urlPool,
                isStillValid: isActive,
            });
            if (!isActive()) {
                return;
            }
        }

        if (!displayUrl) {
            const target: SlotMountTarget = {
                chatId: effectiveChatId,
                messageId,
                swipeId: effectiveSwipeId,
                instructionIndex,
            };
            const activeTask = generationOrchestrator.getActiveTaskByTarget(target);
            if (activeTask) {
                this.renderSkeleton(messageId, instructionIndex, effectiveChatId, effectiveSwipeId);
            } else {
                this.removeSkeleton(messageId, instructionIndex, effectiveChatId, effectiveSwipeId);
                this.hooks.runSuppressed(messageId, () => {
                    const existingContainer = this.activeImageContainers.get(containerKey);
                    if (existingContainer) {
                        this.activePreloadCleanups.get(containerKey)?.();
                        this.activePreloadCleanups.delete(containerKey);
                        this.activeSlotCleanups.get(containerKey)?.();
                        this.activeSlotCleanups.delete(containerKey);
                        existingContainer.remove();
                        this.activeImageContainers.delete(containerKey);
                    }
                    this.activeSlotStates.delete(containerKey);
                    const slotElement = messageDom.querySelector(
                        `.da-floor-slot[data-instruction-index="${instructionIndex}"]`
                    );
                    slotElement?.querySelector('.da-floor-image-container')?.remove();
                    slotElement?.querySelector('.da-floor-image-skeleton')?.remove();

                    const button = this.activeButtons.get(containerKey);
                    if (button) {
                        button.element.style.display = '';
                        button.setState('ready');
                    }
                    this.hooks.syncObservedNodesIfTarget(messageId);
                });
            }
            return;
        }

        this.removeSkeleton(messageId, instructionIndex, effectiveChatId, effectiveSwipeId);

        const uiSettings = settingsStore.get('ui');
        const saveToServer = settingsStore.get('saveToServer');
        const displayCfg = uiSettings?.imageDisplay;
        const initialRecord = imageId ? await imageStorage.getImageRecord(imageId) : undefined;
        if (!isActive()) {
            return;
        }
        const initialFavorited = Boolean(initialRecord?.favorited);

        const bindImageFallback = (img: HTMLImageElement) => {
            const targetEpoch = this.hooks.getClearEpoch();
            img.onerror = async () => {
                if (
                    this.hooks.isDisposed() ||
                    this.hooks.getClearEpoch() !== targetEpoch ||
                    !img.isConnected
                ) {
                    return;
                }
                if (imageId && !img.dataset.fallbackApplied) {
                    img.dataset.fallbackApplied = 'true';
                    const localUrl = await mediaAssetResolver.recoverBrokenUrl({
                        imageId,
                        brokenUrl: img.src,
                        scope: urlPool,
                        isStillValid: () =>
                            !this.hooks.isDisposed() &&
                            this.hooks.getClearEpoch() === targetEpoch &&
                            img.isConnected,
                    });
                    if (localUrl && img.src !== localUrl) {
                        logger.info(`图像展示异常，已从本地数据库重建展示地址 [${imageId}]`);
                        img.src = localUrl;
                        const state = this.activeSlotStates.get(containerKey);
                        if (state) {
                            state.displayUrl = localUrl;
                        }
                    }
                }
            };
        };

        const existingContainer = this.activeImageContainers.get(containerKey);
        const existingImg = existingContainer?.querySelector(
            '.da-floor-image'
        ) as HTMLImageElement | null;
        if (existingContainer && existingImg) {
            this.hooks.runSuppressed(messageId, () => {
                const mountTarget =
                    this.hooks.resolveOrEnsureSlotElement?.(messageId, instructionIndex) ??
                    resolveSlotElement(messageId, instructionIndex);
                if (mountTarget) {
                    mountToSlot(mountTarget, existingContainer, 'visual');
                    const existingButton = this.activeButtons.get(containerKey);
                    if (existingButton && existingButton.element.style.display !== 'none') {
                        mountToSlot(mountTarget, existingButton.element, 'button');
                    }
                }
                this.hooks.syncObservedNodesIfTarget(messageId);
            });

            delete existingImg.dataset.fallbackApplied;
            bindImageFallback(existingImg);

            this.activePreloadCleanups.get(containerKey)?.();

            const preloader = new Image();
            let applied = false;
            let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
            const cleanupPreloader = () => {
                if (fallbackTimer !== null) {
                    clearTimeout(fallbackTimer);
                    fallbackTimer = null;
                }
                preloader.onload = null;
                preloader.onerror = null;
            };

            const applySwap = () => {
                if (applied) return;
                applied = true;
                cleanupPreloader();
                this.activePreloadCleanups.delete(containerKey);
                if (this.activeImageContainers.get(containerKey) !== existingContainer || !isActive()) {
                    return;
                }
                existingImg.src = displayUrl;
                existingImg.classList.remove('da-floor-image--regenerating');
            };

            preloader.onload = applySwap;
            preloader.onerror = applySwap;
            if (typeof preloader.decode === 'function') {
                preloader.decode().then(applySwap).catch(applySwap);
            }
            preloader.src = displayUrl;
            if (preloader.complete) {
                applySwap();
            } else {
                fallbackTimer = setTimeout(applySwap, 8000);
            }

            if (!applied) {
                this.activePreloadCleanups.set(containerKey, () => {
                    cleanupPreloader();
                    applied = true;
                });
            }

            const existingState = this.activeSlotStates.get(containerKey);
            if (existingState) {
                existingState.target = {
                    chatId: effectiveChatId,
                    messageId,
                    swipeId: effectiveSwipeId,
                    instructionIndex,
                };
                existingState.imageId = imageId;
                existingState.displayUrl = displayUrl;
                existingState.syncFavUI(initialFavorited);
            }
            if (saveToServer && !serverImageUrl && imageId) {
                const liveCoords = floorCoordinator.resolveSlotCoordinates(messageId);
                void sessionLifecycle.ensureSlotServerImage({
                    chatId: liveCoords.chatId,
                    messageId,
                    swipeId: liveCoords.swipeId,
                    instructionIndex,
                });
            }
            logger.info(`已更新楼层 #${messageId} 图像 (序号: ${instructionIndex})`);
            return;
        }

        const isLightboxEnabled = uiSettings?.lightbox?.enabled ?? true;
        const isImageActionPanelEnabled = uiSettings?.imageActionPanel?.enabled ?? true;

        const openLightbox = (targetSlotState: FloorSlotState): Promise<void> =>
            openFloorSlotLightbox({
                slotState: targetSlotState,
                messageId,
                instructionIndex,
                isImageActionPanelEnabled,
                onRenderImage: (mid, imgId, idx, url, cid, sid) =>
                    this.renderImage(mid, imgId, idx, url, cid, sid),
                onOpenImageActionPanel: (mid, idx, imgId, url) =>
                    this.hooks.openImageActionPanel(mid, idx, imgId, url),
            });

        const { imageContainer, slotState, cleanupGestures } = buildFloorSlotImageCard({
            effectiveChatId,
            messageId,
            effectiveSwipeId,
            instructionIndex,
            imageId,
            displayUrl,
            initialFavorited,
            isLightboxEnabled,
            isImageActionPanelEnabled,
            displayCfg,
            bindImageFallback,
            onOpenLightbox: openLightbox,
            onOpenImageActionPanel: (mid, idx, imgId, url) =>
                this.hooks.openImageActionPanel(mid, idx, imgId, url),
        });
        let mounted = false;
        this.hooks.runSuppressed(messageId, () => {
            const mountTarget =
                this.hooks.resolveOrEnsureSlotElement?.(messageId, instructionIndex) ??
                resolveSlotElement(messageId, instructionIndex);
            if (!mountTarget) {
                return;
            }
            mountToSlot(mountTarget, imageContainer, 'visual');
            this.activeImageContainers.set(containerKey, imageContainer);
            const existingButton = this.activeButtons.get(containerKey);
            if (existingButton && existingButton.element.style.display !== 'none') {
                mountToSlot(mountTarget, existingButton.element, 'button');
            }
            this.hooks.syncObservedNodesIfTarget(messageId);
            mounted = true;
        });
        if (!mounted) {
            cleanupGestures?.();
            return;
        }
        this.activeSlotCleanups.get(containerKey)?.();
        this.activeSlotStates.set(containerKey, slotState);
        if (cleanupGestures) {
            this.activeSlotCleanups.set(containerKey, cleanupGestures);
        } else {
            this.activeSlotCleanups.delete(containerKey);
        }

        if (saveToServer && !serverImageUrl && imageId) {
            const liveCoords = floorCoordinator.resolveSlotCoordinates(messageId);
            void sessionLifecycle.ensureSlotServerImage({
                chatId: liveCoords.chatId,
                messageId,
                swipeId: liveCoords.swipeId,
                instructionIndex,
            });
        }

        logger.info(`已成功在楼层 #${messageId} 挂载生成图像 (序号: ${instructionIndex})`);
    }

    /** 为指定生图指令容器创建或复用交互动作按钮，挂载并同步状态 */
    public mountActionButtonForSlot(options: {
        chatId: string;
        messageId: number;
        swipeId: number;
        target: SlotMountTarget;
        cmd: ExtractedFloorCommand;
        slotKey: string;
        slotElement: HTMLElement;
        hasRenderedImage: boolean;
        activeTask: DrawingTask | undefined;
        hideButtonOnDone: boolean;
    }): void {
        const {
            chatId,
            messageId,
            swipeId,
            target,
            cmd,
            slotKey,
            slotElement,
            hasRenderedImage,
            activeTask,
            hideButtonOnDone,
        } = options;

        this.hooks.runSuppressed(messageId, () => {
            if (hasRenderedImage && hideButtonOnDone && !activeTask) {
                const existingBtn = this.activeButtons.get(slotKey);
                if (existingBtn) {
                    existingBtn.dispose();
                    this.activeButtons.delete(slotKey);
                }
                return;
            }

            let button = this.activeButtons.get(slotKey);
            if (!button) {
                button = new FloorActionButton({
                    chatId,
                    messageId,
                    instructionIndex: cmd.instructionIndex,
                    onTrigger: async () => {
                        const check = validateCurrentPresetAssets(
                            settingsStore.get('activeProvider') as ProviderType
                        );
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

                        const liveSlot = resolveSlotElement(messageId, cmd.instructionIndex);
                        const imgEl = liveSlot?.querySelector('.da-floor-image') ?? null;
                        if (imgEl) {
                            imgEl.classList.add('da-floor-image--regenerating');
                        } else {
                            this.renderSkeleton(messageId, cmd.instructionIndex, chatId, swipeId);
                        }

                        try {
                            const { taskId, status } = await floorCoordinator.submitSlotTask({
                                target,
                                rawPrompt: cmd.promptText,
                            });
                            if (status === 'generating' && button?.getState() === 'pending') {
                                button.setState('generating');
                            }
                            return taskId;
                        } catch (err: unknown) {
                            this.removeSkeleton(messageId, cmd.instructionIndex, chatId, swipeId);
                            const currentSlot = resolveSlotElement(messageId, cmd.instructionIndex);
                            currentSlot
                                ?.querySelector('.da-floor-image')
                                ?.classList.remove('da-floor-image--regenerating');
                            Toast.error('生图任务提交失败，请前往「日志与统计」查看详情');
                            throw err;
                        }
                    },
                    onCancel: () => {
                        floorCoordinator.cancelSlotTask(target, '用户主动取消');
                        const liveSlot = resolveSlotElement(messageId, cmd.instructionIndex);
                        liveSlot
                            ?.querySelector('.da-floor-image')
                            ?.classList.remove('da-floor-image--regenerating');
                        this.removeSkeleton(messageId, cmd.instructionIndex, chatId, swipeId);
                    },
                });

                this.activeButtons.set(slotKey, button);
            }

            mountToSlot(slotElement, button.element, 'button');

            if (activeTask) {
                button.element.style.display = '';
                button.setState(activeTask.status === 'pending' ? 'pending' : 'generating');
            } else if (hasRenderedImage) {
                button.element.style.display = hideButtonOnDone ? 'none' : '';
                button.setState('done');
            } else {
                button.element.style.display = '';
                button.setState('ready');
            }
        });
    }

    /** 清理指定楼层所有已注册插槽的 UI 实例 */
    public purgeMessageSlots(messageId: number): void {
        for (const [key, btn] of this.activeButtons.entries()) {
            if (matchesFloorSlotMessage(key, messageId)) {
                btn.dispose();
                this.activeButtons.delete(key);
            }
        }

        for (const [key, container] of this.activeImageContainers.entries()) {
            if (matchesFloorSlotMessage(key, messageId)) {
                this.activePreloadCleanups.get(key)?.();
                this.activePreloadCleanups.delete(key);
                this.activeSlotCleanups.get(key)?.();
                this.activeSlotCleanups.delete(key);
                container.remove();
                this.activeImageContainers.delete(key);
                this.activeSlotStates.delete(key);
            }
        }

        for (const [key, skeleton] of this.activeSkeletons.entries()) {
            if (matchesFloorSlotMessage(key, messageId)) {
                skeleton.remove();
                this.activeSkeletons.delete(key);
            }
        }
    }

    /** 响应图片删除：支持保留服务端备份切换或清理容器重置按钮 */
    public handleImageDeleted(imageId: string): void {
        sessionLifecycle.pruneHistoryImageIdFromChat?.(imageId);
        const affectedEntries: Array<[string, FloorSlotState]> = [];
        for (const [key, slotState] of this.activeSlotStates.entries()) {
            if (slotState.imageId === imageId) {
                affectedEntries.push([key, slotState]);
            }
        }

        for (const [key, slotState] of affectedEntries) {
            const slotEntry = slotState.target
                ? sessionLifecycle.getSlotEntry(slotState.target)
                : undefined;
            const serverImageUrl = slotEntry?.imageUrl;

            if (serverImageUrl) {
                slotState.displayUrl = serverImageUrl;
                const container = this.activeImageContainers.get(key);
                const imgEl = container?.querySelector('.da-floor-image') as HTMLImageElement | null;
                if (imgEl && imgEl.src !== serverImageUrl) {
                    imgEl.src = serverImageUrl;
                }
                logger.info(
                    `本地图库图像已删除，楼层图片已平滑切换至服务端备份: ${key} [${imageId}]`
                );
                continue;
            }

            const targetMessageId = slotState.target?.messageId;
            const executeCleanup = () => {
                this.activePreloadCleanups.get(key)?.();
                this.activePreloadCleanups.delete(key);
                this.activeSlotCleanups.get(key)?.();
                this.activeSlotCleanups.delete(key);
                this.activeSlotStates.delete(key);
                const container = this.activeImageContainers.get(key);
                if (container) {
                    container.remove();
                    this.activeImageContainers.delete(key);
                }

                const button = this.activeButtons.get(key);
                if (button) {
                    button.element.style.display = '';
                    button.setState('ready');
                }
                if (typeof targetMessageId === 'number') {
                    this.hooks.syncObservedNodesIfTarget(targetMessageId);
                }
            };
            if (typeof targetMessageId === 'number') {
                this.hooks.runSuppressed(targetMessageId, executeCleanup);
            } else {
                executeCleanup();
            }
            logger.info(`已同步重置被删除图像对应楼层图片容器: ${key} [${imageId}]`);
        }
    }

    /** 清理全部活跃插槽 DOM 与预载定时器 */
    public clearAll(options?: { preserveFloorSlots?: boolean }): void {
        this.inFlightRenders.clear();

        for (const cleanup of this.activePreloadCleanups.values()) {
            try {
                cleanup();
            } catch {
                // 忽略注销异常
            }
        }
        this.activePreloadCleanups.clear();

        for (const cleanup of this.activeSlotCleanups.values()) {
            try {
                cleanup();
            } catch {
                // 忽略注销异常
            }
        }
        this.activeSlotCleanups.clear();

        for (const btn of this.activeButtons.values()) {
            try {
                btn.dispose();
            } catch {
                // 忽略注销异常
            }
        }
        this.activeButtons.clear();

        for (const container of this.activeImageContainers.values()) {
            try {
                container.remove();
            } catch {
                // 忽略注销异常
            }
        }
        this.activeImageContainers.clear();
        this.activeSlotStates.clear();

        for (const skeleton of this.activeSkeletons.values()) {
            try {
                skeleton.remove();
            } catch {
                // 忽略注销异常
            }
        }
        this.activeSkeletons.clear();

        if (typeof document !== 'undefined') {
            const selector = buildFloorCleanupSelector('#chat', options?.preserveFloorSlots);
            for (const node of document.querySelectorAll(selector)) {
                node.remove();
            }
        }
    }
}
