/**
 * 素材管理 -> 启用设置：AI 自动追踪设置与变更历史分区 (`MaterialTrackingSection`)。
 *
 * @remarks
 * 此前置于 AI 助手页签，现作为素材业务功能卡片整合至「素材管理 → 启用设置」底部；
 * 卡片排版严格遵循全局 `CardView`、`da-section-banner` 与 `.da-card--padded` 规范，
 * 且仅通过 `MaterialTrackingController` 调用 `aiAssistantApi` 与追踪执行器。
 */

import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import type { Signal } from '@preact/signals';
import type { AiTrackingMode, MaterialLibraryConfig } from '@types';
import { resolveMaterialAiTracking } from '../../../domain';
import { uiCatalog } from '../../../config/ui-catalog';
import type { AiChangeLogEntry, AiChangeOpRecord } from '../../../store';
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
import type { MaterialTrackingController } from '../../state/material-tracking-controller';

const TRACKING_UI = uiCatalog.promptsAndMaterials.materialsTab.activationPanel.trackingSection;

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

export interface MaterialTrackingSectionProps {
    readonly materialConfigSignal: Signal<MaterialLibraryConfig>;
    readonly trackingController: MaterialTrackingController;
}

export function MaterialTrackingSection(props: MaterialTrackingSectionProps): VNode {
    const { materialConfigSignal, trackingController } = props;
    const [historyExpanded, setHistoryExpanded] = useState(true);

    const tracking = resolveMaterialAiTracking(materialConfigSignal.value);
    const readiness = trackingController.taskReadiness.value;
    const running = trackingController.trackingRunning.value;
    const feedback = trackingController.trackingFeedback.value;
    const entries = [...trackingController.changeLogEntries.value].reverse();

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
            trackingController.clearChangeLogs();
        }
    };

    return (
        <div className="da-ai-tracking-panel">
            {/* 1. AI 自动追踪配置与手动触发卡片 */}
            <CardView
                className="da-ai-tracking-card"
                title={TRACKING_UI.settingsCard.title}
                subtitle={TRACKING_UI.settingsCard.subtitle}
                titleBadges={
                    <BadgeView
                        text={tracking.enabled ? '已开启' : '未启用'}
                        variant={tracking.enabled ? 'success' : 'neutral'}
                        dot={true}
                    />
                }
            >
                <div className="da-section-banner">
                    <span className="da-section-banner__title">触发策略与读取范围</span>
                </div>

                <FormFieldView
                    label={TRACKING_UI.fields.enabled.label}
                    tooltip={TRACKING_UI.fields.enabled.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.enabled}
                        onChange={(checked) => trackingController.updateTracking({ enabled: checked })}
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
                            trackingController.updateTracking({ mode: val as AiTrackingMode })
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
                            trackingController.updateTracking({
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
                            trackingController.updateTracking({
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
                            trackingController.updateTracking({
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
                            trackingController.updateTracking({ onlyMatchedCharacters: checked })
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
                        onChange={(checked) =>
                            trackingController.updateTracking({ allowNewOutfits: checked })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={TRACKING_UI.fields.includeCardInfo.label}
                    tooltip={TRACKING_UI.fields.includeCardInfo.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={tracking.includeCardInfo}
                        onChange={(checked) =>
                            trackingController.updateTracking({ includeCardInfo: checked })
                        }
                    />
                </FormFieldView>

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{TRACKING_UI.actionCard.title}</span>
                </div>

                <div className="da-ai-tracking-exec-box">
                    {readiness.reason === 'disabled' ? (
                        <div className="da-ai-vision-unconfigured" role="alert">
                            <div className="da-ai-vision-unconfigured-text">
                                <strong>{TRACKING_UI.actionCard.disabledTitle}</strong>
                                <p>{TRACKING_UI.actionCard.disabledDesc}</p>
                            </div>
                            <ButtonControl
                                size="sm"
                                variant="primary"
                                label={TRACKING_UI.actionCard.goBindingsBtn}
                                onClick={() => trackingController.openAiBindingsSettings()}
                            />
                        </div>
                    ) : !readiness.channelReady ? (
                        <div className="da-ai-vision-unconfigured" role="alert">
                            <div className="da-ai-vision-unconfigured-text">
                                <strong>{TRACKING_UI.actionCard.notConfiguredTitle}</strong>
                                <p>{TRACKING_UI.actionCard.notConfiguredDesc}</p>
                            </div>
                            <ButtonControl
                                size="sm"
                                variant="primary"
                                label={TRACKING_UI.actionCard.goModelsBtn}
                                onClick={() => trackingController.openAiModelsSettings()}
                            />
                        </div>
                    ) : (
                        !readiness.presetBound && (
                            <div className="da-ai-vision-unconfigured" role="alert">
                                <div className="da-ai-vision-unconfigured-text">
                                    <strong>{TRACKING_UI.actionCard.unboundTitle}</strong>
                                    <p>{TRACKING_UI.actionCard.unboundDesc}</p>
                                </div>
                                <ButtonControl
                                    size="sm"
                                    variant="primary"
                                    label={TRACKING_UI.actionCard.goBindingsBtn}
                                    onClick={() => trackingController.openAiBindingsSettings()}
                                />
                            </div>
                        )
                    )}

                    <div className="da-ai-tracking-actions-bar">
                        <ButtonControl
                            size="md"
                            variant="primary"
                            icon="sparkles"
                            loading={running}
                            loadingText={TRACKING_UI.actionCard.runningBtn}
                            disabled={!readiness.ready}
                            label={TRACKING_UI.actionCard.runNowBtn}
                            onClick={() => void trackingController.runManualTracking()}
                        />
                        {running && (
                            <ButtonControl
                                size="sm"
                                variant="danger"
                                label={TRACKING_UI.actionCard.cancelBtn}
                                onClick={() => trackingController.cancelManualTracking()}
                            />
                        )}
                        <span className="da-ai-tracking-exec-hint">
                            {TRACKING_UI.actionCard.subtitle}
                        </span>
                    </div>

                    {feedback.tone !== 'idle' && feedback.message && (
                        <div
                            className={`da-ai-tracking-feedback is-${feedback.tone}`}
                            role="status"
                        >
                            {feedback.message}
                        </div>
                    )}
                </div>
            </CardView>

            {/* 2. 持久化变更日志与单条回退卡片 */}
            <CardView
                className="da-card--padded da-ai-changelog-card"
                title={TRACKING_UI.historyCard.title}
                subtitle={TRACKING_UI.historyCard.subtitle}
                titleBadges={
                    <BadgeView
                        text={entries.length > 0 ? `${entries.length} 批记录` : '暂无记录'}
                        variant={entries.length > 0 ? 'primary' : 'neutral'}
                    />
                }
                actions={
                    entries.length > 0 ? (
                        <div className="da-ai-changelog-header-actions">
                            <ButtonControl
                                size="sm"
                                variant="ghost"
                                icon={historyExpanded ? 'chevronUp' : 'chevronDown'}
                                label={historyExpanded ? '收起历史' : '展开历史'}
                                onClick={() => setHistoryExpanded((v) => !v)}
                            />
                            <ButtonControl
                                size="sm"
                                variant="ghost"
                                icon="trash"
                                label={TRACKING_UI.historyCard.clearAllBtn}
                                onClick={() => void handleClearLogs()}
                            />
                        </div>
                    ) : undefined
                }
            >
                {entries.length === 0 ? (
                    <div className="da-ai-tracking-empty">{TRACKING_UI.historyCard.emptyHint}</div>
                ) : historyExpanded ? (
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
                                                    icon="undo"
                                                    label={TRACKING_UI.historyCard.revertEntryBtn}
                                                    onClick={() =>
                                                        void trackingController.revertBatchEntry(
                                                            entry.id
                                                        )
                                                    }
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
                                                                icon="undo"
                                                                label={TRACKING_UI.historyCard.revertOpBtn}
                                                                onClick={() =>
                                                                    void trackingController.revertSingleOp(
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
                ) : (
                    <div className="da-ai-tracking-empty">
                        历史记录已收起（共 {entries.length} 批），点击右上角「展开历史」查看与回退。
                    </div>
                )}
            </CardView>
        </div>
    );
}
