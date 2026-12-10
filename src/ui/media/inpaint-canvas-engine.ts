/**
 * 局部重绘双层画布渲染与手势控制引擎 (`InpaintCanvasEngine`)。
 *
 * @remarks
 * 纯交互与离屏 Canvas2D 引擎：
 * - 维护底图展示画布 (`bgCanvas`)、红框半透明涂抹预览层 (`overlayCanvas`) 与标准二值掩码层 (`maskCanvas`)；
 * - 处理缩放平移变换 (`translate3d + scale`)、20 步像素快照撤销/重做栈、随动光标光圈与双指捏合手势；
 * - 通过状态变更回调通知外壳刷新按钮与数值框显示。
 */

import type { Disposable } from '../types';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { logger } from '../../util/logger';
import { mediaAssetResolver, type ScopedUrlPool } from './media-asset-resolver';

export type InpaintToolMode = 'brush' | 'eraser' | 'pan';

export interface InpaintEngineViewState {
    readonly toolMode: InpaintToolMode;
    readonly brushSize: number;
    readonly zoomPercent: number;
    readonly canUndo: boolean;
    readonly canRedo: boolean;
    readonly badgeText: string;
}

export interface InpaintCanvasDomRefs {
    readonly stageEl: HTMLElement;
    readonly canvasContainerEl: HTMLElement;
    readonly bgCanvas: HTMLCanvasElement;
    readonly overlayCanvas: HTMLCanvasElement;
    readonly cursorRingEl: HTMLElement;
}

export interface InpaintCanvasEngineOptions {
    readonly imageSrc: string;
    readonly imageId?: string;
    readonly initialBrushSize: number;
    readonly initialBadgeText: string;
    readonly mediaPool: ScopedUrlPool;
    readonly onStateChange: (state: InpaintEngineViewState) => void;
    readonly onFatalLoadError: () => void;
}

export class InpaintCanvasEngine implements Disposable {
    private readonly options: InpaintCanvasEngineOptions;
    private isDisposed = false;
    private isDrawing = false;
    private toolMode: InpaintToolMode = 'brush';
    private brushSize: number;
    private badgeText: string;

    private zoom = 1;
    private panX = 0;
    private panY = 0;
    private isPanning = false;
    private isSpacePressed = false;
    private panStartClientX = 0;
    private panStartClientY = 0;
    private panStartX = 0;
    private panStartY = 0;
    private pinchStartDist = 0;
    private pinchStartZoom = 1;
    private pinchLastCenter: { x: number; y: number } | null = null;
    private lastPos: { x: number; y: number } | null = null;
    private cursorRingRafId: number | null = null;
    private pendingCursorEvent: MouseEvent | null = null;

    private historyStack: Array<{ overlay: ImageData; mask: ImageData }> = [];
    private historyIndex = -1;
    private readonly maxHistory = 20;

    private stageEl?: HTMLElement;
    private canvasContainerEl?: HTMLElement;
    private bgCanvas?: HTMLCanvasElement;
    private overlayCanvas?: HTMLCanvasElement;
    private cursorRingEl?: HTMLElement;
    private maskCanvas?: HTMLCanvasElement;
    private readonly disposers: Array<() => void> = [];

    private get isEraser(): boolean {
        return this.toolMode === 'eraser';
    }

    public constructor(options: InpaintCanvasEngineOptions) {
        this.options = options;
        this.brushSize = Math.max(4, Math.min(160, options.initialBrushSize));
        this.badgeText = options.initialBadgeText;
    }

    public mount(refs: InpaintCanvasDomRefs): void {
        if (this.isDisposed) {
            return;
        }
        this.stageEl = refs.stageEl;
        this.canvasContainerEl = refs.canvasContainerEl;
        this.bgCanvas = refs.bgCanvas;
        this.overlayCanvas = refs.overlayCanvas;
        this.cursorRingEl = refs.cursorRingEl;
        this.maskCanvas = document.createElement('canvas');

        this.initImage();
        this.bindCanvasEvents();
        this.emitState();
    }

    public getSnapshot(): InpaintEngineViewState {
        return {
            toolMode: this.toolMode,
            brushSize: this.brushSize,
            zoomPercent: Math.round(this.zoom * 100),
            canUndo: this.historyIndex > 0,
            canRedo: this.historyIndex < this.historyStack.length - 1,
            badgeText: this.badgeText,
        };
    }

    public getBrushSize(): number {
        return this.brushSize;
    }

