/**
 * 设置模态外壳组件 (SettingsModal)。
 *
 * @remarks
 * 作为设置面板总控协调器，负责生命周期、视图缓存、浮层栈管理与未保存提示拦截：
 * 1. 健康检测与上下文引导策略委托至 `SettingsHealthMonitor` 与纯状态辅助函数；
 * 2. 外壳三段式 DOM（顶栏、侧边导航、内容区与底栏）委托至 Preact `SettingsModalView` 声明式渲染；
 * 3. 对外保留完整的选项卡注册、切换、快捷主题同步与响应式定位公共接口。
 */

import { h, render } from 'preact';
import { effect } from '@preact/signals';
import type { Disposable, UIComponent, SettingsView } from '../types';
import { settingsStore } from '../../store/settings-store';
import { eventBus } from '../../util/event-bus';
import { themeService } from '../theme/theme-service';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { showConnectionDiagnosticsModal } from '../feedback/error-feedback';
import { tooltipService } from '../feedback/tooltip-service';
import { overlayStack } from '../framework/overlay-stack';
import { logger } from '../../util/logger';
import { updateService } from '../../pipeline/update-service';
import { AssetSyncCoordinator } from '../../pipeline/asset-sync-coordinator';
import { isCompactMobileViewport, viewportService } from '../layout/viewport';
import {
    buildSettingsThemeSelectorState,
    resolveGuideContextForTab,
    SettingsHealthMonitor,
    tryConsumeContextualGuide,
} from '../state/settings-health-monitor';
import {
    openOnboardingGuideModal,
    type OnboardingGuideModal,
    type OnboardingGuideModalOptions,
} from './onboarding-guide-modal';
import { openChangelogModal } from './changelog-modal';
import {
    SETTINGS_NORMAL_TABS,
    SETTINGS_PROVIDER_DEFINITIONS,
    SettingsModalView,
} from './settings-modal-view';
import type { PresetEditTarget } from '../state/presets-manager-state';
import { uiCatalog } from '../../config/ui-catalog';
import type { ProviderType } from '@types';

class PlaceholderTabView implements SettingsView {
    public readonly element: HTMLElement;

    constructor(
        public readonly id: string,
        public readonly title: string,
        description = uiCatalog.settingsShell.placeholderDefaultDesc
    ) {
        this.element = document.createElement('div');
        this.element.className = 'da-tab-pane';

        const inner = document.createElement('div');
        inner.className = 'da-tab-placeholder';

        const heading = document.createElement('h3');
        heading.className = 'da-tab-placeholder__title';
        heading.textContent = title;

        const desc = document.createElement('p');
        desc.className = 'da-tab-placeholder__desc';
        desc.textContent = description;

        inner.appendChild(heading);
        inner.appendChild(desc);
        this.element.appendChild(inner);
    }

    public activate(): void {}
    public deactivate(): void {}
    public dispose(): void {
        this.element.remove();
    }
}

/** 主设置模态外壳配置项 */
export interface SettingsModalOptions {
    /** 宿主挂载容器，默认挂载至 document.body */
    parent?: HTMLElement;
    /** 初始默认激活的选项卡 ID，缺省为 'general' */
    defaultTab?: string;
    /** 模态外壳打开回调 */
    onOpen?: () => void;
    /** 模态外壳关闭回调 */
    onClose?: () => void;
}

export type TabView = SettingsView | UIComponent;

export class SettingsModal implements Disposable {
    private isOpenState = false;
    private activeTabId = 'general';
    private isServiceExpanded = false;
    private hasUpdate = Boolean(updateService.getState().hasUpdate);
    private renderGeneration = 0;

    // 宿主容器与 DOM 引用
    private portalHost: HTMLDivElement | null = null;
    private backdropElement: HTMLElement | null = null;
    private modalElement: HTMLElement | null = null;

    // 视图实例与选项卡映射
    private readonly viewsCache = new Map<string, TabView>();
    private readonly registeredViewFactories = new Map<string, () => TabView>();
    private activeView: TabView | null = null;

