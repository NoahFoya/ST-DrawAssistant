/**
 * 独立预设管理选项卡视图 (PresetsTab / createPresetsTabView)。
 *
 * @remarks
 * 提供双子页签结构的统一预设管理中心：
 * 1. 「本地预设总览」：聚合全部 13 类本地预设，支持分类/服务商筛选、关键词检索、切换生效、前往所属页面编辑、重命名、复制、批量删除与合集导入导出；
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
            <label className="da-presets-row__check" title="勾选以批量导出或删除">
                <input
                    type="checkbox"
                    className="da-checkbox da-presets-checkbox"
                    checked={checked}
                    disabled={disabled}
                    aria-label={`选择预设 ${entry.name}`}
                    onChange={props.onToggleCheck}
                />
            </label>

            <div className="da-presets-row__main">
                <div className="da-presets-row__title-line">
                    <span className="da-presets-row__cat-pill">{entry.categoryLabel}</span>
                    {entry.providerLabel && (
                        <span className="da-presets-row__prov-pill">{entry.providerLabel}</span>
                    )}
                    {entry.isActive && (
                        <BadgeView
                            text={entry.activeHint || '当前生效'}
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
                        label="设为生效"
                        variant="secondary"
                        size="sm"
                        disabled={disabled || !entry.canActivate}
                        tooltip={
                            !entry.canActivate
                                ? '请先为对应生图服务选定一套生图参数预设后再绑定'
                                : '将该预设设为当前生效项'
                        }
                        onClick={props.onActivate}
                    />
                )}
                <ButtonControl
                    label="前往编辑"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={props.onNavigateEdit}
                />
                <button
                    type="button"
                    className={`da-btn da-btn--ghost da-btn--sm da-btn--icon da-presets-more-btn${menuOpen ? ' is-open' : ''}`}
                    title="更多操作（重命名 / 复制 / 导出 / 删除）"
                    aria-label={`更多操作: ${entry.name}`}
                    aria-haspopup="menu"
                    aria-expanded={menuOpen ? 'true' : 'false'}
                    disabled={disabled}
                    onClick={(e) => {
                        e.stopPropagation();
                        props.onOpenMore(e.currentTarget as HTMLButtonElement);
                    }}
                    dangerouslySetInnerHTML={{ __html: ICONS.more }}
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

    const closeRowMenu = () => {
        if (activeMenuRef.current) {
            const current = activeMenuRef.current;
            activeMenuRef.current = null;
            current.handle.dispose();
        }
        setOpenMenuKey(null);
    };

    useEffect(() => {
        return () => {
            if (activeMenuRef.current) {
                activeMenuRef.current.handle.dispose();
                activeMenuRef.current = null;
            }
        };
    }, []);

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
                    label: '重命名',
                    iconHtml: ICONS.edit,
                    onSelect: () => {
                        void state.renamePreset(entry);
                    },
                },
                {
                    id: 'duplicate',
                    label: '复制预设',
                    iconHtml: ICONS.copy,
                    onSelect: () => {
                        void state.duplicatePreset(entry);
                    },
                },
                {
                    id: 'export',
                    label: '导出 JSON',
                    iconHtml: ICONS.fileExport,
                    onSelect: () => {
                        void state.exportSinglePreset(entry);
                    },
                },
                { type: 'divider' },
                {
                    id: 'delete',
                    label: '删除预设',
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
                        { label: '本地预设总览', value: 'overview' },
                        { label: '内置预设库', value: 'static' },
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
                    title="本地预设总览"
                    subtitle="集中查看、搜索、切换、复制、删除与批量导入导出插件全部 13 类预设"
                    actions={
                        <div className="da-presets-summary-badges">
                            <BadgeView text={`总计: ${totalCount} 项`} variant="neutral" />
                            <BadgeView text={`当前筛选: ${filtered.length} 项`} variant="primary" />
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
                                placeholder="搜索预设名称、ID 或说明..."
                                onChange={(val) => state.setSearchQuery(val)}
                            />
                        </div>
                    </div>

                    {/* 批量操作条 */}
                    <div className="da-presets-action-bar">
                        <div className="da-presets-action-bar__left">
                            <ButtonControl
                                label={allFilteredChecked ? '取消全选' : '全选当前'}
                                variant="secondary"
                                size="sm"
                                disabled={isBusy || filtered.length === 0}
                                onClick={() => state.toggleSelectAllFiltered()}
                            />
                            {selectedCount > 0 && (
                                <ButtonControl
                                    label={`清空已选 (${selectedCount})`}
                                    variant="ghost"
                                    size="sm"
                                    disabled={isBusy}
                                    onClick={() => state.clearSelection()}
                                />
                            )}
                        </div>
                        <div className="da-presets-action-bar__right">
                            <ButtonControl
                                label="批量导入 (.json)"
                                variant="secondary"
                                size="sm"
                                disabled={isBusy}
                                tooltip="支持多选单个预设、数组、st-da-preset-bundle 或跨分类 st-da-preset-collection 合集包；导入无分类标记文件时请先在上方选定目标分类"
                                onClick={() => fileInputRef.current?.click()}
                            />
                            <ButtonControl
                                label={
                                    selectedCount > 0
                                        ? `导出选中合集 (${selectedCount})`
                                        : '导出筛选合集'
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
                                        ? `删除选中 (${selectedCount})`
                                        : '批量删除'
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
                                        ? '当前暂无本地预设，可切换至「内置预设库」载入官方预设或点击「批量导入」'
                                        : '未找到符合当前筛选条件或搜索关键词的预设'}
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
        title: '预设管理',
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