    public setToolMode(mode: InpaintToolMode): void {
        if (this.toolMode === mode) {
            return;
        }
        this.toolMode = mode;
        this.updateStageCursor();
        this.updateCursorRing();
        this.emitState();
    }

    public setBrushSize(size: number): void {
        const clamped = Math.max(4, Math.min(160, size));
        if (clamped === this.brushSize) {
            return;
        }
        this.brushSize = clamped;
        this.updateCursorRing();
        this.emitState();
    }

    public setSpacePressed(pressed: boolean): void {
        if (this.isSpacePressed === pressed) {
            return;
        }
        this.isSpacePressed = pressed;
        this.updateStageCursor();
        this.updateCursorRing();
    }

    public resetPointerInteractions(): void {
        this.isSpacePressed = false;
        this.isPanning = false;
        this.isDrawing = false;
        this.lastPos = null;
        this.updateStageCursor();
        this.updateCursorRing();
    }

    public adjustZoom(delta: number): void {
        const target = Math.round((this.zoom + delta) * 100) / 100;
        this.setZoomAtPoint(target);
    }

    public resetView(): void {
        this.zoom = 1;
        this.panX = 0;
        this.panY = 0;
        this.applyViewTransform();
        this.updateCursorRing();
        this.emitState();
    }

    public undo(): void {
        if (this.historyIndex <= 0) return;
        this.applyHistorySnapshot(this.historyIndex - 1);
    }

    public redo(): void {
        if (this.historyIndex >= this.historyStack.length - 1) return;
        this.applyHistorySnapshot(this.historyIndex + 1);
    }

    public clearMask(): void {
        if (this.overlayCanvas) {
            const overlayCtx = this.overlayCanvas.getContext('2d');
            if (overlayCtx) {
                overlayCtx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
            }
        }
        if (this.maskCanvas) {
            const maskCtx = this.maskCanvas.getContext('2d');
            if (maskCtx) {
                maskCtx.fillStyle = '#000000';
                maskCtx.fillRect(0, 0, this.maskCanvas.width, this.maskCanvas.height);
            }
        }
        this.pushHistorySnapshot();
        Toast.info('已清空重绘涂抹选区');
    }

    public isReady(): boolean {
        return Boolean(this.maskCanvas && this.bgCanvas);
    }

    public hasPaintedMask(): boolean {
        if (!this.maskCanvas || !this.bgCanvas) return false;
        const ctx = this.maskCanvas.getContext('2d');
        if (!ctx) {
            return true;
        }
        if (this.maskCanvas.width <= 0 || this.maskCanvas.height <= 0) {
            return false;
        }
        const data = ctx.getImageData(0, 0, this.maskCanvas.width, this.maskCanvas.height).data;
        for (let i = 0; i < data.length; i += 4) {
            if (data[i] > 0 || data[i + 1] > 0 || data[i + 2] > 0) {
                return true;
            }
        }
        return false;
    }

    public exportPngPayloads(): {
        readonly initImage: string;
        readonly maskImage: string;
        readonly width?: number;
        readonly height?: number;
    } {
        if (!this.maskCanvas || !this.bgCanvas) {
            throw new Error('画布尚未就绪');
        }
        return {
            initImage: this.bgCanvas.toDataURL('image/png'),
            maskImage: this.maskCanvas.toDataURL('image/png'),
            width: this.bgCanvas.width > 0 ? this.bgCanvas.width : undefined,
            height: this.bgCanvas.height > 0 ? this.bgCanvas.height : undefined,
        };
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;
        for (const disposer of this.disposers) {
            try {
                disposer();
            } catch {
                // 忽略清理异常
            }
        }
        this.disposers.length = 0;
        this.stageEl = undefined;
        this.canvasContainerEl = undefined;
        this.bgCanvas = undefined;
        this.overlayCanvas = undefined;
        this.maskCanvas = undefined;
        this.cursorRingEl = undefined;
        this.historyStack = [];
        this.historyIndex = -1;
    }

    private emitState(): void {
        if (!this.isDisposed) {
            this.options.onStateChange(this.getSnapshot());
        }
    }