    // 生命周期、监听与防重入标志
    private readonly healthMonitor: SettingsHealthMonitor;
    private onVisibilityChangeHandler: (() => void) | null = null;
    private updateAbortController: AbortController | null = null;
    private assetSyncAbortController: AbortController | null = null;
    private unlistenSettings: (() => void) | null = null;
    private unlistenUpdate: (() => void) | null = null;
    private unlistenHealthUpdate: (() => void) | null = null;
    private unlistenOpenTab: (() => void) | null = null;
    private unlistenViewport: (() => void) | null = null;
    private unwatchHealthSnapshot: (() => void) | null = null;
    private removeOverlayEntry: (() => void) | null = null;
    private activeGuideModal: OnboardingGuideModal | null = null;
    private activeChangelogModal: Disposable | null = null;
    private isPromptingClose = false;
    private isPromptingSwitch = false;

    constructor(private readonly options: SettingsModalOptions = {}) {
        if (options.defaultTab) {
            this.activeTabId = options.defaultTab;
        }

        this.healthMonitor = new SettingsHealthMonitor({
            isModalOpen: () => this.isOpenState,
            getActiveProviderType: () => this.getActiveProviderType(),
            isPageHidden: () =>
                typeof document !== 'undefined' && document.visibilityState === 'hidden',
        });

        this.unwatchHealthSnapshot = effect(() => {
            void this.healthMonitor.snapshot.value;
            if (this.isOpenState && this.portalHost) {
                this.renderShell();
            }
        });

        this.unlistenUpdate = eventBus.on('update:status-changed', (state) => {
            this.hasUpdate = Boolean(state.hasUpdate);
            this.renderShell();
        });

        this.unlistenHealthUpdate = eventBus.on('provider:health-updated', (payload) => {
            this.healthMonitor.handleExternalHealthUpdate(payload.providerType, payload.result);
        });

        this.unlistenOpenTab = eventBus.on('ui:open-settings-tab', (payload) => {
            if (!payload?.tabId) return;
            if (!this.isOpenState) {
                this.open(payload.tabId);
            }
            void this.navigateToPresetTarget({
                tabId: payload.tabId,
                ...(payload.subTab ? { subTab: payload.subTab } : {}),
            });
        });

        this.unlistenSettings = eventBus.on('settings:updated', (data) => {
            if (data.key === 'activeProvider' || data.keys?.includes('activeProvider')) {
                const newActive = this.getActiveProviderType();
                this.assetSyncAbortController?.abort();
                this.assetSyncAbortController = new AbortController();
                void AssetSyncCoordinator.syncProviderAssets(newActive, {
                    isManual: false,
                    silentIfNoChange: true,
                    signal: this.assetSyncAbortController.signal,
                });
                if (this.isOpenState) {
                    this.healthMonitor.resetFailures();
                    void this.checkActiveProviderHealth();
                } else {
                    this.renderShell();
                }
            }
            if (
                data.key === 'activeThemePresetId' ||
                data.key?.startsWith('presets.themes') ||
                data.keys?.includes('activeThemePresetId') ||
                data.keys?.includes('presets')
            ) {
                this.renderShell();
            }
            if (data.isReset) {
                for (const [tabId, view] of this.viewsCache.entries()) {
                    if (typeof (view as SettingsView).discardUnsavedChanges === 'function') {
                        (view as SettingsView).discardUnsavedChanges?.();
                    }
                    if (tabId !== this.activeTabId) {
                        view.dispose?.();
                        this.viewsCache.delete(tabId);
                    } else if (
                        this.isOpenState &&
                        'activate' in view &&
                        typeof view.activate === 'function'
                    ) {
                        view.activate();
                    }
                }
                this.renderShell();
            }
        });
    }

    public registerViewFactory(tabId: string, factory: () => TabView): void {
        this.registeredViewFactories.set(tabId, factory);
    }

