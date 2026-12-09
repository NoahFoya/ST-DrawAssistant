/**
 * 主设置模态外壳视图组件 (SettingsModalView)。
 *
 * @remarks
 * 基于 Preact 与 `@preact/signals` 声明式渲染 SettingsModal 的整体三段式壳层：
 * 1. 顶栏（HeaderBar）：品牌标题分色、可更新状态版本胶囊、快捷换肤下拉、使用引导按钮与关闭按钮；
 * 2. 侧边导航与内容区（ModalBody）：响应式左侧选项卡导航、紧凑移动端双排服务子胶囊宿主与动态视图宿主容器；
 * 3. 底栏（FooterBar）：实时响应 `SettingsHealthMonitor` 的当前激活服务状态与点击重测/诊断触发器。
 */

import type { ComponentChild, VNode } from 'preact';
import type { ReadonlySignal } from '@preact/signals';
import { useEffect, useLayoutEffect, useRef } from 'preact/hooks';
import { EXTENSION_TITLE, EXTENSION_VERSION } from '../../config/constants';
import {
    SETTINGS_NORMAL_TAB_DEFS,
    SETTINGS_PROVIDER_TAB_DEFS,
    getTabDisplayTitle,
    type NormalSettingsNavItem,
} from '../../config/tab-descriptors';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import type { ProviderType } from '@types';
import { Icon } from '../components/icon';
import { bindBackdropDismiss } from '../framework/overlay-stack';
import { isCompactMobileViewport, scrollChildIntoHorizontalCenter } from '../layout/viewport';
import type { SettingsHealthStatusSnapshot, SettingsThemeSelectorState } from '../state/settings-health-monitor';

export type SettingsNormalTabDef = NormalSettingsNavItem;

export const SETTINGS_PROVIDER_DEFINITIONS = SETTINGS_PROVIDER_TAB_DEFS;

export const SETTINGS_NORMAL_TABS: readonly SettingsNormalTabDef[] = SETTINGS_NORMAL_TAB_DEFS;

export interface RenderedTabEntry {
    readonly id: string;
    readonly title: string;
    readonly className?: string;
    readonly render: () => ComponentChild;
}

export interface SettingsModalViewProps {
    readonly activeTabId: ReadonlySignal<string>;
    readonly activeProviderType: ReadonlySignal<ProviderType>;
    readonly isServiceExpanded: ReadonlySignal<boolean>;
    readonly isCompactMobile: ReadonlySignal<boolean>;
    readonly hasUpdate: ReadonlySignal<boolean>;
    readonly themeState: ReadonlySignal<SettingsThemeSelectorState>;
    readonly healthStatus: ReadonlySignal<SettingsHealthStatusSnapshot>;
    readonly activeTabEntry: ReadonlySignal<RenderedTabEntry | null>;
    readonly renderGeneration: ReadonlySignal<number>;
    readonly onSwitchTab: (tabId: string) => void;
    readonly onToggleServiceExpanded: () => void;
    readonly onThemeChange: (nextThemeId: string, selectEl: HTMLSelectElement) => void;
    readonly onOpenGuide: () => void;
    readonly onRequestClose: () => void;
    readonly onStatusClick: () => void;
    readonly onMountRefs: (refs: {
        backdrop: HTMLDivElement | null;
        modal: HTMLDivElement | null;
    }) => void;
}

function resolveTabPaneClassName(className?: string): string {
    const trimmed = (className || '').trim();
    if (!trimmed) {
        return 'da-tab-pane';
    }
    return trimmed.includes('da-tab-pane') ? trimmed : `da-tab-pane ${trimmed}`;
}

function ActiveTabContent(props: { readonly entry: RenderedTabEntry }): VNode {
    return <>{props.entry.render()}</>;
}

function getProviderLabel(providerType: ProviderType): string {
    return (
        SETTINGS_PROVIDER_DEFINITIONS.find((p) => p.id === providerType)?.name ??
        providerType
    );
}