    private initImage(): void {
        if (!this.bgCanvas || !this.maskCanvas || !this.overlayCanvas) {
            return;
        }

        const img = new Image();
        img.crossOrigin = 'anonymous';

        img.onload = () => {
            if (this.isDisposed || !this.bgCanvas || !this.maskCanvas || !this.overlayCanvas) {
                return;
            }

            const width = img.naturalWidth || img.width;
            const height = img.naturalHeight || img.height;

            this.badgeText = `${width} × ${height}`;

            this.bgCanvas.width = width;
            this.bgCanvas.height = height;
            this.maskCanvas.width = width;
            this.maskCanvas.height = height;
            this.overlayCanvas.width = width;
            this.overlayCanvas.height = height;

            const bgCtx = this.bgCanvas.getContext('2d');
            if (bgCtx) {
                bgCtx.drawImage(img, 0, 0);
            }

            // 离屏标准二值掩码初始全黑填充（#000000 代表保留原图）
            const maskCtx = this.maskCanvas.getContext('2d');
            if (maskCtx) {
                maskCtx.fillStyle = '#000000';
                maskCtx.fillRect(0, 0, width, height);
            }

            const overlayCtx = this.overlayCanvas.getContext('2d');
            if (overlayCtx) {
                overlayCtx.clearRect(0, 0, width, height);
            }

            this.historyStack = [];
            this.historyIndex = -1;
            this.pushHistorySnapshot();
            this.resetView();
            this.syncCanvasLayout();
        };

        let fallbackAttempted = false;
        const tryLoadFromImageId = async (): Promise<boolean> => {
            if (fallbackAttempted || !this.options.imageId || this.isDisposed) {
                return false;
            }
            fallbackAttempted = true;
            try {
                const objUrl = await mediaAssetResolver.recoverBrokenUrl({
                    imageId: this.options.imageId,
                    scope: this.options.mediaPool,
                    isStillValid: () => !this.isDisposed,
                });
                if (this.isDisposed) {
                    return true;
                }
                if (objUrl) {
                    img.src = objUrl;
                    return true;
                }
            } catch (fallbackErr) {
                logger.warn('[InpaintModal] 本地 Blob 回退恢复失败:', fallbackErr);
            }
            return false;
        };

        const reportInitImageError = (err: unknown): void => {
            if (this.isDisposed) {
                return;
            }
            reportRuntimeError(
                '[InpaintModal] 底图加载失败:',
                '底图加载失败，请检查网络或在「日志与统计」查看详情',
                err
            );
            this.options.onFatalLoadError();
        };

        img.onerror = async (err) => {
            if (this.isDisposed) {
                return;
            }
            if (await tryLoadFromImageId()) {
                return;
            }
            reportInitImageError(err);
        };

        if (this.options.imageSrc) {
            img.src = this.options.imageSrc;
        } else if (this.options.imageId) {
            void tryLoadFromImageId().then((loaded) => {
                if (!loaded) {
                    reportInitImageError(new Error('本地图像记录不存在或为空'));
                }
            });
        } else {
            reportInitImageError(new Error('缺少有效底图地址与图像 ID'));
        }
    }

    private syncCanvasLayout(): void {
        if (!this.bgCanvas || !this.overlayCanvas) return;
        const w = this.bgCanvas.clientWidth;
        const h = this.bgCanvas.clientHeight;
        if (w > 0 && h > 0) {
            this.overlayCanvas.style.width = `${w}px`;
            this.overlayCanvas.style.height = `${h}px`;
        }
        this.updateCursorRing();
    }

    private updateStageCursor(): void {
        if (!this.stageEl) return;
        const panMode = this.toolMode === 'pan' || this.isSpacePressed;
        this.stageEl.classList.toggle('is-pan-mode', panMode);
        this.stageEl.classList.toggle('is-panning', this.isPanning);
    }

    private applyViewTransform(): void {
        if (this.canvasContainerEl) {
            const maxX = Math.max(240, (this.canvasContainerEl.offsetWidth || 400) * this.zoom * 0.85);
            const maxY = Math.max(240, (this.canvasContainerEl.offsetHeight || 400) * this.zoom * 0.85);
            this.panX = Math.max(-maxX, Math.min(maxX, this.panX));
            this.panY = Math.max(-maxY, Math.min(maxY, this.panY));
            this.canvasContainerEl.style.transform = `translate3d(${this.panX}px, ${this.panY}px, 0) scale(${this.zoom})`;
        }
    }

