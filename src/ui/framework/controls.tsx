/**
 * Preact 声明式基础控件库 (Controls)。
 *
 * @remarks
 * 将设计系统中的卡片、表单行、开关、下拉框、数值步进器、文本框、分段选择器与按钮
 * 封装为无状态/受控 Preact 函数组件，保持 .da-* 样式类名与原生交互事件一致。
 */

import './preact-adapter';
import { render, type ComponentChildren, type Ref } from 'preact';
import { useState, useRef, useEffect, useLayoutEffect, useMemo } from 'preact/hooks';
import type {
    BadgeVariant,
    ButtonSize,
    ButtonVariant,
    FormFieldControlWidth,
    SegmentedControlOption,
    SelectOptGroup,
    SelectOption,
} from '../types';
import { renderIcon } from '../components/icons';
import { overlayStack } from './overlay-stack';
import { computeAnchoredPosition, getViewportRect } from '../layout/viewport';

export type {
    BadgeVariant,
    ButtonSize,
    ButtonVariant,
    SegmentedControlOption,
    SelectOptGroup,
    SelectOption,
};

// 1. 通用卡片容器组件 (CardView)

export interface CardViewProps {
    title?: string;
    subtitle?: string;
    tooltip?: string;
    dirty?: boolean;
    className?: string;
    titleBadges?: ComponentChildren;
    badges?: ComponentChildren;
    actions?: ComponentChildren;
    children?: ComponentChildren;
}

