/**
 * Preact 视图容器与生命周期桥接器 (PreactAdapter)。
 *
 * @remarks
 * 为基于 Preact JSX 与 @preact/signals 构建的声明式视图提供统一的宿主挂载容器：
 * 1. 实现 SettingsView 与 UIComponent 接口，对接主设置面板与外部 DOM 挂载点；
 * 2. 使用 Preact 标准微任务批处理与组件内部 `@preact/signals` 细粒度订阅完成虚拟 DOM 比对与真实 DOM 更新；
 * 3. 在 dispose() 阶段调用 render(null, container) 自动卸载组件树并释放全部关联资源。
 */

import { render, type ComponentChildren } from 'preact';
import type { SettingsView } from '../types';

export interface FunctionalSettingsViewOptions<TState = unknown> {
    id: string;
    title: string;
    className?: string;
    state?: TState;
    render: () => ComponentChildren;
    onActivate?: () => void;
    onDeactivate?: () => void;
    onDispose?: () => void;
    hasUnsavedChanges?: () => boolean;
    saveUnsavedChanges?: () => Promise<boolean>;
    discardUnsavedChanges?: () => void;
    onNavigateSubTab?: (subTab: string) => void;
}

export type StatefulSettingsView<TState> = SettingsView & { readonly state: TState };

/**
 * 声明式函数选项卡适配器：将纯函数式 Preact 视图挂载为遵循 `SettingsView` 接口约定的容器实例。
 */
export function createPreactSettingsView<TState = undefined>(
    options: FunctionalSettingsViewOptions<TState>
): TState extends undefined ? SettingsView : StatefulSettingsView<TState> {
    const trimmed = (options.className || '').trim();
    const cls = trimmed
        ? trimmed.includes('da-tab-pane')
            ? trimmed
            : `da-tab-pane ${trimmed}`
        : 'da-tab-pane';

    const element = document.createElement('div');
    element.className = cls;

    let isDisposed = false;
    const Root = () => <>{options.render()}</>;

    render(<Root />, element);

    const view: SettingsView & { state?: TState } = {
        id: options.id,
        title: options.title,
        element,
        activate: () => {
            if (isDisposed) return;
            options.onActivate?.();
            render(<Root />, element);
        },
        deactivate: () => {
            options.onDeactivate?.();
        },
        dispose: () => {
            if (isDisposed) return;
            isDisposed = true;
            options.onDeactivate?.();
            options.onDispose?.();
            render(null, element);
            element.remove();
        },
    };

    if (options.state !== undefined) {
        view.state = options.state;
    }
    if (options.hasUnsavedChanges) {
        view.hasUnsavedChanges = options.hasUnsavedChanges;
    }
    if (options.saveUnsavedChanges) {
        view.saveUnsavedChanges = options.saveUnsavedChanges;
    }
    if (options.discardUnsavedChanges) {
        view.discardUnsavedChanges = options.discardUnsavedChanges;
    }
    if (options.onNavigateSubTab) {
        view.navigateToSubTab = options.onNavigateSubTab;
    }

    return view as TState extends undefined ? SettingsView : StatefulSettingsView<TState>;
}

/** 命令式 DOM 容器内安全挂载单个 Preact 控件的挂载句柄 */
export interface PreactControlSlotHandle {
    readonly host: HTMLElement;
    update: () => void;
    dispose: () => void;
}

/**
 * 在既有原生 DOM 容器中挂载轻量 Preact 控件，并统一处理响应式同步与卸载清理。
 */
export function mountPreactControlSlot(
    renderFn: () => ComponentChildren
): PreactControlSlotHandle {
    const host = document.createElement('span');
    host.className = 'da-preact-slot';

    let isDisposed = false;
    const Root = () => <>{renderFn()}</>;

    render(<Root />, host);

    return {
        host,
        update: () => {
            if (!isDisposed) {
                render(<Root />, host);
            }
        },
        dispose: () => {
            if (isDisposed) return;
            isDisposed = true;
            render(null, host);
            host.remove();
        },
    };
}
