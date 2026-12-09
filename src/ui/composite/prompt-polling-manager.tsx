/**
 * 提示词预设轮询候选池管理组件 (PromptPollingManagerView)。
 *
 * @remarks
 * 基于 Preact JSX 实现，供各生图服务视图在「提示词预设 = 使用轮询」时共享复用：
 * 1. 顶部工具栏：支持一键添加全部当前服务预设、全部启用/停用、清空候选池；
 * 2. 添加行：通过下拉框选择提示词预设并添加至当前绘画预设的专属轮询池；
 * 3. 条目列表：展示每项预设的启用开关、名称、正向前缀摘要及失效警示，支持单项移除。
 */

import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import type { PresetItem, PromptPollingPoolItem, PromptPresetData } from '@types';
import type { BadgeVariant } from '../types';
import { ButtonControl, SelectControl, SwitchControl } from '../framework';
import { Icon } from '../components/icon';
import { normalizePresetNameKey } from '../../domain';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const POLLING_UI = uiCatalog.promptsAndMaterials.promptsTab.pollingManager;

export interface PromptPollingPoolSummary {
    readonly validEnabledCount: number;
    readonly hasInvalidEntries: boolean;
    readonly isInvalid: boolean;
    readonly managerLabel: string;
    readonly entryLabel: string;
    readonly badgeVariant: BadgeVariant;
}

/** 按预设 ID 或规范化名称匹配当前可用的提示词预设 */
function resolvePollingPoolPreset(
    entry: PromptPollingPoolItem,
    availablePresets: readonly PresetItem<PromptPresetData>[]
): PresetItem<PromptPresetData> | undefined {
    const byId = availablePresets.find((p) => p.id === entry.presetId);
    if (byId) return byId;
    if (entry.presetName) {
        const nameKey = normalizePresetNameKey(entry.presetName);
        return availablePresets.find((p) => normalizePresetNameKey(p.name) === nameKey);
    }
    return undefined;
}

/** 汇总轮询候选池的启用统计与徽标语义状态 */
export function summarizePromptPollingPool(
    items: readonly PromptPollingPoolItem[] | undefined,
    availablePresets: readonly PresetItem<PromptPresetData>[]
): PromptPollingPoolSummary {
    const list = Array.isArray(items) ? items : [];
    let validEnabledCount = 0;
    let hasInvalidEntries = false;
    for (const entry of list) {
        const matched = resolvePollingPoolPreset(entry, availablePresets);
        if (!matched) {
            hasInvalidEntries = true;
        } else if (entry.enabled !== false) {
            validEnabledCount++;
        }
    }

    if (list.length === 0) {
        return {
            validEnabledCount: 0,
            hasInvalidEntries: false,
            isInvalid: false,
            managerLabel: formatUiText(POLLING_UI.summary.emptyManagerTemplate, {
                count: availablePresets.length,
            }),
            entryLabel: formatUiText(POLLING_UI.summary.emptyEntryTemplate, {
                count: availablePresets.length,
            }),
            badgeVariant: 'neutral',
        };
    }

    if (validEnabledCount === 0) {
        return {
            validEnabledCount: 0,
            hasInvalidEntries,
            isInvalid: true,
            managerLabel: POLLING_UI.summary.noEnabledManager,
            entryLabel: POLLING_UI.summary.noEnabledEntry,
            badgeVariant: 'danger',
        };
    }

    return {
        validEnabledCount,
        hasInvalidEntries,
        isInvalid: false,
        managerLabel: `${formatUiText(POLLING_UI.summary.activeManagerTemplate, {
            validCount: validEnabledCount,
            totalCount: list.length,
        })}${hasInvalidEntries ? POLLING_UI.summary.invalidManagerSuffix : ''}`,
        entryLabel: `${formatUiText(POLLING_UI.summary.activeEntryTemplate, {
            validCount: validEnabledCount,
            totalCount: list.length,
        })}${hasInvalidEntries ? POLLING_UI.summary.invalidEntrySuffix : ''}`,
        badgeVariant: hasInvalidEntries ? 'warning' : 'primary',
    };
}

/** 截断提示词摘要文本，避免长串画师标签撑破条目行 */
function summarizePromptPreset(preset?: PresetItem<PromptPresetData>): string {
    if (!preset?.data) return '';
    const prefix = (preset.data.positivePrefix || '').trim();
    const suffix = (preset.data.positiveSuffix || '').trim();
    const preview = prefix || suffix;
    if (!preview) return POLLING_UI.emptyPreviewFallback;
    return preview.length > 68 ? `${preview.slice(0, 65)}...` : preview;
}

export interface PromptPollingManagerViewProps {
    readonly availablePresets: readonly PresetItem<PromptPresetData>[];
    /** 受控条目列表；省略时以 initialItems 维持组件内状态 */
    readonly items?: readonly PromptPollingPoolItem[];
    readonly initialItems?: readonly PromptPollingPoolItem[];
    readonly embedded?: boolean;
    readonly className?: string;
    readonly onChange?: (items: PromptPollingPoolItem[]) => void;
}

/**
 * 声明式 Preact 提示词轮询候选池管理器组件。
 */
