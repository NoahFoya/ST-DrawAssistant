/**
 * 生图任务四阶段执行器 (DrawingTaskRunner)。
 *
 * @remarks
 * 从 `GenerationOrchestrator` 拆出的单任务执行流程，负责：
 * 1. 超时定时与外部 `AbortController` 取消联锁检查；
 * 2. 阶段一：检索 Provider 并调用 `provider.generate`；
 * 3. 阶段二：校验原始图像、提取原生头信息、按配置转码压缩并补全元数据；
 * 4. 阶段三：写入本地 IndexedDB 并在同会话下回写楼层资产坐标；
 * 5. 阶段四：更新完成态、广播 `image:ready` 与统一处理超时/取消/异常终结。
 */

import type {
    DrawingTask,
    DrawingTaskStatus,
    GenerationProvider,
    GenerationRequest,
    GenerationResult,
    ImageGenerationMetadata,
    ImageStorageQuality,
    ProviderRegistry,
    StoredImageRecord,
} from '@types';
import type { ImageStorage } from '../store/image-storage';
import type { SettingsStore } from '../store/settings-store';
import type { SessionLifecycleManager } from './session-lifecycle';
import type { EventBus } from '../util/event-bus';
import { DEFAULT_TASK_TIMEOUT_MS } from '../config/constants';
import { logger } from '../util/logger';
import { applyImageStorageQuality } from '../util/image-compress';
import {
    ensureImageBlobMetadata,
    extractGenerationMetadataFromBytes,
    type ExtractedImageMetadata,
} from '../util/image-metadata';
import { ensureValidImageBlob } from '../util/http-client';

/** 调度器向单任务执行流程注入的受控依赖接口 */
export interface DrawingTaskRunnerDeps {
    registry: ProviderRegistry;
    storage: ImageStorage;
    settingsStore: SettingsStore;
    eventBus: EventBus;
    sessionLifecycle: SessionLifecycleManager;
    getActiveChatId: () => string | undefined;
    getTask: (taskId: string) => DrawingTask | undefined;
    isTaskCancelled: (taskId: string) => boolean;
    transitionTaskStatus: (
        taskId: string,
        status: DrawingTaskStatus,
        extra?: { error?: string; imageId?: string; cancelReason?: string; silentToast?: boolean }
    ) => void;
    trackController: (taskId: string, controller: AbortController) => void;
    untrackController: (taskId: string) => void;
    trackTimeoutTimer: (taskId: string, timer: ReturnType<typeof setTimeout>) => void;
    untrackTimeoutTimer: (taskId: string) => void;
    finalizeFailure: (taskId: string, errorMsg: string, rawError?: unknown) => void;
    onTaskSettled: () => void;
}

/**
 * 执行单个生图任务的完整生命周期处理流程。
 */
