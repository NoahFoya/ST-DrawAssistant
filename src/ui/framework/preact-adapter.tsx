/**
 * Preact 视图容器与生命周期桥接器 (PreactAdapter)。
 *
 * @remarks
 * 为基于 Preact JSX 与 @preact/signals 构建的声明式视图提供统一的宿主挂载容器：
 * 1. 实现 SettingsView 与 UIComponent 接口，对接主设置面板与外部 DOM 挂载点；
 * 2. 结合 @preact/signals 的 effect 响应式追踪与 Preact render()，在状态变更时同步完成虚拟 DOM 比对与真实 DOM 更新；
 * 3. 在 dispose() 阶段调用 render(null, container) 自动卸载组件树并释放全部关联资源。
 */

import { render, options, type ComponentChildren } from 'preact';
import { effect, signal } from '@preact/signals';
import type { SettingsView, UIComponent } from '../types';

let effectFlushDepth = 0;

const prevRequestAnimationFrame = options.requestAnimationFrame;
options.requestAnimationFrame = (callback: () => void) => {
    const runWithDepth = () => {
        effectFlushDepth++;
        try {
            callback();
        } finally {
            effectFlushDepth--;
        }
    };

    if (prevRequestAnimationFrame) {
        prevRequestAnimationFrame(runWithDepth);
        return;
    }

    // 保留 Preact hooks 的 rAF + 35ms 后台页定时回退调度，并记录副作用执行深度
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let rafId: number | undefined;
    const trigger = () => {
        if (fallbackTimer !== undefined) {
            clearTimeout(fallbackTimer);
            fallbackTimer = undefined;
        }
        if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId);
            rafId = undefined;
        }
        setTimeout(runWithDepth, 0);
    };
    fallbackTimer = setTimeout(trigger, 35);
    if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(trigger);
    }
};

// 常规交互与 Signal 更新保持同步重渲染；在 Preact 执行副作用期间退让至微任务，避免重入 hooks 队列导致重复订阅
options.debounceRendering = (cb: () => void) => {
    if (effectFlushDepth > 0) {
        queueMicrotask(cb);
        return;
    }
    cb();
};

/**
 * 基于 Preact + Signals 的通用 UI 组件基类。
 */
export abstract class PreactUIComponent implements UIComponent {
    public readonly element: HTMLElement;
    private disposeEffect: (() => void) | null = null;
    private isDisposed = false;
    private readonly renderTrigger = signal(0);

    protected constructor(tagName = 'div', className = '') {
        this.element = document.createElement(tagName);
        if (className) {
            this.element.className = className;
        }
    }

    /**
     * 子类实现：返回当前状态的 Preact JSX 节点树。
     * 在该方法内读取的任何 Signal 均会被自动追踪，并在变更时同步重渲染。
     */
    protected abstract renderContent(): ComponentChildren;

    /**
     * 启动响应式挂载。应在子类构造函数末尾调用。
     */
    protected mountPreact(): void {
        if (this.isDisposed) {
            return;
        }
        if (this.disposeEffect) {
            this.disposeEffect();
            this.disposeEffect = null;
        }
        const Root = () => {
            void this.renderTrigger.value;
            return <>{this.renderContent()}</>;
        };
        this.disposeEffect = effect(() => {
            void this.renderTrigger.value;
            render(<Root />, this.element);
        });
    }

    /**
     * 手动请求同步重渲染（当非 Signal 局部状态变化时可调用）。
     */
    protected requestUpdate(): void {
        if (!this.isDisposed) {
            this.renderTrigger.value++;
        }
    }

    /**
     * 子类可选覆盖：在组件销毁时执行额外的清理逻辑。
     */
    protected onDispose(): void {
        // 默认无额外清理
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;
        if (this.disposeEffect) {
            this.disposeEffect();
            this.disposeEffect = null;
        }
        this.onDispose();
        render(null, this.element);
        this.element.remove();
    }
}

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

    const renderTrigger = signal(0);
    let isDisposed = false;

    const Root = () => {
        void renderTrigger.value;
        return <>{options.render()}</>;
    };

    let disposeEffect: (() => void) | null = effect(() => {
        void renderTrigger.value;
        render(<Root />, element);
    });

    const view: SettingsView & { state?: TState } = {
        id: options.id,
        title: options.title,
        element,
        activate: () => {
            if (isDisposed) return;
            options.onActivate?.();
            renderTrigger.value++;
        },
        deactivate: () => {
            options.onDeactivate?.();
        },
        dispose: () => {
            if (isDisposed) return;
            isDisposed = true;
            options.onDeactivate?.();
            if (disposeEffect) {
                disposeEffect();
                disposeEffect = null;
            }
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

    const renderTrigger = signal(0);
    let isDisposed = false;

    const Root = () => {
        void renderTrigger.value;
        return <>{renderFn()}</>;
    };

    let disposeEffect: (() => void) | null = effect(() => {
        void renderTrigger.value;
        render(<Root />, host);
    });

    return {
        host,
        update: () => {
            if (!isDisposed) {
                renderTrigger.value++;
            }
        },
        dispose: () => {
            if (isDisposed) return;
            isDisposed = true;
            if (disposeEffect) {
                disposeEffect();
                disposeEffect = null;
            }
            render(null, host);
            host.remove();
        },
    };
}
