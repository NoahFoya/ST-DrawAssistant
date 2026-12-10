/**
 * 设置模态外壳组件 (SettingsModal)。
 *
 * @remarks
 * 作为设置面板总控协调器，负责声明式选项卡注册与懒创建、信号化壳层状态调度、浮层栈管理与未保存提示拦截：
 * 1. 健康检测与上下文引导策略委托至 `SettingsHealthMonitor` 与纯状态辅助函数；
 * 2. 外壳三段式 DOM（顶栏、侧边导航、声明式内容区与底栏）委托至 Preact `SettingsModalView`，通过 `@preact/signals` 细粒度响应式驱动；
 * 3. 在 `open()`、`switchTab()` 与 `close()` 时成对驱动控制器 `activate()` / `deactivate()`，保障图库预览等临时资源及时释放。
 */

import { h, render, type ComponentChild } from 'preact';
import { batch, signal } from '@preact/signals';
import type { Disposable, SettingsTabDescriptor, TabController } from '../types';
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
    type SettingsThemeSelectorState,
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
    type RenderedTabEntry,
} from './settings-modal-view';
import type { PresetEditTarget } from '../state/presets-manager-state';
import { uiCatalog } from '../../config/ui-catalog';
import type { ProviderType } from '@types';

function PlaceholderTabPanel(props: {
    readonly title: string;
    readonly description?: string;
}): ComponentChild {
    return h(
        'div',
        { className: 'da-tab-placeholder' },
        h('h3', { className: 'da-tab-placeholder__title' }, props.title),
        h(
            'p',
            { className: 'da-tab-placeholder__desc' },
            props.description ?? uiCatalog.settingsShell.placeholderDefaultDesc
        )
    );
}

interface RegisteredTabFactory {
    readonly id: string;
    readonly title: string;
    readonly className?: string;
    readonly instantiate: () => InstantiatedTab;
}

interface InstantiatedTab extends RenderedTabEntry {
    readonly controller?: TabController;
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

export class SettingsModal implements Disposable {
    private isOpenState = false;
    private isActiveTabActivated = false;

    // 壳层响应式状态信号
    private readonly activeTabIdSignal = signal('general');
    private readonly activeProviderTypeSignal = signal<ProviderType>(this.getActiveProviderType());
    private readonly isServiceExpandedSignal = signal(false);
    private readonly isCompactMobileSignal = signal(
        typeof window !== 'undefined' && isCompactMobileViewport()
    );
    private readonly hasUpdateSignal = signal(Boolean(updateService.getState().hasUpdate));
    private readonly themeStateSignal = signal<SettingsThemeSelectorState>(
        buildSettingsThemeSelectorState()
    );
    private readonly renderGenerationSignal = signal(0);
    private readonly activeTabEntrySignal = signal<RenderedTabEntry | null>(null);

    // 宿主容器与 DOM 引用
    private portalHost: HTMLDivElement | null = null;
    private backdropElement: HTMLElement | null = null;
    private modalElement: HTMLElement | null = null;

    // 声明式选项卡注册表与控制器缓存
    private readonly tabFactories = new Map<string, RegisteredTabFactory>();
    private readonly tabInstances = new Map<string, InstantiatedTab>();

    // 生命周期、监听与防重入标志
    private readonly healthMonitor: SettingsHealthMonitor;
    private onVisibilityChangeHandler: (() => void) | null = null;
    private updateAbortController: AbortController | null = null;
    private assetSyncAbortController: AbortController | null = null;
    private activeAssetSyncFingerprint: string | null = null;
    private unlistenSettings: (() => void) | null = null;
    private unlistenUpdate: (() => void) | null = null;
    private unlistenHealthUpdate: (() => void) | null = null;
    private unlistenOpenTab: (() => void) | null = null;
    private unlistenViewport: (() => void) | null = null;
    private removeOverlayEntry: (() => void) | null = null;
    private activeGuideModal: OnboardingGuideModal | null = null;
    private activeChangelogModal: Disposable | null = null;
    private isPromptingClose = false;
    private isPromptingSwitch = false;

