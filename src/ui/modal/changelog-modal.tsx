/**
 * 版本更新说明独立模态弹窗 (ChangelogModal)。
 *
 * @remarks
 * 基于 Preact 与 `ModalShell` 构建，呈现各版本更新日志与变更明细：
 * 1. 自动融合远端高于当前运行版本的待更新日志（标记「新版未安装」）与本地历史记录（标记「当前运行」）；
 * 2. 检测到远端待更新版本时自动展开首条新版详情，并在底栏提供「立即更新」快捷触发；
 * 3. 通过 `ModalShell` 接入 OverlayStack 集中层级管理，支持 Esc 键与遮罩点击退出；
 * 4. UI 关闭动作自动记录已读版本状态（`updateService.markChangelogAsSeen`）。
 */

import type { VNode } from 'preact';
import { useCallback, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import type { ChangelogItem } from '@types';
import {
    ButtonControl,
    ModalShell,
    mountModalPortal,
    type ModalPortalHandle,
    type ModalShellController,
} from '../framework';
import { EXTENSION_VERSION } from '../../config/constants';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { updateService } from '../../pipeline/update-service';
import { logger } from '../../util/logger';

const CHANGELOG_UI = uiCatalog.modals.changelog;

export interface ChangelogModalOptions {
    /** 自定义传入的更新日志列表，未提供时由 UpdateService 自动合并远端与本地日志 */
    readonly items?: ChangelogItem[];
    /** 关闭回调 */
    readonly onClose?: () => void;
    /** 点击「前往预设管理」跳转回调 */
    readonly onNavigateToPresetManager?: () => void;
    /** 存在远端待更新版本时点击「立即更新」回调 */
    readonly onApplyUpdate?: () => void;
}

function resolveSummaryText(item: ChangelogItem, detailItems: string[]): string {
    if (typeof item.summary === 'string' && item.summary.trim()) {
        return item.summary.trim();
    }
    return detailItems[0] || '';
}

function ChangelogModalView(props: {
    options: ChangelogModalOptions;
    onUserClose: () => void;
}): VNode {
    const { options, onUserClose } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);

    const { items, newerVersions } = useMemo<{
        items: ChangelogItem[];
        newerVersions: ReadonlySet<string>;
    }>(() => {
        if (options.items) {
            return { items: options.items, newerVersions: new Set<string>() };
        }
        try {
            return updateService.getDisplayChangelogItems();
        } catch (err) {
            logger.error('[ChangelogModal] 读取更新日志异常:', err);
            return { items: [], newerVersions: new Set<string>() };
        }
    }, [options.items]);

    // 若顶部存在远端未安装新版条目，默认展开首条以便先看更新内容再更新；仅查看本地日志时默认折叠
    const [expandedMap, setExpandedMap] = useState<Record<number, boolean>>(
        (): Record<number, boolean> => (newerVersions.size > 0 ? { 0: true } : {})
    );

    const updateState = updateService.getState();
    const showRemoteBanner =
        !options.items &&
        updateState.hasUpdate &&
        !updateState.diskPendingReloadVersion &&
        Boolean(updateState.remoteVersion);

    const toggleExpand = useCallback((idx: number) => {
        setExpandedMap((prev) => ({
            ...prev,
            [idx]: !prev[idx],
        }));
    }, []);

    const handleNavigateToPresets = useCallback(() => {
        const navigate = options.onNavigateToPresetManager;
        onUserClose();
        navigate?.();
    }, [options.onNavigateToPresetManager, onUserClose]);

    const handleApplyUpdateClick = useCallback(() => {
        const apply = options.onApplyUpdate;
        onUserClose();
        apply?.();
    }, [options.onApplyUpdate, onUserClose]);

    const footerLeftNode = options.onApplyUpdate && showRemoteBanner && updateState.remoteVersion ? (
        <ButtonControl
            variant="primary"
            size="sm"
            label={
                updateState.isUpdating
                    ? CHANGELOG_UI.updatingBtn
                    : formatUiText(CHANGELOG_UI.applyUpdateBtn, {
                          version: updateState.remoteVersion,
                      })
            }
            disabled={updateState.isUpdating}
            onClick={handleApplyUpdateClick}
        />
    ) : options.onNavigateToPresetManager ? (
        <ButtonControl
            variant="secondary"
            size="sm"
            label={CHANGELOG_UI.gotoPresetsBtn}
            className="da-changelog-goto-presets-btn"
            onClick={handleNavigateToPresets}
        />
    ) : undefined;

    return (
        <ModalShell
            id="changelog-modal"
            size="md"
            title={<span className="da-changelog-title">{CHANGELOG_UI.title}</span>}
            ariaLabel={CHANGELOG_UI.title}
            subtitle={CHANGELOG_UI.subtitle}
            backdropClassName="da-changelog-backdrop"
            panelClassName="da-changelog-modal-panel"
            headerClassName="da-changelog-header"
            bodyClassName="da-changelog-content"
            closeButtonAriaLabel={CHANGELOG_UI.closeAriaLabel}
            controllerRef={shellControllerRef}
            onClose={onUserClose}
            footerLeft={footerLeftNode}
            footerRight={
                <ButtonControl
                    variant={footerLeftNode && options.onApplyUpdate && showRemoteBanner ? 'secondary' : 'primary'}
                    size="sm"
                    label={CHANGELOG_UI.confirmBtn}
                    onClick={() => {
                        void shellControllerRef.current?.requestClose();
                    }}
                />
            }
        >
            {showRemoteBanner && updateState.remoteVersion && (
                <div className="da-changelog-remote-banner" role="status">
                    {formatUiText(CHANGELOG_UI.remoteDiffBannerTemplate, {
                        remoteVersion: updateState.remoteVersion,
                        currentVersion: EXTENSION_VERSION,
                    })}
                </div>
            )}

            <div className="da-changelog-versions">
                {items.length === 0 ? (
                    <div className="da-changelog-empty">{CHANGELOG_UI.emptyText}</div>
                ) : (
                    items.map((item, idx) => {
                        const detailItems = Array.isArray(item.items) ? item.items : [];
                        const summaryText = resolveSummaryText(item, detailItems);
                        const isExpanded = Boolean(expandedMap[idx]);
                        const detailsId = `da-changelog-details-${idx}`;
                        const collapsedText = `...+${detailItems.length}`;
                        const expandHint = formatUiText(CHANGELOG_UI.expandTooltipTemplate, {
                            count: detailItems.length,
                        });
                        const collapseHint = CHANGELOG_UI.collapseTooltip;
                        const toggleHint = isExpanded ? collapseHint : expandHint;
                        const isRemoteNew = newerVersions.has(item.version.trim());
                        const isCurrentVer = !isRemoteNew && item.version.trim() === EXTENSION_VERSION;

                        return (
                            <div
                                key={`${item.version}_${idx}`}
                                className={`da-changelog-version-card${
                                    isExpanded ? ' is-expanded' : ''
                                }${isRemoteNew ? ' da-changelog-version-card--remote' : ''}`}
                            >
                                <div className="da-changelog-version-header">
                                    <div className="da-changelog-tag-row">
                                        <span className="da-changelog-badge">{`v${item.version}`}</span>
                                        {isRemoteNew && (
                                            <span className="da-changelog-state-badge da-changelog-state-badge--new">
                                                {CHANGELOG_UI.newBadge}
                                            </span>
                                        )}
                                        {isCurrentVer && (
                                            <span className="da-changelog-state-badge da-changelog-state-badge--current">
                                                {CHANGELOG_UI.currentBadge}
                                            </span>
                                        )}
                                        {item.date && (
                                            <span className="da-changelog-date">{item.date}</span>
                                        )}
                                    </div>
                                    {item.title && (
                                        <div className="da-changelog-version-title">
                                            {item.title}
                                        </div>
                                    )}
                                </div>

                                {summaryText && (
                                    <p className="da-changelog-summary">{summaryText}</p>
                                )}

                                {detailItems.length > 0 && (
                                    <>
                                        <button
                                            type="button"
                                            className="da-changelog-details-toggle"
                                            aria-expanded={isExpanded ? 'true' : 'false'}
                                            aria-controls={detailsId}
                                            aria-label={toggleHint}
                                            title={toggleHint}
                                            onClick={() => toggleExpand(idx)}
                                        >
                                            {isExpanded ? CHANGELOG_UI.collapseBtn : collapsedText}
                                        </button>
                                        <div
                                            id={detailsId}
                                            className="da-changelog-details-panel"
                                            hidden={!isExpanded}
                                        >
                                            <ul className="da-changelog-items-list">
                                                {detailItems.map((text, itemIdx) => (
                                                    <li
                                                        key={itemIdx}
                                                        className="da-changelog-item"
                                                    >
                                                        {text}
                                                    </li>
                                                ))}
                                            </ul>
                                        </div>
                                    </>
                                )}
                            </div>
                        );
                    })
                )}
            </div>
        </ModalShell>
    );
}

