/**
 * SillyTavern 扩展抽屉内部声明式 Preact 面板 (`DrawerPanelView`)。
 */

import type { VNode } from 'preact';
import { uiCatalog } from '../../config/ui-catalog';
import { settingsStore } from '../../store/settings-store';
import { eventBus } from '../../util/event-bus';
import { Toast } from '../feedback/toast';
import { SwitchControl } from '../framework/controls';

export interface DrawerPanelViewProps {
    readonly onOpenSettings: () => void;
}

export function DrawerPanelView(props: DrawerPanelViewProps): VNode {
    const drawerCopy = uiCatalog.drawer;
    const isEnabled = Boolean(settingsStore.signals.enabled.value);
    const isFabVisible = settingsStore.signals.ui.value?.fab?.visible !== false;

    const handleToggleEnabled = (checked: boolean): void => {
        settingsStore.update({ enabled: checked });
    };

    const handleToggleFabVisible = (checked: boolean): void => {
        const latestUi = settingsStore.get('ui');
        settingsStore.updateUi({
            fab: {
                ...latestUi?.fab,
                visible: checked,
            },
        });
    };

    const handleRowClick = (
        e: MouseEvent,
        currentChecked: boolean,
        onToggle: (checked: boolean) => void
    ): void => {
        const target = e.target as Element | null;
        if (target?.closest('.da-toggle')) {
            return;
        }
        onToggle(!currentChecked);
    };

    return (
        <div className="da-drawer-content-inner">
            <div
                className="da-drawer-toggle-row"
                onClick={(e) => handleRowClick(e, isEnabled, handleToggleEnabled)}
            >
                <div className="da-drawer-toggle-info">
                    <span className="da-drawer-toggle-title">{drawerCopy.enabledTitle}</span>
                    <span className="da-drawer-toggle-desc">{drawerCopy.enabledDesc}</span>
                </div>
                <SwitchControl value={isEnabled} onChange={handleToggleEnabled} />
            </div>

            <div
                className="da-drawer-toggle-row"
                onClick={(e) => handleRowClick(e, isFabVisible, handleToggleFabVisible)}
            >
                <div className="da-drawer-toggle-info">
                    <span className="da-drawer-toggle-title">{drawerCopy.fabVisibleTitle}</span>
                    <span className="da-drawer-toggle-desc">{drawerCopy.fabVisibleDesc}</span>
                </div>
                <SwitchControl value={isFabVisible} onChange={handleToggleFabVisible} />
            </div>

            <div className="menu_button interactable" onClick={props.onOpenSettings}>
                <i className="fa-solid fa-sliders" /> {drawerCopy.openButtonText}
            </div>

            <div
                className="menu_button interactable da-drawer-sub-btn"
                title={drawerCopy.resetFabTitle}
                onClick={() => {
                    eventBus.emit('ui:reset-fab-position');
                    Toast.info(drawerCopy.resetFabToast);
                }}
            >
                <i className="fa-solid fa-arrows-rotate" /> {drawerCopy.resetFabButtonText}
            </div>
        </div>
    );
}
