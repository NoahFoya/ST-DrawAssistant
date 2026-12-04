/**
 * 声明式 Preact 包装视图：提示词预设轮询摘要表单行 (PromptPollingPanelView)。
 */

import { useRef } from 'preact/hooks';
import type { VNode } from 'preact';
import { PROMPT_POLLING_PRESET_ID } from '../../config/constants';
import { uiCatalog } from '../../config/ui-catalog';
import { summarizePromptPollingPool } from './prompt-polling-manager';
import { openPromptPollingModal } from '../modal/prompt-polling-modal';
import type { ProviderTabState } from '../state/provider-tab-state';
import { BadgeView, ButtonControl, FormFieldView } from '../framework/controls';

export interface PromptPollingPanelViewProps {
    readonly vm: ProviderTabState;
}

/**
 * 共享提示词预设轮询入口行：仅当绑定提示词预设选为「使用轮询」(`__polling__`) 时显示，点击「管理轮询池」弹出独立管理模态框。
 */
export function PromptPollingPanelView(props: PromptPollingPanelViewProps): VNode | null {
    const { vm } = props;
    const draft = vm.presetController.draftConfig.value;
    const dirtyFields = vm.presetController.dirtyFields.value;
    const availablePresets = vm.promptPresets.value;
    const isPolling = draft.promptPresetId === PROMPT_POLLING_PRESET_ID;

    const vmRef = useRef(vm);
    vmRef.current = vm;

    if (!isPolling) {
        return null;
    }

    const summary = summarizePromptPollingPool(draft.promptPollingPool, availablePresets);

    const handleOpenModal = () => {
        openPromptPollingModal({
            availablePresets: vmRef.current.promptPresets.value,
            initialItems: vmRef.current.presetController.draftConfig.value.promptPollingPool || [],
            onSave: (nextPool) => {
                vmRef.current.updatePromptPollingPool(nextPool);
            },
        });
    };

    const pollingCopy = uiCatalog.providers.shared.promptPollingPanel;

    return (
        <FormFieldView
            label={pollingCopy.label}
            tooltip={pollingCopy.tooltip}
            dirty={dirtyFields.has('promptPollingPool')}
            invalid={summary.isInvalid}
            className="da-polling-entry-row"
        >
            <div className="da-polling-entry-control">
                <BadgeView
                    text={summary.entryLabel}
                    variant={summary.badgeVariant}
                    dot={true}
                />
                <ButtonControl
                    label={pollingCopy.manageButtonLabel}
                    variant="secondary"
                    size="sm"
                    onClick={handleOpenModal}
                />
            </div>
        </FormFieldView>
    );
}
