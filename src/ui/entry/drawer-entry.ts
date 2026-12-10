/**
 * SillyTavern 宿主抽屉与魔法棒菜单快捷入口 (DrawerEntry)。
 *
 * @remarks
 * 负责查找宿主顶栏扩展设置区（左列 `#extensions_settings`）
 * 与聊天输入框左侧魔法棒扩展菜单（`#extensionsMenu`），挂载插件设置面板唤起入口与声明式抽屉面板，
 * 保障用户在隐藏右下角悬浮球（FAB）后仍能随时打开设置面板。
 */

import { h, render } from 'preact';
import type { Disposable } from '../types';
import { EXTENSION_TITLE } from '../../config/constants';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { DrawerPanelView } from './drawer-panel-view';

export interface DrawerEntryOptions {
    onOpenSettings?: () => void;
}

const WAND_ITEM_ID = 'da-wand-menu-item';
const DRAWER_SETTINGS_ID = 'da-drawer-settings';

export class DrawerEntry implements Disposable {
    private isMountedState = false;
    private wandItemEl: HTMLElement | null = null;
    private drawerBlockEl: HTMLElement | null = null;
    private drawerContentEl: HTMLElement | null = null;

    constructor(private readonly options: DrawerEntryOptions = {}) {}

    /**
     * 挂载抽屉入口与魔法棒菜单项至宿主容器（具备幂等性，支持多次调用补挂载）。
     */
    public mount(): void {
        this.isMountedState = true;

        if (typeof document === 'undefined') {
            return;
        }

        this.mountWandMenuItem();
        this.mountExtensionsSettingsDrawer();
    }

    /**
     * 在聊天输入框魔法棒菜单 (#extensionsMenu) 中挂载快捷入口。
     */
    private mountWandMenuItem(): void {
        const wandMenu = document.getElementById('extensionsMenu');
        if (!wandMenu) {
            return;
        }

        const existing = document.getElementById(WAND_ITEM_ID);
        if (existing) {
            this.wandItemEl = existing;
            return;
        }

        const item = document.createElement('div');
        item.id = WAND_ITEM_ID;
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        item.setAttribute('role', 'listitem');
        item.title = formatUiText(uiCatalog.drawer.openSettingsTitleTemplate, {
            title: EXTENSION_TITLE,
        });

        const icon = document.createElement('div');
        icon.className = 'fa-solid fa-palette extensionsMenuExtensionButton';
        const label = document.createElement('span');
        label.textContent = EXTENSION_TITLE;

        item.appendChild(icon);
        item.appendChild(label);

        item.addEventListener('click', () => {
            this.triggerOpen();
        });

        wandMenu.appendChild(item);
        this.wandItemEl = item;
    }

    /**
     * 在顶栏扩展管理面板左列 (#extensions_settings) 中挂载遵循酒馆原生规范的折叠设置卡片，
     * 并将内部开关与操作区委托给声明式 Preact `DrawerPanelView`。
     */
    private mountExtensionsSettingsDrawer(): void {
        const settingsContainer =
            document.getElementById('extensions_settings') ??
            document.getElementById('extensions_settings2');
        if (!settingsContainer) {
            return;
        }

        const existing = document.getElementById(DRAWER_SETTINGS_ID);
        if (existing) {
            this.drawerBlockEl = existing;
            return;
        }

        const wrapper = document.createElement('div');
        wrapper.id = DRAWER_SETTINGS_ID;
        wrapper.className = 'da-drawer-settings st-da-root';

        const drawer = document.createElement('div');
        drawer.className = 'inline-drawer';

        // 保持酒馆原生折叠标题结构以兼容全局 jQuery 委托展开与闭合
        const header = document.createElement('div');
        header.className = 'inline-drawer-toggle inline-drawer-header';

        const titleBold = document.createElement('b');
        const titleSpan = document.createElement('span');
        titleSpan.textContent = EXTENSION_TITLE;
        titleBold.appendChild(titleSpan);
        header.appendChild(titleBold);

        const chevron = document.createElement('div');
        chevron.className = 'inline-drawer-icon fa-solid fa-circle-chevron-down down';
        header.appendChild(chevron);

        const content = document.createElement('div');
        content.className = 'inline-drawer-content';
        content.style.display = 'none';

        render(
            h(DrawerPanelView, {
                onOpenSettings: () => this.triggerOpen(),
            }),
            content
        );

        drawer.appendChild(header);
        drawer.appendChild(content);
        wrapper.appendChild(drawer);
        settingsContainer.appendChild(wrapper);

        this.drawerBlockEl = wrapper;
        this.drawerContentEl = content;
    }

    /**
     * 触发打开设置面板。
     */
    public triggerOpen(): void {
        this.options.onOpenSettings?.();
    }

    /**
     * 释放抽屉入口与已挂载的宿主 DOM。
     */
    public dispose(): void {
        if (this.drawerContentEl) {
            render(null, this.drawerContentEl);
            this.drawerContentEl = null;
        }

        if (this.wandItemEl) {
            this.wandItemEl.remove();
            this.wandItemEl = null;
        } else if (typeof document !== 'undefined') {
            document.getElementById(WAND_ITEM_ID)?.remove();
        }

        if (this.drawerBlockEl) {
            this.drawerBlockEl.remove();
            this.drawerBlockEl = null;
        } else if (typeof document !== 'undefined') {
            document.getElementById(DRAWER_SETTINGS_ID)?.remove();
        }

        this.isMountedState = false;
    }

    /**
     * 获取当前挂载状态。
     */
    public isMounted(): boolean {
        return this.isMountedState;
    }
}