    private setZoomAtPoint(nextZoom: number, clientX?: number, clientY?: number): void {
        const clamped = Math.max(0.5, Math.min(5.0, Math.round(nextZoom * 1000) / 1000));
        if (clientX !== undefined && clientY !== undefined && this.stageEl && this.zoom > 0) {
            const stageRect = this.stageEl.getBoundingClientRect();
            const ox = clientX - (stageRect.left + stageRect.width / 2);
            const oy = clientY - (stageRect.top + stageRect.height / 2);
            const ratio = clamped / this.zoom;
            this.panX = ox - (ox - this.panX) * ratio;
            this.panY = oy - (oy - this.panY) * ratio;
        }
        this.zoom = clamped;
        this.applyViewTransform();
        this.updateCursorRing();
        this.emitState();
    }

    private pushHistorySnapshot(): void {
        if (!this.overlayCanvas || !this.maskCanvas) return;
        const w = this.overlayCanvas.width;
        const h = this.overlayCanvas.height;
        if (w <= 0 || h <= 0) return;

        const overlayCtx = this.overlayCanvas.getContext('2d');
        const maskCtx = this.maskCanvas.getContext('2d');
        if (!overlayCtx || !maskCtx) return;

        const overlay = overlayCtx.getImageData(0, 0, w, h);
        const mask = maskCtx.getImageData(0, 0, w, h);
        if (this.historyIndex < this.historyStack.length - 1) {
            this.historyStack.length = this.historyIndex + 1;
        }
        this.historyStack.push({ overlay, mask });
        if (this.historyStack.length > this.maxHistory) {
            this.historyStack.shift();
        }
        this.historyIndex = this.historyStack.length - 1;
        this.emitState();
    }

    private applyHistorySnapshot(index: number): void {
        const snap = this.historyStack[index];
        if (!snap || !this.overlayCanvas || !this.maskCanvas) return;
        const overlayCtx = this.overlayCanvas.getContext('2d');
        const maskCtx = this.maskCanvas.getContext('2d');
        if (!overlayCtx || !maskCtx) return;

        overlayCtx.putImageData(snap.overlay, 0, 0);
        maskCtx.putImageData(snap.mask, 0, 0);
        this.historyIndex = index;
        this.emitState();
    }

    private updateCursorRing(e?: MouseEvent): void {
        if (!this.cursorRingEl || !this.overlayCanvas || !this.stageEl) return;

        if (e) {
            const rect = this.stageEl.getBoundingClientRect();
            this.cursorRingEl.style.left = `${e.clientX - rect.left}px`;
            this.cursorRingEl.style.top = `${e.clientY - rect.top}px`;
        }

        const rect = this.overlayCanvas.getBoundingClientRect();
        const scale = rect.width / (this.overlayCanvas.width || 1);
        const displayDiameter = Math.max(6, this.brushSize * scale);

        this.cursorRingEl.style.width = `${displayDiameter}px`;
        this.cursorRingEl.style.height = `${displayDiameter}px`;
        this.cursorRingEl.classList.toggle('is-eraser', this.isEraser);
        this.cursorRingEl.classList.toggle(
            'is-pan-hidden',
            this.toolMode === 'pan' || this.isPanning || this.isSpacePressed
        );
    }

