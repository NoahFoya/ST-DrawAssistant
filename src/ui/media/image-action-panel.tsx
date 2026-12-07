/**
 * 图像编辑与双通道重绘工作台 (ImageActionPanel)。
 *
 * @remarks
 * 基于 Preact JSX + Signals 实现，统一服务楼层与本地图库图像的提示词微调、参数模式切换与重新生成：
 * 1. 唤出方式：楼层图片右键/长按/角落编辑按钮、本地图库卡片/灯箱重绘入口或元信息弹窗；
 * 2. 双栏布局：桌面端采用左编辑（正向/负向提示词、宏补全与展开）右控制（缩略图预览、参数模式与独立种子徽标）工作台，窄屏自动保持编辑区置顶；
 * 3. 双模式重绘：支持「复现原参数 / 按当前配置」与「随机新种子 / 锁定原种子」组合提交（支持 Ctrl/Cmd+Enter 快捷触发）；
 * 4. 辅助工具：底部提供元信息详情、复制图片到剪贴板、局部重绘画板与图像文件下载。
 */

import { render, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { batch, effect, signal, type Signal } from '@preact/signals';
import type { Disposable } from '../types';
import type { StoredImageRecord } from '@types';
import { renderIcon } from '../components/icons';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import '../framework/preact-adapter';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { copyResolvedImageWithToast } from '../feedback/image-clipboard';
import { imageInfoModal } from './image-info-modal';
import { openInpaintModal, type InpaintConfirmResult } from './inpaint-modal';
import { attachTagAutocomplete, type TagAutocomplete } from '../composite/tag-autocomplete';
import { inspectPromptMacros, resolvePromptMacros } from '../../pipeline/macro-resolver';
import { eventBus } from '../../util/event-bus';
import {
    inspectRecordForRegeneration,
    resolveRegenCapabilities,
    type RecordReplayInspection,
    type ReplayMode,
    type SeedMode,
} from '../../pipeline/regeneration-planner';
import { imageStorage } from '../../store/image-storage';
import { settingsStore } from '../../store/settings-store';
import {
    copyTextToClipboard,
    createBlobObjectUrl,
    downloadImageAsset,
    revokeBlobObjectUrl,
} from '../../util/browser-io';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const ACTION_PANEL_UI = uiCatalog.modals.imageActionPanel;

/** 重新生成提交决策负载 */
export interface ImageActionSubmitDecision {
    readonly prompt: string;
    readonly negativePrompt?: string;
    readonly replayMode: ReplayMode;
    readonly seedMode: SeedMode;
}

/** 图像操作弹窗上下文数据 */
export interface ImageActionContext {
    /** 调用来源：楼层消息或本地图库（缺省视为 'floor'） */
    readonly source?: 'floor' | 'gallery';
    /** 宿主消息楼层序号（楼层来源时展示 `#N`） */
    readonly messageId?: number;
    /** 指令序号 (默认 0) */
    readonly instructionIndex?: number;
    /** 图像全局唯一标识符 */
    readonly imageId?: string;
    /** 图像展示地址 (Blob URL / 远程静态相对路径) */
    readonly imageUrl?: string;
    /** 初始正向提示词 */
    readonly prompt: string;
    /** 初始负向提示词 */
    readonly negativePrompt?: string;
    /** 完整的图像资产持久化记录快照 */
    readonly record?: StoredImageRecord;
    /** 默认重绘参数模式（图库默认 'original'，楼层默认 'current'） */
    readonly defaultReplayMode?: ReplayMode;
    /** 触发结构化重新生成回调（携带参数模式与种子决策） */
    readonly onSubmitRegenerate?: (decision: ImageActionSubmitDecision) => Promise<boolean | void> | boolean | void;
    /** 触发结构化局部重绘回调（携带当前选择的参数模式与种子决策） */
    readonly onSubmitInpaint?: (
        data: InpaintConfirmResult,
        decision: Pick<ImageActionSubmitDecision, 'replayMode' | 'seedMode'>
    ) => Promise<boolean | void> | boolean | void;
}

function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** 根据 `inspectPromptMacros` 诊断区间生成宏语法高亮 HTML，保留数字金额与非宏 `$` 片段 */
function renderHighlightedMacroHtml(text: string): string {
    if (!text) {
        return '';
    }
    const diagnostics = inspectPromptMacros(text, {
        presets: settingsStore.get('presets'),
        materialConfig: settingsStore.get('materialConfig'),
    });
    if (diagnostics.length === 0) {
        return text.endsWith('\n') ? `${escapeHtml(text)}\n` : escapeHtml(text);
    }

    let html = '';
    let cursor = 0;
    for (const diag of diagnostics) {
        const start = Math.max(cursor, diag.startIndex);
        if (diag.endIndex <= start) {
            continue;
        }
        if (start > cursor) {
            html += escapeHtml(text.slice(cursor, start));
        }
        const escaped = escapeHtml(text.slice(start, diag.endIndex));
        const cls = diag.status === 'active' ? 'da-macro--valid' : 'da-macro--invalid';
        html += `<span class="${cls}">${escaped}</span>`;
        cursor = diag.endIndex;
    }

    if (cursor < text.length) {
        html += escapeHtml(text.slice(cursor));
    }

    if (text.endsWith('\n')) {
        html += '\n';
    }
    return html;
}

interface PromptHighlightFieldProps {
    label: string;
    placeholder: string;
    rows: number;
    value: string;
    undoSnapshot: string | null;
    hidden?: boolean;
    onValueChange: (nextVal: string, undoSnapshot: string | null) => void;
    onShortcutSubmit: () => void;
    onRegisterTextarea: (el: HTMLTextAreaElement | null) => void;
    onRegisterAutocomplete: (ac: TagAutocomplete | null) => void;
}

function PromptHighlightField(props: PromptHighlightFieldProps): VNode {
    const {
        label,
        placeholder,
        rows,
        value,
        undoSnapshot,
        hidden = false,
        onValueChange,
        onShortcutSubmit,
        onRegisterTextarea,
        onRegisterAutocomplete,
    } = props;

    const taRef = useRef<HTMLTextAreaElement | null>(null);
    const backdropRef = useRef<HTMLDivElement | null>(null);
    const highlightsRef = useRef<HTMLDivElement | null>(null);
    const isProgrammaticRef = useRef(false);
    const [macroRevision, setMacroRevision] = useState(0);

    useEffect(() => {
        const bump = () => setMacroRevision((v) => v + 1);
        const unlistenSettings = eventBus.on('settings:updated', bump);
        const unlistenMaterials = eventBus.on('session-materials:updated', bump);
        return () => {
            unlistenSettings();
            unlistenMaterials();
        };
    }, []);

    const highlightHtml = useMemo(() => renderHighlightedMacroHtml(value), [value, macroRevision]);

    const syncScrollAndPadding = () => {
        const ta = taRef.current;
        const bd = backdropRef.current;
        const hl = highlightsRef.current;
        if (!ta || !bd || !hl) return;

        bd.scrollTop = ta.scrollTop;
        bd.scrollLeft = ta.scrollLeft;
        const scrollbarWidth = ta.offsetWidth - ta.clientWidth;
        hl.style.paddingRight =
            scrollbarWidth > 0
                ? `calc(var(--da-space-md, 12px) + ${scrollbarWidth}px)`
                : 'var(--da-space-md, 12px)';
    };

    useLayoutEffect(() => {
        const ta = taRef.current;
        const bd = backdropRef.current;
        onRegisterTextarea(ta);
        if (!ta || !bd) return;

        const ac = attachTagAutocomplete(ta, { mode: 'prompt-with-macro' });
        onRegisterAutocomplete(ac);

        let ro: ResizeObserver | undefined;
        if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(() => {
                if (backdropRef.current && taRef.current) {
                    backdropRef.current.style.height = `${taRef.current.offsetHeight}px`;
                    syncScrollAndPadding();
                }
            });
            ro.observe(ta);
        }

        return () => {
            ro?.disconnect();
            ac.dispose();
            onRegisterAutocomplete(null);
            onRegisterTextarea(null);
        };
    }, []);

    useLayoutEffect(() => {
        syncScrollAndPadding();
    }, [value]);

    const commitPromptInput = (nextVal: string) => {
        onValueChange(
            nextVal,
            undoSnapshot !== null && nextVal !== undoSnapshot ? null : undoSnapshot
        );
    };

    const notifyTextareaMutated = (ta: HTMLTextAreaElement | null, nextVal: string) => {
        if (!ta) return;
        isProgrammaticRef.current = true;
        ta.value = nextVal;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        isProgrammaticRef.current = false;
    };

    const handleExpandToggle = () => {
        const ta = taRef.current;
        const currentVal = ta ? ta.value : value;

        if (undoSnapshot !== null) {
            const restored = undoSnapshot;
            onValueChange(restored, null);
            notifyTextareaMutated(ta, restored);
            Toast.info('已撤销宏展开');
            return;
        }

        if (!currentVal || !currentVal.includes('$')) {
            Toast.info('未检测到 $素材宏$');
            return;
        }

        const res = resolvePromptMacros(currentVal, {
            presets: settingsStore.get('presets'),
            materialConfig: settingsStore.get('materialConfig'),
        });

        if (res.resolvedMacros.length === 0) {
            if (res.unresolvedMacros.length > 0) {
                Toast.warning(
                    `未定义宏: ${res.unresolvedMacros.map((m) => `$${m}$`).join(', ')}`
                );
            } else {
                Toast.info('未检测到可展开的素材宏');
            }
            return;
        }

        onValueChange(res.text, currentVal);
        notifyTextareaMutated(ta, res.text);

        Toast.success(`已将 ${res.resolvedMacros.length} 个素材宏展开为提示词标签`);
        if (res.unresolvedMacros.length > 0) {
            Toast.warning(
                `注意: ${res.unresolvedMacros.map((m) => `$${m}$`).join(', ')} 未定义并已清空`
            );
        }
    };

    const handleCopy = () => {
        const currentVal = (taRef.current?.value ?? value).trim();
        if (!currentVal) {
            Toast.info('提示词为空');
            return;
        }
        void copyTextToClipboard(currentVal).then((ok) => {
            if (ok) {
                Toast.success('已复制到剪贴板');
            } else {
                Toast.warning('复制失败，请手动选中文本');
            }
        });
    };

    return (
        <div
            className="da-action-panel__field"
            style={hidden ? { display: 'none' } : undefined}
        >
            <div className="da-action-panel__field-header">
                <span className="da-action-panel__label">{label}</span>
                <div className="da-action-panel__field-actions">
                    <button
                        type="button"
                        className="da-action-panel__copy-btn da-action-panel__expand-btn"
                        title={
                            undoSnapshot !== null
                                ? ACTION_PANEL_UI.undoExpandMacroTooltip
                                : ACTION_PANEL_UI.expandMacroTooltip
                        }
                        onClick={handleExpandToggle}
                    >
                        {undoSnapshot !== null
                            ? ACTION_PANEL_UI.undoExpandMacroBtn
                            : ACTION_PANEL_UI.expandMacroBtn}
                    </button>
                    <button
                        type="button"
                        className="da-action-panel__copy-btn"
                        onClick={handleCopy}
                    >
                        {ACTION_PANEL_UI.copyBtn}
                    </button>
                </div>
            </div>

            <div className="da-highlight-editor">
                <div ref={backdropRef} className="da-highlight-editor__backdrop">
                    <div
                        ref={highlightsRef}
                        className="da-highlight-editor__highlights"
                        dangerouslySetInnerHTML={{ __html: highlightHtml }}
                    />
                </div>
                <textarea
                    ref={taRef}
                    className="da-textarea da-action-panel__textarea da-highlight-editor__textarea"
                    placeholder={placeholder}
                    rows={rows}
                    value={value}
                    onCompositionEnd={(e) => {
                        commitPromptInput((e.currentTarget as HTMLTextAreaElement).value);
                    }}
                    onInput={(e) => {
                        if (isProgrammaticRef.current) return;
                        commitPromptInput((e.currentTarget as HTMLTextAreaElement).value);
                    }}
                    onScroll={syncScrollAndPadding}
                    onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                            e.preventDefault();
                            onShortcutSubmit();
                        }
                    }}
                />
            </div>
        </div>
    );
}

