/**
 * LoRA 动态管理复合组件 (LoraManagerView)。
 *
 * @remarks
 * 基于 Preact JSX 实现生图任务中 LoRA 模型的检索联想选择、挂载与三权重（Model / CLIP / Trigger）配置：
 * 1. 顶部能力说明：标注各后端自动适配策略与 WeiLin 触发词权重适用条件；
 * 2. 检索联想添加栏：仅支持从已同步的服务端模型列表中联想筛选并选择，不支持手动添加未知模型；
 * 3. 无数量上限：不限制挂载的 LoRA 数量；
 * 4. 条目卡片列表：展示统一静态权重摘要、启用/停用开关、常驻/关键词触发切换、移除按钮及三列权重步进器。
 */

import { render, type VNode } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ActivationTriggerMode } from '@types';
import {
    BadgeView,
    ButtonControl,
    CardView,
    NumberInputControl,
    SegmentedControlView,
    SwitchControl,
} from '../framework/controls';
import { renderIcon } from '../components/icons';
import { overlayStack } from '../framework/overlay-stack';
import { computeAnchoredPosition, viewportService } from '../layout/viewport';
import { collectKeywordRegexErrors } from '../../pipeline/material-definitions';
import { DEFAULT_LORA_WEIGHTS, formatLoraWeightSummary } from '../../domain/lora/lora-syntax';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { attachTagAutocomplete } from './tag-autocomplete';

/** 单个已挂载 LoRA 条目数据模型 */
export interface LoraEntryItem {
    readonly id: string;
    /** 启用状态，关闭时条目停用，生图处理时忽略该项 */
    enabled: boolean;
    /** 模型文件名或标识符 (如 "anime_v2.safetensors") */
    modelName: string;
    /** 基础模型权重，默认 0.80 */
    modelWeight: number;
    /** 文本编码器权重，默认 0.80 */
    clipWeight: number;
    /** 触发权重，默认 1.00（仅在选用含 ComfyUI-WeiLin 节点的工作流时生效） */
    triggerWeight?: number;
    /** 触发方式：'always' 常驻挂载（默认） | 'keyword' 关键词命中当次生图提示词时挂载 */
    triggerMode?: ActivationTriggerMode;
    /** 以中英文逗号或换行分隔的触发关键词（不以 | 拆词，以保留 /pattern/flags 正则，仅 triggerMode === 'keyword' 时生效） */
    keywords?: string;
}

/** 校验全部关键词触发条目的正则语法合法性 */
export function validateLoraKeywordRules(items: readonly LoraEntryItem[]): Array<{
    readonly id: string;
    readonly modelName: string;
    readonly errors: string[];
}> {
    const invalid: Array<{ id: string; modelName: string; errors: string[] }> = [];
    for (const item of items) {
        const errors =
            item.triggerMode === 'keyword'
                ? collectKeywordRegexErrors(item.keywords, { allowPipe: false })
                : [];
        if (errors.length > 0) {
            invalid.push({
                id: item.id,
                modelName: item.modelName || '(未命名模型)',
                errors,
            });
        }
    }
    return invalid;
}

interface LoraItemRowViewProps {
    item: LoraEntryItem;
    availableModels: readonly string[];
    onUpdate: (id: string, patch: Partial<LoraEntryItem>) => void;
    onDelete: (id: string) => void;
    registerKeywordRef?: (id: string, el: HTMLTextAreaElement | null) => void;
}

