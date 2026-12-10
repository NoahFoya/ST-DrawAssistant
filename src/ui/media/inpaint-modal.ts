/**
 * 局部重绘双层画布模态弹窗协调器 (`InpaintModal`)。
 *
 * @remarks
 * 基于声明式 Preact `InpaintModalView` 与画布引擎 `InpaintCanvasEngine` 装配完整重绘工作台：
 * 1. 接入 `overlayStack`、`bindBackdropDismiss` 与键盘快捷键 (`Ctrl+Enter` / `Ctrl+Z/Y` / `Space`)；
 * 2. 将数值调节偏好持久化至 `browserStorage`；
 * 3. 提交前校验提示词非空与非全黑掩码像素，并在卸载时对称释放 Preact 挂载、画布监听与临时 Blob 池。
 */

import { h, render } from 'preact';
import type { Disposable } from '../types';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { providerRegistry } from '../../provider/registry';
import { settingsStore } from '../../store/settings-store';
import { browserStorage } from '../../util/storage-port';
import { uiCatalog } from '../../config/ui-catalog';
import { ScopedUrlPool } from './media-asset-resolver';
import {
    InpaintCanvasEngine,
    type InpaintEngineViewState,
} from './inpaint-canvas-engine';
import { InpaintModalView, type InpaintMountedDomRefs } from './inpaint-modal-view';

const INPAINT_UI = uiCatalog.modals.inpaint;
const INPAINT_PREFS_KEY = 'st_da_inpaint_prefs';

interface InpaintPreferences {
    brushSize?: number;
    denoiseStrength?: number;
    maskBlur?: number;
}

/** 提交局部重绘确认数据结构 */
export interface InpaintConfirmResult {
    /** 原始底图数据 (Data URI 或有效图像地址) */
    readonly initImage: string;
    /** 遮罩蒙版图像数据 (Data URI / PNG) */
    readonly maskImage: string;
    /** 底图原始像素宽度 */
    readonly width?: number;
    /** 底图原始像素高度 */
    readonly height?: number;
    /** 正向提示词文本 */
    readonly prompt: string;
    /** 负向提示词文本 */
    readonly negativePrompt?: string;
    /** 局部重绘去噪幅度 (0.05 ~ 1.00) */
    readonly denoiseStrength: number;
    /** 蒙版边缘羽化像素半径 (0 ~ 32) */
    readonly maskBlur: number;
}

/** 局部重绘弹窗配置项 */
export interface InpaintModalOptions {
    /** 原底图地址 (Blob URL 或 Base64 / 相对路径) */
    readonly imageSrc: string;
    /** 可选的本地存储资产 ID（当 Blob URL 已释放时用于 IDB 回退恢复） */
    readonly imageId?: string;
    /** 初始正向提示词 */
    readonly initialPrompt?: string;
    /** 初始负向提示词 */
    readonly initialNegativePrompt?: string;
    /** 目标服务引擎是否支持负向提示词（未传时按当前激活服务判断） */
    readonly supportsNegativePrompt?: boolean;
    /** 确认提交重绘回调，返回 false 时表示用户取消或未实际入队 */
    readonly onConfirm: (data: InpaintConfirmResult) => Promise<boolean | void> | boolean | void;
    /** 取消或关闭回调 */
    readonly onCancel?: () => void;
}

function loadPreferences(): InpaintPreferences {
    return browserStorage.getJson<InpaintPreferences>(INPAINT_PREFS_KEY) ?? {};
}

function savePreferences(prefs: InpaintPreferences): void {
    browserStorage.setJson(INPAINT_PREFS_KEY, prefs);
}

/**
 * 局部重绘模态画板协调类。
 */
export class InpaintModal implements Disposable {
    private readonly options: InpaintModalOptions;
    private readonly mediaPool = new ScopedUrlPool();
    private readonly supportsNegative: boolean;
    private readonly engine: InpaintCanvasEngine;
    private readonly disposers: Array<() => void> = [];

    private isDisposed = false;
    private isSubmitting = false;
    private denoiseStrength: number;
    private maskBlur: number;
    private engineState: InpaintEngineViewState;

