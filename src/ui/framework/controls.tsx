/**
 * Preact 声明式基础控件库聚合入口 (`controls.tsx`)。
 *
 * @remarks
 * 保持既有公开导出接口，底层组件按职责拆分为：
 * - `controls/containers.tsx`：卡片、表单行与状态徽标；
 * - `controls/choice-controls.tsx`：开关、原生下拉、分段选择器与复选框；
 * - `controls/input-controls.tsx`：数值步进器、单行输入、多行文本域与按钮；
 * - `controls/searchable-select.tsx`：支持键盘检索与浮层重定位的下拉选择器。
 */

import './preact-adapter';
import type {
    BadgeVariant,
    ButtonSize,
    ButtonVariant,
    SegmentedControlOption,
    SelectOptGroup,
    SelectOption,
} from '../types';

export type {
    BadgeVariant,
    ButtonSize,
    ButtonVariant,
    SegmentedControlOption,
    SelectOptGroup,
    SelectOption,
};

export * from './controls/containers';
export * from './controls/choice-controls';
export * from './controls/input-controls';
export * from './controls/searchable-select';
