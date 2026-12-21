/**
 * 本地图库状态模型 (GalleryState)。
 *
 * @remarks
 * 管理本地图库的状态与交互逻辑：
 * 包含关键词检索、引擎筛选、收藏状态筛选、排序、分页、批量操作、
 * JSON 备份导出、全屏大图预览及 Blob Object URL 内存生命周期管理。
 */

import { signal, computed, type Signal, type ReadonlySignal } from '@preact/signals';
import type { DrawingTask, ProviderType, StoredImageRecord } from '@types';
import type { Disposable } from '../types';
import type { StorageSummaryData } from '../composite/storage-bar';
import { StorageMaintenanceService, GALLERY_QUERY_LIMIT } from './storage-maintenance';
import { imageStorage } from '../../store/image-storage';
import { settingsStore } from '../../store/settings-store';
import { ScopedUrlPool } from '../../store/url-pool';
import { eventBus } from '../../util/event-bus';
import {
    downloadJsonFile,
    revokeBlobObjectUrl,
} from '../../util/browser-io';
import { validateCurrentPresetAssets } from '../../pipeline/asset-sync-coordinator';
import {
    generationOrchestrator,
    type SubmitTaskOptions,
} from '../../pipeline/generation-orchestrator';
import {
    buildRegenerationSubmitSpec,
    inspectRecordForRegeneration,
    type InpaintOverrideInput,
    type ReplayMode,
    type SeedMode,
} from '../../pipeline/regeneration-planner';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { logger } from '../../util/logger';

const DEFAULT_GALLERY_PAGE_SIZE = 24;

export interface GalleryImageActionDecision {
    readonly prompt: string;
    readonly negativePrompt?: string;
    readonly replayMode: ReplayMode;
    readonly seedMode: SeedMode;
}

export interface GalleryInpaintSubmissionData {
    readonly initImage: string;
    readonly maskImage: string;
    readonly prompt: string;
    readonly negativePrompt?: string;
    readonly width?: number;
    readonly height?: number;
    readonly denoiseStrength: number;
    readonly maskBlur: number;
}

export interface GalleryImageActionContext {
    readonly source: 'gallery';
    readonly imageId: string;
    readonly imageUrl?: string;
    readonly prompt: string;
    readonly negativePrompt?: string;
    readonly record: StoredImageRecord;
    readonly defaultReplayMode: ReplayMode;
    readonly onSubmitRegenerate: (decision: GalleryImageActionDecision) => Promise<boolean | void> | boolean | void;
    readonly onSubmitInpaint: (
        data: GalleryInpaintSubmissionData,
        decision: Pick<GalleryImageActionDecision, 'replayMode' | 'seedMode'>
    ) => Promise<boolean | void> | boolean | void;
}

export interface GalleryLightboxItem {
    readonly url: string;
    readonly imageId?: string;
    readonly title?: string;
    favorited?: boolean;
    readonly onFavoriteChange?: (favorited: boolean) => void;
    readonly onEdit?: () => void;
}

/**
 * 图库状态向 UI 视图请求弹窗与媒体解析能力的回调端口（避免 State 层反向耦合 DOM 弹窗单例）。
 */
export interface GalleryModalPorts {
    readonly openImageActionPanel?: (context: GalleryImageActionContext) => void;
    readonly openLightbox?: (items: GalleryLightboxItem[], startIndex: number) => void;
    readonly resolveDisplayUrl?: (
        scope: ScopedUrlPool,
        imageId: string,
        isStillValid: () => boolean
    ) => Promise<string | undefined>;
    readonly recoverBrokenUrl?: (
        scope: ScopedUrlPool,
        imageId: string,
        brokenUrl: string | undefined,
        isStillValid: () => boolean
    ) => Promise<string | undefined>;
}

export class GalleryState implements Disposable {
    public readonly pageSize: number;

    /** 全量有效图像记录 */
    public readonly allRecords: Signal<StoredImageRecord[]>;
    /** 存储空间容量摘要 */
    public readonly storageSummary: Signal<StorageSummaryData>;

    /** 检索与筛选条件信号 */
    public readonly keyword: Signal<string>;
    public readonly engineFilter: Signal<string>;
    public readonly favoriteFilter: Signal<string>;
    public readonly sortMode: Signal<string>;
    public readonly currentPage: Signal<number>;

    /** 批量管理模式与已选 ID 集合 */
    public readonly isBatchMode: Signal<boolean>;
    public readonly selectedIds: Signal<Set<string>>;

    /** 当前页已解析的图像 URL 映射表 (imageId -> url) */
    public readonly pageUrlMap: Signal<Map<string, string>>;
    /** 已确认无法载入的图像 ID 集合（记录加载失败项，避免重绘时重复请求） */
    public readonly loadFailedIds: Signal<Set<string>>;
    /** 图库通道进行中与待处理的生图任务（用于卡片实时呈现进度与重试/取消） */
    public readonly galleryTasks: Signal<DrawingTask[]>;
    /** 经关键词、引擎与收藏状态筛选后的图库进行中/失败任务列表 */
    public readonly filteredGalleryTasks: ReadonlySignal<DrawingTask[]>;
    /** 实时耗时刷新时间戳（仅在存在进行中图库任务时启用 1 秒定时器） */
    public readonly taskTickNow: Signal<number>;

