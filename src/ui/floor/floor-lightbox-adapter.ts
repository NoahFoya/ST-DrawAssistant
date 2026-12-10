/**
 * 楼层插槽大图预览适配器 (`floor-lightbox-adapter.ts`)。
 *
 * @remarks
 * 从 `FloorSlotRenderer` 拆出的历史版本列表拉取、断链剪枝、设为当前回调以及 `lightboxModal` 打开协调逻辑。
 */

import type { SlotMountTarget } from '@types';
import { sessionLifecycle } from '../../pipeline/session-lifecycle';
import { imageStorage } from '../../store/image-storage';
import { urlPool } from '../../store/url-pool';
import { logger } from '../../util/logger';
import { Toast } from '../feedback/toast';
import { lightboxModal, type LightboxItem } from '../media/lightbox-modal';
import { mediaAssetResolver } from '../media/media-asset-resolver';

export interface FloorLightboxSlotState {
    target: SlotMountTarget;
    imageId?: string;
    displayUrl: string;
    favorited: boolean;
    syncFavUI: (fav: boolean) => void;
}

export interface OpenFloorSlotLightboxOptions {
    readonly slotState: FloorLightboxSlotState;
    readonly messageId: number;
    readonly instructionIndex: number;
    readonly isImageActionPanelEnabled: boolean;
    readonly onRenderImage: (
        messageId: number,
        imageId: string | undefined,
        instructionIndex: number,
        serverImageUrl: string | undefined,
        chatId: string,
        swipeId: number
    ) => Promise<void>;
    readonly onOpenImageActionPanel: (
        messageId: number,
        instructionIndex: number,
        imageId?: string,
        displayUrl?: string
    ) => Promise<void>;
}

/** 打开楼层插槽大图预览，支持历史图片翻页对照与设为当前 */
export async function openFloorSlotLightbox(
    options: OpenFloorSlotLightboxOptions
): Promise<void> {
    const {
        slotState,
        messageId,
        instructionIndex,
        isImageActionPanelEnabled,
        onRenderImage,
        onOpenImageActionPanel,
    } = options;

    let currentUrl = slotState.displayUrl;
    const currentImageId = slotState.imageId;
    const slotEntry = sessionLifecycle.getSlotEntry(slotState.target);
    const historyIds = Array.isArray(slotEntry?.history) ? slotEntry.history : [];

    const items: LightboxItem[] = [];
    const missingHistoryIds = new Set<string>();

    for (const histId of historyIds) {
        if (!histId || histId === currentImageId) {
            continue;
        }
        const record = await imageStorage.getImageRecord(histId).catch((err) => {
            logger.debug(`[SlotRenderer] 读取历史图像记录失败 (${histId}):`, err);
            return undefined;
        });
        const histUrl =
            (await mediaAssetResolver
                .resolveDisplayUrl({
                    imageId: histId,
                    preferredUrl: urlPool.getUrl(histId),
                    scope: urlPool,
                })
                .catch((err) => {
                    logger.debug(`[SlotRenderer] 读取历史图像 Blob 失败 (${histId}):`, err);
                    return undefined;
                })) || record?.remotePath;
        if (!histUrl) {
            missingHistoryIds.add(histId);
            continue;
        }
        const resolvedHistUrl = histUrl;
        items.push({
            url: resolvedHistUrl,
            imageId: histId,
            favorited: Boolean(record?.favorited),
            title: record?.metadata?.rawPrompt || record?.metadata?.prompt,
            isHistory: true,
            onEdit: isImageActionPanelEnabled
                ? () => {
                      void onOpenImageActionPanel(
                          messageId,
                          instructionIndex,
                          histId,
                          resolvedHistUrl
                      );
                  }
                : undefined,
            onSetCurrent: async () => {
                const switched = await sessionLifecycle.switchSlotToHistoryImage(
                    slotState.target,
                    histId,
                    { imageUrl: record?.remotePath }
                );
                if (!switched) {
                    Toast.error('切换失败：目标楼层或分支已变更');
                    return false;
                }
                await onRenderImage(
                    messageId,
                    switched.imageId,
                    instructionIndex,
                    switched.imageUrl,
                    slotState.target.chatId,
                    slotState.target.swipeId
                );
                Toast.success('已将该历史图片设为当前楼层图片');
                if (lightboxModal.isOpen()) {
                    await openFloorSlotLightbox(options);
                }
                return true;
            },
        });
    }

    if (missingHistoryIds.size > 0) {
        void sessionLifecycle.pruneSlotHistory(slotState.target, missingHistoryIds);
    }

    const currentRecord = currentImageId
        ? await imageStorage.getImageRecord(currentImageId).catch((err) => {
              logger.debug(`[SlotRenderer] 读取当前图像记录失败 (${currentImageId}):`, err);
              return undefined;
          })
        : undefined;
    if (!currentUrl && currentImageId) {
        currentUrl =
            (await mediaAssetResolver
                .resolveDisplayUrl({
                    imageId: currentImageId,
                    scope: urlPool,
                })
                .catch((err) => {
                    logger.debug(`[SlotRenderer] 读取当前图像 Blob 失败 (${currentImageId}):`, err);
                    return undefined;
                })) ||
            currentRecord?.remotePath ||
            '';
    }
    items.push({
        url: currentUrl,
        imageId: currentImageId,
        favorited: slotState.favorited,
        title: currentRecord?.metadata?.rawPrompt || currentRecord?.metadata?.prompt,
        isHistory: false,
        onFavoriteChange: (newFav) => {
            slotState.syncFavUI(newFav);
        },
        onEdit: isImageActionPanelEnabled
            ? () => {
                  void onOpenImageActionPanel(
                      messageId,
                      instructionIndex,
                      slotState.imageId,
                      slotState.displayUrl
                  );
              }
            : undefined,
    });

    lightboxModal.openItems(items, items.length - 1);
}