    public open(tabId?: string): void {
        if (this.isOpenState) {
            if (tabId && tabId !== this.activeTabId) {
                void this.switchTab(tabId);
            }
            return;
        }

        this.isOpenState = true;
        this.hasUpdate = Boolean(updateService.getState().hasUpdate);
        tooltipService.mount();
        this.mountShellPortal();

        this.bindKeyboardEvents();

        if (typeof document !== 'undefined') {
            this.onVisibilityChangeHandler = () => {
                this.healthMonitor.handlePageVisibilityChange(
                    document.visibilityState === 'visible'
                );
            };
            document.addEventListener('visibilitychange', this.onVisibilityChangeHandler);
        }

        this.unlistenViewport?.();
        this.unlistenViewport = viewportService.subscribe(() => {
            if (this.isOpenState) {
                this.renderShell();
            }
        });

        const shouldShowChangelog = updateService.hasPendingChangelogNotice();
        const targetTab = tabId || this.activeTabId || this.options.defaultTab || 'general';
        void this.switchTab(targetTab, {
            suppressGuide: shouldShowChangelog,
            skipUnsavedCheck: true,
        });

        this.healthMonitor.resetFailures();
        void this.checkActiveProviderHealth();

        this.updateAbortController?.abort();
        this.updateAbortController = new AbortController();
        void updateService.checkUpdate({
            force: false,
            signal: this.updateAbortController.signal,
        });

        this.options.onOpen?.();

        if (shouldShowChangelog) {
            this.openChangelogPopup();
        }
    }

    public async requestClose(): Promise<void> {
        if (!this.isOpenState || this.isPromptingClose || this.isPromptingSwitch) {
            return;
        }

        const dirtyViews: Array<{ tabId: string; title: string; view: SettingsView }> = [];
        for (const [tabId, view] of this.viewsCache.entries()) {
            const sv = view as SettingsView;
            if (typeof sv.hasUnsavedChanges === 'function' && sv.hasUnsavedChanges()) {
                dirtyViews.push({
                    tabId,
                    title: sv.title || this.getTabTitle(tabId),
                    view: sv,
                });
            }
        }

        if (dirtyViews.length === 0) {
            this.close();
            return;
        }

        this.isPromptingClose = true;
        try {
            const tabNames = dirtyViews.map((item) => `「${item.title}」`).join('、');
            const choice = await ConfirmDialog.choose({
                title: '存在未保存修改',
                message: `${tabNames}存在未保存的预设修改，是否在关闭前保存？`,
                primaryText: '保存并关闭',
                secondaryText: '放弃修改',
                cancelText: '继续编辑',
                isSecondaryDanger: true,
            });

            if (!this.isOpenState || choice === 'cancel') {
                return;
            }

            if (choice === 'primary') {
                for (const item of dirtyViews) {
                    if (typeof item.view.saveUnsavedChanges === 'function') {
                        const ok = await item.view.saveUnsavedChanges();
                        if (!this.isOpenState) {
                            return;
                        }
                        if (ok === false) {
                            if (this.activeTabId !== item.tabId) {
                                void this.switchTab(item.tabId, { skipUnsavedCheck: true });
                            }
                            return;
                        }
                    }
                }
                this.close();
                return;
            }

            if (choice === 'secondary') {
                for (const item of dirtyViews) {
                    item.view.discardUnsavedChanges?.();
                }
                this.close();
            }
        } finally {
            this.isPromptingClose = false;
        }
    }

    public close(): void {
        if (!this.isOpenState) {
            return;
        }

        this.closeOnboardingGuide();
        this.closeChangelogPopup();
        ConfirmDialog.dispose();
        tooltipService.hide();
        this.isOpenState = false;
        this.isPromptingClose = false;
        this.isPromptingSwitch = false;

        this.safeDeactivate(this.activeView);
        this.healthMonitor.stop();

        if (this.onVisibilityChangeHandler && typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', this.onVisibilityChangeHandler);
            this.onVisibilityChangeHandler = null;
        }
        if (this.unlistenViewport) {
            this.unlistenViewport();
            this.unlistenViewport = null;
        }
        if (this.updateAbortController !== null) {
            this.updateAbortController.abort();
            this.updateAbortController = null;
        }
        if (this.assetSyncAbortController !== null) {
            this.assetSyncAbortController.abort();
            this.assetSyncAbortController = null;
        }

        this.unbindKeyboardEvents();
        this.unmountShellPortal();

        this.options.onClose?.();
    }

    public isOpen(): boolean {
        return this.isOpenState;
    }

    public getActiveTabId(): string {
        return this.activeTabId;
    }

    public getActiveProviderType(): ProviderType {
        return (settingsStore.get('activeProvider') as ProviderType) || 'comfyui';
    }

