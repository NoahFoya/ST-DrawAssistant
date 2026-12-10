/**
 * 局部重绘双栏工作台声明式视图 (`InpaintModalView`)。
 */

import type { VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { uiCatalog } from '../../config/ui-catalog';
import { Icon } from '../components/icon';
import { attachTagAutocomplete } from '../composite/tag-autocomplete';
import { NumberInputControl, SegmentedControlView } from '../framework/controls';
import type {
    InpaintCanvasDomRefs,
    InpaintEngineViewState,
    InpaintToolMode,
} from './inpaint-canvas-engine';

const INPAINT_UI = uiCatalog.modals.inpaint;

export interface InpaintMountedDomRefs extends InpaintCanvasDomRefs {
    readonly backdropEl: HTMLElement;
    readonly promptTextarea: HTMLTextAreaElement;
    readonly negPromptTextarea: HTMLTextAreaElement;
}

export interface InpaintModalViewProps {
    readonly engineState: InpaintEngineViewState;
    readonly denoiseStrength: number;
    readonly maskBlur: number;
    readonly initialPrompt: string;
    readonly initialNegativePrompt: string;
    readonly supportsNegative: boolean;
    readonly isSubmitting: boolean;
    readonly onToolModeChange: (mode: InpaintToolMode) => void;
    readonly onBrushSizeChange: (val: number) => void;
    readonly onDenoiseChange: (val: number) => void;
    readonly onMaskBlurChange: (val: number) => void;
    readonly onUndo: () => void;
    readonly onRedo: () => void;
    readonly onClearMask: () => void;
    readonly onAdjustZoom: (delta: number) => void;
    readonly onResetView: () => void;
    readonly onCancel: () => void;
    readonly onConfirm: () => void;
    readonly onMountDom: (refs: InpaintMountedDomRefs) => void;
}

export function InpaintModalView(props: InpaintModalViewProps): VNode {
    const backdropRef = useRef<HTMLDivElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const canvasContainerRef = useRef<HTMLDivElement | null>(null);
    const bgCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const cursorRingRef = useRef<HTMLDivElement | null>(null);
    const posTextareaRef = useRef<HTMLTextAreaElement | null>(null);
    const negTextareaRef = useRef<HTMLTextAreaElement | null>(null);

    useLayoutEffect(() => {
        const backdropEl = backdropRef.current;
        const stageEl = stageRef.current;
        const canvasContainerEl = canvasContainerRef.current;
        const bgCanvas = bgCanvasRef.current;
        const overlayCanvas = overlayCanvasRef.current;
        const cursorRingEl = cursorRingRef.current;
        const promptTextarea = posTextareaRef.current;
        const negPromptTextarea = negTextareaRef.current;

        if (promptTextarea) {
            promptTextarea.value = props.initialPrompt;
        }
        if (negPromptTextarea) {
            negPromptTextarea.value = props.supportsNegative ? props.initialNegativePrompt : '';
        }

        if (
            backdropEl &&
            stageEl &&
            canvasContainerEl &&
            bgCanvas &&
            overlayCanvas &&
            cursorRingEl &&
            promptTextarea &&
            negPromptTextarea
        ) {
            props.onMountDom({
                backdropEl,
                stageEl,
                canvasContainerEl,
                bgCanvas,
                overlayCanvas,
                cursorRingEl,
                promptTextarea,
                negPromptTextarea,
            });
        }

        const posAc = promptTextarea
            ? attachTagAutocomplete(promptTextarea, { mode: 'prompt-with-macro' })
            : undefined;
        const negAc =
            props.supportsNegative && negPromptTextarea
                ? attachTagAutocomplete(negPromptTextarea, { mode: 'prompt-with-macro' })
                : undefined;

        return () => {
            posAc?.dispose();
            negAc?.dispose();
        };
    }, []);

    const { engineState } = props;

    return (
        <div
            ref={backdropRef}
            className="da-inpaint-backdrop da-modal-backdrop da-modal-backdrop--fullscreen st-da-root"
        >
            <div
                className="da-inpaint-modal-panel"
                role="dialog"
                aria-modal="true"
                aria-labelledby="da-inpaint-modal-title"
            >
                <div className="da-inpaint-header">
                    <div id="da-inpaint-modal-title" className="da-inpaint-title">
                        <Icon name="brush" size={16} />
                        <span>{INPAINT_UI.title}</span>
                        <span className="da-inpaint-badge">{engineState.badgeText}</span>
                    </div>
                    <button
                        type="button"
                        className="da-modal-close-btn"
                        aria-label={INPAINT_UI.closeAriaLabel}
                        title={INPAINT_UI.closeTooltip}
                        onClick={props.onCancel}
                    >
                        <Icon name="close" size={16} />
                    </button>
                </div>

                <div className="da-inpaint-body">
                    <div className="da-inpaint-workbench">
                        <div className="da-inpaint-toolbar">
                            <div className="da-inpaint-tool-group">
                                <SegmentedControlView
                                    value={engineState.toolMode}
                                    options={[
                                        { value: 'brush', label: INPAINT_UI.tools.brush },
                                        { value: 'eraser', label: INPAINT_UI.tools.eraser },
                                        { value: 'pan', label: INPAINT_UI.tools.pan },
                                    ]}
                                    onChange={(val) => props.onToolModeChange(val as InpaintToolMode)}
                                />
                                <div className="da-inpaint-toolbar-divider" />
                                <div className="da-inpaint-brush-control da-inpaint-tool-label">
                                    <span className="da-inpaint-brush-label">{INPAINT_UI.brushSizeLabel}</span>
                                    <NumberInputControl
                                        min={4}
                                        max={160}
                                        step={1}
                                        precision={0}
                                        unit="px"
                                        value={engineState.brushSize}
                                        onChange={props.onBrushSizeChange}
                                    />
                                </div>
                            </div>

                            <div className="da-inpaint-tool-actions">
                                <button
                                    type="button"
                                    className="da-btn da-btn--ghost da-btn--sm"
                                    title={INPAINT_UI.undoTooltip}
                                    aria-label={INPAINT_UI.undoBtn}
                                    disabled={!engineState.canUndo}
                                    onClick={props.onUndo}
                                >
                                    <Icon name="undo" size={13} />
                                    <span>{INPAINT_UI.undoBtn}</span>
                                </button>
                                <button
                                    type="button"
                                    className="da-btn da-btn--ghost da-btn--sm"
                                    title={INPAINT_UI.redoTooltip}
                                    aria-label={INPAINT_UI.redoBtn}
                                    disabled={!engineState.canRedo}
                                    onClick={props.onRedo}
                                >
                                    <Icon name="redo" size={13} />
                                    <span>{INPAINT_UI.redoBtn}</span>
                                </button>
                                <button
                                    type="button"
                                    className="da-btn da-btn--ghost da-btn--sm"
                                    onClick={props.onClearMask}
                                >
                                    <Icon name="trash" size={13} />
                                    <span>{INPAINT_UI.clearMaskBtn}</span>
                                </button>
                            </div>
                        </div>

                        <div ref={stageRef} className="da-inpaint-stage">
                            <div ref={canvasContainerRef} className="da-inpaint-canvas-container">
                                <canvas ref={bgCanvasRef} className="da-inpaint-bg-canvas" />
                                <canvas ref={overlayCanvasRef} className="da-inpaint-overlay-canvas" />
                            </div>
                            <div ref={cursorRingRef} className="da-inpaint-cursor-ring" />
                            <div className="da-inpaint-zoom-capsule">
                                <button
                                    type="button"
                                    className="da-inpaint-zoom-btn"
                                    title={INPAINT_UI.zoomOutAriaLabel}
                                    aria-label={INPAINT_UI.zoomOutAriaLabel}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        props.onAdjustZoom(-0.25);
                                    }}
                                >
                                    <Icon name="zoomOut" size={12} />
                                </button>
                                <button
                                    type="button"
                                    className="da-inpaint-zoom-btn da-inpaint-zoom-btn--reset"
                                    title={INPAINT_UI.zoomResetTooltip}
                                    aria-label={INPAINT_UI.zoomResetAriaLabel}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        props.onResetView();
                                    }}
                                >
                                    {`${engineState.zoomPercent}%`}
                                </button>
                                <button
                                    type="button"
                                    className="da-inpaint-zoom-btn"
                                    title={INPAINT_UI.zoomInAriaLabel}
                                    aria-label={INPAINT_UI.zoomInAriaLabel}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        props.onAdjustZoom(0.25);
                                    }}
                                >
                                    <Icon name="zoomIn" size={12} />
                                </button>
                            </div>
                        </div>

                        <div className="da-inpaint-stage-hint">{INPAINT_UI.stageHint}</div>
                    </div>

                    <div className="da-inpaint-inspector">
                        <div className="da-inpaint-inspector-content">
                            <div className="da-inpaint-section">
                                <div className="da-inpaint-section-title">
                                    <Icon name="sliders" size={12} />
                                    <span>{INPAINT_UI.paramsSectionTitle}</span>
                                </div>

                                <div className="da-inpaint-field-group">
                                    <div className="da-inpaint-field-header">
                                        <span className="da-inpaint-field-label">{INPAINT_UI.denoiseLabel}</span>
                                        <span className="da-inpaint-field-note">{INPAINT_UI.denoiseNote}</span>
                                    </div>
                                    <NumberInputControl
                                        min={0.05}
                                        max={1.0}
                                        step={0.01}
                                        precision={2}
                                        value={props.denoiseStrength}
                                        onChange={props.onDenoiseChange}
                                    />
                                </div>

                                <div className="da-inpaint-field-group">
                                    <div className="da-inpaint-field-header">
                                        <span className="da-inpaint-field-label">{INPAINT_UI.maskBlurLabel}</span>
                                        <span className="da-inpaint-field-note">{INPAINT_UI.maskBlurNote}</span>
                                    </div>
                                    <NumberInputControl
                                        min={0}
                                        max={32}
                                        step={1}
                                        precision={0}
                                        unit="px"
                                        value={props.maskBlur}
                                        onChange={props.onMaskBlurChange}
                                    />
                                </div>
                            </div>

                            <div className="da-inpaint-section">
                                <div className="da-inpaint-section-title">
                                    <Icon name="edit" size={12} />
                                    <span>{INPAINT_UI.promptSectionTitle}</span>
                                </div>

                                <div className="da-inpaint-field-group">
                                    <span className="da-inpaint-field-label">{INPAINT_UI.positiveLabel}</span>
                                    <textarea
                                        ref={posTextareaRef}
                                        className="da-inpaint-textarea"
                                        rows={4}
                                        placeholder={INPAINT_UI.positivePlaceholder}
                                    />
                                </div>

                                <div
                                    className="da-inpaint-field-group"
                                    style={props.supportsNegative ? undefined : { display: 'none' }}
                                >
                                    <span className="da-inpaint-field-label">{INPAINT_UI.negativeLabel}</span>
                                    <textarea
                                        ref={negTextareaRef}
                                        className="da-inpaint-textarea"
                                        rows={2}
                                        placeholder={INPAINT_UI.negativePlaceholder}
                                    />
                                </div>
                            </div>
                        </div>

                        <div className="da-inpaint-inspector-footer da-inpaint-footer">
                            <button
                                type="button"
                                className="da-btn da-btn--secondary da-btn--sm"
                                onClick={props.onCancel}
                            >
                                {INPAINT_UI.cancelBtn}
                            </button>
                            <button
                                type="button"
                                className="da-btn da-btn--primary da-btn--sm"
                                disabled={props.isSubmitting}
                                onClick={props.onConfirm}
                            >
                                <Icon name="sparkles" size={13} />
                                <span>{INPAINT_UI.confirmBtn}</span>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