    private portalHost?: HTMLElement;
    private promptTextarea?: HTMLTextAreaElement;
    private negPromptTextarea?: HTMLTextAreaElement;

    public constructor(options: InpaintModalOptions) {
        this.options = options;

        const prefs = loadPreferences();
        const initialBrushSize = Math.max(4, Math.min(160, prefs.brushSize ?? 25));
        this.denoiseStrength = Math.max(0.05, Math.min(1.0, prefs.denoiseStrength ?? 0.75));
        this.maskBlur = Math.max(0, Math.min(32, prefs.maskBlur ?? 4));

        const activeProvider = settingsStore.get('activeProvider');
        this.supportsNegative =
            options.supportsNegativePrompt ??
            providerRegistry.getProvider(activeProvider)?.supportsNegativePrompt !== false;

        this.engine = new InpaintCanvasEngine({
            imageSrc: options.imageSrc,
            imageId: options.imageId,
            initialBrushSize,
            initialBadgeText: INPAINT_UI.loadingBadge,
            mediaPool: this.mediaPool,
            onStateChange: (nextState) => {
                this.engineState = nextState;
                this.syncView();
            },
            onFatalLoadError: () => this.handleCancel(),
        });
        this.engineState = this.engine.getSnapshot();

        this.mountPortal();
    }

    private mountPortal(): void {
        if (typeof document === 'undefined') {
            return;
        }

        const portalHost = document.createElement('div');
        portalHost.className = 'da-inpaint-portal-host';
        portalHost.style.display = 'contents';
        document.body.appendChild(portalHost);
        this.portalHost = portalHost;

        let mountedDom: InpaintMountedDomRefs | undefined;

        render(
            this.buildViewVNode((refs) => {
                mountedDom = refs;
            }),
            portalHost
        );

        if (!mountedDom || this.isDisposed) {
            return;
        }

        const refs = mountedDom;
        this.promptTextarea = refs.promptTextarea;
        this.negPromptTextarea = refs.negPromptTextarea;

        this.engine.mount({
            stageEl: refs.stageEl,
            canvasContainerEl: refs.canvasContainerEl,
            bgCanvas: refs.bgCanvas,
            overlayCanvas: refs.overlayCanvas,
            cursorRingEl: refs.cursorRingEl,
        });

        overlayStack.push('inpaint-modal', () => this.handleCancel(), () => this.dispose());
        this.disposers.push(bindBackdropDismiss(refs.backdropEl, () => this.handleCancel()));
        this.bindKeyboardShortcuts();
    }

    private buildViewVNode(
        onMountDom?: (refs: InpaintMountedDomRefs) => void
    ) {
        return h(InpaintModalView, {
            engineState: this.engineState,
            denoiseStrength: this.denoiseStrength,
            maskBlur: this.maskBlur,
            initialPrompt: this.options.initialPrompt || '',
            initialNegativePrompt: this.supportsNegative
                ? this.options.initialNegativePrompt || ''
                : '',
            supportsNegative: this.supportsNegative,
            isSubmitting: this.isSubmitting,
            onToolModeChange: (mode) => this.engine.setToolMode(mode),
            onBrushSizeChange: (val) => this.engine.setBrushSize(val),
            onDenoiseChange: (val) => {
                this.denoiseStrength = val;
                this.syncView();
            },
            onMaskBlurChange: (val) => {
                this.maskBlur = val;
                this.syncView();
            },
            onUndo: () => this.engine.undo(),
            onRedo: () => this.engine.redo(),
            onClearMask: () => this.engine.clearMask(),
            onAdjustZoom: (delta) => this.engine.adjustZoom(delta),
            onResetView: () => this.engine.resetView(),
            onCancel: () => this.handleCancel(),
            onConfirm: () => void this.handleConfirm(),
            onMountDom: onMountDom ?? (() => {}),
        });
    }

    private syncView(): void {
        if (this.isDisposed || !this.portalHost) {
            return;
        }
        render(this.buildViewVNode(), this.portalHost);
    }

