/**
 * 提示词预设轮询候选池管理组件 (PromptPollingManager)。
 *
 * @remarks
 * 基于 Preact JSX 实现，供各生图服务视图在「提示词预设 = 使用轮询」时共享复用：
 * 1. 顶部工具栏：支持一键添加全部当前服务预设、全部启用/停用、清空候选池；
 * 2. 添加行：通过下拉框选择提示词预设并添加至当前绘画预设的专属轮询池；
 * 3. 条目列表：展示每项预设的启用开关、名称、正向前缀摘要及失效警示，支持单项移除。
 */

import type { VNode } from 'preact';
import type { PresetItem, PromptPollingPoolItem, PromptPresetData } from '@types';
import type { BadgeVariant, Disposable } from '../types';
import { ButtonControl, SelectControl, SwitchControl } from '../framework/controls';
import { PreactUIComponent } from '../framework/preact-adapter';
import { renderIcon } from '../components/icons';
import { normalizePresetNameKey } from '../../domain';

export interface PromptPollingManagerOptions {
    /** 当前服务可用的全部提示词预设列表 */
    availablePresets: PresetItem<PromptPresetData>[];
    /** 当前绘画预设保存的轮询池条目列表 */
    initialItems?: PromptPollingPoolItem[];
    /** 候选池内容变更回调 */
    onChange?: (items: PromptPollingPoolItem[]) => void;
    /** 是否嵌入在独立弹窗等外层容器中（启用后隐藏外框、冗余标题与顶栏清空按钮） */
    embedded?: boolean;
    /** 附加类名 */
    className?: string;
}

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
            managerLabel: `未指定池 · 自动轮询全部 (${availablePresets.length} 项)`,
            entryLabel: `默认轮询全部 (${availablePresets.length})`,
            badgeVariant: 'neutral',
        };
    }

    if (validEnabledCount === 0) {
        return {
            validEnabledCount: 0,
            hasInvalidEntries,
            isInvalid: true,
            managerLabel: '已配置但无启用项 (将拦截生成)',
            entryLabel: '无可用启用项',
            badgeVariant: 'danger',
        };
    }

    return {
        validEnabledCount,
        hasInvalidEntries,
        isInvalid: false,
        managerLabel: `已启用 ${validEnabledCount} / ${list.length} 项${hasInvalidEntries ? ' · 含失效项' : ''}`,
        entryLabel: `已启用 ${validEnabledCount} / ${list.length} 项${hasInvalidEntries ? ' (含失效)' : ''}`,
        badgeVariant: hasInvalidEntries ? 'warning' : 'primary',
    };
}

/** 截断提示词摘要文本，避免长串画师标签撑破条目行 */
function summarizePromptPreset(preset?: PresetItem<PromptPresetData>): string {
    if (!preset?.data) return '';
    const prefix = (preset.data.positivePrefix || '').trim();
    const suffix = (preset.data.positiveSuffix || '').trim();
    const preview = prefix || suffix;
    if (!preview) return '空模板（仅基础设置）';
    return preview.length > 68 ? `${preview.slice(0, 65)}...` : preview;
}

export interface PromptPollingManagerViewProps {
    availablePresets: readonly PresetItem<PromptPresetData>[];
    items: readonly PromptPollingPoolItem[];
    selectedPresetId: string;
    embedded?: boolean;
    onSelectPreset: (presetId: string) => void;
    onAddSelected: () => void;
    onAddAll: () => void;
    onToggleAll: () => void;
    onClear: () => void;
    onToggleItem: (idx: number, matched: PresetItem<PromptPresetData> | undefined, checked: boolean) => void;
    onRemoveItem: (idx: number) => void;
}