export function CardView(props: CardViewProps) {
    const rootClasses = [
        'da-card',
        props.dirty ? 'is-dirty' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const hasHeader = Boolean(
        props.title ||
            props.titleBadges ||
            props.badges ||
            props.actions ||
            props.subtitle ||
            props.tooltip
    );

    return (
        <div className={rootClasses}>
            {hasHeader && (
                <div className="da-card__header">
                    <div className="da-card__header-left">
                        <div className="da-card__title-group">
                            <div className="da-card__title-row">
                                {props.title && <h3 className="da-card__title">{props.title}</h3>}
                                {props.tooltip && (
                                    <span
                                        className="da-help-icon da-card__help-icon"
                                        data-tooltip={props.tooltip}
                                        role="button"
                                        tabIndex={0}
                                        aria-label={props.tooltip}
                                    >
                                        ?
                                    </span>
                                )}
                                {props.titleBadges && (
                                    <div className="da-card__title-badges">{props.titleBadges}</div>
                                )}
                            </div>
                            <p
                                className="da-card__subtitle"
                                style={{ display: props.subtitle ? '' : 'none' }}
                            >
                                {props.subtitle || ''}
                            </p>
                        </div>
                    </div>
                    <div className="da-card__header-right">
                        {props.badges && <div className="da-card__badges">{props.badges}</div>}
                        <div
                            className="da-card__actions"
                            onClick={(e) => e.stopPropagation()}
                        >
                            {props.actions}
                        </div>
                    </div>
                </div>
            )}
            <div className="da-card__body">{props.children}</div>
        </div>
    );
}

// 2. 标准表单行组件 (FormFieldView)

export interface FormFieldViewProps {
    label: string;
    required?: boolean;
    tooltip?: string;
    width?: FormFieldControlWidth;
    dirty?: boolean;
    invalid?: boolean;
    hidden?: boolean;
    className?: string;
    children?: ComponentChildren;
}

export function FormFieldView(props: FormFieldViewProps) {
    const width = props.width ?? 'auto';
    const rowClasses = [
        'da-form-row',
        props.dirty ? 'da-form-row--dirty is-dirty' : '',
        props.invalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const controlClasses = [
        'da-form-row__control',
        width !== 'auto' ? `da-slot--${width}` : '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div
            className={rowClasses}
            style={props.hidden ? { display: 'none' } : undefined}
        >
            <div className="da-field-label-group">
                {props.required && <span className="da-field-required">*</span>}
                <label className="da-field-label">{props.label}</label>
                {props.tooltip && (
                    <span
                        className="da-help-icon"
                        data-tooltip={props.tooltip}
                        role="button"
                        tabIndex={0}
                        aria-label={props.tooltip}
                    >
                        ?
                    </span>
                )}
            </div>
            <span
                className="da-field-dirty-dot"
                title="此项配置已修改但尚未保存"
                style={{ display: props.dirty ? 'inline-block' : 'none' }}
            />
            <div className={controlClasses}>{props.children}</div>
        </div>
    );
}

// 3. 拨动开关组件 (SwitchControl)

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

// 4. 下拉选择框组件 (SelectControl)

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

    const selectClasses = ['da-select', props.invalid ? 'is-invalid' : '', props.selectClassName || '']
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
            <span
                className="da-select__arrow"
                dangerouslySetInnerHTML={{
                    __html: `<svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2.5 3.75L5 6.25L7.5 3.75" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
                }}
            />
        </div>
    );
}

function inferStepPrecision(step: number): number {
    const str = String(step);
    const dotIndex = str.indexOf('.');
    return dotIndex === -1 ? 0 : str.length - dotIndex - 1;
}

// 6. 数值步进微调组件 (NumberInputControl)

export interface NumberInputControlProps {
    value: number;
    min?: number;
    max?: number;
    step?: number;
    precision?: number;
    unit?: string;
    disabled?: boolean;
    dirty?: boolean;
    className?: string;
    onChange?: (value: number) => void;
}

export function NumberInputControl(props: NumberInputControlProps) {
    const step = props.step ?? 1;
    const precision = props.precision ?? inferStepPrecision(step);
    const min = props.min;
    const max = props.max;
    const [rawInput, setRawInput] = useState<string | null>(null);
    const [isInvalid, setIsInvalid] = useState(false);

    const clampNum = (v: number): number => {
        if (Number.isNaN(v)) return min ?? 0;
        let res = v;
        if (min !== undefined) res = Math.max(min, res);
        if (max !== undefined) res = Math.min(max, res);
        return Number(res.toFixed(precision));
    };

    const isWithinBounds = (v: number): boolean =>
        !Number.isNaN(v) &&
        Number.isFinite(v) &&
        (min === undefined || v >= min) &&
        (max === undefined || v <= max);

    const currentValue = clampNum(props.value ?? min ?? 0);

    useEffect(() => {
        if (rawInput === null) return;
        const parsed = parseFloat(rawInput.trim());
        if (Number.isFinite(parsed) && Number(parsed.toFixed(precision)) === currentValue) {
            return;
        }
        setRawInput(null);
        setIsInvalid(false);
    }, [props.value, min, max, precision]);

    const applyRawNumberInput = (nextRaw: string, syncRawState: boolean): void => {
        if (syncRawState) {
            setRawInput(nextRaw);
        }
        const trimmed = nextRaw.trim();
        const parsed = parseFloat(trimmed);
        const valid = trimmed !== '' && isWithinBounds(parsed);
        setIsInvalid(!valid);
        if (valid) {
            props.onChange?.(Number(parsed.toFixed(precision)));
        }
    };

    const wrapperClasses = [
        'da-number-input',
        props.disabled ? 'da-number-input--disabled' : '',
        props.dirty ? 'da-number-input--dirty is-dirty' : '',
        isInvalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const minusDisabled = Boolean(props.disabled || (min !== undefined && currentValue <= min));
    const plusDisabled = Boolean(props.disabled || (max !== undefined && currentValue >= max));

    return (
        <div className={wrapperClasses}>
            <button
                type="button"
                className="da-number-input__btn da-number-input__btn--minus"
                disabled={minusDisabled}
                onClick={() => {
                    if (!minusDisabled) {
                        setRawInput(null);
                        setIsInvalid(false);
                        props.onChange?.(clampNum(currentValue - step));
                    }
                }}
                dangerouslySetInnerHTML={{
                    __html: `<svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M2 5H8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
                }}
            />
            <input
                type="number"
                className={`da-input da-number-input__field${isInvalid ? ' is-invalid' : ''}`}
                min={min !== undefined ? String(min) : undefined}
                max={max !== undefined ? String(max) : undefined}
                step={String(step)}
                value={rawInput !== null ? rawInput : currentValue.toFixed(precision)}
                disabled={props.disabled}
                onInput={(e) => {
                    applyRawNumberInput((e.currentTarget as HTMLInputElement).value, true);
                }}
                onChange={(e) => {
                    applyRawNumberInput((e.currentTarget as HTMLInputElement).value, false);
                }}
                onBlur={(e) => {
                    const inputEl = e.currentTarget as HTMLInputElement;
                    const parsed = parseFloat(inputEl.value);
                    const clamped = clampNum(parsed);
                    setRawInput(null);
                    setIsInvalid(false);
                    inputEl.value = clamped.toFixed(precision);
                    if (clamped !== currentValue) {
                        props.onChange?.(clamped);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                        (e.currentTarget as HTMLInputElement).blur();
                    } else if (e.key === 'Escape') {
                        setRawInput(null);
                        setIsInvalid(false);
                        const inputEl = e.currentTarget as HTMLInputElement;
                        inputEl.value = currentValue.toFixed(precision);
                        inputEl.blur();
                    }
                }}
            />
            <button
                type="button"
                className="da-number-input__btn da-number-input__btn--plus"
                disabled={plusDisabled}
                onClick={() => {
                    if (!plusDisabled) {
                        setRawInput(null);
                        setIsInvalid(false);
                        props.onChange?.(clampNum(currentValue + step));
                    }
                }}
                dangerouslySetInnerHTML={{
                    __html: `<svg width="10" height="10" viewBox="0 0 10 10" fill="none"><path d="M5 2V8M2 5H8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
                }}
            />
            {props.unit && <span className="da-number-input__unit">{props.unit}</span>}
        </div>
    );
}

// 7. 单行文本输入组件 (TextInputControl)

export interface TextInputControlProps {
    value: string;
    placeholder?: string;
    type?: 'text' | 'password' | 'url';
    readonly?: boolean;
    disabled?: boolean;
    clearable?: boolean;
    /** 是否支持密码显隐切换按钮（仅当 type="password" 时生效，默认 true） */
    showPasswordToggle?: boolean;
    debounceMs?: number;
    prefixIcon?: string;
    dirty?: boolean;
    invalid?: boolean;
    ariaInvalid?: boolean;
    tooltip?: string;
    className?: string;
    /** 附加在内部原生 <input> 元素上的类名 */
    inputClassName?: string;
    /** 原生 <input> 节点引用 */
    inputRef?: Ref<HTMLInputElement>;
    /** 附加至原生 <input> 的 data-input-field-key 属性 */
    dataInputFieldKey?: string;
    onChange?: (value: string) => void;
}

export function TextInputControl(props: TextInputControlProps) {
    const val = props.value ?? '';
    const debounceMs = props.debounceMs ?? 0;
    const [draftVal, setDraftVal] = useState(val);
    const [isPasswordVisible, setIsPasswordVisible] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
        if (props.type !== 'password') {
            setIsPasswordVisible(false);
        }
    }, [props.type]);

    useEffect(() => {
        if (timerRef.current) {
            clearTimeout(timerRef.current);
            timerRef.current = null;
        }
        setDraftVal(val);
    }, [val]);

    useEffect(() => {
        return () => {
            if (timerRef.current) clearTimeout(timerRef.current);
        };
    }, []);

    const displayVal = debounceMs > 0 ? draftVal : val;
    const wantsPasswordToggle = props.type === 'password' && props.showPasswordToggle !== false;
    const inputType = wantsPasswordToggle && isPasswordVisible ? 'text' : (props.type ?? 'text');

    const triggerChange = (nextVal: string) => {
        if (debounceMs > 0) {
            setDraftVal(nextVal);
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => {
                timerRef.current = null;
                props.onChange?.(nextVal);
            }, debounceMs);
        } else {
            props.onChange?.(nextVal);
        }
    };

    const wrapperClasses = [
        'da-input-wrapper',
        props.clearable ? 'has-clear' : '',
        props.clearable && displayVal.length > 0 && !props.disabled && !props.readonly
            ? 'has-clear-visible'
            : '',
        wantsPasswordToggle ? 'has-password-toggle' : '',
        props.disabled ? 'da-input-wrapper--disabled' : '',
        props.dirty ? 'da-input-wrapper--dirty is-dirty' : '',
        props.invalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div className={wrapperClasses}>
            {props.prefixIcon && (
                <span
                    className="da-input__prefix"
                    dangerouslySetInnerHTML={{ __html: props.prefixIcon }}
                />
            )}
            <input
                ref={props.inputRef}
                type={inputType as 'text'}
                className={['da-input', props.invalid ? 'is-invalid' : '', props.inputClassName || '']
                    .filter(Boolean)
                    .join(' ')}
                value={displayVal}
                placeholder={props.placeholder}
                readOnly={props.readonly}
                disabled={props.disabled}
                title={props.tooltip}
                aria-invalid={props.invalid || props.ariaInvalid ? 'true' : undefined}
                data-input-field-key={props.dataInputFieldKey}
                onInput={(e) => {
                    triggerChange((e.currentTarget as HTMLInputElement).value);
                }}
            />
            {props.clearable && (
                <button
                    type="button"
                    className="da-input__clear"
                    title="清空内容"
                    aria-label="清空内容"
                    style={{ display: displayVal.length > 0 && !props.disabled && !props.readonly ? '' : 'none' }}
                    onClick={(e) => {
                        e.stopPropagation();
                        if (!props.disabled && !props.readonly) {
                            if (timerRef.current) {
                                clearTimeout(timerRef.current);
                                timerRef.current = null;
                            }
                            setDraftVal('');
                            props.onChange?.('');
                        }
                    }}
                    dangerouslySetInnerHTML={{
                        __html: `<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M9 3L3 9M3 3L9 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
                    }}
                />
            )}
            {wantsPasswordToggle && (
                <button
                    type="button"
                    className="da-input__toggle-password"
                    title={isPasswordVisible ? '隐藏密码' : '显示明文'}
                    aria-label={isPasswordVisible ? '隐藏密码' : '显示密码'}
                    disabled={props.disabled}
                    onMouseDown={(e) => {
                        e.preventDefault();
                    }}
                    onClick={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (!props.disabled) {
                            setIsPasswordVisible((prev) => !prev);
                        }
                    }}
                    dangerouslySetInnerHTML={{
                        __html: renderIcon(isPasswordVisible ? 'eyeOff' : 'eye', 13),
                    }}
                />
            )}
        </div>
    );
}

