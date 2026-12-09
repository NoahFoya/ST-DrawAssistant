/**
 * 声明式锚定浮层组件与事件绑定器 (`AnchoredPopover`)。
 *
 * @remarks
 * 统一封装挂载于 `document.body` 的锚点定位浮层能力：
 * 1. 自动标注 `data-da-floating-popover="true"`，兼容外层快捷面板的嵌套浮层豁免判断；
 * 2. 集中接入 `viewportService`、`window` 外部区域滚动（忽略浮层自身内部滚动）与防越界贴边计算；
 * 3. 统一处理点击外部关闭与 `overlayStack.registerEscapeGuard` Escape 分层关闭。
 */

import {
    render,
    type ComponentChildren,
    type ComponentProps,
    type RefObject,
    type VNode,
} from 'preact';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { overlayStack } from './overlay-stack';
import { computeAnchoredPosition, getViewportRect, viewportService } from '../layout/viewport';
import type { Disposable } from '../types';

export type PopoverOutsideEventType = 'pointerdown' | 'mousedown' | 'click';

export interface AnchoredPopoverBehaviorOptions {
    /** 返回当前是否处于展开状态的校验函数 */
    readonly isOpen: () => boolean;
    /** 返回触发锚点及豁免点击区域节点 */
    readonly getAnchorContainers: () => ReadonlyArray<HTMLElement | null | undefined>;
    /** 返回浮层 DOM 元素 */
    readonly getPopoverElement: () => HTMLElement | null | undefined;
    /** 请求外部/Esc 触发关闭 */
    readonly onRequestClose: () => void;
    /** 视口尺寸或非浮层内部滚动时的重新定位回调 */
    readonly onReposition?: () => void;
    /** 侦听外部点击的事件类型，默认 `['pointerdown']` */
    readonly outsideEvents?: ReadonlyArray<PopoverOutsideEventType>;
    /** 是否以捕获阶段监听外部点击，默认 `true` */
    readonly captureOutside?: boolean;
    /** 是否豁免来自其他 `[data-da-floating-popover="true"]` 子浮层内部的点击 */
    readonly exemptNestedPopovers?: boolean;
    /** 忽略哪些滚动容器目标触发重定位，默认忽略浮层自身子树内的滚动 */
    readonly ignorePopoverScroll?: boolean;
}

/**
 * 为命令式或门户挂载的锚定浮层绑定外部点击关闭、滚动重排、视口变化与 Escape 守卫。
 */
export function bindAnchoredPopoverBehavior(options: AnchoredPopoverBehaviorOptions): Disposable {
    if (typeof document === 'undefined') {
        return { dispose: () => {} };
    }

    const events = options.outsideEvents ?? ['pointerdown'];
    const capture = options.captureOutside ?? true;
    const ignoreInternalScroll = options.ignorePopoverScroll ?? true;

    const handleOutsideEvent = (e: Event) => {
        if (!options.isOpen()) {
            return;
        }
        const target = e.target as Node | null;
        if (!target) {
            return;
        }

        const popoverEl = options.getPopoverElement();
        if (popoverEl && (popoverEl === target || popoverEl.contains(target))) {
            return;
        }

        for (const container of options.getAnchorContainers()) {
            if (container && (container === target || container.contains(target))) {
                return;
            }
        }

        if (
            options.exemptNestedPopovers &&
            target instanceof Element &&
            target.closest('[data-da-floating-popover="true"]')
        ) {
            return;
        }

        options.onRequestClose();
    };

    const handleScroll = (e: Event) => {
        if (!options.isOpen()) {
            return;
        }
        if (ignoreInternalScroll) {
            const popoverEl = options.getPopoverElement();
            if (popoverEl && (e.target === popoverEl || popoverEl.contains(e.target as Node))) {
                return;
            }
        }
        options.onReposition?.();
    };

    for (const evName of events) {
        document.addEventListener(evName, handleOutsideEvent, capture);
    }

    const unbindViewport = viewportService.subscribe(() => {
        if (options.isOpen()) {
            options.onReposition?.();
        }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('scroll', handleScroll, true);
    }

    const unbindEscape = overlayStack.registerEscapeGuard(() => {
        if (!options.isOpen()) {
            return false;
        }
        options.onRequestClose();
        return true;
    });

    return {
        dispose: () => {
            for (const evName of events) {
                document.removeEventListener(evName, handleOutsideEvent, capture);
            }
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('scroll', handleScroll, true);
            }
            unbindViewport();
            unbindEscape();
        },
    };
}