export function SettingsModalView(props: SettingsModalViewProps): VNode {
    const activeTabId = props.activeTabId.value;
    const activeProviderType = props.activeProviderType.value;
    const isServiceExpanded = props.isServiceExpanded.value;
    const isCompactMobile = props.isCompactMobile.value;
    const hasUpdate = props.hasUpdate.value;
    const themeState = props.themeState.value;
    const healthStatus = props.healthStatus.value;
    const activeEntry = props.activeTabEntry.value;
    const renderGeneration = props.renderGeneration.value;

    const backdropRef = useRef<HTMLDivElement | null>(null);
    const modalRef = useRef<HTMLDivElement | null>(null);
    const sidebarRef = useRef<HTMLElement | null>(null);
    const mobileSubContainerRef = useRef<HTMLDivElement | null>(null);
    const desktopSubContainerRef = useRef<HTMLDivElement | null>(null);
    const contentAreaRef = useRef<HTMLDivElement | null>(null);

    const onRequestCloseRef = useRef(props.onRequestClose);
    onRequestCloseRef.current = props.onRequestClose;
    const onMountRefsRef = useRef(props.onMountRefs);
    onMountRefsRef.current = props.onMountRefs;

    useLayoutEffect(() => {
        onMountRefsRef.current({
            backdrop: backdropRef.current,
            modal: modalRef.current,
        });
        return () => {
            onMountRefsRef.current({ backdrop: null, modal: null });
        };
    }, []);

    useEffect(() => {
        const backdrop = backdropRef.current;
        if (!backdrop) return;
        return bindBackdropDismiss(backdrop, () => {
            onRequestCloseRef.current();
        });
    }, []);

    // 切换选项卡或重置时将内容滚动区复位到顶部
    useLayoutEffect(() => {
        const area = contentAreaRef.current;
        if (!area) return;
        area.scrollTop = 0;
    }, [activeEntry?.id, renderGeneration]);

    // 窄屏下切换页签时仅在侧边栏胶囊条自身内水平居中高亮项，避免触发页面视口位移
    useLayoutEffect(() => {
        if (typeof window === 'undefined' || !isCompactMobileViewport()) {
            return;
        }
        const sidebar = sidebarRef.current;
        if (sidebar) {
            const activeInSidebar =
                sidebar.querySelector<HTMLElement>('.da-sidebar-item--active') ||
                null;
            if (activeInSidebar) {
                scrollChildIntoHorizontalCenter(sidebar, activeInSidebar);
            }
        }
        const mobileSub = mobileSubContainerRef.current;
        if (mobileSub) {
            const activeInSub =
                mobileSub.querySelector<HTMLElement>('.da-sidebar-item--active') ||
                null;
            if (activeInSub) {
                scrollChildIntoHorizontalCenter(mobileSub, activeInSub);
            }
        }
    }, [activeTabId, activeProviderType, isServiceExpanded, isCompactMobile]);

    const shellCopy = uiCatalog.settingsShell;
    const brandPrefix = shellCopy.brandPrefix;
    const hasBrandPrefix = EXTENSION_TITLE.startsWith(brandPrefix);
    const versionText = formatUiText(
        hasUpdate ? shellCopy.versionUpdateBadgeText : shellCopy.versionBadgeText,
        { version: EXTENSION_VERSION }
    );
    const versionTitle = hasUpdate
        ? shellCopy.versionUpdateTitle
        : shellCopy.versionTitle;

    const subProviders = SETTINGS_PROVIDER_DEFINITIONS.filter(
        (prov) => prov.id !== activeProviderType
    );

    const renderSubItems = (containerRef?: typeof desktopSubContainerRef) => (
        <div
            ref={containerRef}
            className={`da-sidebar-sub-items${isServiceExpanded ? ' is-expanded' : ''}`}
        >
            {subProviders.map((prov) => {
                const isSubActive = activeTabId === prov.id;
                return (
                    <button
                        key={prov.id}
                        type="button"
                        data-tab-id={prov.id}
                        className={`da-sidebar-item da-sidebar-sub-item${
                            isSubActive ? ' da-sidebar-item--active' : ''
                        }`}
                        onClick={() => props.onSwitchTab(prov.id)}
                    >
                        <span className="da-sidebar-item__label">{prov.name}</span>
                    </button>
                );
            })}
        </div>
    );

    const isProviderMainActive =
        activeTabId === 'provider-main' ||
        activeTabId === activeProviderType;

    return (
        <div
            ref={backdropRef}
            className="da-modal-backdrop da-modal-backdrop--fullscreen st-da-root da-settings-modal-backdrop"
            onWheel={(e) => e.stopPropagation()}
        >
            <div
                ref={modalRef}
                className="st-da-root da-main-modal-inner"
                role="dialog"
                aria-modal="true"
                aria-labelledby="da-settings-modal-title"
                onClick={(e) => e.stopPropagation()}
            >
                <div className="da-header-bar">
                    <div className="da-header-left">
                        <h2 id="da-settings-modal-title" className="da-header-title">
                            {hasBrandPrefix ? (
                                <>
                                    <span className="da-header-title__prefix">{brandPrefix}</span>
                                    <span className="da-header-title__main">
                                        {EXTENSION_TITLE.slice(brandPrefix.length)}
                                    </span>
                                </>
                            ) : (
                                EXTENSION_TITLE
                            )}
                        </h2>
                        <span
                            className={`da-badge da-header-badge${
                                hasUpdate ? ' da-header-badge--has-update' : ''
                            }`}
                            role="button"
                            tabIndex={0}
                            title={versionTitle}
                            onClick={() => props.onSwitchTab('about')}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    props.onSwitchTab('about');
                                }
                            }}
                        >
                            {versionText}
                        </span>
                    </div>

                    <div className="da-header-right">
                        <div
                            className={`da-quick-theme-selector${
                                themeState.isDangling ? ' is-invalid' : ''
                            }`}
                        >
                            <select
                                className={`da-quick-theme-select${
                                    themeState.isDangling ? ' is-invalid' : ''
                                }`}
                                aria-label={shellCopy.themeSelectAriaLabel}
                                title={themeState.title}
                                disabled={themeState.disabled}
                                value={themeState.value}
                                onChange={(e) => {
                                    const sel = e.currentTarget as HTMLSelectElement;
                                    props.onThemeChange(sel.value, sel);
                                }}
                            >
                                {themeState.options.map((opt) => (
                                    <option
                                        key={opt.id}
                                        value={opt.id}
                                        disabled={themeState.disabled && opt.id === ''}
                                    >
                                        {opt.name}
                                    </option>
                                ))}
                            </select>
                        </div>

                        <button
                            type="button"
                            className="da-modal-help-btn"
                            aria-label={shellCopy.helpAriaLabel}
                            title={shellCopy.helpTitle}
                            onClick={props.onOpenGuide}
                        >
                            <Icon name="help" size={15} />
                        </button>
                        <button
                            type="button"
                            className="da-modal-close-btn"
                            aria-label={shellCopy.closeAriaLabel}
                            onClick={props.onRequestClose}
                        >
                            <Icon name="close" size={16} />
                        </button>
                    </div>
                </div>

                <div className="da-modal-body">
                    <nav ref={sidebarRef} className="da-sidebar-tabs" aria-label={shellCopy.navAriaLabel}>
                        <button
                            type="button"
                            data-tab-id="general"
                            className={`da-sidebar-item${
                                activeTabId === 'general' ? ' da-sidebar-item--active' : ''
                            }`}
                            onClick={() => props.onSwitchTab('general')}
                        >
                            <span className="da-sidebar-item__label">{getTabDisplayTitle('general')}</span>
                        </button>

                        <div
                            data-tab-id="provider-main"
                            className={`da-sidebar-item da-sidebar-provider-item${
                                isServiceExpanded ? ' is-expanded' : ''
                            }${isProviderMainActive ? ' da-sidebar-item--active' : ''}`}
                            onClick={(e) => {
                                const target = e.target as HTMLElement | null;
                                if (
                                    target?.closest(
                                        '.da-sidebar-drawer-toggle, .da-sidebar-provider-trigger'
                                    )
                                ) {
                                    return;
                                }
                                props.onSwitchTab('provider-main');
                            }}
                        >
                            <button
                                type="button"
                                className="da-sidebar-provider-trigger"
                                onClick={() => props.onSwitchTab('provider-main')}
                            >
                                <span className="da-sidebar-item__label">
                                    {getProviderLabel(activeProviderType)}
                                </span>
                            </button>
                            <button
                                type="button"
                                className={`da-sidebar-drawer-toggle${
                                    isServiceExpanded ? ' is-expanded' : ''
                                }`}
                                aria-expanded={isServiceExpanded ? 'true' : 'false'}
                                aria-label={shellCopy.providerToggleAriaLabel}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    props.onToggleServiceExpanded();
                                }}
                            >
                                <span className="da-sidebar-drawer-toggle__bars" aria-hidden="true" />
                                <span
                                    className="da-sidebar-drawer-toggle__chevron"
                                    aria-hidden="true"
                                >
                                    <Icon name="chevronDown" />
                                </span>
                            </button>
                        </div>

                        {!isCompactMobile && renderSubItems(desktopSubContainerRef)}

                        {SETTINGS_NORMAL_TABS.map((item) => {
                            if (item.id === 'general') {
                                return null;
                            }
                            if (item.isDivider) {
                                return <div key={item.id} className="da-sidebar-divider" />;
                            }
                            const isActive = activeTabId === item.id;
                            return (
                                <button
                                    key={item.id}
                                    type="button"
                                    data-tab-id={item.id}
                                    aria-disabled={item.disabled ? 'true' : undefined}
                                    title={item.disabled ? shellCopy.disabledTabTitle : undefined}
                                    className={`da-sidebar-item${
                                        item.disabled ? ' da-sidebar-item--disabled' : ''
                                    }${isActive ? ' da-sidebar-item--active' : ''}`}
                                    onClick={() => {
                                        if (!item.disabled) {
                                            props.onSwitchTab(item.id);
                                        }
                                    }}
                                >
                                    <span className="da-sidebar-item__label">{item.title}</span>
                                </button>
                            );
                        })}
                    </nav>

                    <div
                        className={`da-sidebar-mobile-sub-host${
                            isCompactMobile && isServiceExpanded ? ' is-visible' : ''
                        }`}
                    >
                        {isCompactMobile && renderSubItems(mobileSubContainerRef)}
                    </div>

                    <div ref={contentAreaRef} className="da-modal-content">
                        {activeEntry && (
                            <div
                                key={activeEntry.id}
                                className={resolveTabPaneClassName(activeEntry.className)}
                            >
                                <ActiveTabContent entry={activeEntry} />
                            </div>
                        )}
                    </div>
                </div>

                <div className="da-footer-bar">
                    <div
                        id="da-server-status-container"
                        className="da-status-item"
                        role="button"
                        tabIndex={0}
                        title={healthStatus.tooltip}
                        onClick={props.onStatusClick}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                props.onStatusClick();
                            }
                        }}
                    >
                        <span className={healthStatus.dotClass} />
                        <span className="da-server-status-text">{healthStatus.text}</span>
                    </div>
                </div>
            </div>
        </div>
    );
}