// 8. 多行文本域组件 (TextareaControl)

export interface TextareaControlProps {
    id?: string;
    value: string;
    placeholder?: string;
    rows?: number;
    disabled?: boolean;
    dirty?: boolean;
    invalid?: boolean;
    ariaInvalid?: boolean;
    monospace?: boolean;
    tooltip?: string;
    className?: string;
    ariaLabel?: string;
    dataPartKey?: string;
    dataInputFieldKey?: string;
    onChange?: (value: string) => void;
    onBlur?: (value: string) => void;
}

export function TextareaControl(props: TextareaControlProps) {
    const classes = [
        'da-textarea',
        props.monospace ? 'da-textarea--mono' : '',
        props.dirty ? 'is-dirty' : '',
        props.invalid ? 'is-invalid' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <textarea
            id={props.id}
            className={classes}
            rows={props.rows ?? 3}
            value={props.value ?? ''}
            placeholder={props.placeholder}
            disabled={props.disabled}
            title={props.tooltip}
            aria-label={props.ariaLabel}
            aria-invalid={props.invalid || props.ariaInvalid ? 'true' : undefined}
            data-part-key={props.dataPartKey}
            data-input-field-key={props.dataInputFieldKey}
            onInput={(e) => {
                props.onChange?.((e.currentTarget as HTMLTextAreaElement).value);
            }}
            onBlur={(e) => {
                props.onBlur?.((e.currentTarget as HTMLTextAreaElement).value);
            }}
        />
    );
}

