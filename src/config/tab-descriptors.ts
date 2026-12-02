/**
 * 设置页签与导航结构唯一数据源 (`tab-descriptors.ts`)。
 *
 * @remarks
 * 从 `config/ui/navigation-and-modals.json` 编译期同步导入全量 16 个主设置页签描述，
 * 统一向导览侧边栏、健康与引导路由、快捷面板导航及离线界面巡检提供一致结构。
 */

import type { ProviderType } from '@types';
import navigationAndModalsJson from '../../config/ui/navigation-and-modals.json';

/** 与新生引导弹窗一致的六大功能板块标识 */
export type UiGuideSectionId =
    | 'plugin'
    | 'provider'
    | 'prompts'
    | 'materials'
    | 'gallery'
    | 'tools';

/** 设置页签分组类别 */
export type TabGroupId = 'general' | 'provider' | 'workspace' | 'system';

/** 快捷设置面板分页标识 */
export type QuickPanelTabKey = 'general' | 'provider' | 'prompts' | 'materials';

/** 单个主设置选项卡描述符 */
export interface TabDescriptor {
    readonly id: string;
    readonly title: string;
    readonly group: TabGroupId;
    readonly navOrder: number;
    readonly dividerBefore: boolean;
    readonly isProvider: boolean;
    readonly guideSection: UiGuideSectionId;
    readonly quickPanelTabId?: QuickPanelTabKey;
    readonly description: string;
}

/** 侧边栏常规页签或分割线条目 */
export interface NormalSettingsNavItem {
    readonly id: string;
    readonly title: string;
    readonly isDivider?: boolean;
    readonly disabled?: boolean;
}

/** 生图服务子页签导航条目 */
export interface ProviderTabNavItem {
    readonly id: ProviderType;
    readonly name: string;
}

const rawTabs = navigationAndModalsJson.tabs as ReadonlyArray<TabDescriptor>;

/** 全部 16 个主设置页签按导航顺序排列的规范列表 */
export const TAB_DESCRIPTORS: readonly TabDescriptor[] = Object.freeze(
    [...rawTabs].sort((a, b) => a.navOrder - b.navOrder)
);

/** 按页签 ID 索引的只读映射表 */
export const TAB_DESCRIPTOR_MAP: Readonly<Record<string, TabDescriptor>> = Object.freeze(
    Object.fromEntries(TAB_DESCRIPTORS.map((tab) => [tab.id, tab]))
);

/** 全部 6 个生图服务子页签列表（用于设置侧栏抽屉） */
export const SETTINGS_PROVIDER_TAB_DEFS: readonly ProviderTabNavItem[] = Object.freeze(
    TAB_DESCRIPTORS.filter((tab) => tab.isProvider).map((tab) => ({
        id: tab.id as ProviderType,
        name: tab.title,
    }))
);

/** 全部非服务商主设置页签及分组分割线（用于设置侧栏主体列表） */
export const SETTINGS_NORMAL_TAB_DEFS: readonly NormalSettingsNavItem[] = (() => {
    const items: NormalSettingsNavItem[] = [];
    let dividerCount = 0;
    for (const tab of TAB_DESCRIPTORS) {
        if (tab.isProvider) continue;
        if (tab.dividerBefore) {
            dividerCount += 1;
            items.push({ id: `divider-${dividerCount}`, title: '', isDivider: true });
        }
        items.push({ id: tab.id, title: tab.title });
    }
    return Object.freeze(items);
})();

/** 按 Tab ID 获取页面引导归属与目标生图服务 */
export function resolveTabGuideContext(
    tabId: string,
    activeProvider: ProviderType
): {
    readonly section: UiGuideSectionId;
    readonly provider: ProviderType;
} {
    const descriptor = TAB_DESCRIPTOR_MAP[tabId];
    if (!descriptor) {
        return { section: 'plugin', provider: activeProvider };
    }
    if (descriptor.isProvider) {
        return { section: 'provider', provider: descriptor.id as ProviderType };
    }
    return { section: descriptor.guideSection, provider: activeProvider };
}

/** 按 Tab ID 获取展示名称，未知标识时回退原值 */
export function getTabDisplayTitle(tabId: string): string {
    return TAB_DESCRIPTOR_MAP[tabId]?.title ?? tabId;
}