    private bindCanvasEvents(): void {
        if (!this.overlayCanvas || !this.stageEl) return;

        const canvas = this.overlayCanvas;
        const stage = this.stageEl;

        const getPos = (e: MouseEvent | Touch): { x: number; y: number } => {
            const rect = canvas.getBoundingClientRect();
            const scaleX = canvas.width / (rect.width || 1);
            const scaleY = canvas.height / (rect.height || 1);
            return {
                x: (e.clientX - rect.left) * scaleX,
                y: (e.clientY - rect.top) * scaleY,
            };
        };

        const handlePointerDown = (pos: { x: number; y: number }) => {
            if (this.historyStack.length === 0) {
                this.pushHistorySnapshot();
            }
            this.isDrawing = true;
            this.lastPos = pos;
            this.drawStroke(pos, pos);
        };

        const handlePointerMove = (pos: { x: number; y: number }) => {
            if (!this.isDrawing || !this.lastPos) return;
            this.drawStroke(this.lastPos, pos);
            this.lastPos = pos;
        };

        const handlePointerUp = () => {
            if (!this.isDrawing) return;
            this.isDrawing = false;
            this.lastPos = null;
            this.pushHistorySnapshot();
        };

        const onMouseDown = (e: MouseEvent) => {
            if ((e.target as HTMLElement | null)?.closest('.da-inpaint-zoom-capsule')) {
                return;
            }
            const shouldPan =
                this.toolMode === 'pan' ||
                this.isSpacePressed ||
                e.button === 1 ||
                e.button === 2;
            if (shouldPan) {
                if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
                e.preventDefault();
                this.isPanning = true;
                this.panStartClientX = e.clientX;
                this.panStartClientY = e.clientY;
                this.panStartX = this.panX;
                this.panStartY = this.panY;
                this.updateStageCursor();
                this.updateCursorRing();
                return;
            }
            if (e.button !== 0) return;
            handlePointerDown(getPos(e));
        };

        const onMouseMove = (e: MouseEvent) => {
            this.pendingCursorEvent = e;
            if (this.cursorRingRafId === null) {
                this.cursorRingRafId = requestAnimationFrame(() => {
                    this.cursorRingRafId = null;
                    const evt = this.pendingCursorEvent;
                    this.pendingCursorEvent = null;
                    if (evt && !this.isDisposed) {
                        this.updateCursorRing(evt);
                    }
                });
            }
            if (this.isPanning) {
                this.panX = this.panStartX + (e.clientX - this.panStartClientX);
                this.panY = this.panStartY + (e.clientY - this.panStartClientY);
                this.applyViewTransform();
                return;
            }
            handlePointerMove(getPos(e));
        };

        const onMouseUp = () => {
            if (this.isPanning) {
                this.isPanning = false;
                this.updateStageCursor();
                this.updateCursorRing();
            }
            handlePointerUp();
        };

        const onMouseEnter = () => {
            this.cursorRingEl?.classList.add('is-visible');
        };
        const onMouseLeave = () => {
            this.cursorRingEl?.classList.remove('is-visible');
        };
        const onContextMenu = (e: MouseEvent) => {
            e.preventDefault();
        };

        const onWheel = (e: WheelEvent) => {
            e.preventDefault();
            if (e.altKey || e.shiftKey) {
                const delta = e.deltaY > 0 ? -2 : 2;
                this.setBrushSize(this.brushSize + delta);
                return;
            }
            const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
            this.setZoomAtPoint(this.zoom * factor, e.clientX, e.clientY);
        };

        stage.addEventListener('mousedown', onMouseDown);
        stage.addEventListener('mouseenter', onMouseEnter);
        stage.addEventListener('mouseleave', onMouseLeave);
        stage.addEventListener('contextmenu', onContextMenu);
        stage.addEventListener('wheel', onWheel, { passive: false });
        window.addEventListener('mousemove', onMouseMove);
        window.addEventListener('mouseup', onMouseUp);

        this.disposers.push(() => {
            if (this.cursorRingRafId !== null) {
                cancelAnimationFrame(this.cursorRingRafId);
                this.cursorRingRafId = null;
            }
            this.pendingCursorEvent = null;
            stage.removeEventListener('mousedown', onMouseDown);
            stage.removeEventListener('mouseenter', onMouseEnter);
            stage.removeEventListener('mouseleave', onMouseLeave);
            stage.removeEventListener('contextmenu', onContextMenu);
            stage.removeEventListener('wheel', onWheel);
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener('mouseup', onMouseUp);
        });

        const getTouchCenterAndDist = (t1: Touch, t2: Touch) => ({
            dist: Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY),
            center: {
                x: (t1.clientX + t2.clientX) / 2,
                y: (t1.clientY + t2.clientY) / 2,
            },
        });

        const onTouchStart = (e: TouchEvent) => {
            if ((e.target as HTMLElement | null)?.closest('.da-inpaint-zoom-capsule')) {
                return;
            }
            if (e.touches.length === 2) {
                e.preventDefault();
                handlePointerUp();
                this.isPanning = false;
                this.updateStageCursor();
                const { dist, center } = getTouchCenterAndDist(e.touches[0], e.touches[1]);
                this.pinchStartDist = Math.max(1, dist);
                this.pinchStartZoom = this.zoom;
                this.pinchLastCenter = center;
                return;
            }
            if (e.touches.length === 1) {
                e.preventDefault();
                const t = e.touches[0];
                if (this.toolMode === 'pan') {
                    this.isPanning = true;
                    this.panStartClientX = t.clientX;
                    this.panStartClientY = t.clientY;
                    this.panStartX = this.panX;
                    this.panStartY = this.panY;
                    this.updateStageCursor();
                } else {
                    handlePointerDown(getPos(t));
                }
            }
        };