interface ImageActionPanelViewProps {
    title: string;
    previewSrc?: string;
    specText: string;
    hasPreview: boolean;
    hasReplayControls: boolean;
    hasSideContent: boolean;
    supportsNegative: boolean;
    supportsInpaint: boolean;
    inpaintTitle: string;
    replayMode: ReplayMode;
    seedMode: SeedMode;
    inspection: RecordReplayInspection | null;
    supportsSeed: boolean;
    warningText?: string;
    posPrompt: string;
    posUndoSnapshot: string | null;
    negPrompt: string;
    negUndoSnapshot: string | null;
    onPosChange: (val: string, undo: string | null) => void;
    onNegChange: (val: string, undo: string | null) => void;
    onPreviewError: () => void;
    onSwitchReplayMode: (mode: ReplayMode) => void;
    onSwitchSeedMode: (mode: SeedMode) => void;
    onCopySeed: (seed: number) => void;
    onViewMetadata: () => void;
    onCopyImage: () => void;
    onDownload: () => void;
    onClose: () => void;
    onInpaint: () => void;
    onRegenerate: () => void;
    onRegisterPosTa: (el: HTMLTextAreaElement | null) => void;
    onRegisterNegTa: (el: HTMLTextAreaElement | null) => void;
    onRegisterPosAc: (ac: TagAutocomplete | null) => void;
    onRegisterNegAc: (ac: TagAutocomplete | null) => void;
}

