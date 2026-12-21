/**
 * 楼层装饰器内部 EventBus 订阅接线器 (`floor-event-bindings.ts`)。
 *
 * @remarks
 * 统一绑定 `image:ready`、`task:status`、`image:favorite-changed`、`image:deleted`、`images:cleared` 与 `settings:updated` 监听，
 * 将按钮状态刷新、视觉重渲染与图像展示设置增量同步集中统一处理，并返回幂等解绑句柄。
 */

import { buildFloorSlotKey, floorCoordinator } from '../../pipeline/floor-coordinator';
import { generationOrchestrator } from '../../pipeline/generation-orchestrator';
import { sessionLifecycle } from '../../pipeline/session-lifecycle';
import { settingsStore } from '../../store/settings-store';
import { eventBus, type TaskStatusEventData } from '../../util/event-bus';
import { Toast } from '../feedback/toast';
import type { FloorObserverController } from './floor-dom-locator';
import { applyDisplaySettingsToContainer, type FloorSlotRenderer } from './slot-renderer';

export interface FloorEventBindingsPorts {
    readonly slotRenderer: FloorSlotRenderer;
    readonly observerController: FloorObserverController;
    readonly renderImageToFloor: (
        messageId: number,
        imageId?: string,
        instructionIndex?: number,
        serverImageUrl?: string,
        chatId?: string,
        swipeId?: number
    ) => Promise<void>;
    readonly removeSkeleton: (
        messageId: number,
        instructionIndex?: number,
        chatId?: string,
        swipeId?: number
    ) => void;
    readonly handleImageDeleted: (imageId: string) => void;
    readonly scheduleScanAllMessages: (delayMs?: number) => void;
}

export function bindFloorDecoratorEvents(ports: FloorEventBindingsPorts): () => void {
    const unbindImageReady = eventBus.on('image:ready', async ({ imageId, destination, target }) => {
        if (destination === 'gallery' || !target || !floorCoordinator.isTargetActiveInHost(target)) {
            return;
        }
        const swipeId = target.swipeId ?? 0;
        const slotEntry = sessionLifecycle.getSlotEntry({ ...target, swipeId });
        await ports.renderImageToFloor(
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
        const button = ports.slotRenderer.activeButtons.get(buttonKey);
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
        const button = ports.slotRenderer.activeButtons.get(buttonKey);
        if (!button) {
            return;
        }

        if (eventData.status === 'failed') {
            button.element.style.display = '';
            button.setState('error', '生成失败，点击重试');
            ports.removeSkeleton(target.messageId, target.instructionIndex, target.chatId, swipeId);
            const container = ports.slotRenderer.activeImageContainers.get(buttonKey);
            container
                ?.querySelector('.da-floor-image')
                ?.classList.remove('da-floor-image--regenerating');
            if (eventData.task.error) {
                Toast.error('生图任务失败，请点击重试或在「日志与统计」查看详情');
            }
        } else if (eventData.status === 'cancelled') {
            const container = ports.slotRenderer.activeImageContainers.get(buttonKey);
            const hasImage = Boolean(container?.querySelector('.da-floor-image'));
            if (!hasImage) {
                button.element.style.display = '';
            }
            button.setState(hasImage ? 'done' : 'ready');
            ports.removeSkeleton(target.messageId, target.instructionIndex, target.chatId, swipeId);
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
        for (const slotState of ports.slotRenderer.activeSlotStates.values()) {
            if (slotState.imageId === imageId) {
                slotState.favorited = favorited;
                slotState.syncFavUI(favorited);
            }
        }
    });

    const unbindImageDeleted = eventBus.on('image:deleted', ({ imageId }) => {
        ports.handleImageDeleted(imageId);
    });

    const unbindImagesCleared = eventBus.on('images:cleared', ({ imageIds }) => {
        for (const imageId of imageIds) {
            ports.handleImageDeleted(imageId);
        }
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
            ports.observerController.disconnect();
            floorCoordinator.clearPendingAutoGenerate();
            return;
        }
        if (!settingsStore.get('autoGenerate')) {
            floorCoordinator.clearPendingAutoGenerate();
        }
        const displayCfg = uiConfig?.imageDisplay;
        for (const container of ports.slotRenderer.activeImageContainers.values()) {
            applyDisplaySettingsToContainer(container, displayCfg);
        }

        for (const [slotKey, button] of ports.slotRenderer.activeButtons.entries()) {
            const slotState = ports.slotRenderer.activeSlotStates.get(slotKey);
            if (!slotState || !ports.slotRenderer.activeImageContainers.has(slotKey)) {
                continue;
            }
            const activeTask = generationOrchestrator.getActiveTaskByTarget(slotState.target);
            if (!activeTask && button.getState?.() !== 'error') {
                button.element.style.display = hideButtonOnDone ? 'none' : '';
            }
        }

        if (lastHideOnDone && !hideButtonOnDone) {
            ports.scheduleScanAllMessages(50);
        }
        lastHideOnDone = hideButtonOnDone;
    });

    return () => {
        unbindImageReady();
        unbindTaskStatus();
        unbindFavChanged();
        unbindImageDeleted();
        unbindImagesCleared();
        unbindSettingsUpdated();
    };
}
