/**
 * 楼层图像卡片 DOM 构建与展示样式应用 (`floor-image-dom.ts`)。
 *
 * @remarks
 * 从 `FloorSlotRenderer` 拆出的图像卡片装配与显示设置同步工具：
 * 1. `applyDisplaySettingsToContainer`：应用对齐方式、折叠模式、圆角与高斯模糊配置；
 * 2. `buildFloorSlotImageCard`：构造图像容器、交互工具条（收藏/元信息/复制/下载/编辑）以及右键与长按手势。
 */

import type { ImageDisplayMode, SlotMountTarget } from '@types';
import { imageStorage } from '../../store/image-storage';
import { logger } from '../../util/logger';
import { renderIcon } from '../components/icons';
import { copyResolvedImageWithToast } from '../feedback/image-clipboard';
import { Toast } from '../feedback/toast';
import { imageInfoModal } from '../media/image-info-modal';
import { mediaAssetResolver } from '../media/media-asset-resolver';

export interface FloorSlotState {
    target: SlotMountTarget;
    imageId?: string;
    displayUrl: string;
    favorited: boolean;
    syncFavUI: (fav: boolean) => void;
}

export interface FloorSlotDisplayConfig {
    align?: string;
    objectFit?: string;
    maxHeight?: number;
    maxWidthPct?: number;
    rounded?: boolean;
    displayMode?: ImageDisplayMode;
}

export interface BuildFloorImageCardOptions {
    readonly effectiveChatId: string;
    readonly messageId: number;
    readonly effectiveSwipeId: number;
    readonly instructionIndex: number;
    readonly imageId: string | undefined;
    readonly displayUrl: string;
    readonly initialFavorited: boolean;
    readonly isLightboxEnabled: boolean;
    readonly isImageActionPanelEnabled: boolean;
    readonly displayCfg: FloorSlotDisplayConfig | undefined;
    readonly bindImageFallback: (img: HTMLImageElement) => void;
    readonly onOpenLightbox: (slotState: FloorSlotState) => Promise<void>;
    readonly onOpenImageActionPanel: (
        messageId: number,
        instructionIndex: number,
        imageId?: string,
        displayUrl?: string
    ) => Promise<void>;
}

export interface BuiltFloorImageCard {
    readonly imageContainer: HTMLElement;
    readonly slotState: FloorSlotState;
    readonly cleanupGestures?: () => void;
}

/** 将图片显示配置同步应用至已渲染的楼层容器 DOM */
export function applyDisplaySettingsToContainer(
    imageContainer: HTMLElement,
    displayCfg: FloorSlotDisplayConfig | undefined
): void {
    imageContainer.classList.remove(
        'da-floor-image-container--center',
        'da-floor-image-container--left',
        'da-floor-image-container--right'
    );
    if (displayCfg?.align === 'center') {
        imageContainer.classList.add('da-floor-image-container--center');
    } else if (displayCfg?.align === 'flex-start') {
        imageContainer.classList.add('da-floor-image-container--left');
    } else if (displayCfg?.align === 'flex-end') {
        imageContainer.classList.add('da-floor-image-container--right');
    }

    const displayMode = displayCfg?.displayMode || 'normal';
    const isCollapseMode = displayMode === 'collapse';
    imageContainer.classList.toggle('da-floor-image-container--collapse', isCollapseMode);
    const toggleBtn = imageContainer.querySelector(
        '.da-floor-image-collapse-toggle'
    ) as HTMLButtonElement | null;
    if (!isCollapseMode) {
        imageContainer.classList.remove('is-expanded');
        if (toggleBtn) {
            toggleBtn.setAttribute('aria-expanded', 'false');
            const labelEl = toggleBtn.querySelector('.da-floor-image-collapse-toggle__label');
            if (labelEl) {
                labelEl.textContent = '展开生成图片';
            }
        }
    }

    const imageBox = imageContainer.querySelector('.da-floor-image-box') as HTMLElement | null;
    if (imageBox) {
        imageBox.style.borderRadius = displayCfg?.rounded === false ? '0px' : '';
    }

    const imgEl = imageContainer.querySelector('.da-floor-image') as HTMLImageElement | null;
    if (imgEl) {
        imgEl.style.maxHeight = displayCfg?.maxHeight ? `${displayCfg.maxHeight}px` : '';
        imgEl.style.maxWidth = displayCfg?.maxWidthPct ? `${displayCfg.maxWidthPct}%` : '';
        imgEl.style.objectFit = displayCfg?.objectFit || '';
        imgEl.classList.toggle('da-floor-image--blurred', displayMode === 'blur');
    }
}

