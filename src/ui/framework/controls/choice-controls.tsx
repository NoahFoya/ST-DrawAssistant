/**
 * Preact 声明式选择类基础组件 (`choice-controls.tsx`)。
 *
 * @remarks
 * 包含拨动开关 (`SwitchControl`)、原生下拉框 (`SelectControl`)、
 * 分段单选器 (`SegmentedControlView`) 与主题化复选框 (`CheckboxControl`)。
 */

import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { SegmentedControlOption, SelectOptGroup, SelectOption } from '../../types';

// 1. 拨动开关组件 (SwitchControl)

export interface SwitchControlProps {
    value: boolean;
    label?: string;
    disabled?: boolean;
    dirty?: boolean;
    className?: string;
    onChange?: (checked: boolean) => void;
}

export function SwitchControl(props: SwitchControlProps) {
    const checked = Boolean(props.value);
    const classes = [
        'da-switch',
        props.disabled ? 'da-switch--disabled' : '',
        props.dirty ? 'da-switch--dirty is-dirty' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <label className={classes}>
            <input
                type="checkbox"
                className="da-switch__input"
                checked={checked}
                disabled={props.disabled}
                onChange={(e) => {
                    if (!props.disabled) {
                        props.onChange?.((e.currentTarget as HTMLInputElement).checked);
                    }
                }}
            />
            <span className="da-switch__track">
                <span className="da-switch__thumb" />
            </span>
            {props.label && <span className="da-switch__label">{props.label}</span>}
        </label>
    );
}

// 2. 下拉选择框组件 (SelectControl)

export interface SelectControlProps {
    value: string;
    options: Array<SelectOption | SelectOptGroup>;
    placeholder?: string;
    isPlaceholder?: boolean;
    disabled?: boolean;
    dirty?: boolean;
    invalid?: boolean;
    tooltip?: string;
    className?: string;
    /** 附加在内部原生 <select> 元素上的类名 */
    selectClassName?: string;
    onChange?: (value: string) => boolean | void | Promise<boolean | void>;
}

