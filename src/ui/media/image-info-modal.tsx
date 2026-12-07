/**
 * 图像元数据查看弹窗 (ImageInfoModal)。
 *
 * @remarks
 * 基于 Preact、`ModalShell` 与基础控件库构建，呈现生图参数与元数据：
 * 1. 支持正向/负向提示词与各项生成参数一键复制；
 * 2. 支持原图预览、IDB 本地 Blob 回退载入、下载原图、复制参数 JSON，以及可选的“编辑与重新生成”和“删除此记录”；
 * 3. 通过 `ModalShell` 统一接入 OverlayStack 栈管理、Esc 退出与遮罩点击退出。
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import type { ImageGenerationMetadata, ProviderType, StoredImageRecord } from '@types';
import {
    ButtonControl,
    ModalShell,
    mountModalPortal,
    type ModalPortalHandle,
    type ModalShellController,
} from '../framework';
import { overlayStack } from '../framework/overlay-stack';
import { Toast } from '../feedback/toast';
import { providerRegistry } from '../../provider/registry';
import { imageStorage } from '../../store/image-storage';
import { UrlPool } from '../../store/url-pool';
import { copyTextToClipboard, downloadImageAsset } from '../../util/browser-io';
import { dataUrlToBlob } from '../../util/http-client';
import { ICONS } from '../components/icons';
import { openAiVisionArchiveModal } from '../modal/ai-vision-archive-modal';
import { DEFAULT_LORA_WEIGHTS } from '../../domain/lora/lora-syntax';
import { formatNovelAIUcPresetLabel } from '../../domain';
import { logger } from '../../util/logger';
import { uiCatalog } from '../../config/ui-catalog';

const IMAGE_INFO_UI = uiCatalog.modals.imageInfo;

export interface ImageInfoModalOpenOptions {
    /** 图像技术元数据对象 */
    metadata?: ImageGenerationMetadata | Record<string, unknown>;
    /** 可选的图像预览地址 (URL 或 DataURL) */
    imageUrl?: string;
    /** 可选的资产记录完整上下文 */
    record?: StoredImageRecord;
    /** 可选的打开图片编辑面板回调（移动端可通过此入口唤出编辑面板） */
    onEdit?: () => void;
    /** 可选的预览原图回调（未提供时回退至浏览器新标签页打开） */
    onPreview?: (imageUrl: string) => void;
    /** 可选的删除当前图像记录回调 */
    onDelete?: () => void;
}

interface ParamEntry {
    label: string;
    value: string;
    copyValue?: string;
    wide?: boolean;
}

interface ParamSection {
    title: string;
    entries: ParamEntry[];
}

const TRANSPARENT_PLACEHOLDER =
    'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/** 内部追踪与不可复用的字段集合，不在可复用参数面板与复制 JSON 中展示 */
const NON_REUSABLE_META_KEYS = new Set([
    'rawPrompt',
    'rawNegativePrompt',
    'promptId',
    'filename',
    'parentImageId',
    'durationMs',
    'taskId',
    'imageId',
    'chatId',
    'remotePath',
    'resolvedPromptPresetId',
    'resolvedPromptPresetName',
    'resolvedDrawingPresetId',
    'resolvedDrawingPresetName',
]);

/** 已归类映射的已知元数据字段 */
const KNOWN_REUSABLE_META_KEYS = new Set([
    'prompt',
    'negativePrompt',
    'engine',
    'mode',
    'width',
    'height',
    'sampler',
    'scheduler',
    'steps',
    'cfgScale',
    'seed',
    'baseModel',
    'clipName',
    'vaeName',
    'clipSkip',
    'extraModels',
    'loras',
    'workflowId',
    'denoiseStrength',
    'maskBlur',
    'enableHires',
    'hiresUpscaler',
    'hiresScale',
    'hiresSteps',
    'hiresDenoise',
    'qualityToggle',
    'ucPreset',
    'cfgRescale',
    'smeaMode',
    'decrisper',
    'variety',
    'skipCfgAboveSigma',
    'v5Effort',
    'straightAlpha',
    'quality',
    'style',
    'background',
    'outputFormat',
    'aspectRatio',
    'imageSize',
    'resolution',
]);