export function PromptPollingManagerView(props: PromptPollingManagerViewProps): VNode {
    const {
        availablePresets,
        items: controlledItems,
        initialItems,
        embedded = false,
        className,
        onChange,
    } = props;

    const [internalItems, setInternalItems] = useState<PromptPollingPoolItem[]>(() =>
        Array.isArray(initialItems) ? initialItems.map((it) => ({ ...it })) : []
    );
    const [selectedPresetId, setSelectedPresetId] = useState('');

    const items = controlledItems !== undefined ? controlledItems : internalItems;

    const commitItems = (nextItems: PromptPollingPoolItem[]) => {
        if (controlledItems === undefined) {
            setInternalItems(nextItems);
        }
        onChange?.(nextItems);
    };

    const inPoolIds = new Set(items.map((it) => it.presetId));
    const unadded = availablePresets.filter((p) => !inPoolIds.has(p.id));
    const addOptions = unadded.map((p) => ({
        value: p.id,
        label: p.name || p.id,
    }));

    const summary = summarizePromptPollingPool(items, availablePresets);
    let badgeClass = 'da-polling-badge';
    if (items.length > 0) {
        badgeClass =
            summary.validEnabledCount === 0 || summary.hasInvalidEntries
                ? 'da-polling-badge da-polling-badge--warn'
                : 'da-polling-badge da-polling-badge--active';
    }

    const panelClasses = [
        'da-polling-panel',
        embedded ? 'da-polling-panel--embedded' : '',
        className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div className={panelClasses}>
            <div className="da-polling-header">
                <div className="da-polling-title-wrap">
                    {!embedded && <span className="da-polling-title">{POLLING_UI.title}</span>}
                    <span className={badgeClass}>{summary.managerLabel}</span>
                </div>
                <div className="da-polling-quick-actions">
                    <ButtonControl
                        label={POLLING_UI.addAllLabel}
                        variant="secondary"
                        size="sm"
                        disabled={unadded.length === 0}
                        onClick={() => {
                            if (availablePresets.length === 0) return;
                            const existingIds = new Set(items.map((it) => it.presetId));
                            const appended: PromptPollingPoolItem[] = [];
                            for (const preset of availablePresets) {
                                if (!existingIds.has(preset.id)) {
                                    appended.push({
                                        presetId: preset.id,
                                        presetName: preset.name,
                                        enabled: true,
                                    });
                                    existingIds.add(preset.id);
                                }
                            }
                            if (appended.length > 0) {
                                setSelectedPresetId('');
                                commitItems([...items, ...appended]);
                            }
                        }}
                    />
                    <ButtonControl
                        label={POLLING_UI.toggleAllLabel}
                        variant="ghost"
                        size="sm"
                        disabled={items.length === 0}
                        onClick={() => {
                            if (items.length === 0) return;
                            const allEnabled = items.every((it) => it.enabled !== false);
                            commitItems(
                                items.map((it) => ({
                                    ...it,
                                    enabled: !allEnabled,
                                }))
                            );
                        }}
                    />
                    {!embedded && (
                        <ButtonControl
                            label={POLLING_UI.clearLabel}
                            variant="ghost"
                            size="sm"
                            disabled={items.length === 0}
                            onClick={() => {
                                if (items.length === 0) return;
                                setSelectedPresetId('');
                                commitItems([]);
                            }}
                        />
                    )}
                </div>
            </div>

            <div className="da-polling-add-bar">
                <SelectControl
                    value={selectedPresetId}
                    placeholder={POLLING_UI.addPlaceholder}
                    options={addOptions}
                    disabled={unadded.length === 0}
                    onChange={setSelectedPresetId}
                />
                <ButtonControl
                    label={POLLING_UI.addLabel}
                    variant="secondary"
                    size="sm"
                    disabled={unadded.length === 0}
                    onClick={() => {
                        if (!selectedPresetId) return;
                        const preset = availablePresets.find((p) => p.id === selectedPresetId);
                        if (!preset || items.some((it) => it.presetId === preset.id)) return;
                        setSelectedPresetId('');
                        commitItems([
                            ...items,
                            {
                                presetId: preset.id,
                                presetName: preset.name,
                                enabled: true,
                            },
                        ]);
                    }}
                />
            </div>

            <div className="da-polling-list">
                {items.length === 0 ? (
                    <div className="da-polling-empty">
                        {POLLING_UI.emptyHint}
                    </div>
                ) : (
                    items.map((entry, idx) => {
                        const matched = resolvePollingPoolPreset(entry, availablePresets);
                        const rowClasses = [
                            'da-polling-item',
                            !matched
                                ? 'da-polling-item--invalid'
                                : entry.enabled === false
                                  ? 'da-polling-item--disabled'
                                  : '',
                        ]
                            .filter(Boolean)
                            .join(' ');

                        return (
                            <div key={`${entry.presetId}_${idx}`} className={rowClasses}>
                                <SwitchControl
                                    value={entry.enabled !== false}
                                    disabled={!matched}
                                    onChange={(checked) => {
                                        const next = items.map((it, i) =>
                                            i === idx
                                                ? {
                                                      ...it,
                                                      ...(matched
                                                          ? {
                                                                presetId: matched.id,
                                                                presetName: matched.name,
                                                            }
                                                          : {}),
                                                      enabled: checked,
                                                  }
                                                : it
                                        );
                                        commitItems(next);
                                    }}
                                />
                                <div className="da-polling-item__info">
                                    <div className="da-polling-item__name">
                                        {matched
                                            ? matched.name
                                            : `${entry.presetName || entry.presetId}${POLLING_UI.invalidSuffix}`}
                                    </div>
                                    <div className="da-polling-item__preview">
                                        {matched
                                            ? summarizePromptPreset(matched)
                                            : POLLING_UI.invalidPreview}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="da-polling-item__remove"
                                    title={POLLING_UI.removeTitle}
                                    aria-label={POLLING_UI.removeTitle}
                                    onClick={() => {
                                        commitItems(items.filter((_, i) => i !== idx));
                                    }}
                                >
                                    <Icon name="close" size={14} />
                                </button>
                            </div>
                        );
                    })
                )}
            </div>
        </div>
    );
}
