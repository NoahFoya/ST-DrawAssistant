/**
 * AI 助手「启用设置」子页签视图 (BindingsPanel)。
 *
 * @remarks
 * 统一展示外部模块注册的 AI 功能任务、各任务所需的模型能力与当前就绪状态，
 * 并允许用户为每个功能任务绑定同一自由预设池中的任意提示词预设或直接跳转编辑。
 */

import type { VNode } from 'preact';
import { uiCatalog } from '../../../config/ui-catalog';
import { aiAssistantApi } from '../../../pipeline/llm';
import { ConfirmDialog } from '../../feedback/confirm-dialog';
import { BadgeView, ButtonControl, CardView, SelectControl } from '../../framework';
import type { AiAssistantState } from '../../state/ai-assistant-state';
import type { SelectOption } from '../../types';

const BINDINGS_UI = uiCatalog.aiAssistant.bindingsPanel;

export function BindingsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    const settings = state.aiSettingsSignal.value;
    const tasks = state.registeredTasks.value;
    const presets = Object.values(settings.promptPresets || {});

    const handleEditPreset = async (presetId: string) => {
        if (!presetId) return;
        const editingDifferentPreset =
            state.presetDirty.peek() && state.selectedPresetId.peek() !== presetId;
        if (editingDifferentPreset) {
            const ok = await ConfirmDialog.confirm({
                message: '提示词预设工作台尚有未保存编辑，跳转到该预设将丢弃未保存内容，确定继续吗？',
                title: '跳转编辑提示词预设',
                confirmText: '放弃并跳转',
                cancelText: '取消',
                isDanger: true,
            });
            if (!ok) return;
        }
        state.jumpToEditPreset(presetId);
    };

    if (tasks.length === 0) {
        return (
            <div className="da-ai-bindings-panel">
                <CardView
                    className="da-card--padded"
                    title={BINDINGS_UI.card.title}
                    subtitle={BINDINGS_UI.card.subtitle}
                >
                    <div className="da-empty-hint">{BINDINGS_UI.emptyText}</div>
                </CardView>
            </div>
        );
    }

    const presetOptions: SelectOption[] =
        presets.length > 0
            ? [
                  { value: '', label: BINDINGS_UI.unboundOption },
                  ...presets.map((p) => ({
                      value: p.id,
                      label: `${p.name} (Temp ${p.params.temperature} / ${p.params.maxTokens}t)`,
                  })),
              ]
            : [{ value: '', label: BINDINGS_UI.noPresetsOption }];

    return (
        <div className="da-ai-bindings-panel">
            <CardView
                className="da-ai-bindings-card"
                title={BINDINGS_UI.card.title}
                subtitle={BINDINGS_UI.card.subtitle}
            >
                <div className="da-section-banner">
                    <span className="da-section-banner__title">
                        {BINDINGS_UI.sectionTitle} ({tasks.length})
                    </span>
                </div>

                <div className="da-ai-bindings-list">
                    {tasks.map((taskDef) => {
                        const modelLabel =
                            taskDef.capability === 'vision'
                                ? '多模态推理模型'
                                : '纯文本推理模型';
                        const channelReady = aiAssistantApi.isChannelReady(taskDef.capability);
                        const boundId = state.getTaskBoundPresetId(taskDef.taskId);
                        const hasValidBinding = Boolean(
                            boundId && settings.promptPresets?.[boundId]
                        );

                        return (
                            <div key={taskDef.taskId} className="da-ai-binding-item">
                                <div className="da-ai-binding-head">
                                    <div className="da-ai-binding-title-row">
                                        <span className="da-ai-binding-title">{taskDef.label}</span>
                                        <div className="da-ai-binding-badges">
                                            <BadgeView text={modelLabel} variant="primary" />
                                            {channelReady ? (
                                                <BadgeView
                                                    text={BINDINGS_UI.modelReady}
                                                    variant="success"
                                                    dot={true}
                                                />
                                            ) : (
                                                <BadgeView
                                                    text={BINDINGS_UI.modelNotReady}
                                                    variant="warning"
                                                    dot={true}
                                                    title="点击前往「AI 助手 → 模型设置」"
                                                    onClick={() => state.goToModelsTab()}
                                                />
                                            )}
                                        </div>
                                    </div>
                                    {taskDef.description && (
                                        <p className="da-ai-binding-desc">{taskDef.description}</p>
                                    )}
                                </div>

                                <div className="da-ai-binding-controls">
                                    <span className="da-ai-inline-label">
                                        {BINDINGS_UI.presetLabel}
                                    </span>
                                    <div className="da-ai-binding-selector">
                                        <div className="da-ai-binding-select-wrap">
                                            <SelectControl
                                                value={hasValidBinding ? boundId : ''}
                                                options={presetOptions}
                                                invalid={!hasValidBinding}
                                                disabled={presets.length === 0}
                                                onChange={(val) =>
                                                    state.setTaskPresetBinding(taskDef.taskId, val)
                                                }
                                            />
                                        </div>
                                        <ButtonControl
                                            size="sm"
                                            variant="secondary"
                                            icon="edit"
                                            disabled={!hasValidBinding}
                                            label={BINDINGS_UI.editPresetBtn}
                                            onClick={() => void handleEditPreset(boundId)}
                                        />
                                    </div>
                                    {!hasValidBinding && (
                                        <span className="da-ai-binding-warn">
                                            {BINDINGS_UI.unboundWarn}
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </CardView>
        </div>
    );
}