export async function executeDrawingTaskPipeline(
    deps: DrawingTaskRunnerDeps,
    taskId: string,
    isEpochStale: () => boolean
): Promise<void> {
    const task = deps.getTask(taskId);
    if (!task) {
        if (!isEpochStale()) {
            deps.onTaskSettled();
        }
        return;
    }

    // 1. 使用任务入队时分配的唯一主键 imageId
    const imageId = task.imageId;
    if (!imageId) {
        if (!isEpochStale()) {
            deps.finalizeFailure(taskId, '生图任务缺少有效的图像标识符');
            deps.onTaskSettled();
        }
        return;
    }

    // 2. 先注册 AbortController，确保同步状态事件回调触发取消时可立即中止
    const controller = new AbortController();
    deps.trackController(taskId, controller);

    // 3. 将任务状态更新为 generating
    deps.transitionTaskStatus(taskId, 'generating', { imageId });

    if (isEpochStale()) {
        return;
    }

    if (controller.signal.aborted || deps.isTaskCancelled(taskId)) {
        deps.untrackController(taskId);
        if (!isEpochStale()) {
            deps.onTaskSettled();
        }
        return;
    }

    let isTimedOut = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutMs = DEFAULT_TASK_TIMEOUT_MS;

    const clearTaskTimer = (): void => {
        if (timeoutTimer !== null) {
            clearTimeout(timeoutTimer);
            timeoutTimer = null;
        }
        deps.untrackTimeoutTimer(taskId);
    };

    const checkAbortedOrTimedOut = async (savedId?: string): Promise<boolean> => {
        const stale = isEpochStale();
        const cancelled = deps.isTaskCancelled(taskId);
        if (!stale && !controller.signal.aborted && !cancelled && !isTimedOut) {
            return false;
        }
        if (savedId) {
            await deps.storage.deleteImage(savedId).catch((delErr) => {
                logger.warn(`清理已取消/超时任务的未关联图像记录失败 [${savedId}]:`, delErr);
            });
        }
        if (stale) {
            return true;
        }
        if (cancelled) {
            logger.info(`已取消任务退出，已丢弃未保存结果: ${taskId}`);
        } else if (isTimedOut) {
            const timeoutSec = Math.round(timeoutMs / 1000);
            deps.finalizeFailure(taskId, `生图服务响应超时 (${timeoutSec}s)`);
        } else {
            deps.finalizeFailure(taskId, '生图任务已中止');
        }
        return true;
    };

    try {
        const configuredTimeout = deps.settingsStore.get('taskTimeoutMs');
        timeoutMs =
            typeof configuredTimeout === 'number' && configuredTimeout > 0
                ? configuredTimeout
                : DEFAULT_TASK_TIMEOUT_MS;

        timeoutTimer = setTimeout(() => {
            if (isEpochStale()) {
                return;
            }
            isTimedOut = true;
            logger.warn(`任务执行超时 (${Math.round(timeoutMs / 1000)}s): ${taskId}`);
            controller.abort(
                new DOMException(`Task timed out after ${timeoutMs}ms`, 'TimeoutError')
            );
        }, timeoutMs);
        deps.trackTimeoutTimer(taskId, timeoutTimer);

        // 4-6. 调度对应 Provider 执行生图请求
        const generated = await runProviderGeneration(deps, task, taskId, controller.signal);
        if (isEpochStale() || !generated || (await checkAbortedOrTimedOut())) {
            return;
        }

        // 7-8. 图像有效性校验、转码压缩与元数据写入
        const processed = await transcodeAndEmbedMetadata(
            deps,
            task,
            generated.provider,
            generated.result,
            checkAbortedOrTimedOut
        );
        if (isEpochStale() || !processed) {
            return;
        }

        // 9-10. 本地 IndexedDB 持久化与同会话楼层插槽回写
        const persisted = await persistAndNotifyFloor(
            deps,
            task,
            taskId,
            imageId,
            processed.finalBlob,
            processed.finalizedMetadata,
            controller.signal,
            clearTaskTimer,
            checkAbortedOrTimedOut,
            isEpochStale
        );
        if (isEpochStale() || !persisted) {
            return;
        }

        // 11. 标记完成状态并广播事件
        completeTaskExecution(
            deps,
            task,
            taskId,
            imageId,
            processed.finalizedMetadata,
            persisted.isGalleryDestination,
            persisted.shouldEmitReady,
            isEpochStale
        );
    } catch (err: unknown) {
        handleTaskExecutionError(
            deps,
            taskId,
            err,
            controller,
            isTimedOut,
            timeoutMs,
            isEpochStale
        );
    } finally {
        clearTaskTimer();
        if (!isEpochStale()) {
            deps.untrackController(taskId);
        }

        // 统一清空底图与蒙版引用（含 Blob 与 Base64 字符串），防止内存占用滞留
        task.sourceImage = undefined;
        task.maskImage = undefined;

        // 仅在同生命周期纪元内递减活跃计数并调度后续队列
        if (!isEpochStale()) {
            deps.onTaskSettled();
        }
    }
}

/** 阶段一：检索驱动、构建请求快照并调用对应 Provider 生成原始图像 */
async function runProviderGeneration(
    deps: DrawingTaskRunnerDeps,
    task: DrawingTask,
    taskId: string,
    signal: AbortSignal
): Promise<{ provider: GenerationProvider; result: GenerationResult } | null> {
    const provider: GenerationProvider | undefined = deps.registry.getProvider(task.providerType);
    if (!provider) {
        deps.finalizeFailure(taskId, `未找到标识为 ${task.providerType} 的生图提供方`);
        return null;
    }

    const request: GenerationRequest = {
        prompt: task.prompt,
        negativePrompt: task.negativePrompt,
        promptSegments: task.promptSegments,
        loras: task.loras,
        sourceImage: task.sourceImage,
        maskImage: task.maskImage,
        parameters: task.parametersSnapshot,
    };

    const result = await provider.generate(request, signal);
    return { provider, result };
}