    constructor(private readonly options: SettingsModalOptions = {}) {
        if (options.defaultTab) {
            this.activeTabIdSignal.value = options.defaultTab;
        }

        this.healthMonitor = new SettingsHealthMonitor({
            isModalOpen: () => this.isOpenState,
            getActiveProviderType: () => this.getActiveProviderType(),
            isPageHidden: () =>
                typeof document !== 'undefined' && document.visibilityState === 'hidden',
            onHealthReady: (providerType) => {
                const fingerprint = AssetSyncCoordinator.buildEndpointFingerprint(providerType);
                if (
                    this.assetSyncAbortController !== null &&
                    this.activeAssetSyncFingerprint === fingerprint
                ) {
                    return;
                }
                this.assetSyncAbortController?.abort();
                const syncController = new AbortController();
                this.assetSyncAbortController = syncController;
                this.activeAssetSyncFingerprint = fingerprint;
                void AssetSyncCoordinator.syncAfterConnectionReady(providerType, {
                    signal: syncController.signal,
                }).finally(() => {
                    if (this.assetSyncAbortController === syncController) {
                        this.assetSyncAbortController = null;
                        this.activeAssetSyncFingerprint = null;
                    }
                });
            },
        });

        this.unlistenUpdate = eventBus.on('update:status-changed', (state) => {
            this.hasUpdateSignal.value = Boolean(state.hasUpdate);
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
            const activeProviderChanged =
                data.key === 'activeProvider' || data.keys?.includes('activeProvider');
            const transportChanged =
                data.key === 'transport' || data.keys?.includes('transport');

            if (activeProviderChanged) {
                const newActive = this.getActiveProviderType();
                this.activeProviderTypeSignal.value = newActive;
                this.assetSyncAbortController?.abort();
                this.assetSyncAbortController = null;
                this.activeAssetSyncFingerprint = null;
                if (this.isOpenState) {
                    this.healthMonitor.resetFailures();
                    void this.checkActiveProviderHealth();
                }
            } else if (transportChanged) {
                this.assetSyncAbortController?.abort();
                this.assetSyncAbortController = null;
                this.activeAssetSyncFingerprint = null;
                AssetSyncCoordinator.invalidateSyncFingerprint();
                if (this.isOpenState) {
                    this.healthMonitor.resetFailures();
                    void this.checkActiveProviderHealth();
                }
            }
            if (
                data.key === 'activeThemePresetId' ||
                data.key?.startsWith('presets.themes') ||
                data.keys?.includes('activeThemePresetId') ||
                data.keys?.includes('presets')
            ) {
                this.themeStateSignal.value = buildSettingsThemeSelectorState();
            }
            if (data.isReset) {
                this.assetSyncAbortController?.abort();
                this.assetSyncAbortController = null;
                this.activeAssetSyncFingerprint = null;
                AssetSyncCoordinator.resetSessionSyncCache();
                this.activeProviderTypeSignal.value = this.getActiveProviderType();
                this.themeStateSignal.value = buildSettingsThemeSelectorState();
                const currentActiveId = this.activeTabIdSignal.peek();
                for (const [tabId, instance] of this.tabInstances.entries()) {
                    instance.controller?.discardUnsavedChanges?.();
                    if (tabId !== currentActiveId) {
                        instance.controller?.dispose?.();
                        this.tabInstances.delete(tabId);
                    } else if (this.isOpenState && this.isActiveTabActivated) {
                        this.safeActivate(instance.controller);
                    }
                }
                this.renderGenerationSignal.value = this.renderGenerationSignal.peek() + 1;
                if (this.isOpenState) {
                    this.healthMonitor.resetFailures();
                    void this.checkActiveProviderHealth();
                }
            }
        });
    }