    /** 经过关键词、引擎、收藏状态与排序后的记录列表 */
    public readonly filteredRecords: ReadonlySignal<StoredImageRecord[]>;
    /** 总页数 */
    public readonly totalPages: ReadonlySignal<number>;
    /** 当前页切片记录列表 */
    public readonly pageRecords: ReadonlySignal<StoredImageRecord[]>;

    private readonly pageUrlPool = new ScopedUrlPool();
    private readonly lightboxHeldUrls = new Set<string>();
    private readonly autoRecoveryAttemptedIds = new Set<string>();
    private readonly dismissedTaskIds = new Set<string>();
    private readonly gallerySubmitSpecs = new Map<string, SubmitTaskOptions>();
    private readonly temporaryPreviewUrls = new ScopedUrlPool();
    private readonly disposers: (() => void)[] = [];
    private taskTickTimer: ReturnType<typeof setInterval> | null = null;
    private renderSeq = 0;
    private refreshSeq = 0;
    private summarySeq = 0;
    private regenOpenSeq = 0;
    private lightboxOpenSeq = 0;
    private isActive = false;
    private isDisposed = false;

    private readonly modalPorts: GalleryModalPorts;

    public constructor(
        pageSize = DEFAULT_GALLERY_PAGE_SIZE,
        modalPorts: GalleryModalPorts = {}
    ) {
        this.pageSize = pageSize;
        this.modalPorts = modalPorts;

        this.allRecords = signal<StoredImageRecord[]>([]);
        this.storageSummary = signal<StorageSummaryData>({
            usedBytes: 0,
            totalBytes: 1024 * 1024 * 1024,
            usagePercentage: 0,
            totalImages: 0,
            favoritedImages: 0,
            unfavoritedImages: 0,
            failedCount: 0,
        });

        this.keyword = signal<string>('');
        this.engineFilter = signal<string>('all');
        this.favoriteFilter = signal<string>('all');
        this.sortMode = signal<string>('time-desc');
        this.currentPage = signal<number>(1);

        this.isBatchMode = signal<boolean>(false);
        this.selectedIds = signal<Set<string>>(new Set());
        this.pageUrlMap = signal<Map<string, string>>(new Map());
        this.loadFailedIds = signal<Set<string>>(new Set());
        this.galleryTasks = signal<DrawingTask[]>([]);
        this.taskTickNow = signal<number>(Date.now());

        this.filteredRecords = computed(() => {
            let result = [...this.allRecords.value];
            const kw = this.keyword.value.trim().toLowerCase();
            const eng = this.engineFilter.value;
            const fav = this.favoriteFilter.value;
            const sort = this.sortMode.value;

            if (kw) {
                result = result.filter((r) => {
                    const prompt = String(r.metadata?.prompt || '').toLowerCase();
                    const neg = String(r.metadata?.negativePrompt || '').toLowerCase();
                    const model = String(r.metadata?.baseModel ?? '').toLowerCase();
                    const seed = String(r.metadata?.seed ?? '');
                    return (
                        prompt.includes(kw) ||
                        neg.includes(kw) ||
                        model.includes(kw) ||
                        seed.includes(kw)
                    );
                });
            }

            if (eng !== 'all') {
                result = result.filter(
                    (r) => String(r.metadata?.engine || '').toLowerCase() === eng.toLowerCase()
                );
            }

            if (fav === 'favorited') {
                result = result.filter((r) => Boolean(r.favorited));
            } else if (fav === 'unfavorited') {
                result = result.filter((r) => !r.favorited);
            }

            if (sort === 'time-asc') {
                result.sort((a, b) => a.createdAt - b.createdAt);
            } else {
                result.sort((a, b) => b.createdAt - a.createdAt);
            }

            return result;
        });

        this.filteredGalleryTasks = computed(() => {
            const kw = this.keyword.value.trim().toLowerCase();
            const eng = this.engineFilter.value;
            const fav = this.favoriteFilter.value;
            if (fav === 'favorited') {
                return [];
            }
            return this.galleryTasks.value.filter((t) => {
                if (
                    eng !== 'all' &&
                    String(t.providerType || '').toLowerCase() !== eng.toLowerCase()
                ) {
                    return false;
                }
                if (kw) {
                    const rawPrompt = String(t.rawPrompt || '').toLowerCase();
                    const prompt = String(t.prompt || '').toLowerCase();
                    const neg = String(t.negativePrompt || '').toLowerCase();
                    const err = String(t.error || '').toLowerCase();
                    if (
                        !rawPrompt.includes(kw) &&
                        !prompt.includes(kw) &&
                        !neg.includes(kw) &&
                        !err.includes(kw)
                    ) {
                        return false;
                    }
                }
                return true;
            });
        });

        this.totalPages = computed(
            () => Math.ceil(this.filteredRecords.value.length / this.pageSize) || 1
        );

        this.pageRecords = computed(() => {
            const total = this.totalPages.value;
            const page = Math.min(Math.max(1, this.currentPage.value), total);
            const startIndex = (page - 1) * this.pageSize;
            return this.filteredRecords.value.slice(startIndex, startIndex + this.pageSize);
        });

        // 监听全局收藏状态变更并实时同步视图模型列表（同时在筛选态下校准页码与当前页资源）
        const unsubFav = eventBus.on('image:favorite-changed', ({ imageId, favorited }) => {
            if (this.isDisposed) return;
            const hasItem = this.allRecords.value.some((r) => r.imageId === imageId);
            if (!hasItem) return;
            this.allRecords.value = this.allRecords.value.map((r) =>
                r.imageId === imageId ? { ...r, favorited } : r
            );
            this.clampCurrentPage();
            if (this.favoriteFilter.value !== 'all' && this.isActive) {
                void this.resolveCurrentPageUrls();
            }
            const summarySeq = ++this.summarySeq;
            void StorageMaintenanceService.computeStorageSummary(this.allRecords.value).then((summary) => {
                if (this.isDisposed || summarySeq !== this.summarySeq) return;
                this.storageSummary.value = summary;
            });
        });

        // 监听全局图片删除、批量清空、任务状态变更与生成完成事件（后台持久化后同步刷新图库状态）
        const unsubDeleted = eventBus.on('image:deleted', ({ imageId }) => {
            if (this.isDisposed) return;
            const hadRecord = this.removeRecordFromMemory(imageId);
            if (hadRecord && this.isActive) {
                void this.resolveCurrentPageUrls();
            }
        });
        const unsubCleared = eventBus.on('images:cleared', () => {
            if (this.isDisposed) return;
            this.clearRecordsFromMemory();
        });
        const unsubTaskStatus = eventBus.on('task:status', (payload) => {
            if (this.isDisposed || !payload?.task || payload.task.destination !== 'gallery') {
                return;
            }
            if (this.isActive) {
                this.syncGalleryTasks();
                if (payload.status === 'failed') {
                    Toast.error('图库重新生成失败，可在卡片重试或前往「日志与统计」查看详情');
                } else if (payload.status === 'cancelled' && !payload.silentToast) {
                    Toast.info('图库生成任务已取消');
                }
            }
        });
        const unsubReady = eventBus.on('image:ready', (payload) => {
            if (this.isDisposed || !this.isActive) return;
            this.syncGalleryTasks();
            void this.refresh();
            if (payload?.destination === 'gallery') {
                Toast.success('新图片已生成并保存至本地图库');
            }
        });

        this.disposers.push(unsubFav, unsubDeleted, unsubCleared, unsubTaskStatus, unsubReady);
    }

