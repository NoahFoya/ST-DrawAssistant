/**
 * 本地图库选项卡视图 (GalleryTab / createGalleryTabDescriptor)。
 *
 * @remarks
 * 基于 Preact JSX 与 GalleryState 构建，专注于图像资产浏览、多维检索与批量管理
 * （本地存储容量监控与分级清理统一归口至“日志与统计”选项卡）：
 * 1. 顶部快筛与检索工具栏卡片（全部/收藏/未收藏快筛胶囊、关键词搜索、服务引擎筛选、时间排序与批量管理切换）；
 * 2. 批量选择操作条（全选当前页、取消全选、导出元数据 JSON、批量删除）；
 * 3. 响应式图像卡片网格 (MediaCard)；
 * 4. 底部分页导航栏。
 */

import type { VNode } from 'preact';
import { PROVIDER_SELECT_OPTIONS } from '../../domain';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import {
    TextInputControl,
    SelectControl,
    ButtonControl,
} from '../framework';
import type { StatefulSettingsTabDescriptor } from '../types';
import { MediaCard } from '../composite';
import { GalleryState } from '../state';
import { imageActionPanel, imageInfoModal, lightboxModal, mediaAssetResolver } from '../media';
import { Icon } from '../components/icon';

const galleryCopy = uiCatalog.workspaceTools.galleryTab;

const ENGINE_FILTER_OPTIONS = [
    { label: galleryCopy.allEnginesOption, value: 'all' },
    ...PROVIDER_SELECT_OPTIONS,
];

const SORT_MODE_OPTIONS = [
    { label: galleryCopy.sortDescOption, value: 'time-desc' },
    { label: galleryCopy.sortAscOption, value: 'time-asc' },
];

