/**
 * 主设置模态外壳视图组件 (SettingsModalView)。
 *
 * @remarks
 * 基于 Preact 与 `@preact/signals` 声明式渲染 SettingsModal 的整体三段式壳层：
 * 1. 顶栏（HeaderBar）：品牌标题分色、可更新状态版本胶囊、快捷换肤下拉、使用引导按钮与关闭按钮；
 * 2. 侧边导航与内容区（ModalBody）：响应式左侧选项卡导航、紧凑移动端双排服务子胶囊宿主与动态视图宿主容器；
 * 3. 底栏（FooterBar）：实时响应 `SettingsHealthMonitor` 的当前激活服务状态与点击重测/诊断触发器。
 */

import type { VNode } from 'preact';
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
import { ICONS, renderIcon } from '../components/icons';
import { bindBackdropDismiss } from '../framework/overlay-stack';
import { isCompactMobileViewport, scrollChildIntoHorizontalCenter } from '../layout/viewport';
import type { SettingsHealthStatusSnapshot, SettingsThemeSelectorState } from '../state/settings-health-monitor';
import type { UIComponent } from '../types';

export type SettingsNormalTabDef = NormalSettingsNavItem;

export const SETTINGS_PROVIDER_DEFINITIONS = SETTINGS_PROVIDER_TAB_DEFS;

export const SETTINGS_NORMAL_TABS: readonly SettingsNormalTabDef[] = SETTINGS_NORMAL_TAB_DEFS;

export interface SettingsModalViewProps {
    readonly activeTabId: string;
    readonly activeProviderType: ProviderType;
    readonly isServiceExpanded: boolean;
    readonly isCompactMobile: boolean;
    readonly hasUpdate: boolean;
    readonly themeState: SettingsThemeSelectorState;
    readonly healthStatus: SettingsHealthStatusSnapshot;
    readonly activeView: UIComponent | null;
    readonly renderGeneration: number;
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

function getProviderLabel(providerType: ProviderType): string {
    return (
        SETTINGS_PROVIDER_DEFINITIONS.find((p) => p.id === providerType)?.name ??
        providerType
    );
}

export function SettingsModalView(props: SettingsModalViewProps): VNode {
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

    // 将缓存的选项卡 View DOM 元素同步挂载到内容滚动区并复位滚动条
    useLayoutEffect(() => {
        const area = contentAreaRef.current;
        if (!area) return;
        area.innerHTML = '';
        if (props.activeView?.element) {
            area.appendChild(props.activeView.element);
            area.scrollTop = 0;
        }
    }, [props.activeView, props.renderGeneration]);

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
    }, [props.activeTabId, props.activeProviderType, props.isServiceExpanded, props.isCompactMobile]);

    const shellCopy = uiCatalog.settingsShell;
    const brandPrefix = shellCopy.brandPrefix;
    const hasBrandPrefix = EXTENSION_TITLE.startsWith(brandPrefix);
    const versionText = formatUiText(
        props.hasUpdate ? shellCopy.versionUpdateBadgeText : shellCopy.versionBadgeText,
        { version: EXTENSION_VERSION }
    );
    const versionTitle = props.hasUpdate
        ? shellCopy.versionUpdateTitle
        : shellCopy.versionTitle;

    const subProviders = SETTINGS_PROVIDER_DEFINITIONS.filter(
        (prov) => prov.id !== props.activeProviderType
    );

    const renderSubItems = (containerRef?: typeof desktopSubContainerRef) => (
        <div
            ref={containerRef}
            className={`da-sidebar-sub-items${props.isServiceExpanded ? ' is-expanded' : ''}`}
        >
            {subProviders.map((prov) => {
                const isSubActive = props.activeTabId === prov.id;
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
        props.activeTabId === 'provider-main' ||
        props.activeTabId === props.activeProviderType;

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
                                props.hasUpdate ? ' da-header-badge--has-update' : ''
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
                                props.themeState.isDangling ? ' is-invalid' : ''
                            }`}
                        >
                            <select
                                className={`da-quick-theme-select${
                                    props.themeState.isDangling ? ' is-invalid' : ''
                                }`}
                                aria-label={shellCopy.themeSelectAriaLabel}
                                title={props.themeState.title}
                                disabled={props.themeState.disabled}
                                value={props.themeState.value}
                                onChange={(e) => {
                                    const sel = e.currentTarget as HTMLSelectElement;
                                    props.onThemeChange(sel.value, sel);
                                }}
                            >
                                {props.themeState.options.map((opt) => (
                                    <option
                                        key={opt.id}
                                        value={opt.id}
                                        disabled={props.themeState.disabled && opt.id === ''}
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
                            dangerouslySetInnerHTML={{ __html: renderIcon('help', 15) }}
                        />
                        <button
                            type="button"
                            className="da-modal-close-btn"
                            aria-label={shellCopy.closeAriaLabel}
                            onClick={props.onRequestClose}
                            dangerouslySetInnerHTML={{ __html: renderIcon('close', 16) }}
                        />
                    </div>
                </div>

                <div className="da-modal-body">
                    <nav ref={sidebarRef} className="da-sidebar-tabs" aria-label={shellCopy.navAriaLabel}>
                        <button
                            type="button"
                            data-tab-id="general"
                            className={`da-sidebar-item${
                                props.activeTabId === 'general' ? ' da-sidebar-item--active' : ''
                            }`}
                            onClick={() => props.onSwitchTab('general')}
                        >
                            <span className="da-sidebar-item__label">{getTabDisplayTitle('general')}</span>
                        </button>

                        <div
                            data-tab-id="provider-main"
                            className={`da-sidebar-item da-sidebar-provider-item${
                                props.isServiceExpanded ? ' is-expanded' : ''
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
                                    {getProviderLabel(props.activeProviderType)}
                                </span>
                            </button>
                            <button
                                type="button"
                                className={`da-sidebar-drawer-toggle${
                                    props.isServiceExpanded ? ' is-expanded' : ''
                                }`}
                                aria-expanded={props.isServiceExpanded ? 'true' : 'false'}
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
                                    dangerouslySetInnerHTML={{ __html: ICONS.chevronDown }}
                                />
                            </button>
                        </div>

                        {!props.isCompactMobile && renderSubItems(desktopSubContainerRef)}

                        {SETTINGS_NORMAL_TABS.map((item) => {
                            if (item.id === 'general') {
                                return null;
                            }
                            if (item.isDivider) {
                                return <div key={item.id} className="da-sidebar-divider" />;
                            }
                            const isActive = props.activeTabId === item.id;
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
                            props.isCompactMobile && props.isServiceExpanded ? ' is-visible' : ''
                        }`}
                    >
                        {props.isCompactMobile && renderSubItems(mobileSubContainerRef)}
                    </div>

                    <div ref={contentAreaRef} className="da-modal-content" />
                </div>

                <div className="da-footer-bar">
                    <div
                        id="da-server-status-container"
                        className="da-status-item"
                        role="button"
                        tabIndex={0}
                        title={props.healthStatus.tooltip}
                        onClick={props.onStatusClick}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                props.onStatusClick();
                            }
                        }}
                    >
                        <span className={props.healthStatus.dotClass} />
                        <span className="da-server-status-text">{props.healthStatus.text}</span>
                    </div>
                </div>
            </div>
        </div>
    );
}