// 9. 分段选择器组件 (SegmentedControlView)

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

// 10. 通用按钮组件 (ButtonControl)

export interface ButtonControlProps {
    label?: string;
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: string;
    iconPosition?: 'left' | 'right';
    disabled?: boolean;
    loading?: boolean;
    loadingText?: string;
    tooltip?: string;
    ariaLabel?: string;
    ariaHaspopup?: 'menu' | 'listbox' | 'dialog' | 'true' | 'false';
    ariaExpanded?: boolean;
    className?: string;
    onClick?: (event: MouseEvent) => void | Promise<void>;
}

export function ButtonControl(props: ButtonControlProps) {
    const [asyncLoading, setAsyncLoading] = useState(false);
    const isMountedRef = useRef(true);
    useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
        };
    }, []);
    const isLoading = Boolean(props.loading || asyncLoading);
    const isDisabled = Boolean(props.disabled || isLoading);
    const variant = props.variant ?? 'secondary';
    const size = props.size ?? 'md';

    const classes = [
        'da-btn',
        `da-btn--${variant}`,
        `da-btn--${size}`,
        isLoading ? 'da-btn--loading' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const displayLabel = isLoading && props.loadingText ? props.loadingText : (props.label ?? '');

    const handleClick = async (e: MouseEvent) => {
        if (isDisabled) {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (!props.onClick) return;
        const res = props.onClick(e);
        if (res instanceof Promise) {
            setAsyncLoading(true);
            try {
                await res;
            } finally {
                if (isMountedRef.current) {
                    setAsyncLoading(false);
                }
            }
        }
    };

    const iconNode = (
        <span
            className="da-btn__icon"
            style={{ display: props.icon && !isLoading ? '' : 'none' }}
            dangerouslySetInnerHTML={props.icon ? { __html: props.icon } : undefined}
        />
    );

    const labelNode = (
        <span
            className="da-btn__label"
            style={{ display: displayLabel ? '' : 'none' }}
        >
            {displayLabel}
        </span>
    );

    return (
        <button
            type="button"
            className={classes}
            title={props.tooltip}
            aria-label={props.ariaLabel || props.label || props.tooltip}
            aria-haspopup={props.ariaHaspopup}
            aria-expanded={
                props.ariaExpanded !== undefined
                    ? props.ariaExpanded
                        ? 'true'
                        : 'false'
                    : undefined
            }
            disabled={isDisabled}
            onClick={handleClick}
        >
            <span
                className="da-btn__spinner"
                style={{ display: isLoading ? '' : 'none' }}
            />
            {props.iconPosition === 'right' ? (
                <>
                    {labelNode}
                    {iconNode}
                </>
            ) : (
                <>
                    {iconNode}
                    {labelNode}
                </>
            )}
        </button>
    );
}

// 11. 状态徽标组件 (BadgeView)

export interface BadgeViewProps {
    text: string;
    variant?: BadgeVariant;
    dot?: boolean;
    visible?: boolean;
    className?: string;
}

export function BadgeView(props: BadgeViewProps) {
    const variant = props.variant ?? 'neutral';
    const visible = props.visible ?? true;
    const classes = ['da-badge', `da-badge--${variant}`, props.className || '']
        .filter(Boolean)
        .join(' ');

    return (
        <span className={classes} style={{ display: visible ? '' : 'none' }}>
            {props.dot && <span className="da-badge__dot" />}
            <span className="da-badge__text">{props.text}</span>
        </span>
    );
}

// 12. 可搜索下拉选择器 (SearchableSelectControl)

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
    const portalHostRef = useRef<HTMLDivElement | null>(null);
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
        const items: Array<{ value: string; label: string; isEmpty?: boolean; isCustom?: boolean; disabled?: boolean }> = [];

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

    const repositionDropdown = () => {
        const host = portalHostRef.current;
        const trigger = triggerRef.current;
        if (!host || !trigger) return;
        const dropdown = host.firstElementChild as HTMLElement | null;
        if (!dropdown) return;

        const rect = trigger.getBoundingClientRect?.();
        if (!rect) return;
        const vp = getViewportRect();
        const minWidth = Math.max(rect.width || 0, 220);
        const dropdownRect = dropdown.getBoundingClientRect?.();
        const estimatedHeight = dropdownRect && dropdownRect.height > 0 ? dropdownRect.height : 220;

        const pos = computeAnchoredPosition({
            anchorRect: rect,
            floatingWidth: minWidth,
            floatingHeight: estimatedHeight,
            preferredPlacement: 'bottom',
            align: 'start',
            gap: 4,
            margin: 8,
            viewport: vp,
            maxWidth: minWidth,
            maxHeight: 280,
        });

        dropdown.style.width = `${Math.min(minWidth, pos.maxWidth)}px`;
        dropdown.style.left = `${pos.left}px`;
        dropdown.style.maxHeight = `${pos.maxHeight}px`;
        if (pos.placement === 'top') {
            const layoutH = window.innerHeight || document.documentElement?.clientHeight || vp.height;
            dropdown.style.top = 'auto';
            dropdown.style.bottom = `${Math.max(8, layoutH - (rect.top || 0) + 4)}px`;
        } else {
            dropdown.style.bottom = 'auto';
            dropdown.style.top = `${pos.top}px`;
        }
    };

    // 打开/关闭时管理外部点击关闭、Escape 守卫、滚动重定位与聚焦
    useEffect(() => {
        if (!isOpen || typeof document === 'undefined') return;

        setActiveIndex(0);
        const onPointerDown = (e: PointerEvent) => {
            const target = e.target as Node | null;
            if (!target) return;
            if (
                containerRef.current?.contains(target) ||
                portalHostRef.current?.contains(target)
            ) {
                return;
            }
            setIsOpen(false);
            setQuery('');
        };
        const onReposition = () => repositionDropdown();

        document.addEventListener('pointerdown', onPointerDown, true);
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('resize', onReposition);
            window.addEventListener('scroll', onReposition, true);
        }
        const removeEscape = overlayStack.registerEscapeGuard(() => {
            setIsOpen(false);
            setQuery('');
            return true;
        });

        const focusTimer = setTimeout(() => {
            try {
                searchInputRef.current?.focus({ preventScroll: true });
            } catch {
                searchInputRef.current?.focus();
            }
            repositionDropdown();
        }, 0);

        return () => {
            clearTimeout(focusTimer);
            removeEscape();
            document.removeEventListener('pointerdown', onPointerDown, true);
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
                window.removeEventListener('resize', onReposition);
                window.removeEventListener('scroll', onReposition, true);
            }
        };
    }, [isOpen]);

    // 将下拉菜单渲染到 body 挂载点，避免被父容器裁剪
    useLayoutEffect(() => {
        if (typeof document === 'undefined') return;

        if (!isOpen) {
            if (portalHostRef.current) {
                render(null, portalHostRef.current);
                portalHostRef.current.remove();
                portalHostRef.current = null;
            }
            return;
        }

        if (!portalHostRef.current) {
            const host = document.createElement('div');
            document.body.appendChild(host);
            portalHostRef.current = host;
        }

        const safeActiveIdx = Math.min(activeIndex, Math.max(0, displayItems.length - 1));

        const dropdownNode = (
            <div
                className="da-searchable-select__dropdown st-da-root"
                role="listbox"
                data-da-floating-popover="true"
                onPointerDown={(e) => e.stopPropagation()}
            >
                <div className="da-searchable-select__search-bar">
                    <span
                        className="da-searchable-select__search-icon"
                        dangerouslySetInnerHTML={{ __html: renderIcon('search', 13) }}
                    />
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
                                        (prev) => (prev - 1 + displayItems.length) % displayItems.length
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
                            dangerouslySetInnerHTML={{ __html: renderIcon('close', 11) }}
                        />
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
                                        <span
                                            className="da-searchable-select__option-check"
                                            dangerouslySetInnerHTML={{
                                                __html: renderIcon('check', 13),
                                            }}
                                        />
                                    )}
                                </button>
                            );
                        })
                    )}
                </div>
            </div>
        );

        render(dropdownNode, portalHostRef.current);
        repositionDropdown();
    }, [isOpen, query, activeIndex, val, displayItems, props.searchPlaceholder, props.emptyResultText]);

    useEffect(() => {
        return () => {
            if (portalHostRef.current) {
                render(null, portalHostRef.current);
                portalHostRef.current.remove();
                portalHostRef.current = null;
            }
        };
    }, []);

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
                        dangerouslySetInnerHTML={{ __html: renderIcon('close', 11) }}
                    />
                )}
                <span
                    className="da-searchable-select__chevron"
                    dangerouslySetInnerHTML={{ __html: renderIcon('chevronDown', 12) }}
                />
            </div>
        </div>
    );
}

// 13. 主题化复选框组件 (CheckboxControl)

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
