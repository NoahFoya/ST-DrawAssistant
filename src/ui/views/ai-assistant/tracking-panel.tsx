/**
 * 「AI 助手 -> 楼层追踪」设置、手动执行与变更历史回退面板 (`TrackingPanel`)。
 */

import type { VNode } from 'preact';
import { uiCatalog } from '../../../config/ui-catalog';
import type { AiTrackingMode } from '../../../domain';
import type { AiChangeLogEntry, AiChangeOpRecord } from '../../../store';
import { ICONS } from '../../components/icons';
import { ConfirmDialog } from '../../feedback/confirm-dialog';
import {
    BadgeView,
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SelectControl,
    SwitchControl,
} from '../../framework';
import type { AiAssistantState } from '../../state/ai-assistant-state';

const TRACKING_UI = uiCatalog.aiAssistant.trackingPanel;

function formatSnapshotValue(val: unknown): string {
    if (val === null || val === undefined || val === '') return '（空）';
    if (typeof val === 'string') return val;
    if (typeof val === 'object') {
        const obj = val as Record<string, unknown>;
        if ('layerRaw' in obj) {
            return String(obj.layerRaw || '（空）');
        }
        if ('bound' in obj) {
            return obj.bound
                ? `已绑定 (${String(obj.outfitId || '')})`
                : `未绑定 (${String(obj.outfitId || '')})`;
        }
        if ('name' in obj) {
            return String(obj.name || '');
        }
    }
    return JSON.stringify(val);
}

function getOpLocationLabel(op: AiChangeOpRecord): string {
    if (op.op === 'create_character') return '新建角色';
    if (op.op === 'create_outfit') return '新建服装';
    if (op.op === 'bind_outfit') return '绑定服装';
    if (op.op === 'unbind_outfit') return '解绑服装';
    if (op.partKey && op.layer) return `${op.partKey}.${op.layer}`;
    if (op.field) return op.field;
    return op.op;
}

function getOpStatusBadge(status: AiChangeOpRecord['status']): {
    text: string;
    variant: 'success' | 'neutral' | 'warning' | 'danger';
} {
    switch (status) {
        case 'active':
            return { text: '已生效', variant: 'success' };
        case 'reverted':
            return { text: '已回退', variant: 'neutral' };
        case 'stale':
            return { text: '楼层变动可能过时', variant: 'warning' };
        case 'conflict':
            return { text: '冲突跳过', variant: 'danger' };
    }
}

