/**
 * Preact 声明式容器与状态徽标基础组件 (`containers.tsx`)。
 *
 * @remarks
 * 提供通用卡片 (`CardView`)、标准表单行 (`FormFieldView`) 与状态徽标 (`BadgeView`)，
 * 与 `.da-card` / `.da-form-row` / `.da-badge` 样式表保持一致。
 */

import { render, type ComponentChild, type ComponentChildren } from 'preact';
import type { BadgeVariant, Disposable, FormFieldControlWidth } from '../../types';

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

// 3. 状态徽标组件 (BadgeView)

export interface BadgeViewProps {
    text: string;
    variant?: BadgeVariant;
    dot?: boolean;
    visible?: boolean;
    title?: string;
    onClick?: () => void;
    className?: string;
}

export function BadgeView(props: BadgeViewProps) {
    const variant = props.variant ?? 'neutral';
    const visible = props.visible ?? true;
    const classes = [
        'da-badge',
        `da-badge--${variant}`,
        props.onClick ? 'is-clickable' : '',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <span
            className={classes}
            style={{ display: visible ? '' : 'none' }}
            title={props.title}
            onClick={props.onClick}
        >
            {props.dot && <span className="da-badge__dot" />}
            <span className="da-badge__text">{props.text}</span>
        </span>
    );
}

// 4. 命令式容器内单控件挂载容器 (createControlSlot)

export interface ControlSlotHandle extends Disposable {
    readonly host: HTMLElement;
    readonly update: () => void;
}

/** 在命令式原生 DOM 节点中创建并更新 Preact 局部控件挂载容器 */
export function createControlSlot(renderNode: () => ComponentChild): ControlSlotHandle {
    const host = document.createElement('div');
    host.className = 'da-control-slot';
    const update = (): void => {
        render(renderNode(), host);
    };
    update();
    return {
        host,
        update,
        dispose: () => {
            render(null, host);
        },
    };
}