export class ChangelogModal implements Disposable {
    private static activeInstance: ChangelogModal | null = null;
    private isDisposed = false;
    private portalHandle: ModalPortalHandle | null = null;

    public constructor(options: ChangelogModalOptions = {}) {
        if (ChangelogModal.activeInstance) {
            ChangelogModal.activeInstance.dispose();
        }
        if (typeof document === 'undefined') {
            return;
        }
        ChangelogModal.activeInstance = this;
        this.mount(options);
    }

    private mount(options: ChangelogModalOptions): void {
        const handleUserClose = () => {
            if (this.isDisposed) {
                return;
            }
            updateService.markChangelogAsSeen();
            options.onClose?.();
            this.dispose();
        };

        this.portalHandle = mountModalPortal(() => (
            <ChangelogModalView options={options} onUserClose={handleUserClose} />
        ));
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;

        this.portalHandle?.dispose();
        this.portalHandle = null;

        if (ChangelogModal.activeInstance === this) {
            ChangelogModal.activeInstance = null;
        }
    }
}

/**
 * 快捷打开版本更新说明模态弹窗。
 *
 * @param options 配置选项
 * @returns 资源释放句柄
 */
export function openChangelogModal(options: ChangelogModalOptions = {}): Disposable {
    return new ChangelogModal(options);
}