function formatEntryTime(ts: number): string {
    try {
        const d = new Date(ts);
        return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch {
        return '';
    }
}

export function TrackingPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    const aiSettings = state.aiSettingsSignal.value;
    const tracking = aiSettings.tracking;
    const textCh = aiSettings.channels.text;
    const textReady = Boolean(textCh.enabled && (textCh.baseUrl || '').trim() && (textCh.model || '').trim());

    const running = state.trackingRunning.value;
    const feedback = state.trackingFeedback.value;
    const entries = [...state.changeLogEntries.value].reverse();

    const modeOptions = [
        { value: 'manual', label: TRACKING_UI.fields.mode.options.manual },
        { value: 'confirm', label: TRACKING_UI.fields.mode.options.confirm },
        { value: 'auto', label: TRACKING_UI.fields.mode.options.auto },
    ];

    const handleClearLogs = async () => {
        const ok = await ConfirmDialog.confirm({
            title: '清空 AI 追踪历史',
            message: '确定清空当前聊天会话下的全部 AI 追踪变更记录吗？已应用的档案修改不会被撤销，仅清除记录列表。',
            confirmText: '确认清空',
            cancelText: '取消',
            isDanger: true,
        });
        if (ok) {
            state.clearChangeLogs();
        }
    };

    return (
        <div className="da-ai-tracking-panel">
            {/* 1. 基础追踪设置卡片 */}
            <CardView
                title={TRACKING_UI.settingsCard.title}
                subtitle={TRACKING_UI.settingsCard.subtitle}
                badges={
                    <BadgeView
                        text={tracking.enabled ? '已开启' : '未启用'}
                        variant={tracking.enabled ? 'success' : 'neutral'}
                        dot={true}
                    />
                }
            >
                <FormFieldView
                    label={TRACKING_UI.fields.enabled.label}
                    tooltip={TRACKING_UI.fields.enabled.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.enabled}
                        onChange={(checked) => state.updateTracking({ enabled: checked })}
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.mode.label}
                    tooltip={TRACKING_UI.fields.mode.tooltip}
                    width="w-240"
                >
                    <SelectControl
                        value={tracking.mode}
                        options={modeOptions}
                        onChange={(val) =>
                            state.updateTracking({ mode: val as AiTrackingMode })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.windowFloors.label}
                    tooltip={TRACKING_UI.fields.windowFloors.tooltip}
                    width="w-120"
                >
                    <NumberInputControl
                        value={tracking.windowFloors}
                        min={1}
                        max={10}
                        step={1}
                        precision={0}
                        unit={TRACKING_UI.fields.windowFloors.unit}
                        onChange={(val) =>
                            state.updateTracking({
                                windowFloors: Math.min(10, Math.max(1, Math.round(val))),
                            })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.everyNFloors.label}
                    tooltip={TRACKING_UI.fields.everyNFloors.tooltip}
                    width="w-120"
                >
                    <NumberInputControl
                        value={tracking.everyNFloors}
                        min={1}
                        max={20}
                        step={1}
                        precision={0}
                        unit={TRACKING_UI.fields.everyNFloors.unit}
                        onChange={(val) =>
                            state.updateTracking({
                                everyNFloors: Math.min(20, Math.max(1, Math.round(val))),
                            })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.debounceMs.label}
                    tooltip={TRACKING_UI.fields.debounceMs.tooltip}
                    width="w-120"
                >
                    <NumberInputControl
                        value={tracking.debounceMs}
                        min={300}
                        max={10000}
                        step={100}
                        precision={0}
                        unit={TRACKING_UI.fields.debounceMs.unit}
                        onChange={(val) =>
                            state.updateTracking({
                                debounceMs: Math.min(10000, Math.max(300, Math.round(val))),
                            })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.onlyMatchedCharacters.label}
                    tooltip={TRACKING_UI.fields.onlyMatchedCharacters.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.onlyMatchedCharacters}
                        onChange={(checked) =>
                            state.updateTracking({ onlyMatchedCharacters: checked })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.allowNewOutfits.label}
                    tooltip={TRACKING_UI.fields.allowNewOutfits.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.allowNewOutfits}
                        onChange={(checked) => state.updateTracking({ allowNewOutfits: checked })}
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.includeCardInfo.label}
                    tooltip={TRACKING_UI.fields.includeCardInfo.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.includeCardInfo}
                        onChange={(checked) => state.updateTracking({ includeCardInfo: checked })}
                    />
                </FormFieldView>
            </CardView>

            {/* 2. 手动执行与模型通道校验卡片 */}
            <CardView
                title={TRACKING_UI.actionCard.title}
                subtitle={TRACKING_UI.actionCard.subtitle}
            >
                {!textReady && (
                    <div className="da-ai-vision-unconfigured" role="alert">
                        <div className="da-ai-vision-unconfigured-text">
                            <strong>{TRACKING_UI.actionCard.notConfiguredTitle}</strong>
                            <p>{TRACKING_UI.actionCard.notConfiguredDesc}</p>
                        </div>
                        <ButtonControl
                            size="sm"
                            variant="primary"
                            label={TRACKING_UI.actionCard.goModelsBtn}
                            onClick={() => {
                                state.subTab.value = 'models';
                            }}
                        />
                    </div>
                )}

                <div className="da-ai-tracking-actions-bar">
                    <ButtonControl
                        size="md"
                        variant="primary"
                        icon={ICONS.sparkles}
                        loading={running}
                        loadingText={TRACKING_UI.actionCard.runningBtn}
                        disabled={!textReady}
                        label={TRACKING_UI.actionCard.runNowBtn}
                        onClick={() => void state.runManualTracking()}
                    />
                    {running && (
                        <ButtonControl
                            size="sm"
                            variant="danger"
                            label={TRACKING_UI.actionCard.cancelBtn}
                            onClick={() => state.cancelManualTracking()}
                        />
                    )}
                </div>

                {feedback.tone !== 'idle' && feedback.message && (
                    <div
                        className={`da-ai-tracking-feedback is-${feedback.tone}`}
                        role="status"
                    >
                        {feedback.message}
                    </div>
                )}
            </CardView>

            {/* 3. 持久化变更日志与单条回退卡片 */}
            <CardView
                title={TRACKING_UI.historyCard.title}
                subtitle={TRACKING_UI.historyCard.subtitle}
                actions={
                    entries.length > 0 ? (
                        <ButtonControl
                            size="sm"
                            variant="ghost"
                            icon={ICONS.trash}
                            label={TRACKING_UI.historyCard.clearAllBtn}
                            onClick={() => void handleClearLogs()}
                        />
                    ) : undefined
                }
            >
                {entries.length === 0 ? (
                    <div className="da-ai-tracking-empty">{TRACKING_UI.historyCard.emptyHint}</div>
                ) : (
                    <div className="da-ai-changelog-list">
                        {entries.map((entry: AiChangeLogEntry) => {
                            const hasRevertible = entry.ops.some(
                                (op) => op.status === 'active' || op.status === 'stale'
                            );
                            const sourceLabel =
                                entry.source === 'auto'
                                    ? '自动'
                                    : entry.source === 'confirm'
                                      ? '审阅'
                                      : '手动';

                            return (
                                <div key={entry.id} className="da-ai-changelog-entry">
                                    <div className="da-ai-changelog-head">
                                        <div className="da-ai-changelog-meta">
                                            <BadgeView
                                                text={`#${entry.floorRange.from}-#${entry.floorRange.to}`}
                                                variant="primary"
                                            />
                                            <BadgeView text={sourceLabel} variant="neutral" />
                                            <span className="da-ai-changelog-summary">
                                                {entry.summary}
                                            </span>
                                        </div>
                                        <div className="da-ai-changelog-head-ops">
                                            <span className="da-ai-changelog-time">
                                                {formatEntryTime(entry.timestamp)}
                                            </span>
                                            {hasRevertible && (
                                                <ButtonControl
                                                    size="sm"
                                                    variant="secondary"
                                                    icon={ICONS.undo}
                                                    label={TRACKING_UI.historyCard.revertEntryBtn}
                                                    onClick={() => void state.revertBatchEntry(entry.id)}
                                                />
                                            )}
                                        </div>
                                    </div>

                                    <div className="da-ai-changelog-ops">
                                        {entry.ops.map((op) => {
                                            const badge = getOpStatusBadge(op.status);
                                            const canRevert =
                                                op.status === 'active' || op.status === 'stale';

                                            return (
                                                <div key={op.opId} className="da-ai-changelog-op">
                                                    <div className="da-ai-changelog-op-top">
                                                        <span className="da-ai-changelog-target">
                                                            [{op.targetType === 'character' ? '角色' : '服装'}]{' '}
                                                            {op.targetName}
                                                        </span>
                                                        <BadgeView
                                                            text={getOpLocationLabel(op)}
                                                            variant="neutral"
                                                        />
                                                        <BadgeView
                                                            text={badge.text}
                                                            variant={badge.variant}
                                                        />
                                                        {canRevert && (
                                                            <ButtonControl
                                                                size="sm"
                                                                variant="ghost"
                                                                icon={ICONS.undo}
                                                                label={TRACKING_UI.historyCard.revertOpBtn}
                                                                onClick={() =>
                                                                    void state.revertSingleOp(
                                                                        entry.id,
                                                                        op.opId
                                                                    )
                                                                }
                                                            />
                                                        )}
                                                    </div>

                                                    <div className="da-ai-changelog-reason">
                                                        依据：{op.reason}
                                                    </div>

                                                    <div className="da-ai-changelog-diff">
                                                        <span className="da-ai-diff-before">
                                                            - {formatSnapshotValue(op.before)}
                                                        </span>
                                                        <span className="da-ai-diff-after">
                                                            + {formatSnapshotValue(op.after)}
                                                        </span>
                                                    </div>

                                                    {op.conflictDetail && (
                                                        <div className="da-ai-changelog-conflict">
                                                            {op.conflictDetail}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </CardView>
        </div>
    );
}
