/**
 * 独立预设管理选项卡视图 (PresetsTab / createPresetsTabView)。
 *
 * @remarks
 * 提供总览与内置预设库两个子页签的统一预设管理中心：
 * 1. 「本地预设总览」：聚合全部 12 类本地预设，支持分类/服务商筛选、关键词检索、切换生效、前往所属页面编辑、重命名、复制、批量删除与合集导入导出；
 * 2. 「内置预设库」：复用 `StaticPresetManagerCard`，按 5 大目录按需载入或卸载官方内置预设。
 */

import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PresetCategory, ProviderType } from '@types';
import { ICONS } from '../components/icons';
import { StaticPresetManagerCard } from '../composite';
import {
    BadgeView,
    ButtonControl,
    CardView,
    CheckboxControl,
    createPreactSettingsView,
    SegmentedControlView,
    SelectControl,
    TextInputControl,
    type StatefulSettingsView,
} from '../framework';
import { openFloatingSurface } from '../layout/floating-sheet';
import type { Disposable } from '../types';
import {
    PRESET_CATEGORY_FILTER_OPTIONS,
    PRESET_PROVIDER_FILTER_OPTIONS,
    PresetsManagerState,
    type PresetsManagerStateOptions,
    type PresetsManagerSubTab,
    type UnifiedPresetEntry,
} from '../state/presets-manager-state';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { getTabDisplayTitle } from '../../config/tab-descriptors';

const PRESETS_UI = uiCatalog.promptsAndMaterials.presetsTab;
const OVERVIEW_UI = PRESETS_UI.overviewCard;

export type { PresetsManagerSubTab };

function formatTimestamp(ts?: number): string {
    if (!ts || !Number.isFinite(ts)) return '';
    try {
        return new Date(ts).toLocaleDateString();
    } catch {
        return '';
    }
}

function PresetOverviewRow(props: {
    entry: UnifiedPresetEntry;
    checked: boolean;
    disabled: boolean;
    menuOpen: boolean;
    onToggleCheck: () => void;
    onActivate: () => void;
    onNavigateEdit: () => void;
    onOpenMore: (anchorEl: HTMLButtonElement) => void;
}): VNode {
    const { entry, checked, disabled, menuOpen } = props;
    const dateText = formatTimestamp(entry.updatedAt);

    return (
        <div
            className={`da-presets-row${entry.isActive ? ' is-active' : ''}${checked ? ' is-selected' : ''}`}
        >
            <div className="da-presets-row__check" title={OVERVIEW_UI.row.checkTitle}>
                <CheckboxControl
                    checked={checked}
                    disabled={disabled}
                    ariaLabel={`选择预设 ${entry.name}`}
                    onChange={() => props.onToggleCheck()}
                />
            </div>

            <div className="da-presets-row__main">
                <div className="da-presets-row__title-line">
                    <span className="da-presets-row__cat-pill">{entry.categoryLabel}</span>
                    {entry.providerLabel && (
                        <span className="da-presets-row__prov-pill">{entry.providerLabel}</span>
                    )}
                    {entry.isActive && (
                        <BadgeView
                            text={entry.activeHint || OVERVIEW_UI.row.activeBadgeFallback}
                            variant="success"
                        />
                    )}
                    <span className="da-presets-row__name" title={entry.name}>
                        {entry.name}
                    </span>
                </div>
                <div className="da-presets-row__meta" title={entry.description || entry.id}>
                    {entry.description ? (
                        <span className="da-presets-row__desc">{entry.description}</span>
                    ) : (
                        <span className="da-presets-row__id">ID: {entry.id}</span>
                    )}
                    {dateText && <span className="da-presets-row__date">· {dateText}</span>}
                </div>
            </div>

            <div className="da-presets-row__actions">
                {!entry.isActive && (
                    <ButtonControl
                        label={OVERVIEW_UI.row.activateLabel}
                        variant="secondary"
                        size="sm"
                        disabled={disabled || !entry.canActivate}
                        tooltip={
                            !entry.canActivate
                                ? OVERVIEW_UI.row.activateDisabledTooltip
                                : OVERVIEW_UI.row.activateTooltip
                        }
                        onClick={props.onActivate}
                    />
                )}
                <ButtonControl
                    label={OVERVIEW_UI.row.gotoEditLabel}
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={props.onNavigateEdit}
                />
                <ButtonControl
                    variant="ghost"
                    size="sm"
                    icon={ICONS.more}
                    tooltip={OVERVIEW_UI.row.moreActionsTooltip}
                    ariaLabel={`更多操作: ${entry.name}`}
                    ariaHaspopup="menu"
                    ariaExpanded={menuOpen}
                    disabled={disabled}
                    className={`da-btn--icon da-presets-more-btn${menuOpen ? ' is-open' : ''}`}
                    onClick={(e) => {
                        e.stopPropagation();
                        props.onOpenMore(e.currentTarget as HTMLButtonElement);
                    }}
                />
            </div>
        </div>
    );
}

