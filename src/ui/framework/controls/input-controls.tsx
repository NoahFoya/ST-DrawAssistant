/**
 * Preact 声明式输入与按钮基础组件 (`input-controls.tsx`)。
 *
 * @remarks
 * 包含数值步进输入框 (`NumberInputControl`)、单行文本框 (`TextInputControl`)、
 * 多行文本域 (`TextareaControl`) 与通用动作按钮 (`ButtonControl`)。
 */

import type { Ref, VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { Icon } from '../../components/icon';
import type { IconName } from '../../components/icons';
import type { ButtonSize, ButtonVariant } from '../../types';

function inferStepPrecision(step: number): number {
    const str = String(step);
    const dotIndex = str.indexOf('.');
    return dotIndex === -1 ? 0 : str.length - dotIndex - 1;
}

// 1. 数值步进微调组件 (NumberInputControl)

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
            >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path d="M2 5H8" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
                </svg>
            </button>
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
            >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                    <path d="M5 2V8M2 5H8" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
                </svg>
            </button>
            {props.unit && <span className="da-number-input__unit">{props.unit}</span>}
        </div>
    );
}

// 2. 单行文本输入组件 (TextInputControl)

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
    prefixIcon?: IconName | VNode;
    dirty?: boolean;
    invalid?: boolean;
    ariaInvalid?: boolean;
    tooltip?: string;
    className?: string;
    /** 文本水平对齐方式（短标识可用 center，长文本默认 left） */
    align?: 'left' | 'center';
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
                <span className="da-input__prefix">
                    {typeof props.prefixIcon === 'string' ? (
                        <Icon name={props.prefixIcon} size={14} />
                    ) : (
                        props.prefixIcon
                    )}
                </span>
            )}
            <input
                ref={props.inputRef}
                type={inputType as 'text'}
                className={[
                    'da-input',
                    props.align === 'center' ? 'da-input--center' : '',
                    props.invalid ? 'is-invalid' : '',
                    props.inputClassName || '',
                ]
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
                onBlur={(e) => {
                    if (debounceMs > 0 && timerRef.current) {
                        clearTimeout(timerRef.current);
                        timerRef.current = null;
                        props.onChange?.((e.currentTarget as HTMLInputElement).value);
                    }
                }}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && debounceMs > 0 && timerRef.current) {
                        clearTimeout(timerRef.current);
                        timerRef.current = null;
                        props.onChange?.((e.currentTarget as HTMLInputElement).value);
                    }
                }}
            />
            {props.clearable && (
                <button
                    type="button"
                    className="da-input__clear"
                    title="清空内容"
                    aria-label="清空内容"
                    style={{
                        display:
                            displayVal.length > 0 && !props.disabled && !props.readonly
                                ? ''
                                : 'none',
                    }}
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
                >
                    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                        <path d="M9 3L3 9M3 3L9 9" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" />
                    </svg>
                </button>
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
                >
                    <Icon name={isPasswordVisible ? 'eyeOff' : 'eye'} size={13} />
                </button>
            )}
        </div>
    );
}

// 3. 多行文本域组件 (TextareaControl)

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

// 4. 通用按钮组件 (ButtonControl)

export interface ButtonControlProps {
    label?: string;
    variant?: ButtonVariant;
    size?: ButtonSize;
    icon?: IconName | VNode;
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
        >
            {props.icon && !isLoading
                ? typeof props.icon === 'string'
                    ? <Icon name={props.icon} size={14} />
                    : props.icon
                : null}
        </span>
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