function ImageActionPanelView(props: ImageActionPanelViewProps): VNode {
    const {
        title,
        previewSrc,
        specText,
        hasPreview,
        hasReplayControls,
        hasSideContent,
        supportsNegative,
        supportsInpaint,
        inpaintTitle,
        replayMode,
        seedMode,
        inspection,
        supportsSeed,
        warningText,
        posPrompt,
        posUndoSnapshot,
        negPrompt,
        negUndoSnapshot,
        onPosChange,
        onNegChange,
        onPreviewError,
        onSwitchReplayMode,
        onSwitchSeedMode,
        onCopySeed,
        onViewMetadata,
        onCopyImage,
        onDownload,
        onClose,
        onInpaint,
        onRegenerate,
        onRegisterPosTa,
        onRegisterNegTa,
        onRegisterPosAc,
        onRegisterNegAc,
    } = props;

    const hasSpecs = Boolean(specText);

    return (
        <div
            className={`da-modal-shell da-action-panel${!hasSideContent ? ' is-compact' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-labelledby="da-action-panel-title"
        >
            <div className="da-action-panel__header">
                <div id="da-action-panel-title" className="da-action-panel__title">
                    <span>{title}</span>
                </div>
                <button
                    type="button"
                    className="da-modal-close-btn da-action-panel__close"
                    aria-label={ACTION_PANEL_UI.closeAriaLabel}
                    onClick={(e) => {
                        e.stopPropagation();
                        onClose();
                    }}
                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 16) }}
                />
            </div>

            <div className={`da-action-panel__body${!hasSideContent ? ' is-single-col' : ''}`}>
                <div className="da-action-panel__col-editor">
                    <PromptHighlightField
                        label={ACTION_PANEL_UI.positiveLabel}
                        placeholder={ACTION_PANEL_UI.positivePlaceholder}
                        rows={5}
                        value={posPrompt}
                        undoSnapshot={posUndoSnapshot}
                        onValueChange={onPosChange}
                        onShortcutSubmit={onRegenerate}
                        onRegisterTextarea={onRegisterPosTa}
                        onRegisterAutocomplete={onRegisterPosAc}
                    />
                    <PromptHighlightField
                        label={ACTION_PANEL_UI.negativeLabel}
                        placeholder={ACTION_PANEL_UI.negativePlaceholder}
                        rows={3}
                        value={negPrompt}
                        undoSnapshot={negUndoSnapshot}
                        hidden={!supportsNegative}
                        onValueChange={onNegChange}
                        onShortcutSubmit={onRegenerate}
                        onRegisterTextarea={onRegisterNegTa}
                        onRegisterAutocomplete={onRegisterNegAc}
                    />
                </div>

                <div
                    className="da-action-panel__col-side"
                    style={{ display: hasSideContent ? '' : 'none' }}
                >
                    <div
                        className="da-action-panel__preview-card"
                        style={{ display: hasPreview || hasSpecs ? '' : 'none' }}
                    >
                        <div
                            className="da-action-panel__preview-box"
                            style={{ display: hasPreview ? '' : 'none' }}
                        >
                            <img
                                ref={(el) => {
                                    if (el) {
                                        el.draggable = true;
                                    }
                                }}
                                className="da-action-panel__preview-img"
                                alt={ACTION_PANEL_UI.previewAlt}
                                draggable={true}
                                src={previewSrc}
                                onError={onPreviewError}
                            />
                        </div>
                        <div
                            className="da-action-panel__specs"
                            style={{ display: hasSpecs ? '' : 'none' }}
                        >
                            {specText}
                        </div>
                    </div>

                    <div
                        className="da-action-panel__replay-panel"
                        style={{ display: hasReplayControls ? '' : 'none' }}
                    >
                        <div className="da-action-panel__control-block">
                            <div className="da-action-panel__control-header">
                                <span className="da-action-panel__replay-label">
                                    {ACTION_PANEL_UI.paramModeLabel}
                                </span>
                            </div>
                            <div className="da-action-panel__seg-group">
                                <button
                                    type="button"
                                    className={`da-action-panel__seg-btn${
                                        replayMode === 'original' ? ' is-active' : ''
                                    }`}
                                    disabled={!inspection?.hasReplaySnapshot}
                                    onClick={() => onSwitchReplayMode('original')}
                                >
                                    {ACTION_PANEL_UI.replayOriginalLabel}
                                </button>
                                <button
                                    type="button"
                                    className={`da-action-panel__seg-btn${
                                        replayMode === 'current' ? ' is-active' : ''
                                    }`}
                                    onClick={() => onSwitchReplayMode('current')}
                                >
                                    {ACTION_PANEL_UI.replayCurrentLabel}
                                </button>
                            </div>
                        </div>

                        <div
                            className="da-action-panel__control-block"
                            style={{ display: supportsSeed ? '' : 'none' }}
                        >
                            <div className="da-action-panel__control-header">
                                <span className="da-action-panel__replay-label">
                                    {ACTION_PANEL_UI.seedLabel}
                                </span>
                                <button
                                    type="button"
                                    className="da-action-panel__seed-chip"
                                    title={ACTION_PANEL_UI.copySeedTooltip}
                                    style={{
                                        display:
                                            inspection?.hasFixedSeed &&
                                            inspection.recordedSeed !== undefined
                                                ? ''
                                                : 'none',
                                    }}
                                    onClick={() => {
                                        if (inspection?.recordedSeed !== undefined) {
                                            onCopySeed(inspection.recordedSeed);
                                        }
                                    }}
                                >
                                    {inspection?.hasFixedSeed &&
                                    inspection.recordedSeed !== undefined
                                        ? `#${inspection.recordedSeed}`
                                        : ''}
                                </button>
                            </div>
                            <div className="da-action-panel__seg-group">
                                <button
                                    type="button"
                                    className={`da-action-panel__seg-btn${
                                        seedMode === 'random' ? ' is-active' : ''
                                    }`}
                                    onClick={() => onSwitchSeedMode('random')}
                                >
                                    {ACTION_PANEL_UI.seedRandomLabel}
                                </button>
                                <button
                                    type="button"
                                    className={`da-action-panel__seg-btn${
                                        seedMode === 'fixed' && inspection?.hasFixedSeed
                                            ? ' is-active'
                                            : ''
                                    }`}
                                    disabled={!inspection?.hasFixedSeed}
                                    onClick={() => onSwitchSeedMode('fixed')}
                                >
                                    {ACTION_PANEL_UI.seedFixedLabel}
                                </button>
                            </div>
                        </div>

                        <div
                            className="da-action-panel__replay-warning"
                            style={{ display: warningText ? '' : 'none' }}
                        >
                            {warningText || ''}
                        </div>
                    </div>
                </div>
            </div>

            <div className="da-action-panel__footer">
                <div className="da-action-panel__footer-left">
                    <button
                        type="button"
                        className="da-btn da-btn--secondary da-btn--sm"
                        title={ACTION_PANEL_UI.metadataTooltip}
                        onClick={(e) => {
                            e.stopPropagation();
                            onViewMetadata();
                        }}
                    >
                        {ACTION_PANEL_UI.metadataBtn}
                    </button>
                    <button
                        type="button"
                        className="da-btn da-btn--secondary da-btn--sm"
                        title={ACTION_PANEL_UI.copyImageTooltip}
                        onClick={(e) => {
                            e.stopPropagation();
                            onCopyImage();
                        }}
                    >
                        {ACTION_PANEL_UI.copyImageBtn}
                    </button>
                    <button
                        type="button"
                        className="da-btn da-btn--secondary da-btn--sm"
                        title={ACTION_PANEL_UI.downloadTooltip}
                        onClick={(e) => {
                            e.stopPropagation();
                            onDownload();
                        }}
                    >
                        {ACTION_PANEL_UI.downloadBtn}
                    </button>
                </div>

                <div className="da-action-panel__footer-right">
                    <button
                        type="button"
                        className="da-btn da-btn--secondary da-btn--sm"
                        onClick={(e) => {
                            e.stopPropagation();
                            onClose();
                        }}
                    >
                        {ACTION_PANEL_UI.cancelBtn}
                    </button>
                    <button
                        type="button"
                        className="da-btn da-btn--secondary da-btn--sm"
                        title={inpaintTitle}
                        disabled={!supportsInpaint}
                        onClick={(e) => {
                            e.stopPropagation();
                            onInpaint();
                        }}
                    >
                        {ACTION_PANEL_UI.inpaintBtn}
                    </button>
                    <button
                        type="button"
                        className="da-btn da-btn--primary da-btn--sm"
                        title={ACTION_PANEL_UI.regenerateTooltip}
                        onClick={(e) => {
                            e.stopPropagation();
                            onRegenerate();
                        }}
                    >
                        {ACTION_PANEL_UI.regenerateBtn}
                    </button>
                </div>
            </div>
        </div>
    );
}