    private bindKeyboardShortcuts(): void {
        const onKeyDown = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void this.handleConfirm();
                return;
            }
            const target = e.target as HTMLElement | null;
            const isEditingText =
                target instanceof HTMLTextAreaElement ||
                target instanceof HTMLInputElement ||
                Boolean(target?.isContentEditable);
            if (isEditingText) {
                return;
            }
            const keyLower = e.key.toLowerCase();
            if ((e.ctrlKey || e.metaKey) && keyLower === 'z') {
                e.preventDefault();
                if (e.shiftKey) {
                    this.engine.redo();
                } else {
                    this.engine.undo();
                }
                return;
            }
            if ((e.ctrlKey || e.metaKey) && keyLower === 'y') {
                e.preventDefault();
                this.engine.redo();
                return;
            }
            if (e.code === 'Space' || e.key === ' ') {
                e.preventDefault();
                this.engine.setSpacePressed(true);
            }
        };

        const onKeyUp = (e: KeyboardEvent) => {
            if (e.code === 'Space' || e.key === ' ') {
                this.engine.setSpacePressed(false);
            }
        };

        const onWindowBlur = () => {
            this.engine.resetPointerInteractions();
        };

        window.addEventListener('keydown', onKeyDown);
        window.addEventListener('keyup', onKeyUp);
        window.addEventListener('blur', onWindowBlur);
        this.disposers.push(() => {
            window.removeEventListener('keydown', onKeyDown);
            window.removeEventListener('keyup', onKeyUp);
            window.removeEventListener('blur', onWindowBlur);
        });
    }

    private async handleConfirm(): Promise<void> {
        if (!this.engine.isReady()) {
            Toast.error('画布尚未就绪');
            return;
        }

        const prompt = this.promptTextarea?.value.trim() ?? '';
        const negativePrompt = this.supportsNegative
            ? this.negPromptTextarea?.value.trim() || undefined
            : undefined;

        if (!prompt) {
            Toast.warning('重绘正向提示词不能为空');
            return;
        }

        if (!this.engine.hasPaintedMask()) {
            Toast.warning('请先在画布上涂抹需要重绘的区域');
            return;
        }

        savePreferences({
            brushSize: this.engine.getBrushSize(),
            denoiseStrength: this.denoiseStrength,
            maskBlur: this.maskBlur,
        });

        if (this.isDisposed || this.isSubmitting) {
            return;
        }
        this.isSubmitting = true;
        this.syncView();

        try {
            const exported = this.engine.exportPngPayloads();
            const result: InpaintConfirmResult = {
                ...exported,
                prompt,
                negativePrompt,
                denoiseStrength: this.denoiseStrength,
                maskBlur: this.maskBlur,
            };

            const confirmed = await this.options.onConfirm(result);
            if (confirmed === false) {
                return;
            }
            if (!this.isDisposed) {
                this.dispose();
            }
            Toast.success('已提交局部重绘任务');
        } catch (err) {
            reportRuntimeError(
                '[InpaintModal] 导出或提交局部重绘异常:',
                '提交局部重绘任务失败，请前往「日志与统计」查看详情',
                err
            );
        } finally {
            this.isSubmitting = false;
            if (!this.isDisposed) {
                this.syncView();
            }
        }
    }

    private handleCancel(): void {
        this.options.onCancel?.();
        this.dispose();
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;

        overlayStack.remove('inpaint-modal');

        for (const disposer of this.disposers) {
            try {
                disposer();
            } catch {
                // 忽略注销异常
            }
        }
        this.disposers.length = 0;

        this.engine.dispose();
        this.mediaPool.dispose();

        if (this.portalHost) {
            render(null, this.portalHost);
            this.portalHost.remove();
            this.portalHost = undefined;
        }
        this.promptTextarea = undefined;
        this.negPromptTextarea = undefined;
    }
}

/**
 * 快捷打开局部重绘双层画板模态弹窗。
 *
 * @param options 重绘弹窗配置项
 * @returns 资源释放句柄
 */
export function openInpaintModal(options: InpaintModalOptions): Disposable {
    return new InpaintModal(options);
}