export function PromptPollingManagerView(props: PromptPollingManagerViewProps): VNode {
    const {
        availablePresets,
        items,
        selectedPresetId,
        embedded = false,
        onSelectPreset,
        onAddSelected,
        onAddAll,
        onToggleAll,
        onClear,
        onToggleItem,
        onRemoveItem,
    } = props;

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

    return (
        <>
            <div className="da-polling-header">
                <div className="da-polling-title-wrap">
                    {!embedded && <span className="da-polling-title">轮询候选池</span>}
                    <span className={badgeClass}>{summary.managerLabel}</span>
                </div>
                <div className="da-polling-quick-actions">
                    <ButtonControl
                        label="添加全部"
                        variant="secondary"
                        size="sm"
                        disabled={unadded.length === 0}
                        onClick={onAddAll}
                    />
                    <ButtonControl
                        label="全启/全停"
                        variant="ghost"
                        size="sm"
                        disabled={items.length === 0}
                        onClick={onToggleAll}
                    />
                    {!embedded && (
                        <ButtonControl
                            label="清空"
                            variant="ghost"
                            size="sm"
                            disabled={items.length === 0}
                            onClick={onClear}
                        />
                    )}
                </div>
            </div>

            <div className="da-polling-add-bar">
                <SelectControl
                    value={selectedPresetId}
                    placeholder="选择提示词预设加入轮询池..."
                    options={addOptions}
                    disabled={unadded.length === 0}
                    onChange={onSelectPreset}
                />
                <ButtonControl
                    label="添加"
                    variant="secondary"
                    size="sm"
                    disabled={unadded.length === 0}
                    onClick={onAddSelected}
                />
            </div>

            <div className="da-polling-list">
                {items.length === 0 ? (
                    <div className="da-polling-empty">
                        当前候选池为空：生图时将从当前服务的全部提示词预设中随机抽取。点击上方「添加全部」或下拉添加，即可像 LoRA 一样逐项勾选或停用特定画师串。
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
                                    onChange={(checked) => onToggleItem(idx, matched, checked)}
                                />
                                <div className="da-polling-item__info">
                                    <div className="da-polling-item__name">
                                        {matched
                                            ? matched.name
                                            : `${entry.presetName || entry.presetId} (预设已删除/失效)`}
                                    </div>
                                    <div className="da-polling-item__preview">
                                        {matched
                                            ? summarizePromptPreset(matched)
                                            : '该提示词预设已不存在，建议移除或重新载入本地预设'}
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    className="da-polling-item__remove"
                                    title="从轮询池移除"
                                    aria-label="从轮询池移除"
                                    onClick={() => onRemoveItem(idx)}
                                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 14) }}
                                />
                            </div>
                        );
                    })
                )}
            </div>
        </>
    );
}

export class PromptPollingManager extends PreactUIComponent implements Disposable {
    private availablePresets: PresetItem<PromptPresetData>[] = [];
    private items: PromptPollingPoolItem[] = [];
    private selectedPresetId = '';
    private readonly embedded: boolean;
    private readonly onChangeCallback?: (items: PromptPollingPoolItem[]) => void;

    public constructor(options: PromptPollingManagerOptions) {
        const embedded = Boolean(options.embedded);
        super(
            'div',
            [
                'da-polling-panel',
                embedded ? 'da-polling-panel--embedded' : '',
                options.className,
            ]
                .filter(Boolean)
                .join(' ')
        );
        this.availablePresets = Array.isArray(options.availablePresets)
            ? [...options.availablePresets]
            : [];
        this.items = Array.isArray(options.initialItems)
            ? options.initialItems.map((it) => ({ ...it }))
            : [];
        this.embedded = embedded;
        this.onChangeCallback = options.onChange;

        this.mountPreact();
    }

