/**
 * 声明式 Preact SVG 矢量图标组件 (`<Icon />`)。
 *
 * @remarks
 * 基于 `icons.ts` 的唯一图形定义 `ICON_SHAPES` 直接渲染 SVG 子节点 VNode，
 * 不使用 HTML 字符串拼接，供 Preact 视图与基础控件安全复用。
 */

import { h, type VNode } from 'preact';
import { ICON_SHAPES, type IconName } from './icons';

export interface IconProps {
    /** 图标标识名 */
    readonly name: IconName;
    /** 宽高尺寸（px），默认 14 */
    readonly size?: number;
    /** 可选附加 CSS 类名 */
    readonly className?: string;
}

export function Icon(props: IconProps): VNode {
    const size = props.size ?? 14;
    const shapes = ICON_SHAPES[props.name];
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={props.className}
        >
            {shapes.map(([tag, attrs], idx) => h(tag, { key: idx, ...attrs }))}
        </svg>
    );
}