/**
 * 楼层图像编辑与操作面板类。
 */
export class ImageActionPanel implements Disposable {
    private readonly isOpenSignal: Signal<boolean> = signal(false);
    private readonly contextSignal: Signal<ImageActionContext | null> = signal(null);
    private readonly replayModeSignal: Signal<ReplayMode> = signal('current');
    private readonly seedModeSignal: Signal<SeedMode> = signal('random');
    private readonly inspectionSignal: Signal<RecordReplayInspection | null> = signal(null);
    private readonly recoveredPreviewUrlSignal: Signal<string | undefined> = signal(undefined);
    private readonly posPromptSignal: Signal<string> = signal('');
    private readonly negPromptSignal: Signal<string> = signal('');
    private readonly posUndoSnapshotSignal: Signal<string | null> = signal(null);
    private readonly negUndoSnapshotSignal: Signal<string | null> = signal(null);

    private backdropEl?: HTMLElement;
    private disposeEffect?: () => void;
    private unbindBackdrop?: () => void;
    private posTextarea: HTMLTextAreaElement | null = null;
    private negTextarea: HTMLTextAreaElement | null = null;
    private posAutocomplete: TagAutocomplete | null = null;
    private negAutocomplete: TagAutocomplete | null = null;

    private openGeneration = 0;
    private fallbackTried = false;
    private allocatedFallbackUrls: string[] = [];

