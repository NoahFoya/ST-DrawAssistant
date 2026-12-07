/**
 * 声明式次级模态弹窗骨架组件 (ModalShell) 与 Portal 挂载工具。
 *
 * @remarks
 * 统一次级功能弹窗（档案确认、会话编辑、LoRA 管理、轮询池、更新日志、出厂重置、导入导出等）
 * 的遮罩层级、居中容器、尺寸档位、Esc 栈管理（LIFO）、防误触遮罩关闭、异步关闭守卫锁及统一顶栏关闭按钮。
 */

import { render, type ComponentChildren, type Ref } from 'preact';
import { useCallback, useLayoutEffect, useRef } from 'preact/hooks';
import { renderIcon } from '../components/icons';
import { bindBackdropDismiss, overlayStack } from './overlay-stack';

export type ModalShellSize = 'sm' | 'md' | 'lg' | 'xl';

export interface ModalShellController {
    /** 触发标准关闭流程（经过 onBeforeClose 守卫与防重复并发锁） */
    requestClose: () => Promise<boolean>;
    /** 跳过守卫立即关闭并清理浮层栈（用于确认提交完成或宿主卸载） */
    forceClose: () => void;
}

export interface ModalShellProps {
    /** 注册至 overlayStack 的唯一标识 */
    id: string;
    /** 弹窗标题 */
    title: ComponentChildren;
    /** 可选副标题或说明文案 */
    subtitle?: ComponentChildren;
    /** 宽度预设档位（sm=460px / md=680px / lg=800px / xl=860px），默认 md */
    size?: ModalShellSize;
    /** 追加在遮罩层（.da-modal-backdrop.da-submodal-backdrop.st-da-root）上的类名 */
    backdropClassName?: string;
    /** 追加在面板层（.da-modal-shell.da-submodal-panel）上的业务类名 */
    panelClassName?: string;
    /** 追加在顶栏（.da-submodal-header）上的业务类名 */
    headerClassName?: string;
    /** 追加在内容区（.da-submodal-body）上的业务类名 */
    bodyClassName?: string;
    /** 追加在底栏（.da-submodal-footer）上的业务类名 */
    footerClassName?: string;
    /** 放置在顶栏右侧关闭按钮左侧的扩展控件 */
    headerActions?: ComponentChildren;
    /** 紧随顶栏下方的固定区域（例如多对象标签切换栏） */
    headerExtra?: ComponentChildren;
    /** 完整自定义底栏内容；若未传则按 footerLeft / footerRight 渲染标准左右分区 */
    footer?: ComponentChildren;
    /** 标准底栏左侧内容 */
    footerLeft?: ComponentChildren;
    /** 标准底栏右侧内容 */
    footerRight?: ComponentChildren;
    /** 点击遮罩空白区域是否允许关闭，默认 true */
    closeOnBackdrop?: boolean;
    /** 按下 Escape 键是否允许关闭，默认 true */
    closeOnEscape?: boolean;
    /** 是否显示右上角关闭按钮，默认 true */
    showCloseButton?: boolean;
    /** 关闭按钮的 aria-label，默认“关闭” */
    closeButtonAriaLabel?: string;
    /** 关闭按钮的 title 提示，默认“关闭 (Esc)” */
    closeButtonTitle?: string;
    /** 无障碍弹窗名称（未提供时若 title 为字符串则自动复用） */
    ariaLabel?: string;
    /** 传递面板节点引用 */
    panelRef?: Ref<HTMLDivElement>;
    /** 传递内容滚动区域引用 */
    bodyRef?: Ref<HTMLDivElement>;
    /** 获取关闭控制器的回调或 ref，用于子组件底部按钮复用统一并发锁 */
    controllerRef?: { current: ModalShellController | null } | ((controller: ModalShellController | null) => void);
    /** 关闭前异步守卫（返回 false 时取消关闭） */
    onBeforeClose?: () => Promise<boolean> | boolean;
    /** 执行关闭（通常用于卸载 Portal 或更新父状态） */
    onClose: () => void;
    /** 弹窗主体内容 */
    children?: ComponentChildren;
}