export interface AnchoredPopoverProps {
    readonly isOpen: boolean;
    readonly anchorRef: RefObject<HTMLElement | null>;
    /** 点击触发器所在豁免容器（默认仅豁免 anchorRef） */
    readonly exemptContainerRef?: RefObject<HTMLElement | null>;
    readonly onRequestClose: () => void;
    readonly className?: string;
    readonly role?: ComponentProps<'div'>['role'];
    readonly preferredPlacement?: 'top' | 'bottom';
    readonly align?: 'start' | 'center' | 'end';
    readonly gap?: number;
    readonly margin?: number;
    readonly minWidth?: number;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
    /** 固定使用测量最小宽度作为弹层宽度 */
    readonly matchAnchorWidth?: boolean;
    /** 向上翻转时改用 `bottom` 贴边定位 */
    readonly flipUsingBottom?: boolean;
    readonly stopPointerDownPropagation?: boolean;
    readonly outsideEvents?: ReadonlyArray<PopoverOutsideEventType>;
    readonly captureOutside?: boolean;
    readonly exemptNestedPopovers?: boolean;
    readonly onPositioned?: (el: HTMLElement) => void;
    readonly children: ComponentChildren;
}

/**
 * 声明式挂载于 `document.body` 的锚点相对定位浮层门户组件。
 */
export function AnchoredPopover(props: AnchoredPopoverProps): VNode | null {
    const portalHostRef = useRef<HTMLDivElement | null>(null);
    const popoverElRef = useRef<HTMLDivElement | null>(null);
    const propsRef = useRef(props);
    propsRef.current = props;

    const reposition = () => {
        const latest = propsRef.current;
        const anchor = latest.anchorRef.current;
        const popover = popoverElRef.current;
        if (!latest.isOpen || !anchor || !popover || typeof window === 'undefined') {
            return;
        }
        const rect = anchor.getBoundingClientRect?.();
        if (!rect) {
            return;
        }
        const vp = getViewportRect();
        const desiredWidth = latest.matchAnchorWidth
            ? Math.max(rect.width || 0, latest.minWidth ?? 220)
            : (latest.minWidth ?? Math.max(rect.width || 0, 220));
        const measured = popover.getBoundingClientRect?.();
        const estimatedHeight =
            measured && measured.height > 0 ? measured.height : (latest.maxHeight ?? 220);

        const pos = computeAnchoredPosition({
            anchorRect: rect,
            floatingWidth: desiredWidth,
            floatingHeight: estimatedHeight,
            preferredPlacement: latest.preferredPlacement ?? 'bottom',
            align: latest.align ?? 'start',
            gap: latest.gap ?? 4,
            margin: latest.margin ?? 8,
            viewport: vp,
            maxWidth: latest.maxWidth ?? desiredWidth,
            maxHeight: latest.maxHeight ?? 280,
        });

        popover.style.width = `${Math.min(desiredWidth, pos.maxWidth)}px`;
        popover.style.maxHeight = `${pos.maxHeight}px`;
        popover.style.left = `${pos.left}px`;
        if (latest.flipUsingBottom && pos.placement === 'top') {
            const layoutH = window.innerHeight || document.documentElement?.clientHeight || vp.height;
            popover.style.top = 'auto';
            popover.style.bottom = `${Math.max(latest.margin ?? 8, layoutH - (rect.top || 0) + (latest.gap ?? 4))}px`;
        } else {
            popover.style.bottom = 'auto';
            popover.style.top = `${pos.top}px`;
        }
        latest.onPositioned?.(popover);
    };

    useLayoutEffect(() => {
        if (typeof document === 'undefined') {
            return;
        }

        if (!props.isOpen) {
            if (portalHostRef.current) {
                render(null, portalHostRef.current);
                portalHostRef.current.remove();
                portalHostRef.current = null;
                popoverElRef.current = null;
            }
            return;
        }

        if (!portalHostRef.current) {
            const host = document.createElement('div');
            document.body.appendChild(host);
            portalHostRef.current = host;
        }

        const classes = ['st-da-root', props.className || ''].filter(Boolean).join(' ');
        render(
            <div
                ref={popoverElRef}
                className={classes}
                role={props.role}
                data-da-floating-popover="true"
                onPointerDown={
                    props.stopPointerDownPropagation
                        ? (e) => e.stopPropagation()
                        : undefined
                }
            >
                {props.children}
            </div>,
            portalHostRef.current
        );
        reposition();
    });

    useLayoutEffect(() => {
        if (!props.isOpen || typeof document === 'undefined') {
            return;
        }
        const binding = bindAnchoredPopoverBehavior({
            isOpen: () => propsRef.current.isOpen,
            getAnchorContainers: () => [
                propsRef.current.exemptContainerRef?.current,
                propsRef.current.anchorRef.current,
            ],
            getPopoverElement: () => popoverElRef.current,
            onRequestClose: () => propsRef.current.onRequestClose(),
            onReposition: reposition,
            outsideEvents: props.outsideEvents,
            captureOutside: props.captureOutside,
            exemptNestedPopovers: props.exemptNestedPopovers,
        });
        return () => binding.dispose();
    }, [props.isOpen]);

    useEffect(() => {
        return () => {
            if (portalHostRef.current) {
                render(null, portalHostRef.current);
                portalHostRef.current.remove();
                portalHostRef.current = null;
                popoverElRef.current = null;
            }
        };
    }, []);

    return null;
}