/** 构造楼层图像卡片容器及交互控件 */
export function buildFloorSlotImageCard(
    options: BuildFloorImageCardOptions
): BuiltFloorImageCard {
    const {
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
        onOpenLightbox,
        onOpenImageActionPanel,
    } = options;

    const favBtn = document.createElement('button');
    const slotState: FloorSlotState = {
        target: {
            chatId: effectiveChatId,
            messageId,
            swipeId: effectiveSwipeId,
            instructionIndex,
        },
        imageId,
        displayUrl,
        favorited: initialFavorited,
        syncFavUI: (fav: boolean) => {
            slotState.favorited = fav;
            favBtn.classList.toggle('is-active', fav);
            favBtn.title = fav ? '取消收藏' : '收藏图片';
            favBtn.innerHTML = renderIcon(fav ? 'starFilled' : 'star', 14);
        },
    };

    const imageContainer = document.createElement('div');
    imageContainer.className = 'da-floor-image-container st-da-root';

    const imageBox = document.createElement('div');
    imageBox.className = 'da-floor-image-box';

    const imgEl = document.createElement('img');
    imgEl.className = 'da-floor-image';
    bindImageFallback(imgEl);
    imgEl.src = displayUrl;
    imgEl.alt = 'AI 生成图像';
    imgEl.draggable = true;
    imgEl.loading = 'lazy';

    const resolveSlotBlob = (): Promise<Blob | null> =>
        imageStorage.resolveImageBlob(slotState.imageId, slotState.displayUrl);

    let justLongPressed = false;
    if (isLightboxEnabled) {
        imgEl.classList.add('da-floor-image--zoomable');
        imgEl.title = '点击查看大图';
        imgEl.addEventListener('click', (e) => {
            if (justLongPressed) {
                justLongPressed = false;
                e.stopPropagation();
                e.preventDefault();
                return;
            }
            e.stopPropagation();
            void onOpenLightbox(slotState);
        });
    }

    let cleanupGestures: (() => void) | undefined;
    if (isImageActionPanelEnabled) {
        imageBox.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            void onOpenImageActionPanel(
                messageId,
                instructionIndex,
                slotState.imageId,
                slotState.displayUrl
            );
        });

        let touchTimer: ReturnType<typeof setTimeout> | null = null;
        let clickSuppressionTimer: ReturnType<typeof setTimeout> | null = null;
        let touchStartX = 0;
        let touchStartY = 0;

        const cancelTouch = () => {
            if (touchTimer) {
                clearTimeout(touchTimer);
                touchTimer = null;
            }
        };

        const cancelAllGestures = () => {
            cancelTouch();
            if (clickSuppressionTimer) {
                clearTimeout(clickSuppressionTimer);
                clickSuppressionTimer = null;
            }
            justLongPressed = false;
        };

        imageBox.addEventListener(
            'touchstart',
            (e) => {
                if (e.touches.length !== 1) return;
                justLongPressed = false;
                const touch = e.touches[0];
                touchStartX = touch.clientX;
                touchStartY = touch.clientY;

                touchTimer = setTimeout(() => {
                    touchTimer = null;
                    justLongPressed = true;
                    void onOpenImageActionPanel(
                        messageId,
                        instructionIndex,
                        slotState.imageId,
                        slotState.displayUrl
                    );
                }, 500);
            },
            { passive: true }
        );

        imageBox.addEventListener(
            'touchmove',
            (e) => {
                if (!touchTimer) return;
                const touch = e.touches[0];
                if (touch) {
                    const dx = Math.abs(touch.clientX - touchStartX);
                    const dy = Math.abs(touch.clientY - touchStartY);
                    if (dx > 10 || dy > 10) {
                        cancelTouch();
                    }
                }
            },
            { passive: true }
        );

        imageBox.addEventListener('touchend', () => {
            cancelTouch();
            if (justLongPressed) {
                if (clickSuppressionTimer) clearTimeout(clickSuppressionTimer);
                clickSuppressionTimer = setTimeout(() => {
                    justLongPressed = false;
                    clickSuppressionTimer = null;
                }, 300);
            }
        });

        imageBox.addEventListener('touchcancel', cancelTouch, { passive: true });
        cleanupGestures = cancelAllGestures;
    }

    imageBox.appendChild(imgEl);

    const actionsContainer = document.createElement('div');
    actionsContainer.className = 'da-floor-image__actions';

    favBtn.type = 'button';
    favBtn.className = 'da-floor-image__action-btn';
    slotState.syncFavUI(initialFavorited);
    favBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (slotState.imageId) {
            const favResult = await imageStorage.toggleFavorite(slotState.imageId);
            if (!favResult.ok) {
                Toast.error('操作失败：本地图像记录不存在');
                return;
            }
            slotState.favorited = favResult.favorited;
            slotState.syncFavUI(favResult.favorited);
            Toast.info(favResult.favorited ? '已加入收藏' : '已取消收藏');
        }
    });
    actionsContainer.appendChild(favBtn);

    const infoBtn = document.createElement('button');
    infoBtn.type = 'button';
    infoBtn.className = 'da-floor-image__action-btn';
    infoBtn.title = '查看生成元信息';
    infoBtn.innerHTML = renderIcon('info', 14);
    infoBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const currentRecord = slotState.imageId
            ? await imageStorage.getImageRecord(slotState.imageId)
            : undefined;
        imageInfoModal.open({
            record: currentRecord,
            metadata: currentRecord?.metadata,
            imageUrl: slotState.displayUrl,
            onPreview: () => {
                void onOpenLightbox(slotState);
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
    });
    actionsContainer.appendChild(infoBtn);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'da-floor-image__action-btn';
    copyBtn.title = '复制图片';
    copyBtn.innerHTML = renderIcon('copy', 14);
    copyBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await copyResolvedImageWithToast(resolveSlotBlob);
    });
    actionsContainer.appendChild(copyBtn);

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'da-floor-image__action-btn';
    downloadBtn.title = '下载图片';
    downloadBtn.innerHTML = renderIcon('download', 14);
    downloadBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
            const safePrefix = slotState.imageId ? slotState.imageId.slice(0, 8) : Date.now();
            const ok = await mediaAssetResolver.downloadAsset({
                resolveBlob: resolveSlotBlob,
                url: slotState.displayUrl,
                fileNameBase: `st_draw_${safePrefix}`,
            });
            if (!ok) {
                Toast.error('下载失败，未找到可用图像资源');
            }
        } catch (err) {
            logger.error('下载图片异常:', err);
        }
    });
    actionsContainer.appendChild(downloadBtn);

    if (isImageActionPanelEnabled) {
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'da-floor-image__action-btn';
        editBtn.title = '编辑并重新生成';
        editBtn.innerHTML = renderIcon('sliders', 14);
        editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void onOpenImageActionPanel(
                messageId,
                instructionIndex,
                slotState.imageId,
                slotState.displayUrl
            );
        });
        actionsContainer.appendChild(editBtn);
    }

    imageBox.appendChild(actionsContainer);

    const collapseToggleBtn = document.createElement('button');
    collapseToggleBtn.type = 'button';
    collapseToggleBtn.className = 'da-floor-image-collapse-toggle';
    collapseToggleBtn.setAttribute('aria-expanded', 'false');
    collapseToggleBtn.innerHTML = `<span class="da-floor-image-collapse-toggle__arrow">${renderIcon('chevronRight', 13)}</span><span class="da-floor-image-collapse-toggle__icon">${renderIcon('image', 13)}</span><span class="da-floor-image-collapse-toggle__label">展开生成图片</span>`;
    collapseToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const expanded = imageContainer.classList.toggle('is-expanded');
        collapseToggleBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        const labelEl = collapseToggleBtn.querySelector('.da-floor-image-collapse-toggle__label');
        if (labelEl) {
            labelEl.textContent = expanded ? '收起生成图片' : '展开生成图片';
        }
    });

    imageContainer.appendChild(collapseToggleBtn);
    imageContainer.appendChild(imageBox);
    applyDisplaySettingsToContainer(imageContainer, displayCfg);

    return {
        imageContainer,
        slotState,
        cleanupGestures,
    };
}