function LoraItemRowView(props: LoraItemRowViewProps): VNode {
    const { item, availableModels, onUpdate, onDelete, registerKeywordRef } = props;
    const kwInputRef = useRef<HTMLTextAreaElement | null>(null);

    useLayoutEffect(() => {
        const el = kwInputRef.current;
        registerKeywordRef?.(item.id, el);
        if (!el) return;
        const ac = attachTagAutocomplete(el, {
            mode: 'lexicon-only',
            stripMacrosOnBlur: false,
        });
        return () => {
            ac.dispose();
            registerKeywordRef?.(item.id, null);
        };
    }, [item.id, registerKeywordRef]);

    const isMissing =
        Boolean(item.modelName) &&
        availableModels.length > 0 &&
        !availableModels.includes(item.modelName);
    const triggerMode: ActivationTriggerMode =
        item.triggerMode === 'keyword' ? 'keyword' : 'always';
    const isKeywordMode = triggerMode === 'keyword';
    const errors = isKeywordMode
        ? collectKeywordRegexErrors(item.keywords, { allowPipe: false })
        : [];
    const firstError = errors[0] ?? null;

    const rootClasses = [
        'da-lora-item',
        !item.enabled ? 'is-disabled' : '',
        isMissing ? 'is-missing' : '',
    ]
        .filter(Boolean)
        .join(' ');

    const loraCopy = uiCatalog.providers.shared.loraManager;

    return (
        <div
            className={rootClasses}
            title={isMissing ? loraCopy.missingModelTitle : undefined}
        >
            <div className="da-lora-item__row--header">
                <div className="da-lora-item__identity">
                    <div className="da-lora-item__switch-box">
                        <SwitchControl
                            value={item.enabled}
                            onChange={(enabled) => onUpdate(item.id, { enabled })}
                        />
                    </div>
                    <div className="da-lora-item__title-wrap">
                        <div className="da-lora-item__name-line">
                            <span
                                className="da-lora-item__name"
                                title={item.modelName || ''}
                            >
                                {item.modelName || loraCopy.unnamedModelFallback}
                            </span>
                            <span
                                className="da-lora-item__missing-dot"
                                title={loraCopy.missingModelTitle}
                                style={{ display: isMissing ? 'inline-block' : 'none' }}
                            />
                        </div>
                        <code className="da-lora-item__tag-preview">
                            {formatLoraWeightSummary(item)}
                        </code>
                    </div>
                </div>

                <div className="da-lora-item__actions">
                    <SegmentedControlView
                        value={triggerMode}
                        disabled={!item.enabled}
                        className="da-lora-item__trigger-seg"
                        options={[
                            { label: loraCopy.triggerModeOptions.always, value: 'always' },
                            { label: loraCopy.triggerModeOptions.keyword, value: 'keyword' },
                        ]}
                        onChange={(val) =>
                            onUpdate(item.id, {
                                triggerMode: val === 'keyword' ? 'keyword' : 'always',
                            })
                        }
                    />
                    <button
                        type="button"
                        className="da-lora-item__delete-badge da-lora-item__remove-btn"
                        aria-label={loraCopy.removeButtonTitle}
                        title={loraCopy.removeButtonTitle}
                        onClick={(e) => {
                            e.stopPropagation();
                            onDelete(item.id);
                        }}
                    >
                        {loraCopy.removeButtonLabel}
                    </button>
                </div>
            </div>

            <div
                className={`da-lora-item__row--keywords${isKeywordMode ? '' : ' da-hidden'}`}
            >
                <div className="da-lora-kw-field">
                    <label className="da-lora-param-label">{loraCopy.keywordsFieldLabel}</label>
                    <textarea
                        ref={kwInputRef}
                        className={`da-textarea da-lora-kw-input${firstError ? ' is-invalid' : ''}`}
                        rows={2}
                        placeholder={loraCopy.keywordsPlaceholder}
                        value={item.keywords || ''}
                        disabled={!item.enabled}
                        aria-invalid={firstError ? 'true' : 'false'}
                        onInput={(e) => {
                            onUpdate(item.id, {
                                keywords: (e.currentTarget as HTMLTextAreaElement).value,
                            });
                        }}
                    />
                    <div
                        className={`da-lora-kw-error${firstError ? '' : ' da-hidden'}`}
                    >
                        {firstError || ''}
                    </div>
                </div>
            </div>

            <div className="da-lora-item__row--params">
                <div className="da-lora-param-group">
                    <span className="da-lora-param-label">{loraCopy.modelWeightLabel}</span>
                    <NumberInputControl
                        value={item.modelWeight ?? DEFAULT_LORA_WEIGHTS.modelWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { modelWeight: val })}
                    />
                </div>
                <div className="da-lora-param-group">
                    <span className="da-lora-param-label">{loraCopy.clipWeightLabel}</span>
                    <NumberInputControl
                        value={item.clipWeight ?? DEFAULT_LORA_WEIGHTS.clipWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { clipWeight: val })}
                    />
                </div>
                <div className="da-lora-param-group">
                    <span
                        className="da-lora-param-label"
                        title={loraCopy.triggerWeightTitle}
                    >
                        {loraCopy.triggerWeightLabel}
                    </span>
                    <NumberInputControl
                        value={item.triggerWeight ?? DEFAULT_LORA_WEIGHTS.triggerWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { triggerWeight: val })}
                    />
                </div>
            </div>
        </div>
    );
}

export interface LoraManagerViewProps {
    readonly title?: string;
    readonly subtitle?: string;
    readonly embedded?: boolean;
    readonly availableModels?: readonly string[];
    readonly items: readonly LoraEntryItem[];
    readonly onChangeItems: (items: LoraEntryItem[]) => void;
    readonly registerKeywordRef?: (id: string, el: HTMLTextAreaElement | null) => void;
}