    /** 注册声明式设置选项卡描述符 */
    public registerTab<TState extends TabController>(
        descriptor: SettingsTabDescriptor<TState>
    ): void {
        const existingInstance = this.tabInstances.get(descriptor.id);
        if (existingInstance) {
            if (this.activeTabIdSignal.peek() === descriptor.id && this.isActiveTabActivated) {
                this.safeDeactivate(existingInstance.controller);
                this.isActiveTabActivated = false;
            }
            existingInstance.controller?.dispose?.();
            this.tabInstances.delete(descriptor.id);
        }

        if ('createState' in descriptor) {
            this.tabFactories.set(descriptor.id, {
                id: descriptor.id,
                title: descriptor.title,
                className: descriptor.className,
                instantiate: () => {
                    const controller = descriptor.createState();
                    return {
                        id: descriptor.id,
                        title: descriptor.title,
                        className: descriptor.className,
                        controller,
                        render: () => descriptor.render(controller),
                    };
                },
            });
            return;
        }

        this.tabFactories.set(descriptor.id, {
            id: descriptor.id,
            title: descriptor.title,
            className: descriptor.className,
            instantiate: () => ({
                id: descriptor.id,
                title: descriptor.title,
                className: descriptor.className,
                controller: undefined,
                render: () => descriptor.render(),
            }),
        });
    }