export function SelectControl(props: SelectControlProps) {
    const val = props.value ?? '';
    const selectRef = useRef<HTMLSelectElement | null>(null);
    const hasEmptyValueOption = props.options.some((item) =>
        'options' in item
            ? item.options.some((sub) => sub.value === '')
            : item.value === ''
    );
    const showPlaceholder = Boolean(props.placeholder) && !hasEmptyValueOption;
    const isPlaceholderTone = Boolean(props.isPlaceholder) || (showPlaceholder && val === '');

    // 选项动态替换或分组重排后，确保原生 <select> DOM 的选中值始终与受控 val 同步
    useLayoutEffect(() => {
        const el = selectRef.current;
        if (el && el.value !== val) {
            el.value = val;
        }
    }, [val, props.options, props.placeholder]);

    const wrapperClasses = [
        'da-select-wrapper',
        props.disabled ? 'da-select-wrapper--disabled' : '',
        isPlaceholderTone ? 'da-select-wrapper--placeholder' : '',
        props.dirty ? 'da-select-wrapper--dirty is-dirty' : '',
        props.invalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const selectClasses = [
        'da-select',
        props.invalid ? 'is-invalid' : '',
        props.selectClassName || '',
    ]
        .filter(Boolean)
        .join(' ');

    const seenTopValues = new Map<string, number>();

    return (
        <div className={wrapperClasses}>
            <select
                ref={selectRef}
                className={selectClasses}
                value={val}
                disabled={props.disabled}
                title={props.tooltip || ''}
                onChange={(e) => {
                    const selectEl = e.currentTarget as HTMLSelectElement;
                    const res = props.onChange?.(selectEl.value);
                    if (res === false) {
                        selectEl.value = val;
                    } else if (res && typeof (res as Promise<boolean | void>).then === 'function') {
                        void (res as Promise<boolean | void>).then((ok) => {
                            if (ok === false && selectEl.isConnected) {
                                selectEl.value = val;
                            }
                        });
                    }
                }}
            >
                {showPlaceholder && (
                    <option value="" disabled>
                        {props.placeholder}
                    </option>
                )}
                {props.options.map((item, idx) => {
                    if ('options' in item) {
                        return (
                            <optgroup key={`group_${item.label}_${idx}`} label={item.label}>
                                {item.options.map((sub) => (
                                    <option
                                        key={sub.value}
                                        value={sub.value}
                                        disabled={sub.disabled}
                                    >
                                        {sub.label}
                                    </option>
                                ))}
                            </optgroup>
                        );
                    }
                    const count = (seenTopValues.get(item.value) ?? 0) + 1;
                    seenTopValues.set(item.value, count);
                    const optKey = count === 1 ? item.value : `${item.value}__${count}`;
                    return (
                        <option
                            key={optKey}
                            value={item.value}
                            disabled={item.disabled}
                        >
                            {item.label}
                        </option>
                    );
                })}
            </select>
            <span className="da-select__arrow">
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path
                        d="M2.5 3.75L5 6.25L7.5 3.75"
                        stroke="currentColor"
                        strokeWidth={1.5}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                    />
                </svg>
            </span>
        </div>
    );
}

// 3. 分段选择器组件 (SegmentedControlView)

export interface SegmentedControlViewProps {
    value: string;
    options: SegmentedControlOption[];
    disabled?: boolean;
    dirty?: boolean;
    size?: 'sm' | 'md' | 'lg';
    className?: string;
    onChange?: (value: string) => void;
}

export function SegmentedControlView(props: SegmentedControlViewProps) {
    const groupRef = useRef<HTMLDivElement | null>(null);
    const currentVal = props.value ?? props.options[0]?.value ?? '';
    const enabledValues = props.options
        .filter((opt) => !opt.disabled)
        .map((opt) => opt.value);
    const focusableValue = props.disabled
        ? undefined
        : enabledValues.includes(currentVal)
          ? currentVal
          : enabledValues[0];

    const classes = [
        'da-segmented',
        props.size ? `da-segmented--${props.size}` : '',
        props.disabled ? 'is-disabled' : '',
        props.dirty ? 'is-dirty' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const handleKeyDown = (e: KeyboardEvent) => {
        if (props.disabled || enabledValues.length === 0) return;

        const activeIdx = enabledValues.indexOf(currentVal);
        const curIdx = activeIdx >= 0 ? activeIdx : 0;
        let targetValue: string | undefined;

        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
            targetValue = enabledValues[(curIdx + 1) % enabledValues.length];
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
            targetValue =
                enabledValues[(curIdx - 1 + enabledValues.length) % enabledValues.length];
        } else if (e.key === 'Home') {
            targetValue = enabledValues[0];
        } else if (e.key === 'End') {
            targetValue = enabledValues[enabledValues.length - 1];
        } else {
            return;
        }

        e.preventDefault();
        if (targetValue === undefined) return;

        if (targetValue !== currentVal) {
            props.onChange?.(targetValue);
        }
        const buttons = groupRef.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
        const targetBtn = buttons
            ? Array.from(buttons).find((btn) => btn.getAttribute('data-value') === targetValue)
            : undefined;
        targetBtn?.focus();
    };

    return (
        <div
            ref={groupRef}
            className={classes}
            role="radiogroup"
            onKeyDown={handleKeyDown}
        >
            {props.options.map((opt) => {
                const isChecked = opt.value === currentVal;
                const isItemDisabled = Boolean(props.disabled || opt.disabled);
                const itemClasses = [
                    'da-segmented__item',
                    isChecked ? 'is-active' : '',
                    isItemDisabled ? 'is-disabled' : '',
                ]
                    .filter(Boolean)
                    .join(' ');

                return (
                    <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        data-value={opt.value}
                        aria-checked={isChecked ? 'true' : 'false'}
                        tabIndex={opt.value === focusableValue ? 0 : -1}
                        disabled={isItemDisabled}
                        className={itemClasses}
                        onClick={() => {
                            if (!isItemDisabled && opt.value !== currentVal) {
                                props.onChange?.(opt.value);
                            }
                        }}
                    >
                        {opt.label}
                    </button>
                );
            })}
        </div>
    );
}

// 4. 主题化复选框组件 (CheckboxControl)

export interface CheckboxControlProps {
    checked: boolean;
    /** 文本标签（传入后渲染外层 label 热区包装） */
    label?: string;
    disabled?: boolean;
    /** 外层容器（有 label/children 时为 label，否则为 input）附加类名 */
    className?: string;
    /** 原生 checkbox 元素附加类名 */
    inputClassName?: string;
    title?: string;
    ariaLabel?: string;
    onClick?: (event: MouseEvent) => void;
    onChange?: (checked: boolean, event: Event) => void;
    /** 自定义文本/元素标签内容 */
    children?: ComponentChildren;
}

export function CheckboxControl(props: CheckboxControlProps) {
    const hasLabelContent =
        (props.label !== undefined && props.label !== '') || props.children !== undefined;

    const inputClasses = [
        'da-checkbox',
        props.inputClassName || '',
        !hasLabelContent ? props.className || '' : '',
    ]
        .filter(Boolean)
        .join(' ');

    const checkboxEl = (
        <input
            type="checkbox"
            className={inputClasses}
            checked={props.checked}
            disabled={props.disabled}
            title={!hasLabelContent ? props.title : undefined}
            aria-label={props.ariaLabel || props.label}
            onClick={!hasLabelContent ? props.onClick : undefined}
            onChange={(e) => {
                props.onChange?.((e.currentTarget as HTMLInputElement).checked, e);
            }}
        />
    );

    if (!hasLabelContent) {
        return checkboxEl;
    }

    const labelClasses = [
        'da-checkbox-label',
        props.disabled ? 'is-disabled' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <label className={labelClasses} title={props.title} onClick={props.onClick}>
            {checkboxEl}
            {props.children ?? <span>{props.label}</span>}
        </label>
    );
}