    /**
     * 页签激活时标记为活跃并拉取最新图库记录与图库通道任务状态。
     */
    public activate(): void {
        if (this.isDisposed) return;
        this.isActive = true;
        this.syncGalleryTasks();
        void this.refresh();
    }

    /**
     * 页签切出时停用活跃监听并释放重绘临时预览池，避免后台任务触发无谓查询或驻留冗余 URL。
     */
    public deactivate(): void {
        this.isActive = false;
        this.stopTaskTickTimer();
        this.temporaryPreviewUrls.dispose();
    }

    private clampCurrentPage(): void {
        if (this.currentPage.value > this.totalPages.value) {
            this.currentPage.value = this.totalPages.value;
        }
    }

    private async acquireIntoScope(
        scope: ScopedUrlPool,
        imageId: string,
        isStillValid: () => boolean
    ): Promise<string | undefined> {
        if (this.modalPorts.resolveDisplayUrl) {
            return this.modalPorts.resolveDisplayUrl(scope, imageId, isStillValid);
        }
        const existing = scope.get(imageId);
        if (existing) {
            return existing;
        }
        const blob = await imageStorage.getImageBlob(imageId);
        if (!isStillValid() || !blob || blob.size === 0) {
            return undefined;
        }
        return scope.get(imageId) ?? scope.acquire(imageId, blob);
    }

    private async recoverIntoScope(
        scope: ScopedUrlPool,
        imageId: string,
        brokenUrl: string | undefined,
        isStillValid: () => boolean
    ): Promise<string | undefined> {
        if (this.modalPorts.recoverBrokenUrl) {
            return this.modalPorts.recoverBrokenUrl(scope, imageId, brokenUrl, isStillValid);
        }
        const existing = scope.get(imageId);
        if (existing && existing !== brokenUrl) {
            return existing;
        }
        const blob = await imageStorage.getImageBlob(imageId);
        if (!isStillValid() || !blob || blob.size === 0) {
            return undefined;
        }
        const latest = scope.get(imageId);
        if (latest && latest !== brokenUrl) {
            return latest;
        }
        return scope.acquire(imageId, blob);
    }

    private stopTaskTickTimer(): void {
        if (this.taskTickTimer !== null) {
            clearInterval(this.taskTickTimer);
            this.taskTickTimer = null;
        }
    }