    public open(tabId?: string): void {
        if (this.isOpenState) {
            if (tabId && tabId !== this.activeTabIdSignal.peek()) {
                void this.switchTab(tabId);
            }
            return;
        }

        this.isOpenState = true;
        tooltipService.mount();

        const shouldShowChangelog = updateService.hasPendingChangelogNotice();
        const targetTab =
            tabId || this.activeTabIdSignal.peek() || this.options.defaultTab || 'general';
        const resolvedTabId =
            targetTab === 'provider-main' ? this.getActiveProviderType() : targetTab;

        batch(() => {
            this.hasUpdateSignal.value = Boolean(updateService.getState().hasUpdate);
            this.activeProviderTypeSignal.value = this.getActiveProviderType();
            this.themeStateSignal.value = buildSettingsThemeSelectorState();
            this.isCompactMobileSignal.value =
                typeof window !== 'undefined' && isCompactMobileViewport();
            this.prepareTabTransitionState(resolvedTabId);
        });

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
                this.isCompactMobileSignal.value =
                    typeof window !== 'undefined' && isCompactMobileViewport();
            }
        });

        const currentInstance = this.tabInstances.get(resolvedTabId);
        this.safeActivate(currentInstance?.controller);
        this.isActiveTabActivated = true;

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
        } else {
            this.checkAndTriggerContextualGuide(resolvedTabId);
        }
    }

    public async requestClose(): Promise<void> {
        if (!this.isOpenState || this.isPromptingClose || this.isPromptingSwitch) {
            return;
        }

        const dirtyTabs: Array<{ tabId: string; title: string; controller: TabController }> = [];
        for (const [tabId, instance] of this.tabInstances.entries()) {
            const ctrl = instance.controller;
            if (ctrl && typeof ctrl.hasUnsavedChanges === 'function' && ctrl.hasUnsavedChanges()) {
                dirtyTabs.push({
                    tabId,
                    title: instance.title || this.getTabTitle(tabId),
                    controller: ctrl,
                });
            }
        }

        if (dirtyTabs.length === 0) {
            this.close();
            return;
        }

        this.isPromptingClose = true;
        try {
            const tabNames = dirtyTabs.map((item) => `「${item.title}」`).join('、');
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
                for (const item of dirtyTabs) {
                    if (typeof item.controller.saveUnsavedChanges === 'function') {
                        const ok = await item.controller.saveUnsavedChanges();
                        if (!this.isOpenState) {
                            return;
                        }
                        if (ok === false) {
                            if (this.activeTabIdSignal.peek() !== item.tabId) {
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
                for (const item of dirtyTabs) {
                    item.controller.discardUnsavedChanges?.();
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

        if (this.isActiveTabActivated) {
            const currentId = this.activeTabIdSignal.peek();
            this.safeDeactivate(this.tabInstances.get(currentId)?.controller);
            this.isActiveTabActivated = false;
        }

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
            this.activeAssetSyncFingerprint = null;
        }

        this.unbindKeyboardEvents();
        this.unmountShellPortal();

        this.options.onClose?.();
    }

    public isOpen(): boolean {
        return this.isOpenState;
    }

    public getActiveTabId(): string {
        return this.activeTabIdSignal.peek();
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

        const currentTabId = this.activeTabIdSignal.peek();
        if (
            this.isActiveTabActivated &&
            this.activeTabEntrySignal.peek() &&
            resolvedTabId === currentTabId
        ) {
            return true;
        }

        const currentInstance = this.tabInstances.get(currentTabId);
        const currentController = currentInstance?.controller;

        if (!options?.skipUnsavedCheck) {
            if (this.isPromptingSwitch || this.isPromptingClose) {
                return false;
            }

            if (
                currentController &&
                typeof currentController.hasUnsavedChanges === 'function' &&
                currentController.hasUnsavedChanges()
            ) {
                const wasOpenBeforeAwait = this.isOpenState;
                const currentTitle = currentInstance?.title || this.getTabTitle(currentTabId);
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
                        this.activeTabIdSignal.peek() !== currentTabId
                    ) {
                        return false;
                    }

                    if (choice === 'cancel') {
                        return false;
                    }

                    if (choice === 'primary') {
                        if (typeof currentController.saveUnsavedChanges === 'function') {
                            const ok = await currentController.saveUnsavedChanges();
                            if ((wasOpenBeforeAwait && !this.isOpenState) || ok === false) {
                                return false;
                            }
                        }
                    } else if (choice === 'secondary') {
                        currentController.discardUnsavedChanges?.();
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
            const controller = this.tabInstances.get(target.tabId)?.controller;
            controller?.navigateToSubTab?.(target.subTab);
        }
        return true;
    }

    private prepareTabTransitionState(resolvedTabId: string): RenderedTabEntry {
        const isProviderTab = SETTINGS_PROVIDER_DEFINITIONS.some((p) => p.id === resolvedTabId);
        if (isProviderTab && resolvedTabId !== this.getActiveProviderType()) {
            this.isServiceExpandedSignal.value = true;
        } else if (
            !isProviderTab &&
            isCompactMobileViewport() &&
            this.isServiceExpandedSignal.peek()
        ) {
            this.isServiceExpandedSignal.value = false;
        }

        const cachedInstance = this.tabInstances.get(resolvedTabId);
        let targetEntry: RenderedTabEntry;
        if (cachedInstance) {
            targetEntry = cachedInstance;
        } else {
            const factory = this.tabFactories.get(resolvedTabId);
            if (factory) {
                const instance = factory.instantiate();
                this.tabInstances.set(resolvedTabId, instance);
                targetEntry = instance;
            } else {
                const placeholderTitle = this.getTabTitle(resolvedTabId);
                targetEntry = {
                    id: resolvedTabId,
                    title: placeholderTitle,
                    render: () => h(PlaceholderTabPanel, { title: placeholderTitle }),
                };
            }
        }

        this.activeTabIdSignal.value = resolvedTabId;
        this.activeTabEntrySignal.value = targetEntry;
        this.renderGenerationSignal.value = this.renderGenerationSignal.peek() + 1;
        return targetEntry;
    }

    private performTabTransition(
        resolvedTabId: string,
        options?: { readonly suppressGuide?: boolean }
    ): void {
        if (this.isActiveTabActivated) {
            const prevTabId = this.activeTabIdSignal.peek();
            this.safeDeactivate(this.tabInstances.get(prevTabId)?.controller);
            this.isActiveTabActivated = false;
        }

        batch(() => {
            this.prepareTabTransitionState(resolvedTabId);
        });

        const nextController = this.tabInstances.get(resolvedTabId)?.controller;
        this.safeActivate(nextController);
        this.isActiveTabActivated = true;

        if (!options?.suppressGuide) {
            this.checkAndTriggerContextualGuide(resolvedTabId);
        }
    }

    public toggleProviderExpanded(force?: boolean): void {
        this.isServiceExpandedSignal.value =
            typeof force === 'boolean' ? force : !this.isServiceExpandedSignal.peek();
    }

    public isProviderExpanded(): boolean {
        return this.isServiceExpandedSignal.peek();
    }

    /** 获取已实例化的选项卡控制器 */
    public getTabState<T extends TabController = TabController>(tabId: string): T | undefined {
        return this.tabInstances.get(tabId)?.controller as T | undefined;
    }

    public getBackdropElement(): HTMLElement | null {
        return this.backdropElement;
    }

    public getModalElement(): HTMLElement | null {
        return this.modalElement;
    }

    public async checkActiveProviderHealth(options?: { isManual?: boolean }): Promise<void> {
        await this.healthMonitor.checkActiveProviderHealth(options);
    }

    public dispose(): void {
        this.close();
        this.healthMonitor.stop();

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

        for (const [tabId, instance] of this.tabInstances.entries()) {
            try {
                instance.controller?.dispose?.();
            } catch (err) {
                logger.error(`选项卡控制器 [${tabId}] 释放资源失败:`, err);
            }
        }
        this.tabInstances.clear();
        this.tabFactories.clear();
        this.activeTabEntrySignal.value = null;
        this.unmountShellPortal();
    }

    private mountShellPortal(): void {
        if (typeof document === 'undefined' || !this.isOpenState) {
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

        render(
            h(SettingsModalView, {
                activeTabId: this.activeTabIdSignal,
                activeProviderType: this.activeProviderTypeSignal,
                isServiceExpanded: this.isServiceExpandedSignal,
                isCompactMobile: this.isCompactMobileSignal,
                hasUpdate: this.hasUpdateSignal,
                themeState: this.themeStateSignal,
                healthStatus: this.healthMonitor.snapshot,
                activeTabEntry: this.activeTabEntrySignal,
                renderGeneration: this.renderGenerationSignal,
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

    private unmountShellPortal(): void {
        if (this.portalHost) {
            render(null, this.portalHost);
            this.portalHost.remove();
            this.portalHost = null;
        }
        this.backdropElement = null;
        this.modalElement = null;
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
        const themeController = this.tabInstances.get('theme')?.controller;
        if (themeController?.hasUnsavedChanges?.()) {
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
                themeController.discardUnsavedChanges?.();
            } finally {
                this.isPromptingSwitch = false;
            }
        }
        settingsStore.set('activeThemePresetId', newTheme);
        themeService.applyCurrentTheme();
        this.themeStateSignal.value = buildSettingsThemeSelectorState();
        if (this.activeTabIdSignal.peek() === 'theme' && this.isActiveTabActivated) {
            this.safeActivate(themeController);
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
                    void this.checkActiveProviderHealth({ isManual: true });
                },
            });
            return;
        }
        void this.checkActiveProviderHealth({ isManual: true });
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
            this.activeTabIdSignal.peek(),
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

    private safeActivate(controller?: TabController): void {
        if (!controller || typeof controller.activate !== 'function') return;
        try {
            controller.activate();
        } catch (err) {
            logger.error('激活选项卡控制器异常:', err);
        }
    }

    private safeDeactivate(controller?: TabController): void {
        if (!controller || typeof controller.deactivate !== 'function') return;
        try {
            controller.deactivate();
        } catch (err) {
            logger.error('停用选项卡控制器异常:', err);
        }
    }
}