    private readonly registerPosTa = (el: HTMLTextAreaElement | null): void => {
        this.posTextarea = el;
    };
    private readonly registerNegTa = (el: HTMLTextAreaElement | null): void => {
        this.negTextarea = el;
    };
    private readonly registerPosAc = (ac: TagAutocomplete | null): void => {
        this.posAutocomplete = ac;
    };
    private readonly registerNegAc = (ac: TagAutocomplete | null): void => {
        this.negAutocomplete = ac;
    };

    public constructor() {
        this.initHost();
    }

    private initHost(): void {
        if (typeof document === 'undefined' || this.backdropEl) {
            return;
        }
        const backdrop = document.createElement('div');
        backdrop.className =
            'da-modal-backdrop da-modal-backdrop--sheet st-da-root da-action-panel-backdrop';
        backdrop.style.display = 'none';
        this.backdropEl = backdrop;
        this.unbindBackdrop = bindBackdropDismiss(backdrop, () => this.close());
        this.disposeEffect = effect(() => {
            this.renderReactiveTree(backdrop);
        });
    }

    /**
     * 打开楼层图像编辑操作面板。
     *
     * @param context 操作上下文
     */
    public open(context: ImageActionContext): void {
        if (!this.backdropEl) {
            this.initHost();
        }

        this.openGeneration += 1;
        this.fallbackTried = false;
        this.revokeAllocatedFallbackUrls();

        overlayStack.push(
            'image-action-panel',
            () => this.close(),
            () => this.close()
        );

        this.posAutocomplete?.closePopup();
        this.negAutocomplete?.closePopup();

        const isGallery = context.source === 'gallery' || context.messageId === undefined;
        const inspection = context.record?.metadata
            ? inspectRecordForRegeneration(
                  context.record,
                  context.prompt,
                  context.negativePrompt || ''
              )
            : null;

        const desiredDefaultMode: ReplayMode =
            context.defaultReplayMode ?? (isGallery ? 'original' : 'current');

        batch(() => {
            this.contextSignal.value = context;
            this.isOpenSignal.value = true;
            this.inspectionSignal.value = inspection;
            this.replayModeSignal.value =
                desiredDefaultMode === 'original' && inspection?.hasReplaySnapshot
                    ? 'original'
                    : 'current';
            this.seedModeSignal.value = 'random';
            this.posPromptSignal.value = inspection ? inspection.rawPrompt : context.prompt || '';
            this.negPromptSignal.value = inspection
                ? inspection.rawNegativePrompt
                : context.negativePrompt || '';
            this.posUndoSnapshotSignal.value = null;
            this.negUndoSnapshotSignal.value = null;
        });

        this.posAutocomplete?.refreshMacroStatus();
        this.negAutocomplete?.refreshMacroStatus();

        if (!context.imageUrl && (context.imageId ?? context.record?.imageId)) {
            void this.recoverPreviewFallback();
        }

        if (this.backdropEl && typeof document !== 'undefined') {
            document.body.appendChild(this.backdropEl);
            this.backdropEl.style.display = 'flex';
        }
    }