    /**
     * 同步图库独立通道中的活跃及失败任务列表，并按需启停耗时计时器。
     */
    public syncGalleryTasks(): void {
        if (this.isDisposed) return;
        const tasks = generationOrchestrator
            .getTasksByDestination('gallery')
            .filter(
                (t) =>
                    (t.status === 'pending' || t.status === 'generating' || t.status === 'failed') &&
                    !this.dismissedTaskIds.has(t.taskId)
            );
        this.galleryTasks.value = tasks;

        const hasRunning = tasks.some((t) => t.status === 'pending' || t.status === 'generating');
        if (hasRunning && this.isActive) {
            this.taskTickNow.value = Date.now();
            if (this.taskTickTimer === null) {
                this.taskTickTimer = setInterval(() => {
                    if (this.isDisposed || !this.isActive) {
                        this.stopTaskTickTimer();
                        return;
                    }
                    this.taskTickNow.value = Date.now();
                }, 1000);
            }
        } else {
            this.stopTaskTickTimer();
        }
    }

    /**
     * 从图库记录唤起统一重绘工作台（默认优先复现原图参数，支持切换当前全局配置与种子模式）。
     */
    public async openRegenerateForRecord(
        record: StoredImageRecord,
        preferredUrl?: string
    ): Promise<void> {
        if (this.isDisposed) return;
        const seq = ++this.regenOpenSeq;

        let displayUrl =
            preferredUrl ||
            this.getDisplayUrl(record) ||
            this.temporaryPreviewUrls.get(record.imageId);
        if (!displayUrl) {
            try {
                displayUrl = await this.acquireIntoScope(
                    this.temporaryPreviewUrls,
                    record.imageId,
                    () => !this.isDisposed && seq === this.regenOpenSeq
                );
            } catch (err) {
                logger.debug(`[GalleryState] 生成重绘临时预览失败 (${record.imageId}):`, err);
            }
        }

        if (this.isDisposed || seq !== this.regenOpenSeq) return;

        const openPanel = this.modalPorts.openImageActionPanel;
        if (!openPanel) {
            throw new Error('GalleryState 缺少 modalPorts.openImageActionPanel 端口注入，无法打开编辑重绘面板');
        }

        const inspection = inspectRecordForRegeneration(record);

        openPanel({
            source: 'gallery',
            imageId: record.imageId,
            imageUrl: displayUrl,
            prompt: inspection.rawPrompt,
            negativePrompt: inspection.rawNegativePrompt,
            record,
            defaultReplayMode: inspection.hasReplaySnapshot ? 'original' : 'current',
            onSubmitRegenerate: async (decision) => {
                return await this.submitGalleryRegen(record, {
                    replayMode: decision.replayMode,
                    seedMode: decision.seedMode,
                    editedPrompt: decision.prompt,
                    editedNegativePrompt: decision.negativePrompt,
                });
            },
            onSubmitInpaint: async (inpaintData, decision) => {
                return await this.submitGalleryRegen(record, {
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
                });
            },
        });
    }

