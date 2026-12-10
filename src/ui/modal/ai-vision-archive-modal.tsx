/**
 * 素材域视觉识图建档与对照修正弹窗 (`AiVisionArchiveModal`)。
 *
 * @remarks
 * 作为 AI 助手的外层功能调用方，仅通过 `aiAssistantApi` 查询通道状态、订阅配置变化、执行识图任务与跳转设置。
 */

import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CharacterPresetData, OutfitPresetData } from '@types';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import type { ArchiveMergeStrategy, ExtractedArchiveItem } from '../../pipeline/archive-extractor';
import { TaskPresetNotBoundError, aiAssistantApi } from '../../pipeline/llm';
import {
    VisionChannelNotConfiguredError,
    applyRefinedArchiveToDraft,
    runArchiveVisionTask,
    type ArchiveVisionMode,
    type ArchiveVisionScope,
    type ExistingArchiveDraftInput,
} from '../../pipeline/material-ai';
import type { SettingsStore } from '../../store';
import { materialImageStorage } from '../../store/material-image-storage';
import {
    createBlobObjectUrl,
    revokeBlobObjectUrl,
    verifyUploadedImageFile,
} from '../../util/browser-io';
import { eventBus } from '../../util/event-bus';
import { Toast } from '../feedback/toast';
import {
    BadgeView,
    ButtonControl,
    FormFieldView,
    ModalShell,
    SegmentedControlView,
    SelectControl,
    TextareaControl,
    createSingletonModal,
    type ModalShellController,
} from '../framework';

const VISION_UI = uiCatalog.modals.visionArchive;

export interface AiVisionArchiveModalOptions {
    readonly mode: ArchiveVisionMode;
    readonly defaultScope: ArchiveVisionScope;
    readonly allowScopeSwitch?: boolean;
    /** 关联当前素材编辑器中已保存的 avatarId（存在时可一键沿用） */
    readonly sourceAvatarId?: string;
    /** 预先提供的待识别图像 Blob（如来自画廊图像检视弹窗） */
    readonly initialImageBlob?: Blob;
    /** 初始图像是已存入本地存储的素材还是临时上传/画廊图（决定确认建档后是否需延迟存入 MaterialImageStorage） */
    readonly initialImageOrigin?: 'material' | 'temp';
    /** 对照修正模式下当前编辑器草稿 */
    readonly existingArchive?: ExistingArchiveDraftInput;
    /** 若从模型/图片详情等外层弹窗拉起，跳转配置前关闭外层弹窗（返回 false 时中止跳转） */
    readonly onNavigateToSettings?: () => boolean | Promise<boolean> | void;
    /** 修正模式合并完成后回调，将补全/更新后的草稿回填编辑器 */
    readonly onRefinedDraft?: (payload: {
        readonly character?: CharacterPresetData;
        readonly outfit?: OutfitPresetData;
        readonly items: ExtractedArchiveItem[];
        readonly note?: string;
    }) => void;
    /** 建档确认写入后的通知回调 */
    readonly onArchiveConfirmed?: (savedCount: number) => void;
    /** 识别提取完成并弹出确认框的注入处理器（省略时通过 ui:open-archive-confirm 事件拉起） */
    readonly onConfirmExtract?: (payload: {
        readonly items: ExtractedArchiveItem[];
        readonly deferredAvatarBlob?: Blob;
        readonly onConfirmed?: (savedCount: number) => void;
    }) => void;
    readonly store?: SettingsStore;
    readonly onClose?: () => void;
}

function isVisionConfigured(): boolean {
    return aiAssistantApi.isChannelReady('vision');
}

function getVisionTaskId(mode: ArchiveVisionMode): 'archive_from_image' | 'archive_refine_from_image' {
    return mode === 'extract' ? 'archive_from_image' : 'archive_refine_from_image';
}

function isVisionTaskPresetBound(mode: ArchiveVisionMode): boolean {
    if (typeof aiAssistantApi.getBoundPresetForTask !== 'function') {
        return true;
    }
    return Boolean(aiAssistantApi.getBoundPresetForTask(getVisionTaskId(mode)));
}