        const onTouchMove = (e: TouchEvent) => {
            if (e.touches.length === 2 && this.pinchLastCenter) {
                e.preventDefault();
                const { dist, center } = getTouchCenterAndDist(e.touches[0], e.touches[1]);
                this.panX += center.x - this.pinchLastCenter.x;
                this.panY += center.y - this.pinchLastCenter.y;
                this.pinchLastCenter = center;
                const nextZoom = this.pinchStartZoom * (dist / Math.max(1, this.pinchStartDist));
                this.setZoomAtPoint(nextZoom, center.x, center.y);
                return;
            }
            if (e.touches.length === 1) {
                e.preventDefault();
                const t = e.touches[0];
                if (this.isPanning) {
                    this.panX = this.panStartX + (t.clientX - this.panStartClientX);
                    this.panY = this.panStartY + (t.clientY - this.panStartClientY);
                    this.applyViewTransform();
                } else {
                    handlePointerMove(getPos(t));
                }
            }
        };

        const onTouchEnd = (e: TouchEvent) => {
            if (e.touches.length < 2) {
                this.pinchStartDist = 0;
                this.pinchLastCenter = null;
            }
            if (e.touches.length === 0) {
                if (this.isPanning) {
                    this.isPanning = false;
                    this.updateStageCursor();
                }
                handlePointerUp();
            }
        };

        stage.addEventListener('touchstart', onTouchStart, { passive: false });
        window.addEventListener('touchmove', onTouchMove, { passive: false });
        window.addEventListener('touchend', onTouchEnd);
        window.addEventListener('touchcancel', onTouchEnd);

        this.disposers.push(() => {
            stage.removeEventListener('touchstart', onTouchStart);
            window.removeEventListener('touchmove', onTouchMove);
            window.removeEventListener('touchend', onTouchEnd);
            window.removeEventListener('touchcancel', onTouchEnd);
        });

        const onResize = () => this.syncCanvasLayout();
        window.addEventListener('resize', onResize);
        this.disposers.push(() => window.removeEventListener('resize', onResize));
        if (typeof ResizeObserver !== 'undefined' && this.bgCanvas) {
            const resizeObserver = new ResizeObserver(() => this.syncCanvasLayout());
            resizeObserver.observe(this.bgCanvas);
            this.disposers.push(() => resizeObserver.disconnect());
        }
    }

    private drawStroke(from: { x: number; y: number }, to: { x: number; y: number }): void {
        if (!this.overlayCanvas || !this.maskCanvas) return;

        const overlayCtx = this.overlayCanvas.getContext('2d');
        const maskCtx = this.maskCanvas.getContext('2d');
        if (!overlayCtx || !maskCtx) return;

        overlayCtx.save();
        overlayCtx.lineWidth = this.brushSize;
        overlayCtx.lineCap = 'round';
        overlayCtx.lineJoin = 'round';

        if (this.isEraser) {
            overlayCtx.globalCompositeOperation = 'destination-out';
        } else {
            overlayCtx.globalCompositeOperation = 'source-over';
            overlayCtx.strokeStyle = 'rgba(255, 60, 60, 0.45)';
            overlayCtx.fillStyle = 'rgba(255, 60, 60, 0.45)';
        }

        overlayCtx.beginPath();
        overlayCtx.moveTo(from.x, from.y);
        overlayCtx.lineTo(to.x, to.y);
        overlayCtx.stroke();
        overlayCtx.beginPath();
        overlayCtx.arc(to.x, to.y, this.brushSize / 2, 0, Math.PI * 2);
        overlayCtx.fill();
        overlayCtx.restore();

        maskCtx.save();
        maskCtx.lineWidth = this.brushSize;
        maskCtx.lineCap = 'round';
        maskCtx.lineJoin = 'round';

        if (this.isEraser) {
            maskCtx.globalCompositeOperation = 'source-over';
            maskCtx.strokeStyle = '#000000';
            maskCtx.fillStyle = '#000000';
        } else {
            maskCtx.globalCompositeOperation = 'source-over';
            maskCtx.strokeStyle = '#ffffff';
            maskCtx.fillStyle = '#ffffff';
        }

        maskCtx.beginPath();
        maskCtx.moveTo(from.x, from.y);
        maskCtx.lineTo(to.x, to.y);
        maskCtx.stroke();
        maskCtx.beginPath();
        maskCtx.arc(to.x, to.y, this.brushSize / 2, 0, Math.PI * 2);
        maskCtx.fill();
        maskCtx.restore();
    }
}
