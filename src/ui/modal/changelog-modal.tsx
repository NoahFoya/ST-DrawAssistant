/**
 * 版本更新说明独立模态弹窗 (ChangelogModal)。
 *
 * @remarks
 * 基于 Preact 与 `ModalShell` 构建，呈现各版本更新日志与变更明细：
 * 1. 结构化呈现版本更新记录（版本号、发布日期、特性摘要与折叠变更明细）；
 * 2. 通过 `ModalShell` 接入 OverlayStack 集中层级管理，支持 Esc 键与遮罩点击退出；
 * 3. UI 关闭动作自动记录已读版本状态（`updateService.markChangelogAsSeen`）。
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
import { overlayStack } from '../framework/overlay-stack';
import { updateService } from '../../pipeline/update-service';
import { logger } from '../../util/logger';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const CHANGELOG_UI = uiCatalog.modals.changelog;

export interface ChangelogModalOptions {
    /** 自定义传入的更新日志列表，未提供时由 UpdateService 自动读取 */
    readonly items?: ChangelogItem[];
    /** 关闭回调 */
    readonly onClose?: () => void;
    /** 点击「前往预设管理」跳转回调 */
    readonly onNavigateToPresetManager?: () => void;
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
    const [expandedMap, setExpandedMap] = useState<Record<number, boolean>>({});

    const items = useMemo<ChangelogItem[]>(() => {
        if (options.items) {
            return options.items;
        }
        try {
            return updateService.getChangelog();
        } catch (err) {
            logger.error('[ChangelogModal] 读取更新日志异常:', err);
            return [];
        }
    }, [options.items]);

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
            footerLeft={
                options.onNavigateToPresetManager ? (
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={CHANGELOG_UI.gotoPresetsBtn}
                        className="da-changelog-goto-presets-btn"
                        onClick={handleNavigateToPresets}
                    />
                ) : undefined
            }
            footerRight={
                <ButtonControl
                    variant="primary"
                    size="sm"
                    label={CHANGELOG_UI.confirmBtn}
                    onClick={() => {
                        void shellControllerRef.current?.requestClose();
                    }}
                />
            }
        >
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

                        return (
                            <div
                                key={`${item.version}_${idx}`}
                                className={`da-changelog-version-card${isExpanded ? ' is-expanded' : ''}`}
                            >
                                <div className="da-changelog-version-header">
                                    <div className="da-changelog-tag-row">
                                        <span className="da-changelog-badge">{`v${item.version}`}</span>
                                        <span className="da-changelog-date">{item.date}</span>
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
        overlayStack.remove('changelog-modal');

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