    private renderReactiveTree(backdrop: HTMLElement): void {
        const ctx = this.contextSignal.value;
        const inspection = this.inspectionSignal.value;
        const replayMode = this.replayModeSignal.value;
        const seedMode = this.seedModeSignal.value;
        const recoveredPreviewUrl = this.recoveredPreviewUrlSignal.value;
        const posPrompt = this.posPromptSignal.value;
        const posUndoSnapshot = this.posUndoSnapshotSignal.value;
        const negPrompt = this.negPromptSignal.value;
        const negUndoSnapshot = this.negUndoSnapshotSignal.value;

        const isGallery = !ctx || ctx.source === 'gallery' || ctx.messageId === undefined;
        const title = ctx
            ? isGallery
                ? ACTION_PANEL_UI.galleryTitle
                : formatUiText(ACTION_PANEL_UI.floorTitleTemplate, { messageId: ctx.messageId })
            : ACTION_PANEL_UI.defaultTitle;

        const { supportsNegative, supportsInpaint, supportsSeed } = resolveRegenCapabilities(
            ctx?.record,
            replayMode
        );

        let inpaintTitle = ACTION_PANEL_UI.inpaintEnabledTooltip;
        if (!supportsInpaint) {
            inpaintTitle = ACTION_PANEL_UI.inpaintUnsupportedTooltip;
        } else if (replayMode === 'original' && inspection?.originalInpaintBlockingReason) {
            inpaintTitle = inspection.originalInpaintBlockingReason;
        }

        const previewSrc = ctx?.imageUrl || recoveredPreviewUrl;
        const hasPreview = Boolean(previewSrc);
        const hasReplayControls = Boolean(
            inspection && (inspection.hasReplaySnapshot || inspection.hasFixedSeed)
        );

        let specText = '';
        if (hasReplayControls && inspection) {
            specText =
                replayMode === 'original'
                    ? inspection.originalSummary
                    : formatUiText(ACTION_PANEL_UI.activeEnginePrefixTemplate, {
                          engineLabel: inspection.activeEngineLabel,
                      });
        } else if (hasPreview && ctx?.record?.width && ctx?.record?.height) {
            specText = `${ctx.record.width}×${ctx.record.height}`;
        }

        const hasSideContent = hasPreview || Boolean(specText) || hasReplayControls;
        const warningText =
            hasReplayControls && replayMode === 'original'
                ? inspection?.originalBlockingReason
                : undefined;

        render(
            <ImageActionPanelView
                title={title}
                previewSrc={previewSrc}
                specText={specText}
                hasPreview={hasPreview}
                hasReplayControls={hasReplayControls}
                hasSideContent={hasSideContent}
                supportsNegative={supportsNegative}
                supportsInpaint={supportsInpaint}
                inpaintTitle={inpaintTitle}
                replayMode={replayMode}
                seedMode={seedMode}
                inspection={inspection}
                supportsSeed={supportsSeed}
                warningText={warningText}
                posPrompt={posPrompt}
                posUndoSnapshot={posUndoSnapshot}
                negPrompt={negPrompt}
                negUndoSnapshot={negUndoSnapshot}
                onPosChange={(val, undo) => {
                    batch(() => {
                        this.posPromptSignal.value = val;
                        this.posUndoSnapshotSignal.value = undo;
                    });
                }}
                onNegChange={(val, undo) => {
                    batch(() => {
                        this.negPromptSignal.value = val;
                        this.negUndoSnapshotSignal.value = undo;
                    });
                }}
                onPreviewError={() => {
                    void this.recoverPreviewFallback();
                }}
                onSwitchReplayMode={(mode) => this.switchReplayMode(mode)}
                onSwitchSeedMode={(mode) => this.switchSeedMode(mode)}
                onCopySeed={(seed) => {
                    void copyTextToClipboard(String(seed)).then((ok) => {
                        if (ok) Toast.success(`已复制种子 ${seed}`);
                    });
                }}
                onViewMetadata={() => this.handleViewMetadata()}
                onCopyImage={() => {
                    void copyResolvedImageWithToast(() => this.resolveCurrentBlob());
                }}
                onDownload={() => {
                    void this.handleDownload();
                }}
                onClose={() => this.close()}
                onInpaint={() => this.handleInpaint()}
                onRegenerate={() => this.handleRegenerate()}
                onRegisterPosTa={this.registerPosTa}
                onRegisterNegTa={this.registerNegTa}
                onRegisterPosAc={this.registerPosAc}
                onRegisterNegAc={this.registerNegAc}
            />,
            backdrop
        );
    }

