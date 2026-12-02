/**
 * 共享会话素材导入条、启用规则行与规则列表组件 (`SessionActivationList`)。
 *
 * @remarks
 * 统一「素材管理 -> 启用设置」(`ActivationPanel`) 与「悬浮球快捷面板 -> 素材管理」(`QuickMaterialsTab`) 的
 * 全局预设导入条、启用开关（SwitchControl）与触发模式分段选择器（统一 `size="sm"`）。
 */

import type { ComponentChildren, VNode } from 'preact';
import { useState } from 'preact/hooks';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import type { ResolvedSessionMaterialItem } from '../../store';
import {
    ButtonControl,
    SegmentedControlView,
    SelectControl,
    SwitchControl,
} from '../framework';
import { uiCatalog } from '../../config/ui-catalog';

const ROW_ACTIONS_UI = uiCatalog.promptsAndMaterials.materialsTab.activationPanel.rowActions;

export interface SessionImportBarProps<T extends CharacterPresetData | OutfitPresetData> {
    readonly globalPresets: ReadonlyArray<PresetItem<T>>;
    readonly selectPlaceholder: string;
    readonly emptyPlaceholder: string;
    readonly addButtonLabel: string;
    readonly addButtonTooltip?: string;
    readonly variant?: 'standard' | 'compact';
    readonly extraButtons?: ComponentChildren;
    readonly onImport: (globalId: string) => Promise<void> | void;
}

/**
 * 共享全局预设导入至当前会话的工具条。
 */
export function SessionImportBar<T extends CharacterPresetData | OutfitPresetData>(
    props: SessionImportBarProps<T>
): VNode {
    const {
        globalPresets,
        selectPlaceholder,
        emptyPlaceholder,
        addButtonLabel,
        addButtonTooltip,
        variant = 'standard',
        extraButtons,
        onImport,
    } = props;

    const [selectedId, setSelectedId] = useState<string>('');
    const isCompact = variant === 'compact';

    const handleAdd = () => {
        if (!selectedId) return;
        const targetId = selectedId;
        setSelectedId('');
        void onImport(targetId);
    };

    const selectEl = (
        <SelectControl
            value={selectedId}
            isPlaceholder={!selectedId}
            disabled={globalPresets.length === 0}
            options={[
                {
                    label: globalPresets.length === 0 ? emptyPlaceholder : selectPlaceholder,
                    value: '',
                },
                ...globalPresets.map((preset) => ({
                    label: preset.name || preset.data?.name || preset.id,
                    value: preset.id,
                })),
            ]}
            onChange={(val) => setSelectedId(val)}
        />
    );

    const addBtn = (
        <ButtonControl
            size="sm"
            variant="secondary"
            label={addButtonLabel}
            disabled={!selectedId}
            tooltip={addButtonTooltip}
            onClick={handleAdd}
        />
    );

    if (isCompact) {
        return (
            <div className="da-fqp-import-bar">
                {selectEl}
                {addBtn}
                {extraButtons}
            </div>
        );
    }

    return (
        <div className="da-activation-import-bar">
            <div className="da-activation-import-bar__select">{selectEl}</div>
            <div className="da-activation-import-bar__buttons">
                {addBtn}
                {extraButtons}
            </div>
        </div>
    );
}

export interface SessionRuleRowProps {
    readonly displayName: string;
    readonly enabled: boolean;
    readonly triggerMode: ActivationTriggerMode;
    readonly variant?: 'standard' | 'compact';
    readonly actions?: ComponentChildren;
    readonly onToggleEnabled: (enabled: boolean) => void;
    readonly onChangeTriggerMode: (mode: ActivationTriggerMode) => void;
}

/**
 * 共享会话素材单行启用规则控件（开关 + 名称 + 关键词/常驻 `size="sm"` 分段器 + 可选行末操作）。
 */
export function SessionRuleRow(props: SessionRuleRowProps): VNode {
    const {
        displayName,
        enabled,
        triggerMode,
        variant = 'standard',
        actions,
        onToggleEnabled,
        onChangeTriggerMode,
    } = props;

    const isCompact = variant === 'compact';
    const rowClass = isCompact ? 'da-fqp-item-row' : 'da-activation-row';
    const leftClass = isCompact ? 'da-fqp-item-row__left' : 'da-activation-row__left';
    const nameClass = isCompact ? 'da-fqp-item-row__name' : 'da-activation-name';
    const rightClass = isCompact ? 'da-fqp-item-row__right' : 'da-activation-row__right';

    const rowContent = (
        <div className={rowClass}>
            <div className={leftClass}>
                <SwitchControl
                    value={enabled}
                    onChange={(checked) => onToggleEnabled(checked)}
                />
                <span className={nameClass} title={displayName}>
                    {displayName}
                </span>
            </div>

            <div className={rightClass}>
                <SegmentedControlView
                    size="sm"
                    value={triggerMode}
                    options={[
                        { value: 'keyword', label: ROW_ACTIONS_UI.triggerModeOptions.keyword },
                        { value: 'always', label: ROW_ACTIONS_UI.triggerModeOptions.always },
                    ]}
                    onChange={(val) =>
                        onChangeTriggerMode(val === 'always' ? 'always' : 'keyword')
                    }
                />
                {actions && <div className="da-activation-row__actions">{actions}</div>}
            </div>
        </div>
    );

    if (isCompact) {
        return rowContent;
    }

    return <div className="da-activation-item-block">{rowContent}</div>;
}

export interface SessionActivationListProps<T extends CharacterPresetData | OutfitPresetData> {
    readonly entries: ReadonlyArray<ResolvedSessionMaterialItem<T>>;
    readonly emptyText: string;
    readonly variant?: 'standard' | 'compact';
    readonly getDisplayName?: (entry: ResolvedSessionMaterialItem<T>) => string;
    readonly renderActions?: (entry: ResolvedSessionMaterialItem<T>) => ComponentChildren;
    readonly onUpdateRule: (
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ) => void;
}

/**
 * 共享会话素材启用规则列表组件。
 */
export function SessionActivationList<T extends CharacterPresetData | OutfitPresetData>(
    props: SessionActivationListProps<T>
): VNode {
    const {
        entries,
        emptyText,
        variant = 'standard',
        getDisplayName,
        renderActions,
        onUpdateRule,
    } = props;

    const isCompact = variant === 'compact';

    if (entries.length === 0) {
        return (
            <div className={isCompact ? 'da-fqp-empty' : 'da-empty-hint da-empty-hint--compact'}>
                {emptyText}
            </div>
        );
    }

    const items = entries.map((entry) => {
        const enabled = Boolean(entry.rule?.enabled);
        const triggerMode: ActivationTriggerMode =
            entry.rule?.triggerMode === 'always' ? 'always' : 'keyword';
        const displayName = getDisplayName
            ? getDisplayName(entry)
            : entry.item.name || '(未命名)';

        return (
            <SessionRuleRow
                key={entry.id}
                variant={variant}
                displayName={displayName}
                enabled={enabled}
                triggerMode={triggerMode}
                actions={renderActions?.(entry)}
                onToggleEnabled={(nextEnabled) =>
                    onUpdateRule(entry.id, { enabled: nextEnabled, triggerMode })
                }
                onChangeTriggerMode={(nextMode) =>
                    onUpdateRule(entry.id, { triggerMode: nextMode })
                }
            />
        );
    });

    if (isCompact) {
        return <>{items}</>;
    }

    return <div className="da-activation-list">{items}</div>;
}
