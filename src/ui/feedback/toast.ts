/**
 * 全局浮动通知提示服务 (ToastService)。
 *
 * @remarks
 * 基于 CSS 类 `.da-toast` 渲染非模态浮动提示气泡，固定于视口底部中央，不阻断底层页面交互。
 * 支持定时淡出与单例替换管理，在无 DOM 环境中安全记录调试日志。
 */

import type { Disposable } from '../types';
import { renderIcon } from '../components/icons';
import { eventBus, type ToastAction, type UnsubscribeFn } from '../../util/event-bus';
import { logger } from '../../util/logger';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';
export type { ToastAction };

export interface ToastOptions {
    level?: ToastLevel;
    duration?: number;
    action?: ToastAction;
}

export class ToastService implements Disposable {
    private currentToastEl: HTMLElement | null = null;
    private dismissTimer: ReturnType<typeof setTimeout> | null = null;
    private unbindEventBusFn: UnsubscribeFn | null = null;

    /**
     * 订阅全局事件总线的 `'toast:show'` 通知事件（幂等）。
     */
    public bindEventBus(): void {
        if (this.unbindEventBusFn) {
            return;
        }
        this.unbindEventBusFn = eventBus.on('toast:show', (payload) => {
            const level: ToastLevel = payload.type === 'warn' ? 'warning' : payload.type;
            this.show(payload.message, {
                level,
                duration: payload.duration,
                action: payload.action,
            });
        });
    }

    /**
     * 呈现全局轻量通知气泡。
     *
     * @param message 提示文本
     * @param options 提示级别与存活时长 (毫秒)
     */
    public show(message: string, options: ToastOptions = {}): void {
        const level = options.level ?? 'info';
        const duration = options.duration ?? (options.action ? 6000 : 2500);

        // 无 DOM 环境时仅记录调试日志，不执行 DOM 操作
        if (typeof document === 'undefined' || !document.body) {
            logger.debug(`[Toast][${level.toUpperCase()}] ${message}`);
            return;
        }


        // 清理上一个活跃的 Toast 节点与定时器
        this.clearCurrentToast();

        const toastEl = document.createElement('div');
        const levelClass = level === 'warning' ? 'warn' : level;
        const actionClass = options.action ? ' da-toast--with-action' : '';
        toastEl.className = `da-toast st-da-root da-toast--${levelClass}${actionClass}`;

        const iconEl = document.createElement('span');
        iconEl.className = 'da-toast__icon';
        switch (level) {
            case 'success':
                iconEl.innerHTML = renderIcon('check', 14);
                break;
            case 'warning':
                iconEl.innerHTML = renderIcon('warning', 14);
                break;
            case 'error':
                iconEl.innerHTML = renderIcon('close', 14);
                break;
            case 'info':
            default:
                iconEl.innerHTML = renderIcon('info', 14);
                break;
        }
        toastEl.appendChild(iconEl);

        const textEl = document.createElement('span');
        textEl.className = 'da-toast__text';
        textEl.textContent = message;
        toastEl.appendChild(textEl);

        if (options.action && options.action.label) {
            const actionCfg = options.action;
            const actionBtn = document.createElement('button');
            actionBtn.type = 'button';
            actionBtn.className = 'da-toast__action';
            actionBtn.textContent = actionCfg.label;
            let triggered = false;
            actionBtn.addEventListener('click', (evt) => {
                evt.stopPropagation();
                if (triggered) return;
                triggered = true;
                actionBtn.disabled = true;
                this.clearCurrentToast();
                void Promise.resolve(actionCfg.onClick()).catch((err) => {
                    logger.warn('[Toast] 执行操作按钮回调异常:', err);
                });
            });
            toastEl.appendChild(actionBtn);
        }

        document.body.appendChild(toastEl);
        this.currentToastEl = toastEl;

        if (duration > 0) {
            this.dismissTimer = setTimeout(() => {
                this.clearCurrentToast();
            }, duration);
        }
    }

    public info(message: string, duration?: number): void {
        this.show(message, { level: 'info', duration });
    }

    public success(message: string, duration?: number): void {
        this.show(message, { level: 'success', duration });
    }

    public warning(message: string, duration?: number): void {
        this.show(message, { level: 'warning', duration });
    }

    public error(message: string, duration?: number): void {
        this.show(message, { level: 'error', duration });
    }

    /**
     * 清理当前正在展示的 Toast 元素与定时器。
     */
    private clearCurrentToast(): void {
        if (this.dismissTimer !== null) {
            clearTimeout(this.dismissTimer);
            this.dismissTimer = null;
        }
        if (this.currentToastEl) {
            if (this.currentToastEl.parentNode) {
                this.currentToastEl.parentNode.removeChild(this.currentToastEl);
            }
            this.currentToastEl = null;
        }
    }

    /**
     * 释放所有资源并清除活动节点。
     */
    public dispose(): void {
        if (this.unbindEventBusFn) {
            this.unbindEventBusFn();
            this.unbindEventBusFn = null;
        }
        this.clearCurrentToast();
    }
}

export const toastService = new ToastService();

/** 便捷静态 Toast 提示门面 */
export const Toast = {
    info: (message: string, duration?: number): void => toastService.info(message, duration),
    success: (message: string, duration?: number): void => toastService.success(message, duration),
    warning: (message: string, duration?: number): void => toastService.warning(message, duration),
    error: (message: string, duration?: number): void => toastService.error(message, duration),
    show: (message: string, options?: ToastOptions): void => toastService.show(message, options),
};
