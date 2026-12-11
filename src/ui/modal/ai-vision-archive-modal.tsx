/**
 * 素材域参考图 AI 识图生成弹窗 (`AiVisionArchiveModal`)。
 *
 * @remarks
 * 作为 AI 助手的外层功能调用方，仅通过 `aiAssistantApi` 查询通道状态、订阅配置变化、执行识图任务与跳转设置；
 * 识别完成后统一交由 `ArchiveConfirmModal` 暂存审阅、编辑修改并确认存档。
 */

import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import type { ExtractedArchiveItem } from '../../pipeline/archive-extractor';
import {
    TaskChannelNotReadyError,
    TaskDisabledError,
    TaskPresetNotBoundError,
    aiAssistantApi,
    type AiTaskReadiness,
} from '../../pipeline/llm';
import {
    ensureMaterialAiTasksRegistered,
    runArchiveVisionTask,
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
    ModalShell,
    SegmentedControlView,
    TextareaControl,
    createSingletonModal,
    type ModalShellController,
} from '../framework';

const VISION_UI = uiCatalog.modals.visionArchive;

export interface AiVisionArchiveModalOptions {
    readonly defaultScope: ArchiveVisionScope;
    /** 关联当前素材编辑器中已保存的 avatarId（存在时直接加载作为待识别参考图） */
    readonly sourceAvatarId?: string;
    /** 在档案编辑页触发时注入上传处理器，弹窗内上传/更换图片将同步写回当前档案参考图 */
    readonly onUploadAvatar?: (file: File) => Promise<string>;
    /** 预先提供的待识别图像 Blob（如来自本地图库 / 大图元信息弹窗） */
    readonly initialImageBlob?: Blob;
    /** 当前编辑中的已有档案草稿（存在时注入 @existing_archive 并严格锁定已有名称） */
    readonly existingArchive?: ExistingArchiveDraftInput;
    /** 从全局「角色管理 / 服装管理」进入时，有聊天会话情况下默认同步勾选导出至全局库 */
    readonly defaultAlsoExportGlobal?: boolean;
    /** 若从外层弹窗拉起，跳转 AI 设置前回调关闭外层弹窗（返回 false 时中止跳转） */
    readonly onNavigateToSettings?: () => boolean | Promise<boolean> | void;
    /** 确认存档完成后的通知回调 */
    readonly onArchiveConfirmed?: (
        savedCount: number,
        meta?: { readonly savedToGlobal: boolean; readonly savedToSession: boolean }
    ) => void;
    /** 识别完成后弹出确认框的注入处理器（省略时通过 ui:open-archive-confirm 事件拉起） */
    readonly onOpenArchiveConfirm?: (payload: {
        readonly items: ExtractedArchiveItem[];
        readonly deferredAvatarBlob?: Blob;
        readonly defaultAlsoExportGlobal?: boolean;
        readonly onConfirmed?: (
            savedCount: number,
            meta?: { readonly savedToGlobal: boolean; readonly savedToSession: boolean }
        ) => void;
    }) => void;
    readonly store?: SettingsStore;
    readonly onClose?: () => void;
}

const ARCHIVE_VISION_TASK_ID = 'archive_from_image';

