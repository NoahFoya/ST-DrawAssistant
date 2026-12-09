/**
 * 单例模态弹窗控制器 (createSingletonModal)。
 *
 * @remarks
 * 为全局仅允许存在单一运行实例的 ModalShell 子弹窗统一提供开闭控制、
 * 旧实例抢占销毁、幂等注销以及按退出路径选择是否触发 `onClose` 回调的能力。
 */

import type { VNode } from 'preact';
import type { Disposable } from '../types';
import { mountModalPortal } from './modal-shell';

export interface SingletonModalControls {
    /**
     * 关闭并销毁当前弹窗实例。
     * @param triggerOnClose 是否触发调用方传入的 `onClose` 回调，默认 true
     */
    readonly close: (triggerOnClose?: boolean) => void;
}

export interface SingletonModalConfig<
    TOptions extends { readonly onClose?: () => void },
> {
    /** 可选打开前置校验，返回 false 时忽略本次打开并返回空清理句柄 */
    readonly canOpen?: (options: TOptions) => boolean;
    /** 可选释放前钩子（如同步关停内部嵌套 ConfirmDialog） */
    readonly onDispose?: (options: TOptions) => void;
    /** 渲染声明式弹窗内容树 */
    readonly render: (options: TOptions, controls: SingletonModalControls) => VNode;
}

/**
 * 创建一个受全局单实例互斥管理的弹窗打开函数。
 */
export function createSingletonModal<
    TOptions extends { readonly onClose?: () => void },
>(config: SingletonModalConfig<TOptions>): (options: TOptions) => Disposable {
    let activeInstance: Disposable | null = null;

    return (options: TOptions): Disposable => {
        if (typeof document === 'undefined' || !document.body) {
            return { dispose: () => {} };
        }
        if (config.canOpen && !config.canOpen(options)) {
            return { dispose: () => {} };
        }

        if (activeInstance) {
            activeInstance.dispose();
            activeInstance = null;
        }

        let isDisposed = false;
        let portalDispose = () => {};

        const close = (triggerOnClose = true): void => {
            if (isDisposed) {
                return;
            }
            isDisposed = true;
            try {
                config.onDispose?.(options);
            } finally {
                portalDispose();
                if (activeInstance === instance) {
                    activeInstance = null;
                }
                if (triggerOnClose) {
                    options?.onClose?.();
                }
            }
        };

        const instance: Disposable = {
            dispose: () => close(true),
        };
        activeInstance = instance;

        const portal = mountModalPortal((handle) => {
            portalDispose = handle.dispose;
            return config.render(options, { close });
        });
        portalDispose = portal.dispose;

        return instance;
    };
}
