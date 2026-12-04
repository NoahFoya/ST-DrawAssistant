/**
 * 「AI 助手」主设置选项卡视图 (`AiAssistantTab`)。
 *
 * @remarks
 * 基于 `createPreactSettingsView` + `SegmentedControlView` 组织子页签，
 * 1A 批次挂载「模型与接口」子页签，后续批次依次挂载「提示词预设」与「楼层追踪」。
 */

import type { VNode } from 'preact';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import {
    createPreactSettingsView,
    SegmentedControlView,
    type StatefulSettingsView,
} from '../framework';
import { AiAssistantState, type AiAssistantSubTab } from '../state/ai-assistant-state';
import { ModelsPanel } from './ai-assistant/models-panel';
import { PromptsPanel } from './ai-assistant/prompts-panel';
import { TrackingPanel } from './ai-assistant/tracking-panel';

const AI_UI = uiCatalog.aiAssistant;

export function AiAssistantTab(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    const currentTab = state.subTab.value;

    return (
        <div className="da-ai-view-container">
            <div className="da-subtab-nav-bar">
                <SegmentedControlView
                    size="lg"
                    value={currentTab}
                    options={[
                        { label: AI_UI.subTabs.models, value: 'models' },
                        { label: AI_UI.subTabs.prompts, value: 'prompts' },
                        { label: AI_UI.subTabs.tracking, value: 'tracking' },
                    ]}
                    onChange={(val) => {
                        state.subTab.value = val as AiAssistantSubTab;
                    }}
                />
            </div>

            {currentTab === 'models' && <ModelsPanel state={state} />}
            {currentTab === 'prompts' && <PromptsPanel state={state} />}
            {currentTab === 'tracking' && <TrackingPanel state={state} />}
        </div>
    );
}

export function createAiAssistantTabView(): StatefulSettingsView<AiAssistantState> {
    const state = new AiAssistantState();
    return createPreactSettingsView<AiAssistantState>({
        id: 'ai-assistant',
        title: getTabDisplayTitle('ai-assistant'),
        className: 'da-tab-pane da-view-ai-assistant',
        state,
        render: () => <AiAssistantTab state={state} />,
        onActivate: () => state.activate(),
        onDeactivate: () => state.deactivate(),
        onDispose: () => state.dispose(),
        onNavigateSubTab: (sub) => {
            if (sub === 'models' || sub === 'prompts' || sub === 'tracking') {
                state.subTab.value = sub;
            }
        },
    });
}