function getVisionTaskReadiness(): AiTaskReadiness {
    ensureMaterialAiTasksRegistered();
    return aiAssistantApi.getTaskReadiness(ARCHIVE_VISION_TASK_ID);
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
    const [note, setNote] = useState('');
    const [activeAvatarId, setActiveAvatarId] = useState<string>(
        () => (options.sourceAvatarId || '').trim()
    );
    const [imageBlob, setImageBlob] = useState<Blob | null>(options.initialImageBlob ?? null);
    const [previewUrl, setPreviewUrl] = useState('');
    const [uploadingAvatar, setUploadingAvatar] = useState(false);
    const [running, setRunning] = useState(false);
    const [errorMsg, setErrorMsg] = useState('');
    const [readiness, setReadiness] = useState<AiTaskReadiness>(() => getVisionTaskReadiness());

    // 若未直接传入 Blob 但存在 sourceAvatarId，自动读取当前参考图
    useEffect(() => {
        let cancelled = false;
        const cleanAvatarId = (options.sourceAvatarId || '').trim();
        if (!options.initialImageBlob && cleanAvatarId) {
            void materialImageStorage.getAvatarBlob(cleanAvatarId).then((blob) => {
                if (!cancelled && blob) {
                    setImageBlob(blob);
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
            setReadiness(getVisionTaskReadiness());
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
    }, []);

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

    const handleSelectImageFile = async (file: File) => {
        const verified = await verifyUploadedImageFile(file);
        if (!verified) {
            Toast.error('请选择合法的图片文件');
            return;
        }
        setErrorMsg('');

        if (options.onUploadAvatar) {
            setUploadingAvatar(true);
            try {
                const nextAvatarId = await options.onUploadAvatar(file);
                setActiveAvatarId((nextAvatarId || '').trim());
                setImageBlob(file);
            } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : String(err || '处理参考图片失败');
                setErrorMsg(msg);
                Toast.error(`上传参考图失败: ${msg}`);
            } finally {
                setUploadingAvatar(false);
            }
            return;
        }

        setActiveAvatarId('');
        setImageBlob(file);
    };

    const handleCancelRunning = () => {
        abortCtrlRef.current?.abort(new DOMException('用户取消识别', 'AbortError'));
    };

    const handleStartRun = async () => {
        if (running || uploadingAvatar) return;
        const latestReadiness = getVisionTaskReadiness();
        if (!latestReadiness.ready) {
            setReadiness(latestReadiness);
            return;
        }
        if (!imageBlob) {
            Toast.warning('请先上传一张参考图片');
            return;
        }

        setErrorMsg('');
        setRunning(true);
        const controller = new AbortController();
        abortCtrlRef.current = controller;

        try {
            const cleanAvatarId = activeAvatarId.trim() || undefined;
            const res = await runArchiveVisionTask({
                scope,
                imageBlob,
                avatarIdForItems: cleanAvatarId,
                existingArchive: options.existingArchive,
                userNote: note,
                signal: controller.signal,
            });

            const deferredBlob = cleanAvatarId ? undefined : imageBlob;
            modalCtrlRef.current?.forceClose();

            if (options.onOpenArchiveConfirm) {
                options.onOpenArchiveConfirm({
                    items: res.items,
                    deferredAvatarBlob: deferredBlob,
                    defaultAlsoExportGlobal: options.defaultAlsoExportGlobal,
                    onConfirmed: options.onArchiveConfirmed,
                });
            } else {
                eventBus.emit('ui:open-archive-confirm', {
                    items: res.items,
                    deferredAvatarBlob: deferredBlob,
                    defaultAlsoExportGlobal: options.defaultAlsoExportGlobal,
                    onConfirmed: options.onArchiveConfirmed,
                });
            }
        } catch (err: unknown) {
            if (err instanceof DOMException && err.name === 'AbortError') {
                Toast.info('已取消参考图 AI 识图');
                return;
            }
            if (
                err instanceof TaskDisabledError ||
                err instanceof TaskChannelNotReadyError ||
                err instanceof TaskPresetNotBoundError
            ) {
                setReadiness(getVisionTaskReadiness());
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
        { value: 'outfit', label: VISION_UI.scopes.outfit },
        { value: 'both', label: VISION_UI.scopes.both },
    ];

    return (
        <ModalShell
            id="ai-vision-archive-modal"
            title={VISION_UI.title}
            subtitle={VISION_UI.subtitle}
            size="md"
            backdropClassName="da-ai-vision-archive-backdrop"
            panelClassName="da-ai-vision-archive-panel"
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
                        disabled={!readiness.ready || !imageBlob || uploadingAvatar}
                        label={VISION_UI.startBtn}
                        onClick={() => void handleStartRun()}
                    />
                </>
            }
        >
            <div className="da-ai-vision-modal-body">
                {readiness.reason === 'disabled' ? (
                    <div className="da-ai-vision-unconfigured" role="alert">
                        <div className="da-ai-vision-unconfigured-text">
                            <strong>{VISION_UI.disabledTitle}</strong>
                            <p>{VISION_UI.disabledDesc}</p>
                        </div>
                        <ButtonControl
                            size="sm"
                            variant="primary"
                            label={VISION_UI.goBindingsBtn}
                            onClick={handleGoBindings}
                        />
                    </div>
                ) : !readiness.channelReady ? (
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
                    !readiness.presetBound && (
                        <div className="da-ai-vision-unconfigured" role="alert">
                            <div className="da-ai-vision-unconfigured-text">
                                <strong>{VISION_UI.unboundTitle}</strong>
                                <p>
                                    {formatUiText(VISION_UI.unboundDesc, {
                                        taskLabel: '图像识别建档与完善',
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
                            <span className="da-ai-vision-empty-hint">{VISION_UI.missingImageTitle}</span>
                        )}
                    </div>

                    <div className="da-ai-vision-image-controls">
                        <div className="da-ai-vision-image-meta">
                            <span className="da-ai-inline-label">{VISION_UI.imageLabel}</span>
                            <BadgeView
                                text={imageBlob ? '已就绪' : VISION_UI.missingImageTitle}
                                variant={imageBlob ? 'primary' : 'warning'}
                            />
                        </div>
                        {!imageBlob && (
                            <p className="da-ai-vision-missing-desc">{VISION_UI.missingImageDesc}</p>
                        )}
                        <div className="da-ai-vision-image-btns">
                            <ButtonControl
                                size="sm"
                                variant={imageBlob ? 'secondary' : 'primary'}
                                icon="upload"
                                loading={uploadingAvatar}
                                label={imageBlob ? VISION_UI.replaceBtn : VISION_UI.uploadBtn}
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
                                    void handleSelectImageFile(file);
                                    inputEl.value = '';
                                }
                            }}
                        />
                    </div>
                </div>

                <div className="da-ai-vision-scope-row">
                    <label className="da-ai-inline-label">{VISION_UI.scopeLabel}</label>
                    <SegmentedControlView
                        value={scope}
                        options={scopeOptions}
                        onChange={(v) => setScope(v as ArchiveVisionScope)}
                    />
                </div>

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
                    <div className="da-ai-vision-error" role="alert">
                        {errorMsg}
                    </div>
                )}
            </div>
        </ModalShell>
    );
}

/** 打开参考图 AI 识图生成弹窗 */
export const openAiVisionArchiveModal = createSingletonModal<AiVisionArchiveModalOptions>({
    render: (options, controls) => (
        <AiVisionArchiveView options={options} onClose={() => controls.close(true)} />
    ),
});