export function GalleryTab(props: { vm: GalleryState }): VNode {
    const { vm } = props;
    const summary = vm.storageSummary.value;
    const pageRecords = vm.pageRecords.value;
    const totalItems = vm.filteredRecords.value.length;
    const totalPages = vm.totalPages.value;
    const currentPage = vm.currentPage.value;
    const isBatchMode = vm.isBatchMode.value;
    const selectedIds = vm.selectedIds.value;
    const favFilter = vm.favoriteFilter.value;
    const galleryTasks = vm.filteredGalleryTasks.value;
    const tickNow = vm.taskTickNow.value;
    // 订阅 pageUrlMap 以在异步 Blob URL 解析完成时触发更新
    const urlMap = vm.pageUrlMap.value;

        const filterTabs = [
            { value: 'all', label: galleryCopy.filterAll, count: summary.totalImages },
            { value: 'favorited', label: galleryCopy.filterFavorited, count: summary.favoritedImages },
            {
                value: 'unfavorited',
                label: galleryCopy.filterUnfavorited,
                count: summary.unfavoritedImages,
            },
        ];

        return (
            <>
                <div className="da-gallery-toolbar-card">
                    <div className="da-gallery-toolbar-top">
                        <div
                            className="da-gallery-filter-pills"
                            role="tablist"
                            aria-label={galleryCopy.filterAriaLabel}
                        >
                            {filterTabs.map((tab) => {
                                const isActive = favFilter === tab.value;
                                return (
                                    <button
                                        key={tab.value}
                                        type="button"
                                        role="tab"
                                        aria-selected={isActive ? 'true' : 'false'}
                                        className={`da-gallery-pill${isActive ? ' is-active' : ''}`}
                                        onClick={() => vm.setFavoriteFilter(tab.value)}
                                    >
                                        <span>{tab.label}</span>
                                        <span className="da-gallery-pill__count">{tab.count}</span>
                                    </button>
                                );
                            })}
                        </div>

                        <div className="da-gallery-toolbar-actions">
                            <ButtonControl
                                label={galleryCopy.refreshBtn}
                                variant="secondary"
                                onClick={() => vm.refresh()}
                            />
                            <ButtonControl
                                label={
                                    isBatchMode
                                        ? galleryCopy.exitBatchBtn
                                        : galleryCopy.enterBatchBtn
                                }
                                variant={isBatchMode ? 'primary' : 'secondary'}
                                onClick={() => vm.toggleBatchMode()}
                            />
                        </div>
                    </div>

                    <div className="da-gallery-toolbar">
                        <TextInputControl
                            value={vm.keyword.value}
                            placeholder={galleryCopy.searchPlaceholder}
                            clearable={true}
                            onChange={(val) => vm.setKeyword(val)}
                        />

                        <div className="da-gallery-filter-row">
                            <SelectControl
                                value={vm.engineFilter.value}
                                options={ENGINE_FILTER_OPTIONS}
                                onChange={(val) => vm.setEngineFilter(val)}
                            />
                            <SelectControl
                                value={vm.sortMode.value}
                                options={SORT_MODE_OPTIONS}
                                onChange={(val) => vm.setSortMode(val)}
                            />
                        </div>
                    </div>
                </div>

                {isBatchMode && (
                    <div className="da-gallery-batch-toolbar">
                        <div className="da-gallery-batch-toolbar__left">
                            <span className="da-gallery-batch-count">
                                {formatUiText(galleryCopy.batchSelectedTemplate, {
                                    count: selectedIds.size,
                                })}
                            </span>
                            <ButtonControl
                                label={galleryCopy.selectAllPageBtn}
                                variant="secondary"
                                size="sm"
                                onClick={() => vm.selectAllCurrentPage()}
                            />
                            <ButtonControl
                                label={galleryCopy.clearSelectionBtn}
                                variant="secondary"
                                size="sm"
                                onClick={() => vm.clearSelection()}
                            />
                        </div>

                        <div className="da-gallery-batch-toolbar__right">
                            <ButtonControl
                                label={galleryCopy.exportBackupBtn}
                                variant="secondary"
                                size="sm"
                                onClick={() => vm.exportSelectedBackup()}
                            />
                            <ButtonControl
                                label={galleryCopy.batchDeleteBtn}
                                variant="danger"
                                size="sm"
                                onClick={() => void vm.deleteSelectedItems()}
                            />
                        </div>
                    </div>
                )}

                <div className="da-gallery-stream-container">
                    <div className="da-media-grid">
                        {currentPage === 1 &&
                            galleryTasks.map((task) => {
                                const isFailed = task.status === 'failed';
                                const elapsedSec = Math.max(
                                    0,
                                    Math.floor((tickNow - task.createdAt) / 1000)
                                );
                                return (
                                    <MediaCard
                                        key={`task_${task.taskId}`}
                                        item={{
                                            id: task.taskId,
                                            status: isFailed ? 'failed' : 'generating',
                                            durationSec: isFailed ? undefined : elapsedSec,
                                            errorMessage: task.error,
                                        }}
                                        onCancel={
                                            !isFailed
                                                ? () => vm.cancelGalleryTask(task.taskId)
                                                : undefined
                                        }
                                        onRetry={
                                            isFailed
                                                ? () => void vm.retryGalleryTask(task.taskId)
                                                : undefined
                                        }
                                        onDelete={
                                            isFailed
                                                ? () => vm.dismissGalleryTask(task.taskId)
                                                : undefined
                                        }
                                    />
                                );
                            })}
                        {pageRecords.length === 0 && (currentPage !== 1 || galleryTasks.length === 0) ? (
                            <div className="da-gallery-empty">
                                <div className="da-gallery-empty__icon">
                                    <Icon name="image" size={32} />
                                </div>
                                <div className="da-gallery-empty__title">{galleryCopy.emptyTitle}</div>
                                <div className="da-gallery-empty__sub">{galleryCopy.emptySubtitle}</div>
                            </div>
                        ) : (
                            pageRecords.map((record) => {
                                const displayUrl =
                                    vm.getDisplayUrl(record) ??
                                    urlMap.get(record.imageId);
                                const isLoadFailed = vm.loadFailedIds.value.has(
                                    record.imageId
                                );
                                const effectiveStatus = isLoadFailed ? 'failed' : record.status;
                                return (
                                    <MediaCard
                                        key={record.imageId}
                                        item={{
                                            id: record.imageId,
                                            status: effectiveStatus,
                                            url: displayUrl,
                                            isFavorite: Boolean(record.favorited),
                                            ...(isLoadFailed
                                                ? { errorMessage: galleryCopy.loadFailedText }
                                                : {}),
                                        }}
                                        selectable={isBatchMode}
                                        selected={selectedIds.has(record.imageId)}
                                        onSelect={(selected, item) =>
                                            vm.toggleSelectItem(item.id, selected)
                                        }
                                        onPreview={() =>
                                            void vm.openLightboxForRecord(record.imageId)
                                        }
                                        onInfo={() => {
                                            imageInfoModal.open({
                                                record,
                                                metadata: record.metadata,
                                                imageUrl: displayUrl,
                                                onEdit: () =>
                                                    void vm.openRegenerateForRecord(
                                                        record,
                                                        displayUrl
                                                    ),
                                                onPreview: () =>
                                                    void vm.openLightboxForRecord(
                                                        record.imageId
                                                    ),
                                                onDelete: () => {
                                                    void vm.deleteSingleRecord(record.imageId);
                                                },
                                            });
                                        }}
                                        onRegenerate={() =>
                                            void vm.openRegenerateForRecord(record, displayUrl)
                                        }
                                        onToggleFavorite={(fav, item) =>
                                            vm.toggleFavorite(item.id, fav)
                                        }
                                        onImageError={(item) =>
                                            vm.retryLoadRecord(item.id, true)
                                        }
                                        onRetry={(item) =>
                                            void vm.retryLoadRecord(item.id)
                                        }
                                        onDelete={(item) =>
                                            void vm.deleteSingleRecord(item.id)
                                        }
                                    />
                                );
                            })
                        )}
                    </div>
                </div>

                <div className="da-gallery-pagination">
                    <ButtonControl
                        label={galleryCopy.prevPageBtn}
                        variant="secondary"
                        size="sm"
                        disabled={currentPage <= 1}
                        onClick={() => vm.prevPage()}
                    />
                    <span className="da-gallery-pagination__info">
                        {formatUiText(galleryCopy.paginationInfoTemplate, {
                            page: currentPage,
                            totalPages,
                            totalItems,
                        })}
                    </span>
                    <ButtonControl
                        label={galleryCopy.nextPageBtn}
                        variant="secondary"
                        size="sm"
                        disabled={currentPage >= totalPages}
                        onClick={() => vm.nextPage()}
                    />
                </div>
            </>
        );
}

export function createGalleryTabDescriptor(): StatefulSettingsTabDescriptor<GalleryState> {
    return {
        id: 'gallery',
        title: getTabDisplayTitle('gallery'),
        className: 'da-gallery-manager-widget',
        createState: () =>
            new GalleryState(undefined, {
                openImageActionPanel: (context) => {
                    imageActionPanel.open(context);
                },
                openLightbox: (items, startIndex) => {
                    lightboxModal.openItems(items, startIndex);
                },
                resolveDisplayUrl: (scope, imageId, isStillValid) =>
                    mediaAssetResolver.resolveDisplayUrl({ scope, imageId, isStillValid }),
                recoverBrokenUrl: (scope, imageId, brokenUrl, isStillValid) =>
                    mediaAssetResolver.recoverBrokenUrl({
                        scope,
                        imageId,
                        brokenUrl,
                        isStillValid,
                    }),
            }),
        render: (vm) => <GalleryTab vm={vm} />,
    };
}