/**
 * 声明式 Preact LoRA 管理器组件。
 */
export function LoraManagerView(props: LoraManagerViewProps): VNode {
    const loraCopy = uiCatalog.providers.shared.loraManager;
    const {
        title = loraCopy.defaultTitle,
        subtitle = loraCopy.defaultSubtitle,
        embedded = false,
        availableModels = [],
        items,
        onChangeItems,
        registerKeywordRef,
    } = props;

    const [filterKeyword, setFilterKeyword] = useState('');
    const [inputText, setInputText] = useState('');
    const [selectedAddModelName, setSelectedAddModelName] = useState('');
    const [highlightedIndex, setHighlightedIndex] = useState(0);
    const [isDropdownOpen, setIsDropdownOpen] = useState(false);

    const comboboxContainerElRef = useRef<HTMLDivElement | null>(null);
    const comboboxInputElRef = useRef<HTMLInputElement | null>(null);
    const dropdownHostRef = useRef<HTMLDivElement | null>(null);
    const isDropdownOpenRef = useRef(isDropdownOpen);
    isDropdownOpenRef.current = isDropdownOpen;

    const getFilteredModels = useCallback((): string[] => {
        if (availableModels.length === 0) return [];
        const kwLower = filterKeyword.toLowerCase();
        if (!kwLower) return [...availableModels];
        return availableModels.filter((m) => m.toLowerCase().includes(kwLower));
    }, [availableModels, filterKeyword]);

    const positionDropdown = useCallback(() => {
        const dropdownEl = dropdownHostRef.current?.firstElementChild as HTMLElement | null;
        const inputEl = comboboxInputElRef.current;
        if (
            !isDropdownOpenRef.current ||
            !inputEl ||
            !dropdownEl ||
            typeof window === 'undefined'
        ) {
            return;
        }
        const rect = inputEl.getBoundingClientRect();
        const desiredWidth = Math.max(220, rect.width || 300);
        const pos = computeAnchoredPosition({
            anchorRect: rect,
            floatingWidth: desiredWidth,
            floatingHeight: 220,
            preferredPlacement: 'bottom',
            align: 'start',
            gap: 4,
            margin: 8,
            maxWidth: desiredWidth,
            maxHeight: 220,
        });
        dropdownEl.style.width = `${Math.min(desiredWidth, pos.maxWidth)}px`;
        dropdownEl.style.maxHeight = `${pos.maxHeight}px`;
        dropdownEl.style.left = `${pos.left}px`;
        dropdownEl.style.top = `${pos.top}px`;
    }, []);

    useLayoutEffect(() => {
        const onDocumentClick = (e: MouseEvent) => {
            const targetNode = e.target as Node | null;
            if (
                isDropdownOpenRef.current &&
                targetNode &&
                !comboboxContainerElRef.current?.contains(targetNode) &&
                !dropdownHostRef.current?.contains(targetNode)
            ) {
                setIsDropdownOpen(false);
            }
        };

        const onScrollCapture = (e: Event) => {
            if (!isDropdownOpenRef.current) return;
            if (
                e.target === dropdownHostRef.current ||
                dropdownHostRef.current?.contains(e.target as Node)
            ) {
                return;
            }
            positionDropdown();
        };

        const onResize = () => {
            if (isDropdownOpenRef.current) {
                positionDropdown();
            }
        };

        if (typeof document !== 'undefined') {
            document.addEventListener('click', onDocumentClick);
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('scroll', onScrollCapture, true);
        }
        const unbindViewport = viewportService.subscribe(onResize);
        const unbindEscape = overlayStack.registerEscapeGuard(() => {
            if (!isDropdownOpenRef.current) return false;
            setIsDropdownOpen(false);
            return true;
        });

        return () => {
            if (typeof document !== 'undefined') {
                document.removeEventListener('click', onDocumentClick);
            }
            if (typeof window !== 'undefined') {
                window.removeEventListener('scroll', onScrollCapture, true);
            }
            unbindViewport();
            unbindEscape();
        };
    }, [positionDropdown]);

    const selectModelFromDropdown = useCallback(
        (modelName: string) => {
            if (!availableModels.includes(modelName)) return;
            setSelectedAddModelName(modelName);
            setInputText(modelName);
            setFilterKeyword('');
            setIsDropdownOpen(false);
        },
        [availableModels]
    );

    useLayoutEffect(() => {
        if (typeof document === 'undefined') return;
        let host = dropdownHostRef.current;
        if (!host && isDropdownOpen) {
            host = document.createElement('div');
            document.body.appendChild(host);
            dropdownHostRef.current = host;
        }
        if (!host) return;

        if (!isDropdownOpen) {
            render(
                <div
                    className="da-lora-combobox__dropdown st-da-root"
                    role="listbox"
                    style={{ display: 'none' }}
                />,
                host
            );
            return;
        }

        const matched = getFilteredModels();
        const clampedHighlight = highlightedIndex >= matched.length ? 0 : highlightedIndex;

        render(
            <div
                className="da-lora-combobox__dropdown st-da-root da-lora-combobox__dropdown--open"
                role="listbox"
                style={{ display: 'block' }}
            >
                {matched.length === 0 ? (
                    <div className="da-lora-combobox__empty">
                        {availableModels.length === 0
                            ? '未同步服务端模型列表'
                            : '无匹配的已同步 LoRA 模型'}
                    </div>
                ) : (
                    matched.map((modelName, idx) => {
                        const isActive =
                            idx === clampedHighlight || modelName === selectedAddModelName;
                        let selectedOnMousedown = false;
                        return (
                            <button
                                key={modelName}
                                type="button"
                                role="option"
                                className={`da-lora-combobox__option${isActive ? ' is-active' : ''}`}
                                aria-selected={isActive ? 'true' : 'false'}
                                onMouseDown={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    selectedOnMousedown = true;
                                    selectModelFromDropdown(modelName);
                                }}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (!selectedOnMousedown) {
                                        selectModelFromDropdown(modelName);
                                    }
                                    selectedOnMousedown = false;
                                }}
                            >
                                {modelName}
                            </button>
                        );
                    })
                )}
            </div>,
            host
        );

        positionDropdown();
    }, [
        isDropdownOpen,
        availableModels,
        highlightedIndex,
        selectedAddModelName,
        getFilteredModels,
        selectModelFromDropdown,
        positionDropdown,
    ]);

    useEffect(() => {
        return () => {
            if (dropdownHostRef.current) {
                render(null, dropdownHostRef.current);
                dropdownHostRef.current.remove();
                dropdownHostRef.current = null;
            }
        };
    }, []);

    const handleQuickAdd = () => {
        const modelName = selectedAddModelName.trim();
        if (!modelName || !availableModels.includes(modelName)) return;
        const newItem: LoraEntryItem = {
            id: `lora_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            enabled: true,
            modelName,
            modelWeight: DEFAULT_LORA_WEIGHTS.modelWeight,
            clipWeight: DEFAULT_LORA_WEIGHTS.clipWeight,
            triggerWeight: DEFAULT_LORA_WEIGHTS.triggerWeight,
            triggerMode: 'always',
            keywords: '',
        };
        onChangeItems([...items, newItem]);
        setSelectedAddModelName('');
        setInputText('');
        setFilterKeyword('');
        setHighlightedIndex(0);
        setIsDropdownOpen(false);
    };

    const handleItemUpdate = useCallback(
        (id: string, patch: Partial<LoraEntryItem>) => {
            onChangeItems(
                items.map((it) => (it.id === id ? { ...it, ...patch } : it))
            );
        },
        [items, onChangeItems]
    );

    const handleRemoveItem = useCallback(
        (id: string) => {
            onChangeItems(items.filter((it) => it.id !== id));
        },
        [items, onChangeItems]
    );

    const count = items.length;
    const activeCount = items.filter((it) => it.enabled !== false).length;
    const canAdd =
        Boolean(selectedAddModelName) && availableModels.includes(selectedAddModelName);
    const placeholder =
        availableModels.length > 0
            ? formatUiText(loraCopy.searchPlaceholderTemplate, { count: availableModels.length })
            : loraCopy.emptySyncPlaceholder;

    const innerContent = (
        <>
            <div className="da-lora-add-bar">
                <div className="da-lora-capability-note">
                    <span
                        className="da-lora-capability-note__icon"
                        dangerouslySetInnerHTML={{ __html: renderIcon('info', 14) }}
                    />
                    <span className="da-lora-capability-note__text">
                        {loraCopy.capabilityNote}
                    </span>
                </div>

                <div className="da-lora-add-bar__row">
                    <div
                        ref={comboboxContainerElRef}
                        className={`da-lora-combobox${isDropdownOpen ? ' is-open' : ''}`}
                    >
                        <div className="da-input-wrapper da-lora-combobox__box">
                            <input
                                ref={comboboxInputElRef}
                                type="text"
                                className="da-input da-lora-combobox__input"
                                autoComplete="off"
                                role="combobox"
                                aria-autocomplete="list"
                                aria-expanded={isDropdownOpen ? 'true' : 'false'}
                                placeholder={placeholder}
                                value={inputText}
                                disabled={availableModels.length === 0}
                                onInput={(e) => {
                                    const rawVal = (e.currentTarget as HTMLInputElement).value;
                                    const trimmed = rawVal.trim();
                                    setInputText(rawVal);
                                    setFilterKeyword(trimmed);
                                    setHighlightedIndex(0);
                                    setSelectedAddModelName(
                                        availableModels.includes(trimmed) ? trimmed : ''
                                    );
                                    if (availableModels.length > 0) {
                                        setIsDropdownOpen(true);
                                    }
                                }}
                                onFocus={() => {
                                    if (availableModels.length > 0) {
                                        setIsDropdownOpen(true);
                                    }
                                }}
                                onKeyDown={(e) => {
                                    const matched = getFilteredModels();
                                    const currentIdx =
                                        highlightedIndex >= 0 && highlightedIndex < matched.length
                                            ? highlightedIndex
                                            : 0;
                                    if (e.key === 'ArrowDown') {
                                        e.preventDefault();
                                        if (!isDropdownOpen) {
                                            if (availableModels.length > 0) {
                                                setIsDropdownOpen(true);
                                            }
                                        } else if (matched.length > 0) {
                                            const nextIdx = (currentIdx + 1) % matched.length;
                                            setHighlightedIndex(nextIdx);
                                            setSelectedAddModelName(matched[nextIdx] ?? '');
                                        }
                                    } else if (e.key === 'ArrowUp') {
                                        e.preventDefault();
                                        if (matched.length > 0) {
                                            const nextIdx =
                                                (currentIdx - 1 + matched.length) %
                                                matched.length;
                                            setHighlightedIndex(nextIdx);
                                            setSelectedAddModelName(matched[nextIdx] ?? '');
                                        }
                                    } else if (e.key === 'Enter') {
                                        if (isDropdownOpen && matched.length > 0) {
                                            e.preventDefault();
                                            const picked = matched[currentIdx] ?? matched[0];
                                            if (picked) {
                                                selectModelFromDropdown(picked);
                                            }
                                        }
                                    } else if (e.key === 'Escape') {
                                        if (isDropdownOpen) {
                                            e.preventDefault();
                                            e.stopPropagation();
                                            setIsDropdownOpen(false);
                                        }
                                    }
                                }}
                            />
                            <button
                                type="button"
                                className="da-lora-combobox__clear"
                                title={loraCopy.clearInputTitle}
                                style={{
                                    display: inputText.length > 0 ? 'inline-flex' : 'none',
                                }}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    setInputText('');
                                    setFilterKeyword('');
                                    setSelectedAddModelName('');
                                    setHighlightedIndex(0);
                                    comboboxInputElRef.current?.focus();
                                }}
                                dangerouslySetInnerHTML={{ __html: renderIcon('close', 12) }}
                            />
                            <button
                                type="button"
                                className="da-lora-combobox__toggle"
                                title={loraCopy.toggleDropdownTitle}
                                disabled={availableModels.length === 0}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (availableModels.length === 0) return;
                                    const nextOpen = !isDropdownOpen;
                                    setIsDropdownOpen(nextOpen);
                                    if (nextOpen) {
                                        comboboxInputElRef.current?.focus();
                                    }
                                }}
                                dangerouslySetInnerHTML={{
                                    __html: renderIcon('chevronDown', 14),
                                }}
                            />
                        </div>
                    </div>

                    <ButtonControl
                        label={loraCopy.addButtonLabel}
                        variant="secondary"
                        size="sm"
                        disabled={!canAdd}
                        onClick={handleQuickAdd}
                    />
                </div>
            </div>

            <div className="da-lora-list">
                {items.map((item) => (
                    <LoraItemRowView
                        key={item.id}
                        item={item}
                        availableModels={availableModels}
                        onUpdate={handleItemUpdate}
                        onDelete={handleRemoveItem}
                        registerKeywordRef={registerKeywordRef}
                    />
                ))}
            </div>

            <div
                className="da-lora-list__empty"
                style={{ display: count === 0 ? 'block' : 'none' }}
            >
                {loraCopy.emptyListText}
            </div>
        </>
    );

    if (embedded) {
        return <div className="da-lora-manager da-lora-manager--embedded">{innerContent}</div>;
    }

    return (
        <CardView
            title={title}
            subtitle={subtitle}
            className="da-lora-manager"
            badges={<BadgeView text={`已启用 ${activeCount} / 共 ${count} 项`} variant="info" />}
        >
            {innerContent}
        </CardView>
    );
}