function formatEngineDisplay(engine?: string): string | undefined {
    if (!engine) return undefined;
    return providerRegistry.getProvider(engine.toLowerCase() as ProviderType)?.name ?? engine;
}

function formatSmeaDisplay(mode?: string): string | undefined {
    if (!mode) return undefined;
    switch (mode) {
        case 'smea_dyn':
            return 'SMEA + Dyn';
        case 'smea':
            return 'SMEA';
        case 'none':
            return '关闭';
        default:
            return mode;
    }
}

function hasDisplayValue(val: unknown): boolean {
    if (val === undefined || val === null) return false;
    if (typeof val === 'string') return val.trim().length > 0;
    if (Array.isArray(val)) return val.length > 0;
    return true;
}

function formatBytes(bytes: number): string {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    const val = (bytes / Math.pow(1024, i)).toFixed(1);
    return `${val} ${units[i] || 'B'}`;
}

function buildReusableMetadataPayload(metadata: Record<string, unknown>): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(metadata)) {
        if (NON_REUSABLE_META_KEYS.has(key) || val === undefined) {
            continue;
        }
        result[key] = val;
    }
    return result;
}

function buildParamSections(
    metadata: Record<string, unknown>,
    record?: StoredImageRecord
): ParamSection[] {
    const pushIfPresent = (
        list: ParamEntry[],
        label: string,
        rawVal: unknown,
        opts?: { display?: string; copyValue?: string; wide?: boolean }
    ): void => {
        if (!hasDisplayValue(rawVal)) return;
        const text = opts?.display ?? String(rawVal);
        list.push({
            label,
            value: text,
            copyValue: opts?.copyValue ?? text,
            wide: opts?.wide,
        });
    };

    const coreEntries: ParamEntry[] = [];
    const rawEngine = metadata.engine as string | undefined;
    pushIfPresent(coreEntries, '服务引擎', rawEngine, {
        display: formatEngineDisplay(rawEngine),
        copyValue: rawEngine,
    });
    if (metadata.mode === 'inpaint' || metadata.mode === 'img2img' || metadata.mode === 'txt2img') {
        const modeDisplay =
            metadata.mode === 'inpaint'
                ? IMAGE_INFO_UI.inpaintBadge
                : metadata.mode === 'img2img'
                  ? IMAGE_INFO_UI.img2imgBadge
                  : IMAGE_INFO_UI.txt2imgBadge;
        pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.mode, metadata.mode, {
            display: modeDisplay,
            copyValue: String(metadata.mode),
        });
    }
    const widthVal = metadata.width ?? record?.width;
    const heightVal = metadata.height ?? record?.height;
    if (hasDisplayValue(widthVal) && hasDisplayValue(heightVal)) {
        coreEntries.push({
            label: IMAGE_INFO_UI.paramLabels.dimensions,
            value: `${widthVal} × ${heightVal}`,
        });
    }
    pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.sampler, metadata.sampler);
    pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.scheduler, metadata.scheduler);
    pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.steps, metadata.steps);
    pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.cfgScale, metadata.cfgScale);
    pushIfPresent(coreEntries, IMAGE_INFO_UI.paramLabels.seed, metadata.seed);

    const modelEntries: ParamEntry[] = [];
    const baseModel = metadata.baseModel as string | undefined;
    pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.baseModel, baseModel, {
        wide: Boolean(baseModel && baseModel.length > 36),
    });
    pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.clipName, metadata.clipName);
    pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.vaeName, metadata.vaeName);
    pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.clipSkip, metadata.clipSkip);
    if (Array.isArray(metadata.extraModels) && metadata.extraModels.length > 0) {
        const joined = metadata.extraModels.map((m) => String(m)).filter(Boolean).join(', ');
        pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.extraModels, joined, { wide: true });
    }
    if (Array.isArray(metadata.loras) && metadata.loras.length > 0) {
        const formattedLoras = metadata.loras
            .map((item) => {
                if (!item || typeof item !== 'object') return '';
                const name = String(item.modelName || '').trim();
                if (!name) return '';
                const mWeight = item.modelWeight ?? DEFAULT_LORA_WEIGHTS.modelWeight;
                const cWeight = item.clipWeight ?? mWeight;
                const baseWeights = mWeight === cWeight ? `${mWeight}` : `${mWeight}/${cWeight}`;
                const triggerSuffix =
                    typeof item.triggerWeight === 'number' && Number.isFinite(item.triggerWeight)
                        ? ` / Trigger:${item.triggerWeight}`
                        : '';
                return `${name} (${baseWeights}${triggerSuffix})`;
            })
            .filter(Boolean)
            .join(', ');
        pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.loras, formattedLoras, { wide: true });
    }
    pushIfPresent(modelEntries, IMAGE_INFO_UI.paramLabels.workflowId, metadata.workflowId);
    pushIfPresent(
        modelEntries,
        IMAGE_INFO_UI.paramLabels.drawingPreset,
        metadata.resolvedDrawingPresetName || metadata.resolvedDrawingPresetId
    );
    pushIfPresent(
        modelEntries,
        IMAGE_INFO_UI.paramLabels.promptPreset,
        metadata.resolvedPromptPresetName || metadata.resolvedPromptPresetId
    );

    const extEntries: ParamEntry[] = [];
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.denoiseStrength, metadata.denoiseStrength);
    if (hasDisplayValue(metadata.maskBlur)) {
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.maskBlur, metadata.maskBlur, {
            display: `${metadata.maskBlur} px`,
            copyValue: String(metadata.maskBlur),
        });
    }
    if (metadata.enableHires === true) {
        extEntries.push({
            label: IMAGE_INFO_UI.paramLabels.enableHires,
            value: IMAGE_INFO_UI.valueLabels.enabled,
            copyValue: 'true',
        });
    }
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.hiresUpscaler, metadata.hiresUpscaler);
    if (hasDisplayValue(metadata.hiresScale)) {
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.hiresScale, metadata.hiresScale, {
            display: `${metadata.hiresScale}x`,
            copyValue: String(metadata.hiresScale),
        });
    }
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.hiresSteps, metadata.hiresSteps);
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.hiresDenoise, metadata.hiresDenoise);
    if (typeof metadata.qualityToggle === 'boolean') {
        extEntries.push({
            label: IMAGE_INFO_UI.paramLabels.qualityToggle,
            value: metadata.qualityToggle
                ? IMAGE_INFO_UI.valueLabels.enabled
                : IMAGE_INFO_UI.valueLabels.disabled,
            copyValue: String(metadata.qualityToggle),
        });
    }
    if (hasDisplayValue(metadata.ucPreset)) {
        const rawUcPreset = String(metadata.ucPreset);
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.ucPreset, rawUcPreset, {
            display: formatNovelAIUcPresetLabel(rawUcPreset),
            copyValue: rawUcPreset,
        });
    }
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.cfgRescale, metadata.cfgRescale);
    if (hasDisplayValue(metadata.smeaMode)) {
        const rawSmea = String(metadata.smeaMode);
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.smeaMode, rawSmea, {
            display: formatSmeaDisplay(rawSmea),
            copyValue: rawSmea,
        });
    }
    if (metadata.decrisper === true) {
        extEntries.push({
            label: IMAGE_INFO_UI.paramLabels.decrisper,
            value: IMAGE_INFO_UI.valueLabels.enabled,
            copyValue: 'true',
        });
    }
    if (metadata.variety === true) {
        extEntries.push({
            label: IMAGE_INFO_UI.paramLabels.variety,
            value: IMAGE_INFO_UI.valueLabels.enabled,
            copyValue: 'true',
        });
    }
    if (
        typeof metadata.skipCfgAboveSigma === 'number' &&
        Number.isFinite(metadata.skipCfgAboveSigma)
    ) {
        const sigmaText = Number(metadata.skipCfgAboveSigma.toFixed(2)).toString();
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.skipCfgAboveSigma, metadata.skipCfgAboveSigma, {
            display: sigmaText,
            copyValue: String(metadata.skipCfgAboveSigma),
        });
    }
    if (metadata.v5Effort === 'high' || metadata.v5Effort === 'medium') {
        pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.v5Effort, metadata.v5Effort, {
            display:
                metadata.v5Effort === 'medium'
                    ? IMAGE_INFO_UI.valueLabels.v5EffortMedium
                    : IMAGE_INFO_UI.valueLabels.v5EffortHigh,
            copyValue: metadata.v5Effort,
        });
    }
    if (metadata.straightAlpha === true) {
        extEntries.push({
            label: IMAGE_INFO_UI.paramLabels.straightAlpha,
            value: IMAGE_INFO_UI.valueLabels.enabled,
            copyValue: 'true',
        });
    }
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.quality, metadata.quality);
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.style, metadata.style);
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.background, metadata.background);
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.outputFormat, metadata.outputFormat);
    pushIfPresent(extEntries, IMAGE_INFO_UI.paramLabels.aspectRatio, metadata.aspectRatio);
    pushIfPresent(
        extEntries,
        IMAGE_INFO_UI.paramLabels.resolution,
        metadata.imageSize ?? metadata.resolution
    );

    for (const [key, val] of Object.entries(metadata)) {
        if (
            KNOWN_REUSABLE_META_KEYS.has(key) ||
            NON_REUSABLE_META_KEYS.has(key) ||
            !hasDisplayValue(val)
        ) {
            continue;
        }
        const formatted = Array.isArray(val)
            ? val.map((item) => String(item)).join(', ')
            : typeof val === 'object'
              ? JSON.stringify(val)
              : String(val);
        if (!formatted) continue;
        extEntries.push({
            label: key,
            value: formatted,
            wide: formatted.length > 36,
        });
    }

    const sections: ParamSection[] = [];
    if (coreEntries.length > 0) {
        sections.push({ title: IMAGE_INFO_UI.sections.core, entries: coreEntries });
    }
    if (modelEntries.length > 0) {
        sections.push({ title: IMAGE_INFO_UI.sections.model, entries: modelEntries });
    }
    if (extEntries.length > 0) {
        sections.push({ title: IMAGE_INFO_UI.sections.ext, entries: extEntries });
    }
    return sections;
}

