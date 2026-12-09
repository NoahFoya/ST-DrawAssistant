/**
 * 通用提示词条目管理器复合控件 (PromptEntriesManager)。
 *
 * @remarks
 * 负责各提示词通道条目的增删改查、排序与展开编辑：
 * 1. 预设管理：卡片顶部挂载预设工具栏；
 * 2. 工作台容器：嵌入具备深色微内凹的独立工作区，提供无分页纵向列表；
 * 3. 紧凑工具栏：新建条目、单一展开/折叠切换、单一全开/全关切换、搜索与类型筛选；
 * 4. 水平条目行（按注入时序自动排序）：左侧展开箭头与启停开关、标题备注、纯图标触发策略、插入位置下拉、深度 @D、顺序 Order 与右侧复制删除操作；
 * 5. 精简抽屉：第一排关键字与匹配逻辑；第二排正文文本域（支持联想补全与 Token 统计）。
 */

import { type VNode } from 'preact';
import { useState, useRef, useEffect } from 'preact/hooks';
import type {
    PromptInjectionEntry,
    PromptChannelId,
    ActivationTriggerMode,
} from '@types';
import { bindDelegatedTagAutocomplete } from './tag-autocomplete';
import { collectKeywordRegexErrors } from '../../domain';
import { createScopedId } from '../../util/format';
import { Icon } from '../components/icon';
import {
    ButtonControl,
    SelectControl,
    SwitchControl,
    TextInputControl,
    TextareaControl,
} from '../framework';
import { uiCatalog } from '../../config/ui-catalog';

const ENTRIES_UI = uiCatalog.promptsAndMaterials.promptsTab.entriesManager;

export interface WiPositionOption {
    readonly value: number;
    readonly label: string;
    readonly isDepthEnabled: boolean;
    readonly position: 0 | 1 | 2;
    readonly role: 0 | 1 | 2;
}

/** SillyTavern setExtensionPrompt 实际支持的 5 个插入位置枚举 */
export const WI_POSITION_OPTIONS: readonly WiPositionOption[] = [
    { value: 0, label: ENTRIES_UI.positionOptions[0].label, isDepthEnabled: false, position: 2, role: 0 },
    { value: 1, label: ENTRIES_UI.positionOptions[1].label, isDepthEnabled: false, position: 0, role: 0 },
    { value: 40, label: ENTRIES_UI.positionOptions[2].label, isDepthEnabled: true, position: 1, role: 0 },
    { value: 41, label: ENTRIES_UI.positionOptions[3].label, isDepthEnabled: true, position: 1, role: 1 },
    { value: 42, label: ENTRIES_UI.positionOptions[4].label, isDepthEnabled: true, position: 1, role: 2 },
];

/** 从条目的 position 与 role 映射到位置下拉选项值 */
export function resolveWiPositionValue(entry: PromptInjectionEntry): number {
    if (entry.position === 1) {
        return entry.role === 1 ? 41 : entry.role === 2 ? 42 : 40;
    }
    if (entry.position === 2) {
        return 0; // 角色定义前
    }
    return 1; // 角色定义后
}

export interface PromptEntriesManagerProps {
    readonly entries: PromptInjectionEntry[];
    readonly onChange: (nextEntries: PromptInjectionEntry[]) => void;
    readonly channelId: PromptChannelId;
}

/**
 * 按真实生成上下文注入时序比对两条提示词条目：
 * 角色定义前 (pos 2, Order 升序) -> 角色定义后 (pos 0, Order 升序) -> 深度插入 @D (pos 1, Depth 降序，同 Depth 按 Order 升序)。
 * 排序结果中，越靠后的条目在实际组装上下文时越贴近最新一条聊天消息。
 */