    private switchReplayMode(nextMode: ReplayMode): void {
        if (nextMode === 'original' && !this.inspectionSignal.peek()?.hasReplaySnapshot) {
            return;
        }
        if (this.replayModeSignal.peek() === nextMode) {
            return;
        }
        this.replayModeSignal.value = nextMode;
    }

    private switchSeedMode(nextSeedMode: SeedMode): void {
        if (nextSeedMode === 'fixed' && !this.inspectionSignal.peek()?.hasFixedSeed) {
            return;
        }
        this.seedModeSignal.value = nextSeedMode;
    }

    private async resolveCurrentBlob(): Promise<Blob | null> {
        const ctx = this.contextSignal.peek();
        if (!ctx) return null;
        return imageStorage.resolveImageBlob(ctx.imageId ?? ctx.record?.imageId, ctx.imageUrl);
    }

    private async recoverPreviewFallback(): Promise<void> {
        const ctx = this.contextSignal.peek();
        const targetId = ctx?.imageId ?? ctx?.record?.imageId;
        if (!this.isOpenSignal.peek() || !targetId || this.fallbackTried) {
            return;
        }
        this.fallbackTried = true;
        const capturedGen = this.openGeneration;
        try {
            const blob = await imageStorage.getImageBlob(targetId);
            if (
                !this.isOpenSignal.peek() ||
                this.openGeneration !== capturedGen ||
                !blob ||
                blob.size === 0
            ) {
                return;
            }
            const fallbackUrl = createBlobObjectUrl(blob);
            if (!fallbackUrl) {
                return;
            }
            this.allocatedFallbackUrls.push(fallbackUrl);
            this.recoveredPreviewUrlSignal.value = fallbackUrl;
        } catch {
            // 忽略本地预览恢复异常
        }
    }

    private revokeAllocatedFallbackUrls(): void {
        for (const url of this.allocatedFallbackUrls) {
            revokeBlobObjectUrl(url);
        }
        this.allocatedFallbackUrls.length = 0;
        this.recoveredPreviewUrlSignal.value = undefined;
    }

    private getActiveProviderCapabilities(): {
        supportsNegative: boolean;
        supportsInpaint: boolean;
        supportsSeed: boolean;
    } {
        return resolveRegenCapabilities(
            this.contextSignal.peek()?.record,
            this.replayModeSignal.peek()
        );
    }

    /**
     * 触发重新生成并关闭面板。
     */
    private handleRegenerate(): void {
        const ctx = this.contextSignal.peek();
        if (!ctx) return;

        const replayMode = this.replayModeSignal.peek();
        const inspection = this.inspectionSignal.peek();
        if (replayMode === 'original' && inspection?.originalBlockingReason) {
            Toast.error(inspection.originalBlockingReason);
            return;
        }

        const { supportsNegative } = this.getActiveProviderCapabilities();
        const newPrompt = (this.posTextarea?.value ?? this.posPromptSignal.peek()).trim();
        const newNegativePrompt = supportsNegative
            ? (this.negTextarea?.value ?? this.negPromptSignal.peek()).trim()
            : undefined;

        if (!newPrompt) {
            Toast.warning('正向提示词不能为空');
            return;
        }

        const decision: ImageActionSubmitDecision = {
            prompt: newPrompt,
            negativePrompt: newNegativePrompt,
            replayMode,
            seedMode: this.seedModeSignal.peek(),
        };
        const { onSubmitRegenerate } = ctx;
        this.close();
        if (onSubmitRegenerate) {
            void onSubmitRegenerate(decision);
        }
    }

