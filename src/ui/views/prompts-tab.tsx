/**
 * 提示词管理选项卡视图 (PromptsTab)。
 *
 * @remarks
 * 纯声明式 Preact JSX 视图，提示词四通道状态管理、导入导出与预览快照均托管于 `PromptsState`。
 */

import type { VNode } from 'preact';
import { useCallback } from 'preact/hooks';
import type { PromptInjectionEntry } from '@types';
import {
    CardView,
    SegmentedControlView,
    ButtonControl,
} from '../framework';
import type { StatefulSettingsTabDescriptor } from '../types';
import { PresetToolbar, PromptEntriesManager } from '../composite';
import { PromptsPreviewPanel } from './prompts-preview-panel';
import {
    PromptsState,
    PROMPT_CHANNELS,
    type PromptChannelMeta,
    type PromptsSubTabId,
} from '../state/prompts-state';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { getTabDisplayTitle } from '../../config/tab-descriptors';

const PROMPTS_UI = uiCatalog.promptsAndMaterials.promptsTab;

export type { PromptsSubTabId };

function ChannelWorkspace(props: {
    state: PromptsState;
    meta: PromptChannelMeta;
}): VNode {
    const { state, meta } = props;
    const controller = state.controllers[meta.id];
    const entries: PromptInjectionEntry[] = Array.isArray(controller.draftConfig.value?.entries)
        ? controller.draftConfig.value.entries
        : [];
    const isChannelEnabled = Boolean(state.promptInjectionSignal.value?.[meta.id]?.enabled);

    return (
        <div className="da-prompts-channel-workspace">
            {!isChannelEnabled && (
                <div className="da-channel-disabled-banner">
                    <span>
                        {formatUiText(PROMPTS_UI.disabledBanner.textTemplate, { label: meta.label })}
                    </span>
                    <ButtonControl
                        label={PROMPTS_UI.disabledBanner.actionLabel}
                        variant="secondary"
                        size="sm"
                        onClick={() => state.toggleChannelEnabled(meta.id, true)}
                    />
                </div>
            )}
            <div className="da-prompts-preset-bar">
                <PresetToolbar
                    presets={controller.toolbarItems.value}
                    activePresetId={controller.activePresetId.value}
                    dirty={controller.isDirty.value}
                    onAction={(action, id) => state.handleToolbarAction(meta.id, action, id)}
                    onImportFiles={(files) => void state.handleImportFiles(meta.id, files)}
                />
            </div>
            <CardView
                title={meta.label}
                subtitle={PROMPTS_UI.channels[meta.id].cardSubtitle}
                className="da-prompt-channel-card"
            >
                <PromptEntriesManager
                    key={meta.id}
                    entries={entries}
                    channelId={meta.id}
                    onChange={(next) => state.updateChannelEntries(meta.id, next)}
                />
            </CardView>
        </div>
    );
}

function PromptsTab(props: { state: PromptsState }): VNode {
    const { state } = props;
    const currentTab = state.subTab.value;
    const getPreviewSnapshot = useCallback(
        () => state.buildPreviewSettingsSnapshot(),
        [state]
    );

    return (
        <div className="da-prompts-view-container">
            <div className="da-subtab-nav-bar">
                <SegmentedControlView
                    size="lg"
                    value={currentTab}
                    options={[
                        ...PROMPT_CHANNELS.map((c) => ({ label: c.label, value: c.id })),
                        { label: PROMPTS_UI.subTabs.previewLabel, value: 'preview' },
                    ]}
                    onChange={(val) => {
                        state.subTab.value = val as PromptsSubTabId;
                    }}
                />
            </div>

            {currentTab === 'preview' ? (
                <PromptsPreviewPanel
                    injectionConfig={state.promptInjectionSignal.value}
                    previewVersion={state.previewVersionSignal.value}
                    getSettingsSnapshot={getPreviewSnapshot}
                    onToggleChannel={(channelId, enabled) => {
                        state.toggleChannelEnabled(channelId, enabled);
                    }}
                    onToggleMaterialHideWhenEmpty={(hideWhenEmpty) => {
                        state.toggleMaterialHideWhenEmpty(hideWhenEmpty);
                    }}
                    onSelectChannelPreset={(channelId, presetId) =>
                        state.controllers[channelId].handleAction('select', presetId)
                    }
                />
            ) : (
                <ChannelWorkspace
                    state={state}
                    meta={PROMPT_CHANNELS.find((c) => c.id === currentTab) || PROMPT_CHANNELS[0]}
                />
            )}
        </div>
    );
}

export function createPromptsTabDescriptor(): StatefulSettingsTabDescriptor<PromptsState> {
    return {
        id: 'prompts',
        title: getTabDisplayTitle('prompts'),
        className: 'da-view-prompts',
        createState: () => new PromptsState(),
        render: (state) => <PromptsTab state={state} />,
    };
}