/** 阶段二：校验原始图像、提取原生头信息、按配置转码压缩并补全元数据 */
async function transcodeAndEmbedMetadata(
    deps: DrawingTaskRunnerDeps,
    task: DrawingTask,
    provider: GenerationProvider,
    result: GenerationResult,
    checkAbortedOrTimedOut: (savedId?: string) => Promise<boolean>
): Promise<{ finalBlob: Blob; finalizedMetadata: ImageGenerationMetadata } | null> {
    const validatedRawBlob = await ensureValidImageBlob(
        result?.blob,
        provider.name || task.providerType
    );
    let extractedSource: ExtractedImageMetadata | undefined;
    if (typeof validatedRawBlob.arrayBuffer === 'function') {
        try {
            const sourceBytes = new Uint8Array(await validatedRawBlob.arrayBuffer());
            extractedSource = extractGenerationMetadataFromBytes(sourceBytes);
        } catch {
            // 忽略原图头部解析异常
        }
    }

    const configuredQuality = (deps.settingsStore.get('imageQuality') || 'original') as ImageStorageQuality;
    const processedQualityBlob = await applyImageStorageQuality(validatedRawBlob, configuredQuality);

    if (await checkAbortedOrTimedOut()) {
        return null;
    }

    const supportsNegative = provider.supportsNegativePrompt !== false;
    const finalizedMetadata: ImageGenerationMetadata = {
        ...result.metadata,
        prompt: result.metadata?.prompt ?? task.prompt,
        negativePrompt: supportsNegative
            ? (result.metadata?.negativePrompt ?? task.negativePrompt)
            : undefined,
        rawPrompt: result.metadata?.rawPrompt ?? task.rawPrompt,
        rawNegativePrompt: supportsNegative
            ? (result.metadata?.rawNegativePrompt ?? task.rawNegativePrompt)
            : undefined,
        resolvedPromptPresetId:
            result.metadata?.resolvedPromptPresetId ?? task.resolvedPromptPresetId,
        resolvedPromptPresetName:
            result.metadata?.resolvedPromptPresetName ?? task.resolvedPromptPresetName,
        resolvedDrawingPresetId:
            result.metadata?.resolvedDrawingPresetId ?? task.resolvedDrawingPresetId,
        resolvedDrawingPresetName:
            result.metadata?.resolvedDrawingPresetName ?? task.resolvedDrawingPresetName,
    };

    const finalBlob = await ensureImageBlobMetadata({
        processedBlob: processedQualityBlob,
        metadata: finalizedMetadata,
        comfyPromptGraph: result.comfyPromptGraph,
        extractedSource,
    });

    if (await checkAbortedOrTimedOut()) {
        return null;
    }

    return { finalBlob, finalizedMetadata };
}

/** 阶段三：持久化记录至本地 IndexedDB 并按目标会话回写楼层消息插槽 */
async function persistAndNotifyFloor(
    deps: DrawingTaskRunnerDeps,
    task: DrawingTask,
    taskId: string,
    imageId: string,
    finalBlob: Blob,
    finalizedMetadata: ImageGenerationMetadata,
    signal: AbortSignal,
    clearTaskTimer: () => void,
    checkAbortedOrTimedOut: (savedId?: string) => Promise<boolean>,
    isEpochStale: () => boolean
): Promise<{ isGalleryDestination: boolean; shouldEmitReady: boolean } | null> {
    if (isEpochStale()) {
        return null;
    }
    const record: StoredImageRecord = {
        imageId,
        taskId: task.taskId,
        chatId: task.target?.chatId ?? task.sourceChatId,
        mimeType: finalBlob.type || 'image/png',
        byteSize: finalBlob.size,
        status: 'ready',
        metadata: finalizedMetadata,
        createdAt: Date.now(),
    };

    await deps.storage.saveImage(record, finalBlob);
    clearTaskTimer();

    if (await checkAbortedOrTimedOut(imageId)) {
        return null;
    }

    const isGalleryDestination = task.destination === 'gallery' || !task.target;
    let shouldEmitReady = true;
    if (!isGalleryDestination && task.target) {
        const currentChatId = deps.getActiveChatId();
        const isCrossSession = !currentChatId || currentChatId !== task.target.chatId;
        if (isCrossSession) {
            shouldEmitReady = false;
            logger.info(
                `[GenerationOrchestrator] 任务 [${taskId}] 完成时当前活跃会话 (${currentChatId ?? 'none'}) 与目标会话 (${task.target.chatId}) 不一致，仅保存至 IndexedDB 图库`
            );
        } else {
            let wroteSlot = false;
            try {
                wroteSlot = await deps.sessionLifecycle.updateMessageSlot(
                    task.target,
                    {
                        imageId,
                        ...(task.slotCommandHash ? { commandHash: task.slotCommandHash } : {}),
                    },
                    { signal }
                );
            } catch (writeErr) {
                logger.error(`任务 [${taskId}] 楼层资产回写异常:`, writeErr);
            }

            // 仅在尚未实际写入宿主楼层时才回滚已入库图像并中断收尾，避免楼层引用指向已删除资产
            if (isEpochStale() || (!wroteSlot && (await checkAbortedOrTimedOut(imageId)))) {
                if (!wroteSlot && isEpochStale()) {
                    await checkAbortedOrTimedOut(imageId);
                }
                return null;
            }
            if (!wroteSlot) {
                deps.eventBus.emit('toast:show', {
                    type: 'warn',
                    message: '图片已存入本地图库，但宿主会话保存失败',
                    duration: 4000,
                });
            }
        }
    }

    return { isGalleryDestination, shouldEmitReady };
}