    /**
     * 触发局部重绘 Inpaint 画板。
     */
    private handleInpaint(): void {
        const ctx = this.contextSignal.peek();
        if (!ctx) return;

        const replayMode = this.replayModeSignal.peek();
        const inspection = this.inspectionSignal.peek();
        const { supportsInpaint, supportsNegative } = this.getActiveProviderCapabilities();
        if (!supportsInpaint) {
            Toast.warning('当前生图服务不支持局部重绘（仅 ComfyUI / SD-WebUI 支持）');
            return;
        }

        if (replayMode === 'original' && inspection?.originalInpaintBlockingReason) {
            Toast.error(inspection.originalInpaintBlockingReason);
            return;
        }

        const resolvedImageUrl = ctx.imageUrl || this.recoveredPreviewUrlSignal.peek() || '';
        const targetImageId = ctx.imageId ?? ctx.record?.imageId;
        if (!resolvedImageUrl && !targetImageId) {
            Toast.warning('当前图片未就绪，无法打开局部重绘画板');
            return;
        }

        const initialPrompt = (
            this.posTextarea?.value ??
            this.posPromptSignal.peek() ??
            ctx.prompt ??
            ''
        ).trim();
        const initialNegPrompt = supportsNegative
            ? (
                  this.negTextarea?.value ??
                  this.negPromptSignal.peek() ??
                  ctx.negativePrompt ??
                  ''
              ).trim()
            : '';
        const replayDecision = {
            replayMode,
            seedMode: this.seedModeSignal.peek(),
        };

        this.close();

        openInpaintModal({
            imageSrc: resolvedImageUrl,
            imageId: targetImageId,
            initialPrompt,
            initialNegativePrompt: initialNegPrompt,
            supportsNegativePrompt: supportsNegative,
            onConfirm: async (data) => {
                if (typeof ctx.onSubmitInpaint === 'function') {
                    return await ctx.onSubmitInpaint(data, replayDecision);
                }
                return false;
            },
        });
    }

    /**
     * 触发查看详细元信息。
     */
    private handleViewMetadata(): void {
        const ctx = this.contextSignal.peek();
        if (!ctx) return;
        imageInfoModal.open({
            record: ctx.record,
            metadata: ctx.record?.metadata,
            imageUrl: ctx.imageUrl,
        });
    }

    /**
     * 触发下载图像文件（优先从 IDB 读取原始 Blob，自动匹配真实文件后缀）。
     */
    private async handleDownload(): Promise<void> {
        const ctx = this.contextSignal.peek();
        if (!ctx || (!ctx.imageUrl && !ctx.imageId && !ctx.record?.imageId)) return;
        const targetId = ctx.imageId ?? ctx.record?.imageId;
        try {
            const ok = await downloadImageAsset({
                resolveBlob: () =>
                    targetId ? imageStorage.getImageBlob(targetId) : Promise.resolve(null),
                url: ctx.imageUrl,
                fileNameBase: `st_draw_${targetId || Date.now()}`,
            });
            if (!ok) {
                Toast.error('下载失败，未找到可用图像资源');
                return;
            }
            Toast.success('已开始下载图像');
        } catch (err) {
            reportRuntimeError(
                '[ImageActionPanel] 下载图像异常:',
                '下载失败，请检查网络或前往「日志与统计」查看详情',
                err
            );
        }
    }

    /**
     * 关闭面板。
     */
    public close(): void {
        this.openGeneration += 1;
        this.fallbackTried = false;
        this.revokeAllocatedFallbackUrls();
        overlayStack.remove('image-action-panel');

        this.posAutocomplete?.closePopup();
        this.negAutocomplete?.closePopup();

        batch(() => {
            this.isOpenSignal.value = false;
            this.posUndoSnapshotSignal.value = null;
            this.negUndoSnapshotSignal.value = null;
            this.contextSignal.value = null;
            this.inspectionSignal.value = null;
        });

        if (this.backdropEl) {
            this.backdropEl.style.display = 'none';
            this.backdropEl.remove();
        }
    }

    /**
     * 查询是否正处于打开展示状态。
     */
    public isOpen(): boolean {
        return this.isOpenSignal.peek();
    }

    /**
     * 释放所有资源与 DOM。
     */
    public dispose(): void {
        this.close();
        if (this.disposeEffect) {
            this.disposeEffect();
            this.disposeEffect = undefined;
        }
        this.unbindBackdrop?.();
        this.unbindBackdrop = undefined;
        if (this.backdropEl) {
            render(null, this.backdropEl);
            if (this.backdropEl.parentNode) {
                this.backdropEl.parentNode.removeChild(this.backdropEl);
            }
            this.backdropEl = undefined;
        }
    }
}

/** 全局默认单例楼层图像操作面板 */
export const imageActionPanel = new ImageActionPanel();