    private async submitGalleryRegen(
        record: StoredImageRecord,
        options: {
            replayMode: ReplayMode;
            seedMode: SeedMode;
            editedPrompt: string;
            editedNegativePrompt?: string;
            inpaint?: InpaintOverrideInput;
        }
    ): Promise<boolean> {
        let spec: ReturnType<typeof buildRegenerationSubmitSpec>;
        try {
            spec = buildRegenerationSubmitSpec({
                record,
                replayMode: options.replayMode,
                seedMode: options.seedMode,
                editedPrompt: options.editedPrompt,
                editedNegativePrompt: options.editedNegativePrompt,
                inpaint: options.inpaint,
            });
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logger.error(`[GalleryState] 图库重绘参数校验阻断: ${msg}`);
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

        const submitOptions: SubmitTaskOptions = {
            destination: 'gallery',
            ...spec,
            providerType: targetProvider,
        };

        try {
            const taskId = await generationOrchestrator.submitTask(submitOptions);
            this.gallerySubmitSpecs.set(taskId, submitOptions);
            this.currentPage.value = 1;
            this.syncGalleryTasks();
            Toast.info('已加入图库生成队列');
            return true;
        } catch (err) {
            reportRuntimeError(
                '[GalleryState] 提交图库重绘任务失败:',
                '提交重新生成任务失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    /** 取消进行中的图库任务 */
    public cancelGalleryTask(taskId: string): void {
        generationOrchestrator.cancelTask(taskId, '用户主动取消图库任务');
        this.syncGalleryTasks();
    }

    /** 从图库网格移除失败任务的临时占位卡片 */
    public dismissGalleryTask(taskId: string): void {
        this.dismissedTaskIds.add(taskId);
        this.gallerySubmitSpecs.delete(taskId);
        this.syncGalleryTasks();
    }

    /** 一键重试失败的图库任务 */
    public async retryGalleryTask(taskId: string): Promise<void> {
        let spec = this.gallerySubmitSpecs.get(taskId);
        if (!spec) {
            const task = generationOrchestrator.getTask(taskId);
            if (!task) {
                this.dismissGalleryTask(taskId);
                Toast.error('未找到任务记录，无法重试，请从原图卡片重新发起生成');
                return;
            }
            const rawPrompt = (task.rawPrompt || '').trim();
            if (!rawPrompt) {
                this.dismissGalleryTask(taskId);
                Toast.error('任务缺少原始提示词，无法重试，请从原图卡片重新发起生成');
                return;
            }
            const params = { ...(task.parametersSnapshot || {}) };
            const sourceImage =
                task.sourceImage ?? (params.sourceImage as Blob | string | undefined);
            const maskImage = task.maskImage ?? (params.maskImage as Blob | string | undefined);
            spec = {
                destination: 'gallery',
                rawPrompt,
                providerType: task.providerType,
                sourceImageId: task.sourceImageId,
                sourceChatId: task.sourceChatId,
                sourceImage,
                maskImage,
                parameters: Object.keys(params).length > 0 ? params : undefined,
            };
        }

        if (spec.parameters?.mode === 'inpaint' && (!spec.sourceImage || !spec.maskImage)) {
            this.dismissGalleryTask(taskId);
            Toast.error('局部重绘任务缺少原图或蒙版画布数据，无法直接重试，请重新打开局部重绘画板提交');
            return;
        }

        try {
            const nextTaskId = await generationOrchestrator.submitTask(spec);
            this.dismissedTaskIds.add(taskId);
            this.gallerySubmitSpecs.delete(taskId);
            this.gallerySubmitSpecs.set(nextTaskId, spec);
            this.currentPage.value = 1;
            this.syncGalleryTasks();
            Toast.info('已重新提交图库生成任务');
        } catch (err) {
            reportRuntimeError(
                '[GalleryState] 重试图库任务失败:',
                '重新提交失败，请前往「日志与统计」查看详情',
                err
            );
        }
    }

    private removeRecordFromMemory(imageId: string): boolean {
        const hadRecord = this.allRecords.value.some((r) => r.imageId === imageId);
        if (hadRecord) {
            this.allRecords.value = this.allRecords.value.filter((r) => r.imageId !== imageId);
            this.clampCurrentPage();
        }

        if (this.selectedIds.value.has(imageId)) {
            const nextSel = new Set(this.selectedIds.value);
            nextSel.delete(imageId);
            this.selectedIds.value = nextSel;
        }

        this.temporaryPreviewUrls.release(imageId);

        const currentMap = this.pageUrlMap.value;
        const oldUrl = currentMap.get(imageId);
        const releasedFromPool = this.pageUrlPool.release(imageId);
        if (oldUrl && !releasedFromPool) {
            this.releaseUnpooledUrl(oldUrl);
        } else if (oldUrl) {
            this.lightboxHeldUrls.delete(oldUrl);
        }
        if (oldUrl || currentMap.has(imageId)) {
            const nextUrlMap = new Map(currentMap);
            nextUrlMap.delete(imageId);
            this.pageUrlMap.value = nextUrlMap;
        }

        if (hadRecord) {
            const summarySeq = ++this.summarySeq;
            void StorageMaintenanceService.computeStorageSummary(this.allRecords.value).then(
                (summary) => {
                    if (this.isDisposed || summarySeq !== this.summarySeq) return;
                    this.storageSummary.value = summary;
                }
            );
        }
        return hadRecord;
    }

    private clearRecordsFromMemory(): void {
        this.renderSeq += 1;
        this.allRecords.value = [];
        this.currentPage.value = 1;
        this.selectedIds.value = new Set();
        this.loadFailedIds.value = new Set();
        this.autoRecoveryAttemptedIds.clear();
        this.temporaryPreviewUrls.dispose();
        const prevPageUrls = this.pageUrlMap.value;
        for (const oldUrl of prevPageUrls.values()) {
            if (!this.pageUrlPool.hasUrl(oldUrl)) {
                revokeBlobObjectUrl(oldUrl);
            }
        }
        for (const heldUrl of this.lightboxHeldUrls) {
            if (!this.pageUrlPool.hasUrl(heldUrl)) {
                revokeBlobObjectUrl(heldUrl);
            }
        }
        this.lightboxHeldUrls.clear();
        this.pageUrlPool.dispose();
        this.pageUrlMap.value = new Map();

        const summarySeq = ++this.summarySeq;
        void StorageMaintenanceService.computeStorageSummary([]).then((summary) => {
            if (this.isDisposed || summarySeq !== this.summarySeq) return;
            this.storageSummary.value = summary;
        });
    }

    /**
     * 重新从 IndexedDB 加载全量记录并刷新统计摘要与当前页资源。
     */
    public async refresh(): Promise<void> {
        if (this.isDisposed) return;
        const seq = ++this.refreshSeq;
        try {
            this.autoRecoveryAttemptedIds.clear();
            if (this.loadFailedIds.value.size > 0) {
                this.loadFailedIds.value = new Set();
            }
            const records = await imageStorage.listImages({ limit: GALLERY_QUERY_LIMIT });
            if (this.isDisposed || seq !== this.refreshSeq) return;
            const summarySeq = ++this.summarySeq;
            const summary = await StorageMaintenanceService.computeStorageSummary(records);
            if (this.isDisposed || seq !== this.refreshSeq) return;
            this.allRecords.value = records;
            if (summarySeq === this.summarySeq) {
                this.storageSummary.value = summary;
            }
            if (this.currentPage.value > this.totalPages.value) {
                this.currentPage.value = this.totalPages.value;
            }
            await this.resolveCurrentPageUrls();
        } catch (err) {
            if (!this.isDisposed && seq === this.refreshSeq) {
                reportRuntimeError(
                    '[GalleryState] 刷新本地图库异常:',
                    '刷新本地图库记录失败，请前往「日志与统计」查看详情',
                    err
                );
            }
        }
    }

    /**
     * 为当前页记录异步解析本地 Blob URL（托管于图库独立作用域 URL 池）。
     */
    public async resolveCurrentPageUrls(): Promise<void> {
        if (this.isDisposed) return;
        const seq = ++this.renderSeq;
        const items = this.pageRecords.value;
        const nextMap = new Map<string, string>();
        const isCurrentRender = () => !this.isDisposed && seq === this.renderSeq;

        for (const record of items) {
            let displayUrl: string | undefined = record.remotePath || undefined;

            if (!displayUrl) {
                try {
                    displayUrl = await this.acquireIntoScope(
                        this.pageUrlPool,
                        record.imageId,
                        isCurrentRender
                    );
                } catch (err) {
                    logger.debug(`[GalleryState] 读取图库图像预览失败 (${record.imageId}):`, err);
                }
            }

            if (!isCurrentRender()) {
                return;
            }

            if (displayUrl) {
                nextMap.set(record.imageId, displayUrl);
            }
        }

        this.pageUrlPool.releaseMatching(
            (key, url) => nextMap.get(key) !== url && !this.lightboxHeldUrls.has(url)
        );
        this.pageUrlMap.value = nextMap;
    }

    /**
     * 获取指定记录的展示 URL（优先使用页面已解析或回退生成的有效 URL，其次使用 remotePath）。
     */
    public getDisplayUrl(record: StoredImageRecord): string | undefined {
        return this.pageUrlMap.value.get(record.imageId) || record.remotePath;
    }

    /**
     * 当图库卡片加载异常或用户点击重试时，尝试从 IndexedDB 重新生成本地 Blob URL。
     *
     * @remarks
     * 静默自动恢复在同一页面周期内对同一 `imageId` 仅允许执行一次：
     * 若新 URL 仍触发 `error`（如存储中是非空但不可解码的损坏二进制），直接进入 `loadFailedIds`
     * 终止进一步重试，仅当用户手动点击「重试」时清除拦截重新载入。
     */
    public async retryLoadRecord(imageId: string, silent = false): Promise<boolean> {
        const markFailed = () => {
            if (!this.loadFailedIds.value.has(imageId)) {
                const nextFailed = new Set(this.loadFailedIds.value);
                nextFailed.add(imageId);
                this.loadFailedIds.value = nextFailed;
            }
        };

        const clearFailed = () => {
            if (this.loadFailedIds.value.has(imageId)) {
                const nextFailed = new Set(this.loadFailedIds.value);
                nextFailed.delete(imageId);
                this.loadFailedIds.value = nextFailed;
            }
        };

        if (silent) {
            if (this.autoRecoveryAttemptedIds.has(imageId)) {
                markFailed();
                return false;
            }
            this.autoRecoveryAttemptedIds.add(imageId);
        } else {
            this.autoRecoveryAttemptedIds.delete(imageId);
            clearFailed();
        }

        try {
            const prevUrl = this.pageUrlMap.value.get(imageId);
            if (prevUrl) {
                this.lightboxHeldUrls.delete(prevUrl);
            }
            const freshUrl = await this.recoverIntoScope(
                this.pageUrlPool,
                imageId,
                prevUrl,
                () => !this.isDisposed
            );
            if (this.isDisposed) {
                return false;
            }
            if (!freshUrl) {
                markFailed();
                if (!silent) {
                    Toast.warning('本地存储中未找到有效图像数据');
                }
                return false;
            }
            if (prevUrl && prevUrl !== freshUrl) {
                // 若 prevUrl 非作用域池签发，补充回收外部注入的旧引用
                if (!this.pageUrlPool.hasUrl(prevUrl)) {
                    revokeBlobObjectUrl(prevUrl);
                }
            }
            clearFailed();
            const nextMap = new Map(this.pageUrlMap.value);
            nextMap.set(imageId, freshUrl);
            this.pageUrlMap.value = nextMap;
            return true;
        } catch (err) {
            markFailed();
            if (!silent) {
                reportRuntimeError(
                    `[GalleryState] 重试载入图像失败 (imageId: ${imageId}):`,
                    '重新载入图像失败，请前往「日志与统计」查看详情',
                    err,
                    'warn'
                );
            } else {
                logger.warn(`[GalleryState] 重试载入图像失败 (imageId: ${imageId}):`, err);
            }
            return false;
        }
    }

    public setKeyword(val: string): void {
        this.keyword.value = (val || '').trim().toLowerCase();
        this.currentPage.value = 1;
        void this.resolveCurrentPageUrls();
    }

    public setEngineFilter(val: string): void {
        this.engineFilter.value = val;
        this.currentPage.value = 1;
        void this.resolveCurrentPageUrls();
    }

    public setFavoriteFilter(val: string): void {
        this.favoriteFilter.value = val;
        this.currentPage.value = 1;
        void this.resolveCurrentPageUrls();
    }

    public setSortMode(val: string): void {
        this.sortMode.value = val;
        this.currentPage.value = 1;
        void this.resolveCurrentPageUrls();
    }

    public prevPage(): void {
        if (this.currentPage.value > 1) {
            this.currentPage.value -= 1;
            void this.resolveCurrentPageUrls();
        }
    }

    public nextPage(): void {
        if (this.currentPage.value < this.totalPages.value) {
            this.currentPage.value += 1;
            void this.resolveCurrentPageUrls();
        }
    }

    public toggleBatchMode(): void {
        const next = !this.isBatchMode.value;
        this.isBatchMode.value = next;
        if (!next) {
            this.selectedIds.value = new Set();
        }
    }

    public toggleSelectItem(imageId: string, selected: boolean): void {
        const next = new Set(this.selectedIds.value);
        if (selected) {
            next.add(imageId);
        } else {
            next.delete(imageId);
        }
        this.selectedIds.value = next;
    }

    public selectAllCurrentPage(): void {
        const next = new Set(this.selectedIds.value);
        for (const r of this.pageRecords.value) {
            next.add(r.imageId);
        }
        this.selectedIds.value = next;
    }

    /**
     * 清空当前所有勾选选区。
     */
    public clearSelection(): void {
        this.selectedIds.value = new Set();
    }

    /**
     * 切换单张图片标星收藏状态，返回持久化的更新结果是否成功。
     *
     * @param imageId 目标图片唯一标识符
     */
    public async toggleFavorite(imageId: string, _fav?: boolean): Promise<boolean> {
        if (this.isDisposed) return false;
        const result = await imageStorage.toggleFavorite(imageId);
        if (this.isDisposed) return result.ok;
        if (!result.ok) {
            Toast.error('操作失败：本地图像记录不存在');
            return false;
        }
        Toast.success(result.favorited ? '已加入收藏' : '已取消收藏');
        return true;
    }

    /**
     * 删除单张图片记录。
     *
     * @param imageId 目标图片唯一标识符
     */
    public async deleteSingleRecord(imageId: string): Promise<void> {
        if (this.isDisposed) return;
        const confirmed = await ConfirmDialog.confirm({
            title: '删除图片记录',
            message: '确定要删除此图像记录吗？',
            isDanger: true,
        });
        if (!confirmed || this.isDisposed) return;

        await imageStorage.deleteImage(imageId);
        if (this.isDisposed) return;
        this.removeRecordFromMemory(imageId);

        const summarySeq = ++this.summarySeq;
        const summary = await StorageMaintenanceService.computeStorageSummary(this.allRecords.value);
        if (this.isDisposed) return;
        if (summarySeq === this.summarySeq) {
            this.storageSummary.value = summary;
        }
        await this.resolveCurrentPageUrls();
        if (this.isDisposed) return;
        Toast.success('图片已删除');
    }

    /**
     * 导出选中项的 JSON 备份清单。
     */
    public exportSelectedBackup(): void {
        const sel = this.selectedIds.value;
        if (sel.size === 0) {
            Toast.info('请先勾选需要导出的图像记录');
            return;
        }

        const selectedRecords = this.allRecords.value.filter((r) => sel.has(r.imageId));
        const exportData = {
            exportVersion: '1.0.0',
            exportedAt: Date.now(),
            count: selectedRecords.length,
            records: selectedRecords,
        };

        try {
            downloadJsonFile(`st_draw_backup_${Date.now()}.json`, exportData);
            Toast.success(`成功导出 ${selectedRecords.length} 项备份清单`);
        } catch (err) {
            reportRuntimeError(
                '[GalleryState] 导出备份异常:',
                '导出失败，请前往「日志与统计」查看详情',
                err
            );
        }
    }

    /**
     * 批量删除已选记录（自动保护标星收藏记录）。
     */
    public async deleteSelectedItems(): Promise<void> {
        const sel = this.selectedIds.value;
        if (sel.size === 0) {
            Toast.info('请先勾选需要删除的条目');
            return;
        }

        const toDelete: StoredImageRecord[] = [];
        let protectedCount = 0;

        for (const id of sel) {
            const rec = this.allRecords.value.find((r) => r.imageId === id);
            if (rec) {
                if (rec.favorited) {
                    protectedCount++;
                } else {
                    toDelete.push(rec);
                }
            }
        }

        if (toDelete.length === 0) {
            Toast.info(
                protectedCount > 0
                    ? `选中的 ${protectedCount} 项均已标星收藏，受保护无法批量删除`
                    : '没有可删除的未标星图片'
            );
            return;
        }

        let confirmMsg = `确定要批量删除选中的 ${toDelete.length} 张未标星图片吗？`;
        if (protectedCount > 0) {
            confirmMsg += `\n（检测到 ${protectedCount} 项已标星收藏，将受到自动保护不被删除）`;
        }

        const confirmed = await ConfirmDialog.confirm({
            title: '批量删除图片',
            message: confirmMsg,
            isDanger: true,
        });
        if (!confirmed || this.isDisposed) return;

        const nextSel = new Set(sel);
        const nextUrlMap = new Map(this.pageUrlMap.value);
        for (const rec of toDelete) {
            await imageStorage.deleteImage(rec.imageId);
            if (this.isDisposed) return;
            nextSel.delete(rec.imageId);
            this.temporaryPreviewUrls.release(rec.imageId);
            const oldUrl = nextUrlMap.get(rec.imageId);
            const releasedFromPool = this.pageUrlPool.release(rec.imageId);
            if (oldUrl && !releasedFromPool) {
                this.releaseUnpooledUrl(oldUrl);
            } else if (oldUrl) {
                this.lightboxHeldUrls.delete(oldUrl);
            }
            nextUrlMap.delete(rec.imageId);
        }
        this.selectedIds.value = nextSel;
        this.pageUrlMap.value = nextUrlMap;

        Toast.success(`已批量删除 ${toDelete.length} 张图片`);
        await this.refresh();
    }

    /**
     * 打开全屏大图预览灯箱。
     */
    public async openLightboxForRecord(focusedImageId: string): Promise<void> {
        const seq = ++this.lightboxOpenSeq;
        const lightboxItems: GalleryLightboxItem[] = [];
        let startIndex = 0;
        const filtered = this.filteredRecords.value;
        const activePageUrls = new Set(this.pageUrlMap.value.values());

        // 释放上一轮仅由灯箱锁定、当前页已不展示的旧 Blob URL
        for (const heldUrl of this.lightboxHeldUrls) {
            if (!activePageUrls.has(heldUrl)) {
                const released = this.pageUrlPool.releaseMatching((_, url) => url === heldUrl);
                if (released === 0) {
                    revokeBlobObjectUrl(heldUrl);
                }
            }
        }
        this.lightboxHeldUrls.clear();

        for (let i = 0; i < filtered.length; i++) {
            const r = filtered[i];
            let url = this.getDisplayUrl(r);
            if (!url && r.imageId === focusedImageId) {
                const resolved = await this.acquireIntoScope(
                    this.pageUrlPool,
                    r.imageId,
                    () => !this.isDisposed && seq === this.lightboxOpenSeq
                );
                if (this.isDisposed || seq !== this.lightboxOpenSeq) return;
                if (resolved) {
                    url = resolved;
                    const nextMap = new Map(this.pageUrlMap.value);
                    nextMap.set(r.imageId, resolved);
                    this.pageUrlMap.value = nextMap;
                }
            }

            if (url) {
                if (url.startsWith('blob:')) {
                    this.lightboxHeldUrls.add(url);
                }
                const resolvedRecordUrl = url;
                lightboxItems.push({
                    url: resolvedRecordUrl,
                    imageId: r.imageId,
                    title: r.metadata?.prompt || '未命名作品',
                    favorited: Boolean(r.favorited),
                    onEdit: () => {
                        void this.openRegenerateForRecord(r, resolvedRecordUrl);
                    },
                });
                if (r.imageId === focusedImageId) {
                    startIndex = lightboxItems.length - 1;
                }
            }
        }

        if (this.isDisposed || seq !== this.lightboxOpenSeq) return;

        if (lightboxItems.length > 0) {
            const openLightbox = this.modalPorts.openLightbox;
            if (!openLightbox) {
                throw new Error('GalleryState 缺少 modalPorts.openLightbox 端口注入，无法打开全屏大图灯箱');
            }
            openLightbox(lightboxItems, startIndex);
        } else {
            Toast.info('暂无可预览的完整图像资源');
        }
    }

    private releaseUnpooledUrl(url: string): void {
        this.lightboxHeldUrls.delete(url);
        revokeBlobObjectUrl(url);
    }

    public dispose(): void {
        this.isActive = false;
        this.isDisposed = true;
        this.stopTaskTickTimer();
        this.renderSeq += 1;
        this.refreshSeq += 1;
        this.regenOpenSeq += 1;
        this.lightboxOpenSeq += 1;
        this.temporaryPreviewUrls.dispose();
        this.gallerySubmitSpecs.clear();
        for (const heldUrl of this.lightboxHeldUrls) {
            if (!this.pageUrlPool.hasUrl(heldUrl)) {
                revokeBlobObjectUrl(heldUrl);
            }
        }
        this.lightboxHeldUrls.clear();
        this.pageUrlPool.dispose();
        this.pageUrlMap.value = new Map();
        for (const disposer of this.disposers) {
            try {
                disposer();
            } catch {
                // 忽略注销异常
            }
        }
        this.disposers.length = 0;
    }
}
