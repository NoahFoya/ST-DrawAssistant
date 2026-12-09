/**
 * UI 模块核心基础接口与类型定义。
 *
 * @remarks
 * 为 UI 系统确立统一生命周期管理、受控基础控件交互与页面选项卡装配基础规范。
 */

import type { ComponentChild } from 'preact';
import type { Disposable } from '@types';

export type { Disposable };

/**
 * 通用 UI 视图组件基础接口定义。
 */
export interface UIComponent extends Disposable {
    /** 组件根 DOM 节点 */
    readonly element: HTMLElement;
}

/** 表单右侧控件阶梯宽度预设 */
export type FormFieldControlWidth = 'auto' | 'w-80' | 'w-120' | 'w-240' | 'w-toggle';

/** 下拉框基础选项定义 */
export interface SelectOption {
    value: string;
    label: string;
    disabled?: boolean;
}

/** 下拉框分组选项定义 */
export interface SelectOptGroup {
    label: string;
    options: SelectOption[];
}

/** 分段选择器选项定义 */
export interface SegmentedControlOption {
    value: string;
    label: string;
    disabled?: boolean;
}

/** 按钮样式变体 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost' | 'icon';

/** 按钮尺寸规格 */
export type ButtonSize = 'sm' | 'md' | 'lg';

/** 徽标语义色彩变体 */
export type BadgeVariant = 'primary' | 'success' | 'warning' | 'danger' | 'info' | 'neutral';

/**
 * 主设置面板选项卡控制器接口定义。
 */
export interface TabController extends Disposable {
    /** 选项卡进入激活或弹窗重新打开时触发 */
    activate?(): void;

    /** 离开选项卡或弹窗关闭时触发 */
    deactivate?(): void;

    /** 可选：判断当前控制器是否存在尚未保存的预设/配置草稿 */
    hasUnsavedChanges?(): boolean;

    /** 可选：触发保存未保存草稿（返回 true 表示保存成功或无需保存） */
    saveUnsavedChanges?(): Promise<boolean> | boolean;

    /** 可选：放弃当前视图全部未保存草稿并恢复持久化快照 */
    discardUnsavedChanges?(): void;

    /** 可选：在多子页签或锚点卡片视图内部定位至指定子目标 */
    navigateToSubTab?(subTab: string): void;
}

/** 无独立状态控制器的声明式设置选项卡描述符 */
export interface StatelessSettingsTabDescriptor {
    readonly id: string;
    readonly title: string;
    readonly className?: string;
    readonly render: () => ComponentChild;
}

/** 托管状态控制器的声明式设置选项卡描述符 */
export interface StatefulSettingsTabDescriptor<TState extends TabController> {
    readonly id: string;
    readonly title: string;
    readonly className?: string;
    readonly createState: () => TState;
    readonly render: (state: TState) => ComponentChild;
}

/** 主设置面板选项卡声明式描述符 */
export type SettingsTabDescriptor<TState extends TabController = TabController> =
    | StatelessSettingsTabDescriptor
    | StatefulSettingsTabDescriptor<TState>;
