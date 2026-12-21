/**
 * AI 助手「启用设置」子页签视图 (BindingsPanel)。
 *
 * @remarks
 * 视觉层级对标「提示词 -> 启用设置」(`PromptsPreviewPanel`)：
 * 1. 上方「功能启用与预设绑定」卡片：每行仅保留左侧（状态圆点 + 功能名称 + ? 说明图标）与右侧（纯预设名称下拉 + Switch 独立开关）；
 * 2. 下方「实时编译预览」卡片：查看当前已启用功能实际将编译发送的消息序列，不含冗长字数与 Token 统计角标。
 */

import type { VNode } from 'preact';
import { uiCatalog } from '../../../config/ui-catalog';
import type { AiTaskId } from '../../../domain';
import { BadgeView, CardView, SelectControl, SwitchControl } from '../../framework';
import type { AiAssistantState } from '../../state/ai-assistant-state';
import type { SelectOption } from '../../types';

const BINDINGS_UI = uiCatalog.aiAssistant.bindingsPanel;

export function BindingsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    void state.aiSettingsSignal.value;
    const tasks = state.registeredTasks.value;
    const presets = state.getPresets();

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
                      label: p.name,
                  })),
              ]
            : [{ value: '', label: BINDINGS_UI.noPresetsOption }];

    const enabledTasks = tasks.filter((def) => state.isTaskEnabled(def.taskId));
    const activePreviewTaskId = enabledTasks.some((def) => def.taskId === state.previewTaskId.value)
        ? state.previewTaskId.value
        : (enabledTasks[0]?.taskId ?? '');
    const preview = activePreviewTaskId
        ? state.getPreviewCompiledForTask(activePreviewTaskId)
        : null;
    const activeBoundId = activePreviewTaskId ? state.getTaskBoundPresetId(activePreviewTaskId) : '';
    const activeHasValidBinding = Boolean(
        activeBoundId && presets.some((preset) => preset.id === activeBoundId)
    );
    const scenarioOptions: SelectOption[] = enabledTasks.map((def) => ({
        value: def.taskId,
        label: def.label,
    }));

    return (
        <div className="da-ai-bindings-panel">
            {/* 1. 功能启用与预设绑定 */}
            <CardView title={BINDINGS_UI.card.title} subtitle={BINDINGS_UI.card.subtitle}>
                <div className="da-channel-enable-list">
                    {tasks.map((taskDef) => {
                        const isEnabled = state.isTaskEnabled(taskDef.taskId);
                        const boundId = state.getTaskBoundPresetId(taskDef.taskId);
                        const hasValidBinding = Boolean(
                            boundId && presets.some((preset) => preset.id === boundId)
                        );
                        const isDotActive = isEnabled && hasValidBinding;

                        return (
                            <div
                                key={taskDef.taskId}
                                className={`da-channel-item-wrap ${isEnabled ? 'is-enabled' : 'is-inactive'}`}
                            >
                                <div
                                    className={`da-channel-form-row ${isEnabled ? 'is-enabled' : 'is-inactive'}`}
                                >
                                    <div className="da-channel-info-group">
                                        <span
                                            className={`da-channel-status-dot ${isDotActive ? 'dot--green' : 'dot--gray'}`}
                                        />
                                        <span className="da-channel-title">{taskDef.label}</span>
                                        {taskDef.description && (
                                            <span
                                                className="da-help-icon"
                                                data-tooltip={taskDef.description}
                                                role="button"
                                                tabIndex={0}
                                                aria-label={taskDef.description}
                                            >
                                                ?
                                            </span>
                                        )}
                                    </div>

                                    <div className="da-channel-controls">
                                        <div className="da-channel-preset-select-wrap">
                                            <SelectControl
                                                className="da-channel-preset-select"
                                                value={hasValidBinding ? boundId : ''}
                                                options={presetOptions}
                                                invalid={isEnabled && !hasValidBinding}
                                                disabled={presets.length === 0}
                                                onChange={(val) =>
                                                    state.setTaskPresetBinding(taskDef.taskId, val)
                                                }
                                            />
                                        </div>

                                        <div className="da-channel-enable-toggle">
                                            <SwitchControl
                                                value={isEnabled}
                                                onChange={(checked) => {
                                                    state.setTaskEnabled(taskDef.taskId, checked);
                                                }}
                                            />
                                        </div>
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </CardView>

            {/* 2. 实时编译预览 */}
            <CardView
                className="da-card--padded da-ai-preview-card"
                title={BINDINGS_UI.previewCard.title}
                subtitle={BINDINGS_UI.previewCard.subtitle}
            >
                {enabledTasks.length === 0 ? (
                    <div className="da-empty-hint">{BINDINGS_UI.previewCard.noEnabledHint}</div>
                ) : (
                    <>
                        <div className="da-ai-preview-scenario-bar">
                            <span className="da-ai-inline-label">
                                {BINDINGS_UI.previewCard.scenarioLabel}
                            </span>
                            <div className="da-ai-preview-scenario-select">
                                <SelectControl
                                    value={activePreviewTaskId}
                                    options={scenarioOptions}
                                    onChange={(val) => state.setPreviewTaskId(val as AiTaskId)}
                                />
                            </div>
                        </div>

                        {!activeHasValidBinding || !preview ? (
                            <div className="da-empty-hint">
                                {BINDINGS_UI.previewCard.unboundHint}
                            </div>
                        ) : preview.previews.length === 0 ? (
                            <div className="da-empty-hint">{BINDINGS_UI.previewCard.emptyHint}</div>
                        ) : (
                            <div className="da-ai-preview-list">
                                {preview.previews.map((item, idx) => (
                                    <div
                                        key={`${item.entryId}_${idx}`}
                                        className="da-ai-preview-item"
                                    >
                                        <div className="da-ai-preview-item-head">
                                            <span className="da-ai-preview-seq">#{idx + 1}</span>
                                            <BadgeView text={item.role} variant="primary" />
                                            <span className="da-ai-preview-title">
                                                {item.entryName}
                                            </span>
                                            {item.hasImage && (
                                                <BadgeView
                                                    text={BINDINGS_UI.previewCard.hasImageBadge}
                                                    variant="success"
                                                />
                                            )}
                                        </div>
                                        <pre className="da-ai-preview-text">{item.textPreview}</pre>
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </CardView>
        </div>
    );
}
