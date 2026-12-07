/**
 * 楼层图像操作面板唤起与重绘任务提交协调器 (`floor-regen-submitter.ts`)。
 *
 * @remarks
 * 负责拉取历史图像记录后打开 `imageActionPanel`、校验当前 presets 引用资产完整性，
 * 并驱动楼层骨架屏或重绘遮罩展示后向 `floorCoordinator` 提交重绘与局部重绘任务。
 */

import type { ProviderType, SlotMountTarget, StoredImageRecord } from '@types';
import { validateCurrentPresetAssets } from '../../pipeline/asset-sync-coordinator';
import { buildFloorSlotKey, floorCoordinator } from '../../pipeline/floor-coordinator';
import {
    buildRegenerationSubmitSpec,
    type InpaintOverrideInput,
    type ReplayMode,
    type SeedMode,
} from '../../pipeline/regeneration-planner';
import { settingsStore } from '../../store/settings-store';
import { logger } from '../../util/logger';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { imageActionPanel } from '../media/image-action-panel';

export interface FloorRegenSpecOptions {
    record?: StoredImageRecord;
    fallbackRawPrompt?: string;
    fallbackRawNegativePrompt?: string;
    replayMode: ReplayMode;
    seedMode: SeedMode;
    editedPrompt: string;
    editedNegativePrompt?: string;
    inpaint?: InpaintOverrideInput;
}

export interface FloorRegenSubmitterPorts {
    readonly isDisposed: () => boolean;
    readonly getSlotImageContainer: (slotKey: string) => HTMLElement | undefined;
    readonly renderSkeleton: (
        messageId: number,
        instructionIndex: number,
        chatId?: string,
        swipeId?: number
    ) => void;
    readonly removeSkeleton: (
        messageId: number,
        instructionIndex: number,
        chatId?: string,
        swipeId?: number
    ) => void;
    readonly submitFloorRegenWithSpec?: (
        target: SlotMountTarget,
        options: FloorRegenSpecOptions
    ) => Promise<boolean>;
}

export class FloorRegenSubmitter {
    private openActionSeq = 0;
    private readonly ports: FloorRegenSubmitterPorts;

    public constructor(ports: FloorRegenSubmitterPorts) {
        this.ports = ports;
    }

    public bumpOpenActionSeq(): void {
        this.openActionSeq += 1;
    }

    /** 打开楼层图像编辑与操作面板 */
    public async openImageActionPanel(
        messageId: number,
        instructionIndex: number,
        imageId?: string,
        displayUrl?: string
    ): Promise<void> {
        if (this.ports.isDisposed()) return;
        const seq = ++this.openActionSeq;
        const { imageStorage } = await import('../../store/image-storage');
        const record = imageId ? await imageStorage.getImageRecord(imageId) : undefined;
        if (this.ports.isDisposed() || seq !== this.openActionSeq) return;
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
                const submitFn =
                    this.ports.submitFloorRegenWithSpec ??
                    ((t: SlotMountTarget, o: FloorRegenSpecOptions) =>
                        this.submitFloorRegenWithSpec(t, o));
                return await submitFn(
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
                const submitFn =
                    this.ports.submitFloorRegenWithSpec ??
                    ((t: SlotMountTarget, o: FloorRegenSpecOptions) =>
                        this.submitFloorRegenWithSpec(t, o));
                return await submitFn(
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

    /** 依据重绘决策构建规范提交参数并回传至楼层队列（同时支持原参数复现与当前配置重绘） */
    public async submitFloorRegenWithSpec(
        target: SlotMountTarget,
        options: FloorRegenSpecOptions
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
        const container = this.ports.getSlotImageContainer(containerKey);
        const imgEl = container?.querySelector('.da-floor-image');
        if (imgEl) {
            imgEl.classList.add('da-floor-image--regenerating');
        } else {
            this.ports.renderSkeleton(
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
            this.ports.removeSkeleton(
                target.messageId,
                target.instructionIndex,
                target.chatId,
                swipeId
            );
            imgEl?.classList.remove('da-floor-image--regenerating');
            Toast.error('重新生成任务提交失败，请前往「日志与统计」查看详情');
            return false;
        }
    }
}
