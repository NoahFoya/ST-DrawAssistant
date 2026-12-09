/**
 * 可搜索下拉选择器组件 (`searchable-select.tsx`)。
 *
 * @remarks
 * 将下拉列表通过 Portal 挂载至 `document.body` 并接入 `overlayStack` 逃逸守卫，
 * 避免被父容器滚动或裁切边界阻挡。
 */

import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { Icon } from '../../components/icon';
import type { SelectOption } from '../../types';
import { AnchoredPopover } from '../anchored-popover';

export interface SearchableSelectControlProps {
    value: string;
    options: SelectOption[];
    placeholder?: string;
    emptyLabel?: string;
    searchPlaceholder?: string;
    emptyResultText?: string;
    allowCustomValue?: boolean;
    customValueLabel?: (query: string) => string;
    disabled?: boolean;
    dirty?: boolean;
    invalid?: boolean;
    tooltip?: string;
    className?: string;
    onChange?: (value: string) => boolean | void | Promise<boolean | void>;
}

export function SearchableSelectControl(props: SearchableSelectControlProps) {
    const val = props.value ?? '';
    const [isOpen, setIsOpen] = useState(false);
    const [query, setQuery] = useState('');
    const [activeIndex, setActiveIndex] = useState(0);

    const containerRef = useRef<HTMLDivElement | null>(null);
    const triggerRef = useRef<HTMLDivElement | null>(null);
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    // 过滤去重后的非空基础选项
    const baseOptions = useMemo(() => {
        const seen = new Set<string>();
        const list: SelectOption[] = [];
        for (const opt of props.options) {
            if (opt.value === '' && props.emptyLabel !== undefined) continue;
            if (!seen.has(opt.value)) {
                seen.add(opt.value);
                list.push(opt);
            }
        }
        return list;
    }, [props.options, props.emptyLabel]);

    const selectedOption = useMemo(
        () => baseOptions.find((opt) => opt.value === val),
        [baseOptions, val]
    );

    const displayItems = useMemo(() => {
        const q = query.trim().toLowerCase();
        const items: Array<{
            value: string;
            label: string;
            isEmpty?: boolean;
            isCustom?: boolean;
            disabled?: boolean;
        }> = [];

        if (props.emptyLabel !== undefined) {
            const matchesEmpty = !q || props.emptyLabel.toLowerCase().includes(q);
            if (matchesEmpty) {
                items.push({ value: '', label: props.emptyLabel, isEmpty: true });
            }
        }

        for (const opt of baseOptions) {
            if (!q || opt.label.toLowerCase().includes(q) || opt.value.toLowerCase().includes(q)) {
                items.push({ value: opt.value, label: opt.label, disabled: opt.disabled });
            }
        }

        const rawQuery = query.trim();
        if (
            props.allowCustomValue &&
            rawQuery.length > 0 &&
            !baseOptions.some(
                (opt) =>
                    opt.value.toLowerCase() === rawQuery.toLowerCase() ||
                    opt.label.toLowerCase() === rawQuery.toLowerCase()
            )
        ) {
            items.push({
                value: rawQuery,
                label: props.customValueLabel
                    ? props.customValueLabel(rawQuery)
                    : `使用「${rawQuery}」`,
                isCustom: true,
            });
        }

        return items;
    }, [baseOptions, query, props.emptyLabel, props.allowCustomValue, props.customValueLabel]);

    const commitSelection = (nextVal: string) => {
        setIsOpen(false);
        setQuery('');
        if (nextVal !== val || nextVal === '') {
            void props.onChange?.(nextVal);
        }
    };

    // 展开时重置高亮索引并聚焦检索框
    useEffect(() => {
        if (!isOpen || typeof document === 'undefined') return;
        setActiveIndex(0);
        const focusTimer = setTimeout(() => {
            try {
                searchInputRef.current?.focus({ preventScroll: true });
            } catch {
                searchInputRef.current?.focus();
            }
        }, 0);
        return () => {
            clearTimeout(focusTimer);
        };
    }, [isOpen]);

    const safeActiveIdx = Math.min(activeIndex, Math.max(0, displayItems.length - 1));

    const displayLabel = val
        ? selectedOption?.label || val
        : props.emptyLabel || props.placeholder || '-- 请选择 --';

    const wrapperClasses = [
        'da-select-wrapper',
        'da-searchable-select',
        isOpen ? 'is-open' : '',
        props.disabled ? 'da-select-wrapper--disabled' : '',
        props.dirty ? 'da-select-wrapper--dirty is-dirty' : '',
        props.invalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div ref={containerRef} className={wrapperClasses}>
            <div
                ref={triggerRef}
                role="combobox"
                aria-expanded={isOpen ? 'true' : 'false'}
                aria-disabled={props.disabled ? 'true' : 'false'}
                tabIndex={props.disabled ? -1 : 0}
                className="da-searchable-select__trigger"
                title={props.tooltip || displayLabel}
                onClick={() => {
                    if (!props.disabled) {
                        setIsOpen((prev) => !prev);
                    }
                }}
                onKeyDown={(e) => {
                    if (props.disabled) return;
                    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowDown') {
                        e.preventDefault();
                        setIsOpen(true);
                    }
                }}
            >
                <span
                    className={`da-searchable-select__value${!val ? ' is-placeholder' : ''}`}
                >
                    {displayLabel}
                </span>
                {!props.disabled && Boolean(val) && (
                    <button
                        type="button"
                        className="da-searchable-select__clear"
                        title="解除关联"
                        aria-label="解除关联"
                        onClick={(e) => {
                            e.stopPropagation();
                            commitSelection('');
                        }}
                    >
                        <Icon name="close" size={11} />
                    </button>
                )}
                <span className="da-searchable-select__chevron">
                    <Icon name="chevronDown" size={12} />
                </span>
            </div>

            <AnchoredPopover
                isOpen={isOpen}
                anchorRef={triggerRef}
                exemptContainerRef={containerRef}
                className="da-searchable-select__dropdown"
                role="listbox"
                minWidth={220}
                maxHeight={280}
                matchAnchorWidth
                flipUsingBottom
                stopPointerDownPropagation
                onRequestClose={() => {
                    setIsOpen(false);
                    setQuery('');
                }}
            >
                <div className="da-searchable-select__search-bar">
                    <span className="da-searchable-select__search-icon">
                        <Icon name="search" size={13} />
                    </span>
                    <input
                        ref={searchInputRef}
                        type="text"
                        className="da-searchable-select__search-input"
                        placeholder={props.searchPlaceholder || '搜索选项...'}
                        value={query}
                        onInput={(e) => {
                            setQuery((e.currentTarget as HTMLInputElement).value);
                            setActiveIndex(0);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'ArrowDown') {
                                e.preventDefault();
                                if (displayItems.length > 0) {
                                    setActiveIndex((prev) => (prev + 1) % displayItems.length);
                                }
                            } else if (e.key === 'ArrowUp') {
                                e.preventDefault();
                                if (displayItems.length > 0) {
                                    setActiveIndex(
                                        (prev) =>
                                            (prev - 1 + displayItems.length) % displayItems.length
                                    );
                                }
                            } else if (e.key === 'Enter') {
                                e.preventDefault();
                                const target = displayItems[safeActiveIdx];
                                if (target && !target.disabled) {
                                    commitSelection(target.value);
                                }
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                e.stopPropagation();
                                setIsOpen(false);
                                setQuery('');
                            }
                        }}
                    />
                    {query.length > 0 && (
                        <button
                            type="button"
                            className="da-searchable-select__clear"
                            title="清空搜索"
                            aria-label="清空搜索"
                            onClick={() => {
                                setQuery('');
                                setActiveIndex(0);
                                searchInputRef.current?.focus();
                            }}
                        >
                            <Icon name="close" size={11} />
                        </button>
                    )}
                </div>

                <div className="da-searchable-select__list">
                    {displayItems.length === 0 ? (
                        <div className="da-searchable-select__empty">
                            {props.emptyResultText || '无匹配选项'}
                        </div>
                    ) : (
                        displayItems.map((item, idx) => {
                            const isSelected = item.value === val;
                            const isHighlighted = idx === safeActiveIdx;
                            const optClass = [
                                'da-searchable-select__option',
                                item.isEmpty ? 'da-searchable-select__option--empty' : '',
                                isSelected ? 'is-selected' : '',
                                isHighlighted ? 'is-highlighted' : '',
                            ]
                                .filter(Boolean)
                                .join(' ');
                            return (
                                <button
                                    key={`${item.isEmpty ? '__empty__' : item.value}_${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected ? 'true' : 'false'}
                                    disabled={item.disabled}
                                    className={optClass}
                                    onMouseDown={(e) => {
                                        e.preventDefault();
                                        if (!item.disabled) {
                                            commitSelection(item.value);
                                        }
                                    }}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                    }}
                                >
                                    <span className="da-searchable-select__option-label">
                                        {item.label}
                                    </span>
                                    {isSelected && (
                                        <span className="da-searchable-select__option-check">
                                            <Icon name="check" size={13} />
                                        </span>
                                    )}
                                </button>
                            );
                        })
                    )}
                </div>
            </AnchoredPopover>
        </div>
    );
}