/**
 * 统一次级模态弹窗骨架组件。
 */
export function ModalShell(props: ModalShellProps) {
    const backdropRef = useRef<HTMLDivElement | null>(null);
    const disposedRef = useRef(false);
    const closeLockRef = useRef(false);
    const unmountedRef = useRef(false);

    const onCloseRef = useRef(props.onClose);
    const onBeforeCloseRef = useRef(props.onBeforeClose);
    const closeOnBackdropRef = useRef(props.closeOnBackdrop ?? true);
    const closeOnEscapeRef = useRef(props.closeOnEscape ?? true);
    const idRef = useRef(props.id);

    onCloseRef.current = props.onClose;
    onBeforeCloseRef.current = props.onBeforeClose;
    closeOnBackdropRef.current = props.closeOnBackdrop ?? true;
    closeOnEscapeRef.current = props.closeOnEscape ?? true;
    idRef.current = props.id;

    useLayoutEffect(() => {
        unmountedRef.current = false;
        disposedRef.current = false;
        return () => {
            unmountedRef.current = true;
        };
    }, []);

    const forceClose = useCallback(() => {
        if (disposedRef.current) {
            return;
        }
        disposedRef.current = true;
        overlayStack.remove(idRef.current);
        onCloseRef.current?.();
    }, []);

    const requestClose = useCallback((): Promise<boolean> => {
        if (disposedRef.current || closeLockRef.current) {
            return Promise.resolve(false);
        }
        const beforeClose = onBeforeCloseRef.current;
        if (!beforeClose) {
            forceClose();
            return Promise.resolve(true);
        }

        const guardResult = beforeClose();
        if (typeof guardResult === 'boolean') {
            if (guardResult === false || unmountedRef.current || disposedRef.current) {
                return Promise.resolve(false);
            }
            forceClose();
            return Promise.resolve(true);
        }

        closeLockRef.current = true;
        return Promise.resolve(guardResult).then(
            (allowed) => {
                if (unmountedRef.current || disposedRef.current || allowed === false) {
                    return false;
                }
                forceClose();
                return true;
            },
            () => false
        ).finally(() => {
            closeLockRef.current = false;
        });
    }, [forceClose]);

    useLayoutEffect(() => {
        const controller: ModalShellController = {
            requestClose,
            forceClose,
        };
        const target = props.controllerRef;
        if (typeof target === 'function') {
            target(controller);
        } else if (target) {
            target.current = controller;
        }
        return () => {
            if (typeof target === 'function') {
                target(null);
            } else if (target) {
                target.current = null;
            }
        };
    }, [props.controllerRef, requestClose, forceClose]);

    useLayoutEffect(() => {
        const stackId = props.id;
        overlayStack.push(
            stackId,
            () => {
                if (closeOnEscapeRef.current) {
                    void requestClose();
                }
            },
            () => {
                forceClose();
            }
        );

        return () => {
            overlayStack.remove(stackId);
        };
    }, [props.id, requestClose, forceClose]);

    useLayoutEffect(() => {
        const backdrop = backdropRef.current;
        if (!backdrop) {
            return;
        }
        return bindBackdropDismiss(backdrop, () => {
            if (closeOnBackdropRef.current) {
                void requestClose();
            }
        });
    }, [requestClose]);

    const size = props.size ?? 'md';
    const showCloseButton = props.showCloseButton ?? true;
    const closeLabel = props.closeButtonAriaLabel || '关闭';
    const closeTitle = props.closeButtonTitle || '关闭 (Esc)';
    const titleId = `da-modal-title-${props.id}`;
    const hasTitle = props.title !== undefined && props.title !== null && props.title !== '';
    const labelledBy = !props.ariaLabel && hasTitle ? titleId : undefined;

    const backdropClasses = [
        'da-modal-backdrop',
        'da-submodal-backdrop',
        'st-da-root',
        props.backdropClassName || '',
    ]
        .filter(Boolean)
        .join(' ');

    const panelClasses = [
        'da-modal-shell',
        'da-submodal-panel',
        `da-submodal-panel--${size}`,
        props.panelClassName || '',
    ]
        .filter(Boolean)
        .join(' ');

    const headerClasses = ['da-submodal-header', props.headerClassName || '']
        .filter(Boolean)
        .join(' ');

    const bodyClasses = ['da-submodal-body', props.bodyClassName || '']
        .filter(Boolean)
        .join(' ');

    const footerClasses = ['da-submodal-footer', props.footerClassName || '']
        .filter(Boolean)
        .join(' ');

    const hasFooter =
        props.footer !== undefined ||
        props.footerLeft !== undefined ||
        props.footerRight !== undefined;

    return (
        <div ref={backdropRef} className={backdropClasses}>
            <div
                ref={props.panelRef}
                className={panelClasses}
                role="dialog"
                aria-modal="true"
                aria-label={props.ariaLabel || undefined}
                aria-labelledby={labelledBy}
            >
                <div className={headerClasses}>
                    <div className="da-submodal-title-group">
                        <h3 id={titleId} className="da-submodal-title">{props.title}</h3>
                        {props.subtitle !== undefined && props.subtitle !== null && (
                            <p className="da-submodal-subtitle">{props.subtitle}</p>
                        )}
                    </div>
                    {(props.headerActions !== undefined || showCloseButton) && (
                        <div className="da-submodal-header__actions">
                            {props.headerActions}
                            {showCloseButton && (
                                <button
                                    type="button"
                                    className="da-modal-close-btn"
                                    aria-label={closeLabel}
                                    title={closeTitle}
                                    onClick={() => {
                                        void requestClose();
                                    }}
                                    dangerouslySetInnerHTML={{
                                        __html: renderIcon('close', 16),
                                    }}
                                />
                            )}
                        </div>
                    )}
                </div>

                {props.headerExtra}

                <div ref={props.bodyRef} className={bodyClasses}>
                    {props.children}
                </div>

                {hasFooter && (
                    <div className={footerClasses}>
                        {props.footer !== undefined ? (
                            props.footer
                        ) : (
                            <>
                                <div className="da-submodal-footer__left">
                                    {props.footerLeft}
                                </div>
                                <div className="da-submodal-footer__right">
                                    {props.footerRight}
                                </div>
                            </>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}

export interface ModalPortalHandle {
    /** 卸载 Preact 组件树并移除宿主节点 */
    dispose: () => void;
    /** 当前弹窗 Portal 是否已销毁 */
    isDisposed: () => boolean;
}

export interface MountModalPortalOptions {
    /** 自定义挂载容器，默认挂载至 document.body */
    container?: HTMLElement;
    /** Portal 销毁时的附加收尾回调 */
    onDispose?: () => void;
}

/**
 * 将独立命令式入口打开的 Preact 模态弹窗挂载至独立 Portal 容器中。
 */
export function mountModalPortal(
    renderView: (portal: ModalPortalHandle) => ComponentChildren,
    options: MountModalPortalOptions = {}
): ModalPortalHandle {
    if (typeof document === 'undefined') {
        return {
            dispose: () => {},
            isDisposed: () => true,
        };
    }

    const mountRoot = options.container ?? document.body ?? document.documentElement;
    if (!mountRoot) {
        return {
            dispose: () => {},
            isDisposed: () => true,
        };
    }

    const host = document.createElement('div');
    host.className = 'da-modal-portal-host';
    host.style.display = 'contents';
    mountRoot.appendChild(host);

    let disposed = false;
    const portal: ModalPortalHandle = {
        dispose: () => {
            if (disposed) {
                return;
            }
            disposed = true;
            render(null, host);
            host.remove();
            options.onDispose?.();
        },
        isDisposed: () => disposed,
    };

    render(renderView(portal), host);
    return portal;
}