    public async switchTab(
        tabId: string,
        options?: {
            readonly suppressGuide?: boolean;
            readonly skipUnsavedCheck?: boolean;
        }
    ): Promise<boolean> {
        tooltipService.hide();
        const resolvedTabId =
            tabId === 'provider-main' ? this.getActiveProviderType() : tabId;

        if (this.activeView && resolvedTabId === this.activeTabId) {
            this.renderShell();
            return true;
        }

        if (!options?.skipUnsavedCheck) {
            if (this.isPromptingSwitch || this.isPromptingClose) {
                return false;
            }

            const currentView = this.activeView as SettingsView | null;
            const currentTabId = this.activeTabId;
            if (
                currentView &&
                typeof currentView.hasUnsavedChanges === 'function' &&
                currentView.hasUnsavedChanges()
            ) {
                const wasOpenBeforeAwait = this.isOpenState;
                const currentTitle = currentView.title || this.getTabTitle(currentTabId);
                this.isPromptingSwitch = true;
                try {
                    const choice = await ConfirmDialog.choose({
                        title: '存在未保存修改',
                        message: `「${currentTitle}」存在未保存的修改，是否在切换前保存？`,
                        primaryText: '保存并切换',
                        secondaryText: '放弃修改',
                        cancelText: '继续编辑',
                        isSecondaryDanger: true,
                    });

                    if (
                        (wasOpenBeforeAwait && !this.isOpenState) ||
                        this.activeView !== currentView ||
                        this.activeTabId !== currentTabId
                    ) {
                        return false;
                    }

                    if (choice === 'cancel') {
                        return false;
                    }

                    if (choice === 'primary') {
                        if (typeof currentView.saveUnsavedChanges === 'function') {
                            const ok = await currentView.saveUnsavedChanges();
                            if ((wasOpenBeforeAwait && !this.isOpenState) || ok === false) {
                                return false;
                            }
                        }
                    } else if (choice === 'secondary') {
                        currentView.discardUnsavedChanges?.();
                    }
                } finally {
                    this.isPromptingSwitch = false;
                }
            }
        }

        this.performTabTransition(resolvedTabId, options);
        return true;
    }

    public async navigateToPresetTarget(target: PresetEditTarget): Promise<boolean> {
        const switched = await this.switchTab(target.tabId);
        if (!switched || !this.isOpenState) {
            return false;
        }
        if (target.subTab) {
            const cachedView = this.viewsCache.get(target.tabId);
            if (
                cachedView &&
                'navigateToSubTab' in cachedView &&
                typeof cachedView.navigateToSubTab === 'function'
            ) {
                cachedView.navigateToSubTab(target.subTab);
            }
        }
        return true;
    }

    private performTabTransition(
        resolvedTabId: string,
        options?: { readonly suppressGuide?: boolean }
    ): void {
        const isProviderTab = SETTINGS_PROVIDER_DEFINITIONS.some((p) => p.id === resolvedTabId);
        if (isProviderTab && resolvedTabId !== this.getActiveProviderType()) {
            this.isServiceExpanded = true;
        } else if (!isProviderTab && isCompactMobileViewport() && this.isServiceExpanded) {
            this.isServiceExpanded = false;
        }

        this.safeDeactivate(this.activeView);
        this.activeTabId = resolvedTabId;

        let targetView = this.viewsCache.get(resolvedTabId);
        if (!targetView) {
            const factory = this.registeredViewFactories.get(resolvedTabId);
            if (factory) {
                targetView = factory();
            } else {
                targetView = new PlaceholderTabView(
                    resolvedTabId,
                    this.getTabTitle(resolvedTabId)
                );
            }
            this.viewsCache.set(resolvedTabId, targetView);
        }

        this.activeView = targetView;
        this.renderGeneration += 1;
        this.renderShell();
        this.safeActivate(targetView);

        if (!options?.suppressGuide) {
            this.checkAndTriggerContextualGuide(resolvedTabId);
        }
    }

    public toggleProviderExpanded(force?: boolean): void {
        this.isServiceExpanded =
            typeof force === 'boolean' ? force : !this.isServiceExpanded;
        this.renderShell();
    }