function AiVisionArchiveView(props: {
    readonly options: AiVisionArchiveModalOptions;
    readonly onClose: () => void;
}): VNode {
    const { options, onClose } = props;
    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const abortCtrlRef = useRef<AbortController | null>(null);

    const [scope, setScope] = useState<ArchiveVisionScope>(options.defaultScope);
    const [strategy, setStrategy] = useState<Exclude<ArchiveMergeStrategy, 'import_new'>>('fill_empty');
    const [note, setNote] = useState('');
    const [imageBlob, setImageBlob] = useState<Blob | null>(options.initialImageBlob ?? null);
    const [imageOrigin, setImageOrigin] = useState<'material' | 'temp'>(
        options.initialImageBlob
            ? (options.initialImageOrigin ?? 'temp')
            : options.sourceAvatarId
              ? 'material'
              : 'temp'
    );
    const [previewUrl, setPreviewUrl] = useState('');
    const [running, setRunning] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');
    const [visionReady, setVisionReady] = useState<boolean>(() => isVisionConfigured());
    const [presetBound, setPresetBound] = useState<boolean>(() =>
        isVisionTaskPresetBound(options.mode)
    );

    // 若未传入 Blob 但存在 sourceAvatarId，自动读取当前素材预览图
    useEffect(() => {
        let cancelled = false;
        if (!options.initialImageBlob && options.sourceAvatarId) {
            void materialImageStorage.getAvatarBlob(options.sourceAvatarId).then((blob) => {
                if (!cancelled && blob) {
                    setImageBlob(blob);
                    setImageOrigin('material');
                }
            });
        }
        return () => {
            cancelled = true;
        };
    }, [options.initialImageBlob, options.sourceAvatarId]);

    useEffect(() => {
        if (!imageBlob) {
            setPreviewUrl('');
            return;
        }
        const url = createBlobObjectUrl(imageBlob);
        setPreviewUrl(url || '');
        return () => {
            if (url) revokeBlobObjectUrl(url);
        };
    }, [imageBlob]);

    useEffect(() => {
        const refreshStatus = () => {
            setVisionReady(isVisionConfigured());
            setPresetBound(isVisionTaskPresetBound(options.mode));
        };
        refreshStatus();
        const unlisten = aiAssistantApi.subscribeSettingsChanged(refreshStatus);
        const unlistenTasks = aiAssistantApi.subscribeTasksChanged?.(refreshStatus);
        return () => {
            unlisten();
            unlistenTasks?.();
            abortCtrlRef.current?.abort(new DOMException('弹窗已关闭', 'AbortError'));
            abortCtrlRef.current = null;
        };
    }, [options.mode]);

    const navigateToAiSettings = (subTab: 'models' | 'bindings') => {
        modalCtrlRef.current?.forceClose();
        const result = options.onNavigateToSettings?.();
        if (result && typeof (result as Promise<unknown>).then === 'function') {
            void (result as Promise<unknown>).then((proceed) => {
                if (proceed !== false) {
                    aiAssistantApi.openSettings(subTab);
                }
            });
            return;
        }
        if (result !== false) {
            aiAssistantApi.openSettings(subTab);
        }
    };

    const handleGoConfig = () => {
        navigateToAiSettings('models');
    };

    const handleGoBindings = () => {
        navigateToAiSettings('bindings');
    };

    const handleSelectTempFile = async (file: File) => {
        const verified = await verifyUploadedImageFile(file);
        if (!verified) {
            Toast.error('请选择合法的图片文件');
            return;
        }
        setImageBlob(file);
        setImageOrigin('temp');
        setErrorMsg('');
    };

    const handleUseCurrentAvatar = async () => {
        if (!options.sourceAvatarId) return;
        const blob = await materialImageStorage.getAvatarBlob(options.sourceAvatarId);
        if (!blob) {
            Toast.warning('未在本地缓存中找到当前参考图，请上传临时图片');
            return;
        }
        setImageBlob(blob);
        setImageOrigin('material');
        setErrorMsg('');
    };

    const handleCancelRunning = () => {
        abortCtrlRef.current?.abort(new DOMException('用户取消识别', 'AbortError'));
    };

    const handleStartRun = async () => {
        if (running) return;
        if (!isVisionConfigured()) {
            setVisionReady(false);
            return;
        }
        if (!isVisionTaskPresetBound(options.mode)) {
            setPresetBound(false);
            return;
        }
        if (!imageBlob) {
            Toast.warning('请先提供或上传一张待分析的参考图片');
            return;
        }

        setErrorMsg('');
        setRunning(true);
        const controller = new AbortController();
        abortCtrlRef.current = controller;

        try {
            const avatarIdForExisting =
                imageOrigin === 'material' ? options.sourceAvatarId : undefined;
            const res = await runArchiveVisionTask({
                mode: options.mode,
                scope,
                imageBlob,
                avatarIdForItems: avatarIdForExisting,
                existingArchive: options.existingArchive,
                userNote: note,
                signal: controller.signal,
            });

            if (options.mode === 'extract') {
                const deferredBlob = imageOrigin === 'temp' ? imageBlob : undefined;
                modalCtrlRef.current?.forceClose();
                if (options.onConfirmExtract) {
                    options.onConfirmExtract({
                        items: res.items,
                        deferredAvatarBlob: deferredBlob,
                        onConfirmed: options.onArchiveConfirmed,
                    });
                } else {
                    eventBus.emit('ui:open-archive-confirm', {
                        items: res.items,
                        deferredAvatarBlob: deferredBlob,
                        onConfirmed: options.onArchiveConfirmed,
                    });
                }
                return;
            }

            // refine 模式：合并后只更新编辑器草稿，不直接写盘
            let nextChar: CharacterPresetData | undefined;
            let nextOutfit: OutfitPresetData | undefined;
            const charItem = res.items.find((it) => it.kind === 'character');
            const outfitItem = res.items.find((it) => it.kind === 'outfit');

            if (charItem && options.existingArchive?.character) {
                nextChar = applyRefinedArchiveToDraft(
                    'character',
                    options.existingArchive.character as CharacterPresetData,
                    charItem,
                    strategy
                );
            }
            if (outfitItem && options.existingArchive?.outfit) {
                nextOutfit = applyRefinedArchiveToDraft(
                    'outfit',
                    options.existingArchive.outfit as OutfitPresetData,
                    outfitItem,
                    strategy
                );
            }

            options.onRefinedDraft?.({
                character: nextChar,
                outfit: nextOutfit,
                items: res.items,
                note: res.note,
            });
            Toast.success(res.note ? `AI 对照修正完成：${res.note}` : 'AI 对照修正结果已回填至编辑草稿');
            modalCtrlRef.current?.forceClose();
        } catch (err: unknown) {
            if (err instanceof DOMException && err.name === 'AbortError') {
                Toast.info('已取消参考图 AI 识别');
                return;
            }
            if (err instanceof VisionChannelNotConfiguredError) {
                setVisionReady(false);
                setErrorMsg(err.message);
                return;
            }
            if (err instanceof TaskPresetNotBoundError) {
                setPresetBound(false);
                setErrorMsg(err.message);
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '识图分析失败');
            setErrorMsg(msg);
            Toast.error(`识图处理失败: ${msg}`);
        } finally {
            abortCtrlRef.current = null;
            setRunning(false);
        }
    };

    const scopeOptions = [
        { value: 'character', label: VISION_UI.scopes.character },
        { value: 'both', label: VISION_UI.scopes.both },
        { value: 'outfit', label: VISION_UI.scopes.outfit },
    ];

    const strategyOptions = [
        { value: 'fill_empty', label: VISION_UI.strategies.fill_empty },
        { value: 'overwrite', label: VISION_UI.strategies.overwrite },
    ];

    return (
        <ModalShell
            id="ai-vision-archive-modal"
            title={options.mode === 'extract' ? VISION_UI.extractTitle : VISION_UI.refineTitle}
            subtitle={
                options.mode === 'extract' ? VISION_UI.extractSubtitle : VISION_UI.refineSubtitle
            }
            size="md"
            controllerRef={modalCtrlRef}
            onBeforeClose={() => {
                abortCtrlRef.current?.abort(new DOMException('用户关闭弹窗取消', 'AbortError'));
                return true;
            }}
            onClose={onClose}
            footerLeft={
                running ? (
                    <BadgeView text={VISION_UI.runningBtn} variant="warning" dot={true} />
                ) : undefined
            }
            footerRight={
                <>
                    {running && (
                        <ButtonControl
                            size="sm"
                            variant="danger"
                            label={VISION_UI.cancelTaskBtn}
                            onClick={handleCancelRunning}
                        />
                    )}
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label={VISION_UI.closeBtn}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        icon="sparkles"
                        loading={running}
                        loadingText={VISION_UI.runningBtn}
                        disabled={!visionReady || !presetBound || !imageBlob}
                        label={
                            options.mode === 'extract'
                                ? VISION_UI.startExtractBtn
                                : VISION_UI.startRefineBtn
                        }
                        onClick={() => void handleStartRun()}
                    />
                </>
            }
        >
            <div className="da-ai-vision-modal-body">
                {!visionReady ? (
                    <div className="da-ai-vision-unconfigured" role="alert">
                        <div className="da-ai-vision-unconfigured-text">
                            <strong>{VISION_UI.notConfiguredTitle}</strong>
                            <p>{VISION_UI.notConfiguredDesc}</p>
                        </div>
                        <ButtonControl
                            size="sm"
                            variant="primary"
                            label={VISION_UI.goConfigBtn}
                            onClick={handleGoConfig}
                        />
                    </div>
                ) : (
                    !presetBound && (
                        <div className="da-ai-vision-unconfigured" role="alert">
                            <div className="da-ai-vision-unconfigured-text">
                                <strong>{VISION_UI.unboundTitle}</strong>
                                <p>
                                    {formatUiText(VISION_UI.unboundDesc, {
                                        taskLabel:
                                            options.mode === 'extract'
                                                ? '参考图识图建档'
                                                : '参考图对照修正',
                                    })}
                                </p>
                            </div>
                            <ButtonControl
                                size="sm"
                                variant="primary"
                                label={VISION_UI.goBindingsBtn}
                                onClick={handleGoBindings}
                            />
                        </div>
                    )
                )}

                <div className="da-ai-vision-image-section">
                    <div className="da-ai-vision-preview-box">
                        {previewUrl ? (
                            <img src={previewUrl} alt="待识别参考图" className="da-ai-vision-preview-img" />
                        ) : (
                            <span className="da-ai-vision-empty-hint">尚未选择图片</span>
                        )}
                    </div>

                    <div className="da-ai-vision-image-controls">
                        <div className="da-ai-vision-image-meta">
                            <span className="da-ai-inline-label">{VISION_UI.imageLabel}</span>
                            <BadgeView
                                text={
                                    imageBlob
                                        ? imageOrigin === 'material'
                                            ? '已绑定参考图'
                                            : '临时/待确认图片'
                                        : '未选图'
                                }
                                variant={imageBlob ? 'primary' : 'neutral'}
                            />
                        </div>
                        <div className="da-ai-vision-image-btns">
                            {options.sourceAvatarId && (
                                <ButtonControl
                                    size="sm"
                                    variant={imageOrigin === 'material' ? 'primary' : 'secondary'}
                                    label={VISION_UI.useCurrentAvatarBtn}
                                    disabled={running}
                                    onClick={() => void handleUseCurrentAvatar()}
                                />
                            )}
                            <ButtonControl
                                size="sm"
                                variant="secondary"
                                icon="upload"
                                label={VISION_UI.uploadTempBtn}
                                disabled={running}
                                onClick={() => fileInputRef.current?.click()}
                            />
                        </div>
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/*"
                            className="da-hidden"
                            onChange={(e) => {
                                const inputEl = e.currentTarget as HTMLInputElement;
                                const file = inputEl.files?.[0];
                                if (file) {
                                    void handleSelectTempFile(file);
                                    inputEl.value = '';
                                }
                            }}
                        />
                    </div>
                </div>

                {options.allowScopeSwitch !== false && (
                    <FormFieldView label={VISION_UI.scopeLabel} width="w-240">
                        <SegmentedControlView
                            value={scope}
                            options={scopeOptions}
                            onChange={(v) => setScope(v as ArchiveVisionScope)}
                        />
                    </FormFieldView>
                )}

                {options.mode === 'refine' && (
                    <FormFieldView label={VISION_UI.strategyLabel} width="w-240">
                        <SelectControl
                            value={strategy}
                            options={strategyOptions}
                            onChange={(v) =>
                                setStrategy(v as Exclude<ArchiveMergeStrategy, 'import_new'>)
                            }
                        />
                    </FormFieldView>
                )}

                <div className="da-ai-entry-field">
                    <label className="da-ai-inline-label">{VISION_UI.noteLabel}</label>
                    <TextareaControl
                        value={note}
                        placeholder={VISION_UI.notePlaceholder}
                        rows={3}
                        disabled={running}
                        onChange={(v) => setNote(v)}
                    />
                </div>

                {errorMsg && (
                    <div className="da-ai-channel-error" role="alert">
                        {errorMsg}
                    </div>
                )}
            </div>
        </ModalShell>
    );
}

/** 打开 AI 参考图识图建档 / 对照修正操作弹窗 */
export const openAiVisionArchiveModal = createSingletonModal<AiVisionArchiveModalOptions>({
    render: (options, controls) => (
        <AiVisionArchiveView options={options} onClose={() => controls.close(true)} />
    ),
});