function ImageInfoModalView(props: {
    options: ImageInfoModalOpenOptions;
    fallbackUrlPool: UrlPool;
    onCloseModal: () => void;
    isStillOpen: () => boolean;
}): VNode {
    const { options, fallbackUrlPool, onCloseModal, isStillOpen } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const metadata = (options.metadata || options.record?.metadata || {}) as Record<string, unknown>;
    const record = options.record;
    const initialImageUrl = options.imageUrl || record?.remotePath || '';
    const imageId =
        record?.imageId ?? (typeof metadata.imageId === 'string' ? metadata.imageId : undefined);

    const [activeImageUrl, setActiveImageUrl] = useState(initialImageUrl);
    const fallbackTriedRef = useRef(false);
    const mountedRef = useRef(true);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    const copyText = useCallback(async (content: string, successMessage: string) => {
        const ok = await copyTextToClipboard(content);
        if (ok) {
            Toast.success(successMessage);
        } else {
            Toast.error('复制失败，请手动选择复制');
        }
    }, []);

    const downloadImage = useCallback(async () => {
        try {
            const ok = await downloadImageAsset({
                resolveBlob: () =>
                    imageId ? imageStorage.getImageBlob(imageId) : Promise.resolve(null),
                url: activeImageUrl,
                fileNameBase: `st_draw_${imageId || Date.now()}`,
            });
            if (!ok) {
                Toast.error('下载失败，未找到可用图像资源');
                return;
            }
            Toast.success('已开始下载图片');
        } catch (err) {
            logger.error('下载图片异常:', err);
            Toast.error('下载失败，请检查图像资源');
        }
    }, [activeImageUrl, imageId]);

    const openVisionExtract = useCallback(async () => {
        try {
            let blob: Blob | null =
                (imageId ? await imageStorage.getImageBlob(imageId) : null) ?? null;
            if (!blob && activeImageUrl) {
                if (activeImageUrl.startsWith('data:')) {
                    blob = dataUrlToBlob(activeImageUrl);
                } else {
                    const resp = await fetch(activeImageUrl);
                    if (resp.ok) {
                        blob = await resp.blob();
                    }
                }
            }
            if (!blob || blob.size === 0) {
                Toast.error('未能获取当前图像的二进制内容，无法发起识图建档');
                return;
            }
            openAiVisionArchiveModal({
                mode: 'extract',
                defaultScope: 'both',
                allowScopeSwitch: true,
                initialImageBlob: blob,
                initialImageOrigin: 'temp',
                onNavigateToSettings: () => shellControllerRef.current?.forceClose(),
            });
        } catch (err) {
            logger.warn('[ImageInfoModal] 准备识图建档图像失败:', err);
            Toast.error('读取当前图片失败，请尝试下载后再上传识图');
        }
    }, [activeImageUrl, imageId]);

    const handleImageError = useCallback(async () => {
        if (!mountedRef.current || !isStillOpen() || fallbackTriedRef.current || !imageId) {
            return;
        }
        fallbackTriedRef.current = true;
        try {
            const pooledUrl = fallbackUrlPool.getUrl(imageId);
            if (pooledUrl && pooledUrl !== activeImageUrl) {
                setActiveImageUrl(pooledUrl);
                return;
            }
            const blob = await imageStorage.getImageBlob(imageId);
            if (!mountedRef.current || !isStillOpen() || !blob || blob.size === 0) {
                return;
            }
            const fallbackUrl = fallbackUrlPool.createUrl(imageId, blob);
            setActiveImageUrl(fallbackUrl);
        } catch (err) {
            logger.warn(`[ImageInfoModal] 本地 Blob 回退载入失败 (imageId: ${imageId})`, err);
        }
    }, [activeImageUrl, fallbackUrlPool, imageId, isStillOpen]);

    const sections = useMemo(() => buildParamSections(metadata, record), [metadata, record]);

    const specItems = useMemo(() => {
        const items: Array<{ label: string; val: string }> = [];
        if (record) {
            items.push(
                { label: IMAGE_INFO_UI.techLabels.fileSize, val: formatBytes(record.byteSize) },
                { label: IMAGE_INFO_UI.techLabels.mimeType, val: record.mimeType || 'image/png' }
            );
        }
        if (typeof metadata.durationMs === 'number') {
            items.push({
                label: IMAGE_INFO_UI.techLabels.duration,
                val: `${(metadata.durationMs / 1000).toFixed(2)}s`,
            });
        }
        if (record?.createdAt) {
            items.push({
                label: IMAGE_INFO_UI.techLabels.createdAt,
                val: new Date(record.createdAt).toLocaleString(),
            });
        }
        return items;
    }, [metadata.durationMs, record]);

    const promptText = String(metadata.prompt || '');
    const negativeText = String(metadata.negativePrompt || '');
    const engineLabel = formatEngineDisplay(metadata.engine as string | undefined) || 'Standard';

    return (
        <ModalShell
            id="image-info-modal"
            size="xl"
            ariaLabel={IMAGE_INFO_UI.title}
            backdropClassName="da-inspect-backdrop"
            panelClassName="da-inspect-modal"
            headerClassName="da-inspect-header"
            bodyClassName="da-inspect-body"
            closeButtonAriaLabel={IMAGE_INFO_UI.closeAriaLabel}
            controllerRef={shellControllerRef}
            onClose={onCloseModal}
            title={
                <span className="da-inspect-header__left">
                    <span className="da-inspect-title">{IMAGE_INFO_UI.title}</span>
                    <span className="da-inspect-badge">{engineLabel}</span>
                    {(metadata.mode === 'inpaint' || metadata.mode === 'img2img') && (
                        <span className="da-inspect-badge da-inspect-badge--accent">
                            {metadata.mode === 'inpaint'
                                ? IMAGE_INFO_UI.inpaintBadge
                                : IMAGE_INFO_UI.img2imgBadge}
                        </span>
                    )}
                </span>
            }
        >
            <div className="da-inspect-col-meta">
                <div className="da-inspect-prompt-box">
                    <div className="da-inspect-prompt-header">
                        <div className="da-inspect-prompt-title">{IMAGE_INFO_UI.positiveLabel}</div>
                        <ButtonControl
                            variant="secondary"
                            size="sm"
                            label={IMAGE_INFO_UI.copyBtn}
                            className="da-inspect-copy-btn"
                            onClick={() => void copyText(promptText, '已复制 正向提示词')}
                        />
                    </div>
                    <div className="da-inspect-prompt-text">
                        {promptText || IMAGE_INFO_UI.emptyContentText}
                    </div>
                </div>

                {negativeText && (
                    <div className="da-inspect-prompt-box is-negative">
                        <div className="da-inspect-prompt-header">
                            <div className="da-inspect-prompt-title">{IMAGE_INFO_UI.negativeLabel}</div>
                            <ButtonControl
                                variant="secondary"
                                size="sm"
                                label={IMAGE_INFO_UI.copyBtn}
                                className="da-inspect-copy-btn"
                                onClick={() =>
                                    void copyText(negativeText, '已复制 负向提示词')
                                }
                            />
                        </div>
                        <div className="da-inspect-prompt-text">{negativeText}</div>
                    </div>
                )}

                {sections.map((section) => (
                    <div key={section.title} className="da-inspect-param-section">
                        <div className="da-inspect-section-header">{section.title}</div>
                        <div className="da-inspect-params-matrix">
                            {section.entries.map((entry, idx) => (
                                <div
                                    key={`${entry.label}_${idx}`}
                                    className={`da-inspect-param-cell${
                                        entry.wide ? ' da-inspect-param-cell--wide' : ''
                                    }`}
                                >
                                    <span className="da-inspect-param-label">{entry.label}</span>
                                    <span
                                        className="da-inspect-param-val is-copyable"
                                        title={IMAGE_INFO_UI.copyParamTooltip}
                                        onClick={() => {
                                            void copyText(
                                                entry.copyValue ?? entry.value,
                                                `已复制 ${entry.label}`
                                            );
                                        }}
                                    >
                                        {entry.value}
                                    </span>
                                </div>
                            ))}
                        </div>
                    </div>
                ))}
            </div>

            <div className="da-inspect-col-visual">
                {(activeImageUrl || imageId) && (
                    <div
                        className="da-inspect-preview-box"
                        title={
                            options.onPreview
                                ? IMAGE_INFO_UI.previewZoomTooltip
                                : IMAGE_INFO_UI.previewOpenTabTooltip
                        }
                        onClick={() => {
                            if (!activeImageUrl) return;
                            if (options.onPreview) {
                                const previewCallback = options.onPreview;
                                const isPrivateFallbackUrl = Boolean(
                                    imageId && fallbackUrlPool.getUrl(imageId) === activeImageUrl
                                );
                                const safePreviewUrl = isPrivateFallbackUrl
                                    ? initialImageUrl
                                    : activeImageUrl;
                                shellControllerRef.current?.forceClose();
                                previewCallback(safePreviewUrl);
                                return;
                            }
                            window.open(activeImageUrl, '_blank');
                        }}
                    >
                        <img
                            className="da-inspect-preview-img"
                            alt={IMAGE_INFO_UI.previewAlt}
                            src={activeImageUrl || TRANSPARENT_PLACEHOLDER}
                            onError={() => {
                                void handleImageError();
                            }}
                        />
                        <div className="da-inspect-zoom-badge">
                            {options.onPreview
                                ? IMAGE_INFO_UI.zoomBadgePreview
                                : IMAGE_INFO_UI.zoomBadgeOpenTab}
                        </div>
                    </div>
                )}

                {specItems.length > 0 && (
                    <div className="da-inspect-tech-specs">
                        {specItems.map((item) => (
                            <div key={item.label} className="da-inspect-tech-item">
                                <span className="da-inspect-tech-label">{item.label}</span>
                                <span className="da-inspect-tech-value">{item.val}</span>
                            </div>
                        ))}
                    </div>
                )}

                <div className="da-inspect-actions-card">
                    {options.onEdit && (
                        <ButtonControl
                            variant="primary"
                            size="sm"
                            label={IMAGE_INFO_UI.editAndRegenBtn}
                            onClick={() => {
                                const editCallback = options.onEdit;
                                shellControllerRef.current?.forceClose();
                                editCallback?.();
                            }}
                        />
                    )}

                    {(activeImageUrl || imageId) && (
                        <>
                            <ButtonControl
                                variant="secondary"
                                size="sm"
                                icon={ICONS.sparkles}
                                label="AI 识图建档"
                                onClick={() => void openVisionExtract()}
                            />
                            <ButtonControl
                                variant="secondary"
                                size="sm"
                                label={IMAGE_INFO_UI.downloadBtn}
                                onClick={() => void downloadImage()}
                            />
                        </>
                    )}

                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={IMAGE_INFO_UI.copyJsonBtn}
                        onClick={() => {
                            const payload = buildReusableMetadataPayload(metadata);
                            void copyText(JSON.stringify(payload, null, 2), '已复制参数 JSON');
                        }}
                    />

                    {options.onDelete && (
                        <ButtonControl
                            variant="danger"
                            size="sm"
                            label={IMAGE_INFO_UI.deleteBtn}
                            onClick={() => {
                                const deleteCallback = options.onDelete;
                                shellControllerRef.current?.forceClose();
                                deleteCallback?.();
                            }}
                        />
                    )}

                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={IMAGE_INFO_UI.closeBtn}
                        onClick={() => {
                            void shellControllerRef.current?.requestClose();
                        }}
                    />
                </div>
            </div>
        </ModalShell>
    );
}