    public isProviderExpanded(): boolean {
        return this.isServiceExpanded;
    }

    public getView(tabId: string): UIComponent | undefined {
        return this.viewsCache.get(tabId);
    }

    public getBackdropElement(): HTMLElement | null {
        return this.backdropElement;
    }

    public getModalElement(): HTMLElement | null {
        return this.modalElement;
    }

    public async checkActiveProviderHealth(): Promise<void> {
        await this.healthMonitor.checkActiveProviderHealth();
    }

    public dispose(): void {
        this.close();
        this.healthMonitor.stop();

        if (this.unwatchHealthSnapshot) {
            this.unwatchHealthSnapshot();
            this.unwatchHealthSnapshot = null;
        }
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.unlistenUpdate) {
            this.unlistenUpdate();
            this.unlistenUpdate = null;
        }
        if (this.unlistenHealthUpdate) {
            this.unlistenHealthUpdate();
            this.unlistenHealthUpdate = null;
        }
        if (this.unlistenOpenTab) {
            this.unlistenOpenTab();
            this.unlistenOpenTab = null;
        }
        if (this.unlistenViewport) {
            this.unlistenViewport();
            this.unlistenViewport = null;
        }

        for (const [tabId, view] of this.viewsCache.entries()) {
            try {
                view.dispose?.();
            } catch (err) {
                logger.error(`选项卡视图 [${tabId}] 释放资源失败:`, err);
            }
        }
        this.viewsCache.clear();
        this.registeredViewFactories.clear();
        this.unmountShellPortal();
        this.activeView = null;
    }

    private mountShellPortal(): void {
        if (typeof document === 'undefined') {
            return;
        }
        if (!this.portalHost) {
            this.portalHost = document.createElement('div');
            this.portalHost.className = 'da-settings-portal-host';
            this.portalHost.style.display = 'contents';
        }
        const parent = this.options.parent ?? document.body;
        if (parent && this.portalHost.parentElement !== parent) {
            parent.appendChild(this.portalHost);
        }
        this.renderShell();
    }

    private unmountShellPortal(): void {
        if (this.portalHost) {
            render(null, this.portalHost);
            this.portalHost.remove();
            this.portalHost = null;
        }
        this.backdropElement = null;
        this.modalElement = null;
    }

    private renderShell(): void {
        if (!this.isOpenState || !this.portalHost) {
            return;
        }

        render(
            h(SettingsModalView, {
                activeTabId: this.activeTabId,
                activeProviderType: this.getActiveProviderType(),
                isServiceExpanded: this.isServiceExpanded,
                isCompactMobile: typeof window !== 'undefined' && isCompactMobileViewport(),
                hasUpdate: this.hasUpdate,
                themeState: buildSettingsThemeSelectorState(),
                healthStatus: this.healthMonitor.snapshot.value,
                activeView: this.activeView,
                renderGeneration: this.renderGeneration,
                onSwitchTab: (tabId) => {
                    void this.switchTab(tabId);
                },
                onToggleServiceExpanded: () => {
                    this.toggleProviderExpanded();
                },
                onThemeChange: (nextThemeId, selectEl) => {
                    void this.handleThemeSelectChange(nextThemeId, selectEl);
                },
                onOpenGuide: () => {
                    this.openOnboardingGuide();
                },
                onRequestClose: () => {
                    void this.requestClose();
                },
                onStatusClick: () => {
                    this.handleStatusBarClick();
                },
                onMountRefs: ({ backdrop, modal }) => {
                    this.backdropElement = backdrop;
                    this.modalElement = modal;
                },
            }),
            this.portalHost
        );
    }

    private async handleThemeSelectChange(
        newTheme: string,
        selectEl: HTMLSelectElement
    ): Promise<void> {
        const prevTheme = themeService.getActiveThemeId();
        if (this.isPromptingClose || this.isPromptingSwitch) {
            selectEl.value = prevTheme;
            return;
        }
        const themeView = this.viewsCache.get('theme') as SettingsView | undefined;
        if (themeView?.hasUnsavedChanges?.()) {
            this.isPromptingSwitch = true;
            try {
                const confirmed = await ConfirmDialog.confirm({
                    title: '存在未保存的主题修改',
                    message: '「主题设置」中有未保存的修改。快捷切换主题将放弃这些修改，是否继续？',
                    confirmText: '放弃并切换',
                    cancelText: '取消',
                    isDanger: true,
                });
                if (!this.isOpenState) {
                    return;
                }
                if (!confirmed) {
                    selectEl.value = prevTheme;
                    return;
                }
                themeView.discardUnsavedChanges?.();
            } finally {
                this.isPromptingSwitch = false;
            }
        }
        settingsStore.set('activeThemePresetId', newTheme);
        themeService.applyCurrentTheme();
        if (this.activeView === themeView) {
            themeView?.activate?.();
        }
    }

    private handleStatusBarClick(): void {
        const details = this.healthMonitor.snapshot.value.errorDetails;
        if (details) {
            void showConnectionDiagnosticsModal({
                providerType: details.providerType,
                url: details.url,
                message: details.message,
                onRetry: () => {
                    void this.checkActiveProviderHealth();
                },
            });
            return;
        }
        void this.checkActiveProviderHealth();
    }

    private bindKeyboardEvents(): void {
        this.unbindKeyboardEvents();
        this.removeOverlayEntry = overlayStack.push(
            'settings-modal',
            () => {
                if (this.isOpenState) {
                    void this.requestClose();
                }
            },
            () => this.close()
        );
    }

    private unbindKeyboardEvents(): void {
        if (this.removeOverlayEntry) {
            this.removeOverlayEntry();
            this.removeOverlayEntry = null;
        }
    }

    private checkAndTriggerContextualGuide(resolvedTabId: string): void {
        if (
            !this.isOpenState ||
            this.activeGuideModal ||
            this.activeChangelogModal
        ) {
            return;
        }
        const context = tryConsumeContextualGuide(
            resolvedTabId,
            this.getActiveProviderType()
        );
        if (context) {
            this.openOnboardingGuide(context);
        }
    }

    public openOnboardingGuide(
        overrideOptions?: Pick<OnboardingGuideModalOptions, 'section' | 'provider'>
    ): void {
        if (this.activeGuideModal) {
            return;
        }
        const resolved = resolveGuideContextForTab(
            this.activeTabId,
            this.getActiveProviderType()
        );
        this.activeGuideModal = openOnboardingGuideModal({
            section: overrideOptions?.section ?? resolved.section,
            provider: overrideOptions?.provider ?? resolved.provider,
            onClose: () => {
                this.activeGuideModal = null;
            },
            onNavigateTarget: (targetTabId) => {
                void this.switchTab(targetTabId);
            },
        });
    }

    private closeOnboardingGuide(): void {
        if (this.activeGuideModal) {
            const modal = this.activeGuideModal;
            this.activeGuideModal = null;
            modal.dispose();
        }
    }

    private openChangelogPopup(): void {
        if (this.activeChangelogModal) {
            return;
        }
        this.activeChangelogModal = openChangelogModal({
            onClose: () => {
                this.activeChangelogModal = null;
            },
            onNavigateToPresetManager: () => {
                void this.navigateToPresetTarget({ tabId: 'presets', subTab: 'static' });
            },
        });
    }

    private closeChangelogPopup(): void {
        if (this.activeChangelogModal) {
            const modal = this.activeChangelogModal;
            this.activeChangelogModal = null;
            modal.dispose();
        }
    }

    private getTabTitle(tabId: string): string {
        const provider = SETTINGS_PROVIDER_DEFINITIONS.find((p) => p.id === tabId);
        if (provider) return provider.name;

        const normal = SETTINGS_NORMAL_TABS.find((t) => t.id === tabId);
        if (normal) return normal.title;

        return '功能配置';
    }

    private safeActivate(view: TabView | null): void {
        if (!view || !('activate' in view) || typeof view.activate !== 'function') return;
        try {
            view.activate();
        } catch (err) {
            logger.error('激活选项卡视图异常:', err);
        }
    }

    private safeDeactivate(view: TabView | null): void {
        if (!view || !('deactivate' in view) || typeof view.deactivate !== 'function') return;
        try {
            view.deactivate();
        } catch (err) {
            logger.error('停用选项卡视图异常:', err);
        }
    }
}