    /** 同步最新可用提示词列表与已绑定池数据（静默刷新不回传 onChange） */
    public sync(
        availablePresets: PresetItem<PromptPresetData>[],
        items: PromptPollingPoolItem[] | undefined
    ): void {
        const nextPresets = Array.isArray(availablePresets) ? [...availablePresets] : [];
        const nextItems = Array.isArray(items) ? items.map((it) => ({ ...it })) : [];

        const samePresets =
            nextPresets.length === this.availablePresets.length &&
            nextPresets.every(
                (p, idx) =>
                    p.id === this.availablePresets[idx]?.id &&
                    p.name === this.availablePresets[idx]?.name &&
                    p.data?.positivePrefix === this.availablePresets[idx]?.data?.positivePrefix &&
                    p.data?.positiveSuffix === this.availablePresets[idx]?.data?.positiveSuffix
            );
        const sameItems =
            nextItems.length === this.items.length &&
            nextItems.every(
                (it, idx) =>
                    it.presetId === this.items[idx]?.presetId &&
                    it.enabled === this.items[idx]?.enabled &&
                    it.presetName === this.items[idx]?.presetName
            );

        if (samePresets && sameItems) {
            return;
        }

        this.availablePresets = nextPresets;
        this.items = nextItems;
        this.selectedPresetId = '';
        this.requestUpdate();
    }

    /** 获取当前候选池条目快照 */
    public getItems(): PromptPollingPoolItem[] {
        return this.items.map((it) => ({ ...it }));
    }

    /** 替换当前候选池条目并刷新界面（不触发 onChange） */
    public setItems(items: PromptPollingPoolItem[]): void {
        this.items = Array.isArray(items) ? items.map((it) => ({ ...it })) : [];
        this.selectedPresetId = '';
        this.requestUpdate();
    }

    private emitChange(): void {
        const snapshot = this.items.map((it) => ({ ...it }));
        this.requestUpdate();
        this.onChangeCallback?.(snapshot);
    }

    private handleAddSelected(): void {
        const targetId = this.selectedPresetId;
        if (!targetId) return;
        const preset = this.availablePresets.find((p) => p.id === targetId);
        if (!preset) return;
        if (this.items.some((it) => it.presetId === preset.id)) return;

        this.items.push({
            presetId: preset.id,
            presetName: preset.name,
            enabled: true,
        });
        this.selectedPresetId = '';
        this.emitChange();
    }

    private handleAddAll(): void {
        if (this.availablePresets.length === 0) return;
        const existingIds = new Set(this.items.map((it) => it.presetId));
        let changed = false;
        for (const preset of this.availablePresets) {
            if (!existingIds.has(preset.id)) {
                this.items.push({
                    presetId: preset.id,
                    presetName: preset.name,
                    enabled: true,
                });
                existingIds.add(preset.id);
                changed = true;
            }
        }
        if (changed) {
            this.selectedPresetId = '';
            this.emitChange();
        }
    }

    private handleToggleAll(): void {
        if (this.items.length === 0) return;
        const allEnabled = this.items.every((it) => it.enabled !== false);
        this.items = this.items.map((it) => ({
            ...it,
            enabled: !allEnabled,
        }));
        this.emitChange();
    }

    private handleClear(): void {
        if (this.items.length === 0) return;
        this.items = [];
        this.selectedPresetId = '';
        this.emitChange();
    }

    protected renderContent(): VNode {
        return (
            <PromptPollingManagerView
                availablePresets={this.availablePresets}
                items={this.items}
                selectedPresetId={this.selectedPresetId}
                embedded={this.embedded}
                onSelectPreset={(presetId) => {
                    this.selectedPresetId = presetId;
                    this.requestUpdate();
                }}
                onAddSelected={() => this.handleAddSelected()}
                onAddAll={() => this.handleAddAll()}
                onToggleAll={() => this.handleToggleAll()}
                onClear={() => this.handleClear()}
                onToggleItem={(idx, matched, checked) => {
                    const current = this.items[idx];
                    if (!current) return;
                    this.items[idx] = {
                        ...current,
                        ...(matched ? { presetId: matched.id, presetName: matched.name } : {}),
                        enabled: checked,
                    };
                    this.emitChange();
                }}
                onRemoveItem={(idx) => {
                    this.items.splice(idx, 1);
                    this.selectedPresetId = '';
                    this.emitChange();
                }}
            />
        );
    }
}
