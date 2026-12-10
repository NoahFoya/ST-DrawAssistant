/**
 * 「AI 助手」主设置选项卡视图 (`AiAssistantTab`)。
 *
 * @remarks
 * 基于声明式 Tab 描述符与 `SegmentedControlView` 组织「模型设置」「提示词预设」与「启用设置」三个子页签；
 * 本页签本身完全不感知任何外部业务功能模块。
 */

import type { VNode } from 'preact';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { SegmentedControlView } from '../framework';
import type { StatefulSettingsTabDescriptor } from '../types';
import { AiAssistantState, type AiAssistantSubTab } from '../state/ai-assistant-state';
import { BindingsPanel } from './ai-assistant/bindings-panel';
import { ModelsPanel } from './ai-assistant/models-panel';
import { PromptsPanel } from './ai-assistant/prompts-panel';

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
                        { label: AI_UI.subTabs.bindings, value: 'bindings' },
                    ]}
                    onChange={(val) => {
                        state.subTab.value = val as AiAssistantSubTab;
                    }}
                />
            </div>

            {currentTab === 'models' && <ModelsPanel state={state} />}
            {currentTab === 'prompts' && <PromptsPanel state={state} />}
            {currentTab === 'bindings' && <BindingsPanel state={state} />}
        </div>
    );
}

export function createAiAssistantTabDescriptor(): StatefulSettingsTabDescriptor<AiAssistantState> {
    return {
        id: 'ai-assistant',
        title: getTabDisplayTitle('ai-assistant'),
        className: 'da-view-ai-assistant',
        createState: () => new AiAssistantState(),
        render: (state) => <AiAssistantTab state={state} />,
    };
}