export class ImageInfoModal implements Disposable {
    private isOpenState = false;
    private openGeneration = 0;
    private portalHandle: ModalPortalHandle | null = null;
    private readonly fallbackUrlPool = new UrlPool();

    /**
     * 打开并呈现图像元数据检视弹窗。
     *
     * @param options 弹窗选项对象
     */
    public open(options: ImageInfoModalOpenOptions = {}): void {
        if (typeof document === 'undefined' || !document.body) {
            this.close();
            this.isOpenState = true;
            return;
        }

        this.close();
        this.isOpenState = true;
        const capturedGen = this.openGeneration;

        this.portalHandle = mountModalPortal(() => (
            <ImageInfoModalView
                options={options}
                fallbackUrlPool={this.fallbackUrlPool}
                onCloseModal={() => this.close()}
                isStillOpen={() => this.isOpenState && this.openGeneration === capturedGen}
            />
        ));
    }

    /**
     * 关闭弹窗。
     */
    public close(): void {
        this.isOpenState = false;
        this.openGeneration += 1;
        this.portalHandle?.dispose();
        this.portalHandle = null;
        this.fallbackUrlPool.revokeAll();
        overlayStack.remove('image-info-modal');
    }

    public isOpen(): boolean {
        return this.isOpenState;
    }

    public dispose(): void {
        this.close();
    }
}

export const imageInfoModal = new ImageInfoModal();
