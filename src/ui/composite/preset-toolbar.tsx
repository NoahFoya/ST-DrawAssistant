/**
 * 预设管理工具栏 (PresetToolbar)。
 *
 * @remarks
 * 基于 Preact JSX 组合预设受控下拉框与 8 项标准图标操作（保存、另存为、重命名、重置、导入、导出、批量导出、删除）：
 * 1. 状态感知响应：配置脏状态驱动保存高亮、重置使能与下拉框脏指示；
 * 2. 未保存修改确认：由 `onAction` 返回 `false` 或 `Promise<false>` 时自动回退选中项；
 * 3. 规范文件导入：支持多选及合集 JSON 批量导入，并触发解析回调。
 */

import type { VNode } from 'preact';
import { useRef } from 'preact/hooks';
import type { SelectOption } from '../types';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { ButtonControl, SelectControl } from '../framework/controls';

/** 预设操作动作类型 */
export type PresetActionType =
    | 'select'
    | 'new'
    | 'save'
    | 'saveAs'
    | 'rename'
    | 'import'
    | 'export'
    | 'exportAll'
    | 'reset'
    | 'delete';

/** 预设条目数据结构 */
export interface PresetToolbarItem {
    /** 预设唯一标识 */
    id: string;
    /** 预设展示名称 */
    name: string;
}

/** 预设工具栏组件属性 */
export interface PresetToolbarProps {
    /** 预设列表 */
    presets: PresetToolbarItem[];
    /** 当前激活的预设 ID */
    activePresetId: string;
    /** 是否处于未保存脏状态 */
    dirty?: boolean;
    /** 脏状态悬停提示 */
    dirtyHint?: string;
    /** 操作事件回调函数（返回 false 或 Promise<false> 可阻止 select 切换并回退） */
    onAction?: (
        action: PresetActionType,
        presetId: string
    ) => void | boolean | Promise<void | boolean>;
    /** 批量/多文件导入自定义解析回调 */
    onImportFiles?: (files: File[]) => void;
    /** 是否显示独立的「新建空白预设」按钮（与「另存为副本」区分，默认 false 保持兼容） */
    showNewButton?: boolean;
    /** 独立「新建空白预设」按钮悬停提示 */
    newButtonTooltip?: string;
    /** 附加 CSS 类名 */
    className?: string;
}

const toolbarCopy = uiCatalog.providers.shared.presetToolbar;

/** 将内部预设列表映射为 SelectControl 所需的选项列表 */
export function buildPresetToolbarOptions(
    items: PresetToolbarItem[],
    activeId: string
): SelectOption[] {
    if (items.length === 0) {
        if (activeId) {
            return [{ label: activeId, value: activeId }];
        }
        return [{ label: toolbarCopy.emptySelectLabel, value: '' }];
    }
    const options: SelectOption[] = items.map((p) => ({
        label: p.name,
        value: p.id,
    }));
    if (activeId && !items.some((p) => p.id === activeId)) {
        options.unshift({
            label: activeId,
            value: activeId,
        });
    }
    return options;
}

export function PresetToolbar(props: PresetToolbarProps): VNode {
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const activeId = props.activePresetId || '';
    const isDirty = Boolean(props.dirty);
    const hasActive = Boolean(activeId && props.presets.some((p) => p.id === activeId));
    const isInvalid = Boolean(activeId && !props.presets.some((p) => p.id === activeId));
    const selectTooltip = isInvalid
        ? formatUiText(toolbarCopy.invalidSelectTemplate, { id: activeId })
        : props.dirtyHint || (isDirty ? toolbarCopy.dirtySelectTooltip : '');

    const options = buildPresetToolbarOptions(props.presets, activeId);
    const rootClass = ['da-preset-toolbar', props.className || ''].filter(Boolean).join(' ');
    const selectWrapperClass = ['da-preset-select-wrapper', isDirty ? 'is-dirty' : '']
        .filter(Boolean)
        .join(' ');

    const emitAction = (action: PresetActionType, targetId = activeId) => {
        return props.onAction?.(action, targetId);
    };

    return (
        <div className={rootClass}>
            <div className="da-preset-toolbar-left">
                <div className={selectWrapperClass} title={selectTooltip}>
                    <SelectControl
                        value={activeId}
                        options={options}
                        dirty={isDirty}
                        invalid={isInvalid}
                        tooltip={selectTooltip}
                        onChange={(newId) => emitAction('select', newId)}
                    />
                </div>
            </div>

            <div className="da-preset-toolbar-right">
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.save}
                    className={`da-preset-btn--save${isDirty ? ' is-dirty' : ''}`}
                    icon="save"
                    disabled={!hasActive && props.presets.length > 0 && !isDirty}
                    onClick={() => void emitAction('save')}
                />
                {props.showNewButton && (
                    <ButtonControl
                        variant="icon"
                        tooltip={props.newButtonTooltip || toolbarCopy.actions.new}
                        className="da-preset-btn--new"
                        icon="plus"
                        onClick={() => void emitAction('new')}
                    />
                )}
                <ButtonControl
                    variant="icon"
                    tooltip={props.showNewButton ? toolbarCopy.actions.copySaveAs : toolbarCopy.actions.saveAs}
                    className="da-preset-btn--save-as"
                    icon={props.showNewButton ? 'copy' : 'plus'}
                    disabled={props.showNewButton ? !hasActive : false}
                    onClick={() => void emitAction('saveAs')}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.rename}
                    icon="edit"
                    disabled={!hasActive}
                    onClick={() => void emitAction('rename')}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.reset}
                    icon="refresh"
                    disabled={!hasActive || !isDirty}
                    onClick={() => void emitAction('reset')}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.import}
                    icon="fileImport"
                    onClick={() => fileInputRef.current?.click()}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.export}
                    icon="fileExport"
                    disabled={!hasActive}
                    onClick={() => void emitAction('export')}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.exportAll}
                    icon="batchExport"
                    disabled={props.presets.length === 0}
                    onClick={() => void emitAction('exportAll')}
                />
                <ButtonControl
                    variant="icon"
                    tooltip={toolbarCopy.actions.delete}
                    className="da-preset-btn--danger"
                    icon="trash"
                    disabled={!hasActive}
                    onClick={() => void emitAction('delete')}
                />
                <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    multiple={true}
                    className="da-hidden"
                    onChange={(e) => {
                        const inputEl = e.currentTarget as HTMLInputElement;
                        const files = inputEl.files ? Array.from(inputEl.files) : [];
                        if (files.length > 0) {
                            if (props.onImportFiles) {
                                props.onImportFiles(files);
                            } else {
                                void emitAction('import');
                            }
                            inputEl.value = '';
                        }
                    }}
                />
            </div>
        </div>
    );
}