export function PresetsTab(props: { state: PresetsManagerState }): VNode {
    const { state } = props;
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const activeMenuRef = useRef<{ key: string; handle: Disposable } | null>(null);
    const [openMenuKey, setOpenMenuKey] = useState<string | null>(null);

    const disposeActiveMenu = () => {
        if (activeMenuRef.current) {
            const current = activeMenuRef.current;
            activeMenuRef.current = null;
            current.handle.dispose();
        }
    };

    const closeRowMenu = () => {
        disposeActiveMenu();
        setOpenMenuKey(null);
    };

    useEffect(() => () => disposeActiveMenu(), []);

    const currentSubTab = state.subTab.value;
    const totalCount = state.allEntries.value.length;
    const filtered = state.filteredEntries.value;
    const selectedSet = state.selectedKeys.value;
    const selectedCount = selectedSet.size;
    const isBusy = state.isBusy.value;
    const allFilteredChecked =
        filtered.length > 0 && filtered.every((entry) => selectedSet.has(entry.key));

    const handleOpenRowMenu = (entry: UnifiedPresetEntry, anchorEl: HTMLButtonElement) => {
        if (activeMenuRef.current?.key === entry.key) {
            closeRowMenu();
            return;
        }
        closeRowMenu();
        setOpenMenuKey(entry.key);

        let handle!: Disposable;
        handle = openFloatingSurface({
            stackId: 'presets-row-menu',
            title: entry.name,
            anchorRect: anchorEl.getBoundingClientRect(),
            align: 'end',
            desktopWidth: 168,
            estimatedHeight: 190,
            entries: [
                {
                    id: 'rename',
                    label: OVERVIEW_UI.row.menu.rename,
                    iconHtml: ICONS.edit,
                    onSelect: () => {
                        void state.renamePreset(entry);
                    },
                },
                {
                    id: 'duplicate',
                    label: OVERVIEW_UI.row.menu.duplicate,
                    iconHtml: ICONS.copy,
                    onSelect: () => {
                        void state.duplicatePreset(entry);
                    },
                },
                {
                    id: 'export',
                    label: OVERVIEW_UI.row.menu.export,
                    iconHtml: ICONS.fileExport,
                    onSelect: () => {
                        void state.exportSinglePreset(entry);
                    },
                },
                { type: 'divider' },
                {
                    id: 'delete',
                    label: OVERVIEW_UI.row.menu.delete,
                    iconHtml: ICONS.trash,
                    danger: true,
                    onSelect: () => {
                        void state.deleteSinglePreset(entry);
                    },
                },
            ],
            onClose: () => {
                if (activeMenuRef.current?.handle === handle) {
                    activeMenuRef.current = null;
                    setOpenMenuKey(null);
                }
            },
        });
        activeMenuRef.current = { key: entry.key, handle };
    };

    return (
        <div className="da-presets-view-container">
            <div className="da-subtab-nav-bar">
                <SegmentedControlView
                    size="lg"
                    value={currentSubTab}
                    options={[
                        { label: PRESETS_UI.subTabs.overview, value: 'overview' },
                        { label: PRESETS_UI.subTabs.static, value: 'static' },
                    ]}
                    onChange={(val) => {
                        closeRowMenu();
                        state.setSubTab(val as PresetsManagerSubTab);
                    }}
                />
            </div>

            {currentSubTab === 'static' ? (
                <div id="da-presets-static-panel">
                    <StaticPresetManagerCard />
                </div>
            ) : (
                <CardView
                    className="da-card--padded"
                    title={OVERVIEW_UI.title}
                    subtitle={OVERVIEW_UI.subtitle}
                    actions={
                        <div className="da-presets-summary-badges">
                            <BadgeView
                                text={formatUiText(OVERVIEW_UI.totalBadgeTemplate, {
                                    count: totalCount,
                                })}
                                variant="neutral"
                            />
                            <BadgeView
                                text={formatUiText(OVERVIEW_UI.filteredBadgeTemplate, {
                                    count: filtered.length,
                                })}
                                variant="primary"
                            />
                        </div>
                    }
                >
                    <input
                        ref={fileInputRef}
                        type="file"
                        accept=".json,application/json"
                        multiple
                        className="da-hidden"
                        onChange={(e) => {
                            const input = e.currentTarget as HTMLInputElement;
                            const files = input.files ? Array.from(input.files) : [];
                            if (files.length > 0) {
                                void state.importPresetFiles(files);
                            }
                            input.value = '';
                        }}
                    />

                    {/* 顶部筛选与搜索工具条 */}
                    <div className="da-presets-filter-bar">
                        <div className="da-presets-filter-select">
                            <SelectControl
                                value={state.selectedCategory.value}
                                options={[...PRESET_CATEGORY_FILTER_OPTIONS]}
                                disabled={isBusy}
                                onChange={(val) =>
                                    state.setCategoryFilter(val as 'all' | PresetCategory)
                                }
                            />
                        </div>

                        {state.showProviderFilter.value && (
                            <div className="da-presets-filter-select da-presets-filter-select--provider">
                                <SelectControl
                                    value={state.selectedProvider.value}
                                    options={[...PRESET_PROVIDER_FILTER_OPTIONS]}
                                    disabled={isBusy}
                                    onChange={(val) =>
                                        state.setProviderFilter(val as 'all' | ProviderType)
                                    }
                                />
                            </div>
                        )}

                        <div className="da-presets-search-input">
                            <TextInputControl
                                value={state.searchQuery.value}
                                clearable={true}
                                debounceMs={80}
                                placeholder={OVERVIEW_UI.searchPlaceholder}
                                onChange={(val) => state.setSearchQuery(val)}
                            />
                        </div>
                    </div>

                    {/* 批量操作条 */}
                    <div className="da-presets-action-bar">
                        <div className="da-presets-action-bar__left">
                            <ButtonControl
                                label={
                                    allFilteredChecked
                                        ? OVERVIEW_UI.deselectAllLabel
                                        : OVERVIEW_UI.selectAllLabel
                                }
                                variant="secondary"
                                size="sm"
                                disabled={isBusy || filtered.length === 0}
                                onClick={() => state.toggleSelectAllFiltered()}
                            />
                            {selectedCount > 0 && (
                                <ButtonControl
                                    label={formatUiText(OVERVIEW_UI.clearSelectedTemplate, {
                                        count: selectedCount,
                                    })}
                                    variant="ghost"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => state.clearSelection()}
                                />
                            )}
                        </div>
                        <div className="da-presets-action-bar__right">
                            <ButtonControl
                                label={OVERVIEW_UI.batchImportLabel}
                                variant="secondary"
                                size="sm"
                                disabled={isBusy}
                                tooltip={OVERVIEW_UI.batchImportTooltip}
                                onClick={() => fileInputRef.current?.click()}
                            />
                            <ButtonControl
                                label={
                                    selectedCount > 0
                                        ? formatUiText(OVERVIEW_UI.exportSelectedTemplate, {
                                              count: selectedCount,
                                          })
                                        : OVERVIEW_UI.exportFilteredLabel
                                }
                                variant="secondary"
                                size="sm"
                                disabled={
                                    isBusy ||
                                    (selectedCount === 0 && filtered.length === 0)
                                }
                                onClick={() => void state.exportBundle()}
                            />
                            <ButtonControl
                                label={
                                    selectedCount > 0
                                        ? formatUiText(OVERVIEW_UI.deleteSelectedTemplate, {
                                              count: selectedCount,
                                          })
                                        : OVERVIEW_UI.batchDeleteLabel
                                }
                                variant="danger"
                                size="sm"
                                disabled={isBusy || selectedCount === 0}
                                onClick={() => void state.deleteSelectedPresets()}
                            />
                        </div>
                    </div>

                    {/* 预设列表 */}
                    <div className="da-presets-list">
                        {filtered.length === 0 ? (
                            <div className="da-presets-empty">
                                <span>
                                    {totalCount === 0
                                        ? OVERVIEW_UI.emptyCatalogHint
                                        : OVERVIEW_UI.emptyFilterHint}
                                </span>
                            </div>
                        ) : (
                            filtered.map((entry) => (
                                <PresetOverviewRow
                                    key={entry.key}
                                    entry={entry}
                                    checked={selectedSet.has(entry.key)}
                                    disabled={isBusy}
                                    menuOpen={openMenuKey === entry.key}
                                    onToggleCheck={() => state.toggleSelection(entry.key)}
                                    onActivate={() => state.activatePreset(entry)}
                                    onNavigateEdit={() => {
                                        closeRowMenu();
                                        state.navigateToEdit(entry);
                                    }}
                                    onOpenMore={(anchorEl) =>
                                        handleOpenRowMenu(entry, anchorEl)
                                    }
                                />
                            ))
                        )}
                    </div>
                </CardView>
            )}
        </div>
    );
}

export function createPresetsTabView(
    options: PresetsManagerStateOptions = {}
): StatefulSettingsView<PresetsManagerState> {
    const state = new PresetsManagerState(options);
    return createPreactSettingsView<PresetsManagerState>({
        id: 'presets',
        title: getTabDisplayTitle('presets'),
        className: 'da-tab-pane da-view-presets',
        state,
        render: () => <PresetsTab state={state} />,
        onActivate: () => state.activate(),
        onDispose: () => state.dispose(),
        onNavigateSubTab: (sub) => {
            if (sub === 'overview' || sub === 'static') {
                state.setSubTab(sub);
            }
        },
    });
}