/** 阶段四：更新任务完成态、广播 image:ready 通知并输出执行摘要日志 */
function completeTaskExecution(
    deps: DrawingTaskRunnerDeps,
    task: DrawingTask,
    taskId: string,
    imageId: string,
    finalizedMetadata: ImageGenerationMetadata,
    isGalleryDestination: boolean,
    shouldEmitReady: boolean,
    isEpochStale: () => boolean
): void {
    if (isEpochStale()) {
        return;
    }
    task.generationMetadata = finalizedMetadata;
    deps.transitionTaskStatus(taskId, 'completed', { imageId });

    if (isEpochStale()) {
        return;
    }
    if (shouldEmitReady) {
        deps.eventBus.emit('image:ready', {
            imageId,
            destination: isGalleryDestination ? 'gallery' : 'floor',
            ...(task.target ? { target: task.target } : {}),
            ...(task.sourceImageId ? { sourceImageId: task.sourceImageId } : {}),
        });
    }
    const dimSummary =
        finalizedMetadata.width && finalizedMetadata.height
            ? `${finalizedMetadata.width}×${finalizedMetadata.height}`
            : finalizedMetadata.aspectRatio || '--';
    logger.info(
        `生图任务执行成功: ${taskId} (资产 ID: ${imageId}, 引擎: ${task.providerType}, 模型: ${finalizedMetadata.baseModel || '默认'}, 规格: ${dimSummary}, 耗时: ${finalizedMetadata.durationMs ?? '-'}ms)`
    );
}

/** 统一处理任务执行阶段抛出的超时、取消与服务异常 */
function handleTaskExecutionError(
    deps: DrawingTaskRunnerDeps,
    taskId: string,
    err: unknown,
    controller: AbortController,
    isTimedOut: boolean,
    timeoutMs: number,
    isEpochStale: () => boolean
): void {
    if (isEpochStale()) {
        return;
    }
    if (deps.isTaskCancelled(taskId)) {
        logger.info(`已取消任务异常退出: ${taskId}`);
        return;
    }

    const isInnerTimeout =
        (err instanceof DOMException && err.name === 'TimeoutError') ||
        (controller.signal.reason instanceof DOMException &&
            controller.signal.reason.name === 'TimeoutError');
    if (isTimedOut) {
        const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
        deps.finalizeFailure(taskId, `生图服务响应超时 (${timeoutSec}s)`, err);
        return;
    }
    if (isInnerTimeout) {
        deps.finalizeFailure(taskId, '生图服务请求阶段响应超时', err);
        return;
    }

    if (controller.signal.aborted) {
        if (!isEpochStale()) {
            deps.finalizeFailure(taskId, '生图任务已中止', err);
        }
        return;
    }

    const errorMsg = err instanceof Error ? err.message : (typeof err === 'string' ? err : '生图服务执行异常');
    deps.finalizeFailure(taskId, errorMsg, err);
}