function comparePromptEntriesByInjectionSequence(
    a: PromptInjectionEntry,
    b: PromptInjectionEntry
): number {
    const posA = a.position === 0 || a.position === 1 || a.position === 2 ? a.position : 1;
    const posB = b.position === 0 || b.position === 1 || b.position === 2 ? b.position : 1;
    const rankA = posA === 2 ? 0 : posA === 0 ? 1 : 2;
    const rankB = posB === 2 ? 0 : posB === 0 ? 1 : 2;
    if (rankA !== rankB) {
        return rankA - rankB;
    }
    if (posA === 1) {
        const depthA = typeof a.depth === 'number' ? a.depth : 0;
        const depthB = typeof b.depth === 'number' ? b.depth : 0;
        if (depthA !== depthB) {
            return depthB - depthA;
        }
    }
    const orderA = typeof a.order === 'number' ? a.order : 100;
    const orderB = typeof b.order === 'number' ? b.order : 100;
    if (orderA !== orderB) {
        return orderA - orderB;
    }
    return a.id.localeCompare(b.id);
}

export function PromptEntriesManager(props: PromptEntriesManagerProps): VNode {
    const {
        entries,
        onChange,
        channelId,
    } = props;

    // 1. 交互状态
    const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
    const [searchQuery, setSearchQuery] = useState('');
    const [filterMode, setFilterMode] = useState<'all' | 'always' | 'keyword' | 'enabled' | 'disabled'>('all');
    const [numDrafts, setNumDrafts] = useState<Record<string, string>>({});

    const containerRef = useRef<HTMLDivElement | null>(null);

    // 切换预设或外部删除条目后，同步修剪无效展开 ID 与数字草稿
    useEffect(() => {
        const validIds = new Set(entries.map((e) => e.id));
        setExpandedIds((prev) => {
            if (Array.from(prev).every((id) => validIds.has(id))) return prev;
            return new Set(Array.from(prev).filter((id) => validIds.has(id)));
        });
        setNumDrafts((prev) => {
            const keys = Object.keys(prev);
            if (keys.every((k) => validIds.has(k.split(':')[0]))) return prev;
            const next: Record<string, string> = {};
            for (const k of keys) {
                if (validIds.has(k.split(':')[0])) next[k] = prev[k];
            }
            return next;
        });
    }, [entries]);

    // 通道正文仅编辑发往大模型的提示词规则（含 $名称-宏-状态$ 示例文本），禁用下游宏状态诊断且失焦保留 $...$ 原文
    useEffect(() => {
        if (!containerRef.current) return;
        const handle = bindDelegatedTagAutocomplete(
            containerRef.current,
            '.da-wi-textarea',
            { mode: 'lexicon-only', stripMacrosOnBlur: false }
        );
        return () => handle.dispose();
    }, []);

    // 2. 过滤与时序排序（默认按注入上下文时序由早至晚排序，越靠下越贴近最新消息）
    const query = searchQuery.trim().toLowerCase();
    const hasFilter = Boolean(query || filterMode !== 'all');
    const filteredEntries = entries
        .filter((e) => {
            if (filterMode === 'always' && e.triggerMode !== 'always') return false;
            if (filterMode === 'keyword' && e.triggerMode !== 'keyword') return false;
            if (filterMode === 'enabled' && !e.enabled) return false;
            if (filterMode === 'disabled' && e.enabled) return false;
            if (!query) return true;
            return (
                e.name.toLowerCase().includes(query) ||
                (e.keywords || '').toLowerCase().includes(query) ||
                (e.secondaryKeywords || '').toLowerCase().includes(query) ||
                (e.content || '').toLowerCase().includes(query)
            );
        })
        .sort(comparePromptEntriesByInjectionSequence);

    // 批量操作作用域：存在筛选或搜索时仅作用于可见条目；无筛选时作用于全局
    const targetScopeEntries = hasFilter ? filteredEntries : entries;

    // 3. 展开收起与批量状态切换
    const toggleExpand = (id: string) => {
        setExpandedIds((prev) => {
            const next = new Set(prev);
            if (next.has(id)) {
                next.delete(id);
            } else {
                next.add(id);
            }
            return next;
        });
    };

    const isAllExpanded =
        targetScopeEntries.length > 0 &&
        targetScopeEntries.every((e) => expandedIds.has(e.id));
    const toggleAllExpand = () => {
        setExpandedIds((prev) => {
            const next = new Set(prev);
            if (isAllExpanded) {
                targetScopeEntries.forEach((e) => next.delete(e.id));
            } else {
                targetScopeEntries.forEach((e) => next.add(e.id));
            }
            return next;
        });
    };

    const isAllEnabled =
        targetScopeEntries.length > 0 &&
        targetScopeEntries.every((e) => e.enabled);
    const toggleAllEnabled = () => {
        const nextTargetState = !isAllEnabled;
        const targetIds = new Set(targetScopeEntries.map((e) => e.id));
        const next = entries.map((e) =>
            targetIds.has(e.id) ? { ...e, enabled: nextTargetState } : e
        );
        onChange(next);
    };

    // 4. 基础条目增删改
    const handlePatchEntry = (id: string, patch: Partial<PromptInjectionEntry>) => {
        const next = entries.map((e) => (e.id === id ? { ...e, ...patch } : e));
        onChange(next);
    };

    const createUniqueEntryId = (): string => {
        const existing = new Set(entries.map((e) => e.id));
        let candidate = createScopedId('entry');
        while (existing.has(candidate)) {
            candidate = createScopedId('entry');
        }
        return candidate;
    };

    const handleNumericInput = (
        entryId: string,
        field: 'depth' | 'order' | 'scanDepth',
        rawValue: string,
        min: number,
        max: number
    ) => {
        const draftKey = `${entryId}:${field}`;
        setNumDrafts((prev) => ({ ...prev, [draftKey]: rawValue }));
        const trimmed = rawValue.trim();
        if (trimmed === '' || !/^-?\d+$/.test(trimmed)) return;
        const parsed = parseInt(trimmed, 10);
        if (Number.isNaN(parsed)) return;
        const clamped = Math.max(min, Math.min(max, parsed));
        handlePatchEntry(entryId, { [field]: clamped } as Partial<PromptInjectionEntry>);
    };

    const handleNumericBlur = (
        entryId: string,
        field: 'depth' | 'order' | 'scanDepth',
        rawValue: string,
        min: number,
        max: number,
        fallback: number
    ) => {
        const draftKey = `${entryId}:${field}`;
        setNumDrafts((prev) => {
            if (!(draftKey in prev)) return prev;
            const next = { ...prev };
            delete next[draftKey];
            return next;
        });
        const trimmed = rawValue.trim();
        if (trimmed === '') {
            handlePatchEntry(entryId, { [field]: fallback } as Partial<PromptInjectionEntry>);
            return;
        }
        const parsed = parseInt(trimmed, 10);
        const clamped = Number.isNaN(parsed) ? fallback : Math.max(min, Math.min(max, parsed));
        handlePatchEntry(entryId, { [field]: clamped } as Partial<PromptInjectionEntry>);
    };

    const handleAddEntry = () => {
        const id = createUniqueEntryId();
        const defaultDepth = channelId === 'vocab' ? 7 : 0;
        const defaultScanDepth = channelId === 'vocab' ? 4 : 2;
        const defaultOrder = (entries.length + 1) * 10;
        const newEntry: PromptInjectionEntry = {
            id,
            name: `提示词条目 #${entries.length + 1}`,
            enabled: true,
            triggerMode: 'always',
            keywords: '',
            secondaryKeywords: '',
            logicType: 'and_any',
            caseSensitive: false,
            matchWholeWords: true,
            scanDepth: defaultScanDepth,
            position: 1,
            depth: defaultDepth,
            role: 0,
            order: defaultOrder,
            content: '',
        };
        const next = [...entries, newEntry];
        onChange(next);
        setExpandedIds((prev) => {
            const nextExpanded = new Set(prev);
            nextExpanded.add(id);
            return nextExpanded;
        });
    };

    const handleCloneEntry = (entry: PromptInjectionEntry) => {
        const newId = createUniqueEntryId();
        const cloned: PromptInjectionEntry = {
            ...entry,
            id: newId,
            name: `${entry.name} (副本)`,
            order: entry.order + 1,
        };
        const idx = entries.findIndex((e) => e.id === entry.id);
        const next = [...entries];
        next.splice(idx + 1, 0, cloned);
        onChange(next);
        setExpandedIds((prev) => {
            const nextExpanded = new Set(prev);
            nextExpanded.add(newId);
            return nextExpanded;
        });
    };

    const handleDeleteEntry = (id: string) => {
        const next = entries.filter((e) => e.id !== id);
        onChange(next);
        setExpandedIds((prev) => {
            if (!prev.has(id)) return prev;
            const nextExpanded = new Set(prev);
            nextExpanded.delete(id);
            return nextExpanded;
        });
    };

    return (
        <div className="da-prompt-entries-manager" ref={containerRef}>
            {/* 内部容器内胆：包裹条目工具栏与条目列表，形成清晰工作台层级 */}
            <div className="da-prompt-entries-inner-container">
                {/* 2.1 左右开阔分布的条目工具栏 */}
                <div className="da-wi-toolbar">
                    <div className="da-wi-toolbar__left">
                        <ButtonControl
                            variant="primary"
                            size="md"
                            icon="plus"
                            label={ENTRIES_UI.toolbar.addLabel}
                            tooltip={ENTRIES_UI.toolbar.addTooltip}
                            className="da-wi-btn--add"
                            onClick={handleAddEntry}
                        />
                        <ButtonControl
                            variant="secondary"
                            size="md"
                            icon="chevronsUpDown"
                            tooltip={ENTRIES_UI.toolbar.expandAllTooltip}
                            ariaLabel={ENTRIES_UI.toolbar.expandAllTooltip}
                            className="da-btn--icon da-wi-btn--icon"
                            onClick={toggleAllExpand}
                        />
                        <ButtonControl
                            variant="secondary"
                            size="md"
                            icon="toggleRight"
                            tooltip={ENTRIES_UI.toolbar.toggleAllTooltip}
                            ariaLabel={ENTRIES_UI.toolbar.toggleAllTooltip}
                            className="da-btn--icon da-wi-btn--icon"
                            onClick={toggleAllEnabled}
                        />
                    </div>

                    <div className="da-wi-toolbar__right">
                        <TextInputControl
                            value={searchQuery}
                            prefixIcon="search"
                            clearable
                            placeholder={ENTRIES_UI.toolbar.searchPlaceholder}
                            className="da-wi-search-wrapper"
                            inputClassName="da-wi-search-input"
                            onChange={setSearchQuery}
                        />
                        <SelectControl
                            className="da-wi-filter-select"
                            value={filterMode}
                            onChange={(val) =>
                                setFilterMode(val as typeof filterMode)
                            }
                            options={[
                                { value: 'all', label: ENTRIES_UI.toolbar.filterOptions.all },
                                { value: 'always', label: ENTRIES_UI.toolbar.filterOptions.always },
                                { value: 'keyword', label: ENTRIES_UI.toolbar.filterOptions.keyword },
                                { value: 'enabled', label: ENTRIES_UI.toolbar.filterOptions.enabled },
                                { value: 'disabled', label: ENTRIES_UI.toolbar.filterOptions.disabled },
                            ]}
                        />
                    </div>
                </div>

                {/* 2.2 表头列标 */}
                <div className="da-wi-header-labels">
                    <span className="da-wi-col-expand-toggle" />
                    <span className="da-wi-col-title">{ENTRIES_UI.headers.title}</span>
                    <span className="da-wi-col-trigger">{ENTRIES_UI.headers.trigger}</span>
                    <span className="da-wi-col-pos">{ENTRIES_UI.headers.position}</span>
                    <span className="da-wi-col-depth">{ENTRIES_UI.headers.depth}</span>
                    <span className="da-wi-col-order">{ENTRIES_UI.headers.order}</span>
                    <span className="da-wi-col-actions">{ENTRIES_UI.headers.actions}</span>
                </div>

                {/* 2.3 条目列表与抽屉 */}
                {filteredEntries.length === 0 ? (
                    <div className="da-wi-empty">
                        {searchQuery
                            ? ENTRIES_UI.empty.noMatch
                            : ENTRIES_UI.empty.emptyPreset}
                    </div>
                ) : (
                    <div className="da-wi-rows-container">
                        {filteredEntries.map((entry) => {
                            const isExpanded = expandedIds.has(entry.id);
                            const wiPosVal = resolveWiPositionValue(entry);
                            const matchedWiOpt = WI_POSITION_OPTIONS.find((o) => o.value === wiPosVal);
                            const isDepthActive = matchedWiOpt?.isDepthEnabled ?? entry.position === 1;
                            const isAlwaysMode = entry.triggerMode === 'always';
                            const alwaysModeHint = ENTRIES_UI.row.alwaysModeHint;
                            const depthVal =
                                numDrafts[`${entry.id}:depth`] ??
                                String(isDepthActive ? entry.depth ?? 0 : 0);
                            const orderVal =
                                numDrafts[`${entry.id}:order`] ?? String(entry.order ?? 100);
                            const scanDepthVal =
                                numDrafts[`${entry.id}:scanDepth`] ??
                                String(entry.scanDepth ?? 2);
                            const mainKwErrors = !isAlwaysMode
                                ? collectKeywordRegexErrors(entry.keywords, { allowPipe: false })
                                : [];
                            const filterKwErrors = !isAlwaysMode
                                ? collectKeywordRegexErrors(entry.secondaryKeywords, {
                                      allowPipe: false,
                                  })
                                : [];

                            return (
                                <div
                                    key={entry.id}
                                    className={`da-wi-entry-wrapper ${isExpanded ? 'is-expanded' : ''} ${
                                        entry.enabled ? 'is-enabled' : 'is-disabled'
                                    }`}
                                >
                                    {/* 水平主行 */}
                                    <div className="da-wi-row">
                                        {/* 展开/收起矢量 ChevronDown 箭头 */}
                                        <button
                                            type="button"
                                            className={`da-wi-toggle-arrow ${isExpanded ? 'is-open' : ''}`}
                                            title={
                                                isExpanded
                                                    ? ENTRIES_UI.row.collapseTooltip
                                                    : ENTRIES_UI.row.expandTooltip
                                            }
                                            onClick={() => toggleExpand(entry.id)}
                                        >
                                            <span>
                                                <Icon name="chevronDown" size={14} />
                                            </span>
                                        </button>

                                        {/* 启停状态胶囊 */}
                                        <button
                                            type="button"
                                            className={`da-wi-enable-pill ${entry.enabled ? 'is-active' : ''}`}
                                            title={
                                                entry.enabled
                                                    ? ENTRIES_UI.row.disableTooltip
                                                    : ENTRIES_UI.row.enableTooltip
                                            }
                                            onClick={() =>
                                                handlePatchEntry(entry.id, {
                                                    enabled: !entry.enabled,
                                                })
                                            }
                                        >
                                            <span className="da-wi-pill-dot" />
                                        </button>

                                        {/* 标题备注输入框 */}
                                        <input
                                            type="text"
                                            className="da-wi-title-input"
                                            placeholder={ENTRIES_UI.row.titlePlaceholder}
                                            value={entry.name}
                                            onInput={(e) =>
                                                handlePatchEntry(entry.id, {
                                                    name: (e.currentTarget as HTMLInputElement).value,
                                                })
                                            }
                                        />

                                        {/* 触发策略下拉 */}
                                        <div className="da-wi-trigger-cell">
                                            <SelectControl
                                                className={`da-wi-trigger-select ${
                                                    isAlwaysMode ? 'mode--always' : 'mode--keyword'
                                                }`}
                                                tooltip={
                                                    isAlwaysMode
                                                        ? ENTRIES_UI.row.triggerAlwaysTooltip
                                                        : ENTRIES_UI.row.triggerKeywordTooltip
                                                }
                                                value={entry.triggerMode || 'keyword'}
                                                onChange={(val) =>
                                                    handlePatchEntry(entry.id, {
                                                        triggerMode: val as ActivationTriggerMode,
                                                    })
                                                }
                                                options={[
                                                    { value: 'always', label: ENTRIES_UI.row.triggerOptions.always },
                                                    { value: 'keyword', label: ENTRIES_UI.row.triggerOptions.keyword },
                                                ]}
                                            />
                                        </div>

                                        {/* 插入位置下拉 */}
                                        <SelectControl
                                            className="da-wi-pos-select"
                                            value={String(wiPosVal)}
                                            onChange={(valStr) => {
                                                const nextVal = Number(valStr);
                                                const opt = WI_POSITION_OPTIONS.find(
                                                    (o) => o.value === nextVal
                                                );
                                                if (!opt) return;
                                                const patch: Partial<PromptInjectionEntry> = {
                                                    position: opt.position,
                                                    role: opt.role,
                                                };
                                                if (!opt.isDepthEnabled) {
                                                    patch.depth = 0;
                                                } else if (
                                                    typeof entry.depth !== 'number' ||
                                                    entry.depth === 0
                                                ) {
                                                    patch.depth = channelId === 'vocab' ? 7 : 0;
                                                }
                                                handlePatchEntry(entry.id, patch);
                                            }}
                                            options={WI_POSITION_OPTIONS.map((opt) => ({
                                                value: String(opt.value),
                                                label: opt.label,
                                            }))}
                                        />

                                        {/* 深度输入框 (联动置灰) */}
                                        <input
                                            type="number"
                                            className={`da-wi-num-input ${!isDepthActive ? 'is-disabled' : ''}`}
                                            min={0}
                                            max={9999}
                                            disabled={!isDepthActive}
                                            value={depthVal}
                                            title={
                                                isDepthActive
                                                    ? '聊天上下文深度 @D'
                                                    : '仅在深度 @D 模式下可用'
                                            }
                                            onInput={(e) =>
                                                handleNumericInput(
                                                    entry.id,
                                                    'depth',
                                                    (e.currentTarget as HTMLInputElement).value,
                                                    0,
                                                    9999
                                                )
                                            }
                                            onBlur={(e) =>
                                                handleNumericBlur(
                                                    entry.id,
                                                    'depth',
                                                    (e.currentTarget as HTMLInputElement).value,
                                                    0,
                                                    9999,
                                                    entry.depth ?? 0
                                                )
                                            }
                                        />

                                        {/* 顺序输入框 */}
                                        <input
                                            type="number"
                                            className="da-wi-num-input"
                                            min={0}
                                            max={9999}
                                            value={orderVal}
                                            title={ENTRIES_UI.row.orderTitle}
                                            onInput={(e) =>
                                                handleNumericInput(
                                                    entry.id,
                                                    'order',
                                                    (e.currentTarget as HTMLInputElement).value,
                                                    0,
                                                    9999
                                                )
                                            }
                                            onBlur={(e) =>
                                                handleNumericBlur(
                                                    entry.id,
                                                    'order',
                                                    (e.currentTarget as HTMLInputElement).value,
                                                    0,
                                                    9999,
                                                    entry.order ?? 100
                                                )
                                            }
                                        />

                                        {/* 行操作按钮 (矢量 SVG 图标) */}
                                        <div className="da-wi-row-actions">
                                            <ButtonControl
                                                variant="ghost"
                                                size="sm"
                                                icon="copy"
                                                tooltip={ENTRIES_UI.row.duplicateTooltip}
                                                ariaLabel={ENTRIES_UI.row.duplicateTooltip}
                                                className="da-btn--icon"
                                                onClick={() => handleCloneEntry(entry)}
                                            />
                                            <ButtonControl
                                                variant="ghost"
                                                size="sm"
                                                icon="trash"
                                                tooltip={ENTRIES_UI.row.deleteTooltip}
                                                ariaLabel={ENTRIES_UI.row.deleteTooltip}
                                                className="da-btn--icon da-btn--danger"
                                                onClick={() => handleDeleteEntry(entry.id)}
                                            />
                                        </div>
                                    </div>

                                    {/* 展开抽屉：仅保留第一排关键字行与第二排正文文本域 */}
                                    {isExpanded && (
                                        <div className="da-wi-drawer">
                                            {/* 第一排：主关键词 + 匹配逻辑 + 次要关键词 (过滤) */}
                                            <div className="da-wi-drawer__row da-wi-drawer__keywords-block">
                                                <div className="da-wi-field da-wi-field--main-kw">
                                                    <label className="da-wi-label">
                                                        {ENTRIES_UI.drawer.primaryKeywordsLabel}
                                                    </label>
                                                    <TextInputControl
                                                        value={entry.keywords || ''}
                                                        placeholder={ENTRIES_UI.drawer.primaryKeywordsPlaceholder}
                                                        disabled={isAlwaysMode}
                                                        invalid={mainKwErrors.length > 0}
                                                        tooltip={
                                                            isAlwaysMode
                                                                ? alwaysModeHint
                                                                : undefined
                                                        }
                                                        inputClassName="da-wi-drawer-input"
                                                        onChange={(val) =>
                                                            handlePatchEntry(entry.id, {
                                                                keywords: val,
                                                            })
                                                        }
                                                    />
                                                    {mainKwErrors.length > 0 && (
                                                        <div className="da-wi-field-error">
                                                            {mainKwErrors[0]}
                                                        </div>
                                                    )}
                                                </div>

                                                <div className="da-wi-field da-wi-field--logic">
                                                    <label className="da-wi-label">
                                                        {ENTRIES_UI.drawer.logicLabel}
                                                    </label>
                                                    <SelectControl
                                                        className="da-wi-drawer-select"
                                                        value={entry.logicType || 'and_any'}
                                                        disabled={isAlwaysMode}
                                                        tooltip={isAlwaysMode ? alwaysModeHint : undefined}
                                                        onChange={(val) =>
                                                            handlePatchEntry(entry.id, {
                                                                logicType: val as PromptInjectionEntry['logicType'],
                                                            })
                                                        }
                                                        options={[
                                                            { value: 'and_any', label: ENTRIES_UI.drawer.logicOptions.and_any },
                                                            { value: 'and_all', label: ENTRIES_UI.drawer.logicOptions.and_all },
                                                            { value: 'not_any', label: ENTRIES_UI.drawer.logicOptions.not_any },
                                                        ]}
                                                    />
                                                </div>

                                                <div className="da-wi-field da-wi-field--filter-kw">
                                                    <label className="da-wi-label">
                                                        {ENTRIES_UI.drawer.secondaryKeywordsLabel}
                                                    </label>
                                                    <TextInputControl
                                                        value={entry.secondaryKeywords || ''}
                                                        placeholder={ENTRIES_UI.drawer.secondaryKeywordsPlaceholder}
                                                        disabled={isAlwaysMode}
                                                        invalid={filterKwErrors.length > 0}
                                                        tooltip={
                                                            isAlwaysMode
                                                                ? alwaysModeHint
                                                                : undefined
                                                        }
                                                        inputClassName="da-wi-drawer-input"
                                                        onChange={(val) =>
                                                            handlePatchEntry(entry.id, {
                                                                secondaryKeywords: val,
                                                            })
                                                        }
                                                    />
                                                    {filterKwErrors.length > 0 && (
                                                        <div className="da-wi-field-error">
                                                            {filterKwErrors[0]}
                                                        </div>
                                                    )}
                                                </div>
                                            </div>

                                            {/* 触发微调栏：扫描深度、区分大小写、全词匹配 */}
                                            <div className="da-wi-drawer__options-row">
                                                <div
                                                    className={`da-wi-option-item ${isAlwaysMode ? 'is-disabled' : ''}`}
                                                    title={
                                                        isAlwaysMode
                                                            ? alwaysModeHint
                                                            : ENTRIES_UI.drawer.scanDepthTooltip
                                                    }
                                                >
                                                    <span className="da-wi-label">
                                                        {ENTRIES_UI.drawer.scanDepthLabel}
                                                    </span>
                                                    <input
                                                        type="number"
                                                        min={0}
                                                        max={50}
                                                        className="da-wi-drawer-input da-wi-drawer-input--num"
                                                        value={scanDepthVal}
                                                        disabled={isAlwaysMode}
                                                        onInput={(e) =>
                                                            handleNumericInput(
                                                                entry.id,
                                                                'scanDepth',
                                                                (
                                                                    e.currentTarget as HTMLInputElement
                                                                ).value,
                                                                0,
                                                                50
                                                            )
                                                        }
                                                        onBlur={(e) =>
                                                            handleNumericBlur(
                                                                entry.id,
                                                                'scanDepth',
                                                                (
                                                                    e.currentTarget as HTMLInputElement
                                                                ).value,
                                                                0,
                                                                50,
                                                                entry.scanDepth ?? 2
                                                            )
                                                        }
                                                    />
                                                    <span className="da-wi-option-unit">
                                                        {ENTRIES_UI.drawer.scanDepthUnit}
                                                    </span>
                                                </div>

                                                <label
                                                    className={`da-wi-option-switch ${isAlwaysMode ? 'is-disabled' : ''}`}
                                                    title={isAlwaysMode ? alwaysModeHint : undefined}
                                                >
                                                    <SwitchControl
                                                        value={Boolean(entry.caseSensitive)}
                                                        disabled={isAlwaysMode}
                                                        onChange={(checked) =>
                                                            handlePatchEntry(entry.id, {
                                                                caseSensitive: checked,
                                                            })
                                                        }
                                                    />
                                                    <span className="da-wi-label">
                                                        {ENTRIES_UI.drawer.caseSensitiveLabel}
                                                    </span>
                                                </label>

                                                <label
                                                    className={`da-wi-option-switch ${isAlwaysMode ? 'is-disabled' : ''}`}
                                                    title={
                                                        isAlwaysMode
                                                            ? alwaysModeHint
                                                            : ENTRIES_UI.drawer.matchWholeWordsTooltip
                                                    }
                                                >
                                                    <SwitchControl
                                                        value={Boolean(entry.matchWholeWords)}
                                                        disabled={isAlwaysMode}
                                                        onChange={(checked) =>
                                                            handlePatchEntry(entry.id, {
                                                                matchWholeWords: checked,
                                                            })
                                                        }
                                                    />
                                                    <span className="da-wi-label">
                                                        {ENTRIES_UI.drawer.matchWholeWordsLabel}
                                                    </span>
                                                </label>
                                            </div>

                                            {/* 第二排：正文编辑区 + Token 与字符数实时统计 */}
                                            <div className="da-wi-drawer__textarea-wrapper">
                                                <div className="da-wi-drawer__textarea-header">
                                                    <span className="da-wi-content-title">
                                                        {ENTRIES_UI.drawer.contentTitle}
                                                    </span>
                                                    <div className="da-wi-textarea-stats">
                                                        <span className="da-wi-stat-badge">
                                                            (Token: ~{Math.ceil((entry.content || '').length / 4)})
                                                        </span>
                                                        <span className="da-wi-stat-badge">
                                                            (字符数: {(entry.content || '').length})
                                                        </span>
                                                    </div>
                                                </div>
                                                <TextareaControl
                                                    className="da-wi-textarea"
                                                    rows={5}
                                                    placeholder={ENTRIES_UI.drawer.contentPlaceholder}
                                                    value={entry.content || ''}
                                                    onChange={(val) =>
                                                        handlePatchEntry(entry.id, {
                                                            content: val,
                                                        })
                                                    }
                                                />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}
