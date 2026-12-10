/**
 * AI 助手「模型设置」子页签视图 (ModelsPanel)。
 *
 * @remarks
 * 分别呈现「纯文本推理模型」与「多模态推理模型」两张独立连接卡片：
 * 仅管理开关、接口协议、服务地址、API Key、模型选择与超时参数（固定浏览器直连）；
 * 采样与推理参数已移交「提示词预设」按预设动态传参。
 */

import type { VNode } from 'preact';
import type {
    LlmCapability,
    LlmChannelConfig,
    LlmProtocol,
} from '../../../domain';
import { uiCatalog } from '../../../config/ui-catalog';
import {
    BadgeView,
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SearchableSelectControl,
    SelectControl,
    SwitchControl,
    TextInputControl,
} from '../../framework';
import { showConnectionDiagnosticsModal } from '../../feedback/error-feedback';
import type { AiAssistantState, ChannelTestFeedback } from '../../state/ai-assistant-state';

const PANEL_UI = uiCatalog.aiAssistant.modelsPanel;
const FIELDS_UI = PANEL_UI.fields;

function buildBadgeInfo(
    channel: LlmChannelConfig,
    feedback: ChannelTestFeedback
): {
    variant: 'neutral' | 'info' | 'success' | 'warning' | 'danger';
    text: string;
    dot: boolean;
} {
    if (feedback.status === 'testing') {
        return { variant: 'info', text: PANEL_UI.actions.testing, dot: true };
    }
    if (feedback.status === 'ok') {
        const latency = feedback.latencyMs !== undefined ? ` (${feedback.latencyMs}ms)` : '';
        if (feedback.warning) {
            return {
                variant: 'warning',
                text: `${PANEL_UI.badges.okWarning}${latency}`,
                dot: true,
            };
        }
        return { variant: 'success', text: `${PANEL_UI.badges.ok}${latency}`, dot: true };
    }
    if (feedback.status === 'error') {
        return { variant: 'danger', text: PANEL_UI.badges.error, dot: true };
    }
    if (!channel.enabled) {
        return { variant: 'neutral', text: PANEL_UI.badges.disabled, dot: false };
    }
    const hasBaseUrl = Boolean((channel.baseUrl || '').trim());
    const hasModel = Boolean((channel.model || '').trim());
    if (!hasBaseUrl || !hasModel) {
        return { variant: 'warning', text: PANEL_UI.badges.incomplete, dot: true };
    }
    return { variant: 'info', text: PANEL_UI.badges.ready, dot: true };
}

function ChannelConfigCard(props: {
    readonly capability: LlmCapability;
    readonly channel: LlmChannelConfig;
    readonly feedback: ChannelTestFeedback;
    readonly isFetchingModels: boolean;
    readonly onUpdate: (patch: Partial<LlmChannelConfig>) => void;
    readonly onTestConnection: () => void;
    readonly onFetchModels: () => void;
    readonly onOpenDiagnostics: () => void;
}): VNode {
    const {
        capability,
        channel,
        feedback,
        isFetchingModels,
        onUpdate,
        onTestConnection,
        onFetchModels,
        onOpenDiagnostics,
    } = props;

    const channelCopy = PANEL_UI.channels[capability];
    const badge = buildBadgeInfo(channel, feedback);
    const timeoutSec = Math.max(10, Math.round((channel.timeoutMs || 60_000) / 1000));
    const urlPlaceholder =
        channel.protocol === 'gemini_native'
            ? FIELDS_UI.baseUrl.geminiPlaceholder
            : FIELDS_UI.baseUrl.placeholder;

    const cachedOptions = channel.cachedModels.map((id) => ({ value: id, label: id }));
    const protocolOptions = [
        { value: 'openai_compatible', label: FIELDS_UI.protocol.options.openai_compatible },
        { value: 'gemini_native', label: FIELDS_UI.protocol.options.gemini_native },
    ];

    return (
        <CardView
            title={channelCopy.title}
            subtitle={channelCopy.subtitle}
            className="da-ai-channel-card"
            titleBadges={
                <BadgeView
                    variant={badge.variant}
                    text={badge.text}
                    dot={badge.dot}
                    title={
                        feedback.status === 'error'
                            ? PANEL_UI.actions.viewDiagnostics
                            : feedback.status === 'ok' && feedback.warning && feedback.message
                              ? `${feedback.message}（点击查看详情）`
                              : undefined
                    }
                    onClick={
                        feedback.status === 'error' ||
                        (feedback.status === 'ok' && feedback.warning && feedback.message)
                            ? onOpenDiagnostics
                            : undefined
                    }
                />
            }
            actions={
                <div className="da-ai-channel-actions">
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        label={PANEL_UI.actions.testConnection}
                        loading={feedback.status === 'testing'}
                        loadingText={PANEL_UI.actions.testing}
                        onClick={onTestConnection}
                    />
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label={PANEL_UI.actions.fetchModels}
                        loading={isFetchingModels}
                        loadingText={PANEL_UI.actions.fetching}
                        onClick={onFetchModels}
                    />
                </div>
            }
        >
            <div className="da-section-banner">
                <span className="da-section-banner__title">连接配置（浏览器直连）</span>
            </div>

            <FormFieldView
                label={FIELDS_UI.enabled.label}
                tooltip={FIELDS_UI.enabled.tooltip}
                width="w-toggle"
            >
                <SwitchControl
                    value={channel.enabled}
                    onChange={(checked) => onUpdate({ enabled: checked })}
                />
            </FormFieldView>

            <FormFieldView
                label={FIELDS_UI.protocol.label}
                tooltip={FIELDS_UI.protocol.tooltip}
                width="w-240"
            >
                <SelectControl
                    value={channel.protocol}
                    options={protocolOptions}
                    onChange={(val) => onUpdate({ protocol: val as LlmProtocol })}
                />
            </FormFieldView>

            <FormFieldView
                label={FIELDS_UI.baseUrl.label}
                tooltip={FIELDS_UI.baseUrl.tooltip}
                width="w-240"
            >
                <TextInputControl
                    type="url"
                    value={channel.baseUrl}
                    placeholder={urlPlaceholder}
                    clearable={true}
                    debounceMs={250}
                    onChange={(val) => onUpdate({ baseUrl: val.trim() })}
                />
            </FormFieldView>

            <FormFieldView
                label={FIELDS_UI.apiKey.label}
                tooltip={FIELDS_UI.apiKey.tooltip}
                width="w-240"
            >
                <TextInputControl
                    type="password"
                    value={channel.apiKey}
                    placeholder={FIELDS_UI.apiKey.placeholder}
                    showPasswordToggle={true}
                    clearable={true}
                    debounceMs={250}
                    onChange={(val) => onUpdate({ apiKey: val.trim() })}
                />
            </FormFieldView>

            <div className="da-section-banner">
                <span className="da-section-banner__title">模型选择与超时</span>
            </div>

            {cachedOptions.length > 0 && (
                <FormFieldView
                    label={FIELDS_UI.cachedModelSelect.label}
                    tooltip={FIELDS_UI.cachedModelSelect.tooltip}
                    width="w-240"
                >
                    <SearchableSelectControl
                        value={channel.model}
                        options={cachedOptions}
                        placeholder={FIELDS_UI.cachedModelSelect.placeholder}
                        allowCustomValue={true}
                        searchPlaceholder="筛选或输入模型 ID..."
                        onChange={(val) => onUpdate({ model: val })}
                    />
                </FormFieldView>
            )}

            <FormFieldView
                label={FIELDS_UI.model.label}
                tooltip={FIELDS_UI.model.tooltip}
                width="w-240"
            >
                <TextInputControl
                    value={channel.model}
                    placeholder={FIELDS_UI.model.placeholder}
                    clearable={true}
                    debounceMs={200}
                    onChange={(val) => onUpdate({ model: val.trim() })}
                />
            </FormFieldView>

            <FormFieldView
                label={FIELDS_UI.timeoutSec.label}
                tooltip={FIELDS_UI.timeoutSec.tooltip}
                width="w-120"
            >
                <NumberInputControl
                    value={timeoutSec}
                    min={10}
                    max={600}
                    step={5}
                    precision={0}
                    unit={FIELDS_UI.timeoutSec.unit}
                    onChange={(sec) => onUpdate({ timeoutMs: Math.round(sec) * 1000 })}
                />
            </FormFieldView>

            {feedback.status === 'error' && feedback.message && (
                <div
                    className="da-ai-channel-error is-clickable"
                    role="button"
                    tabIndex={0}
                    title={PANEL_UI.actions.viewDiagnostics}
                    onClick={onOpenDiagnostics}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onOpenDiagnostics();
                        }
                    }}
                >
                    {feedback.message}
                </div>
            )}
        </CardView>
    );
}

export function ModelsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    const settings = state.aiSettingsSignal.value;
    const feedbacks = state.testFeedback.value;
    const fetching = state.fetchingModels.value;

    return (
        <div className="da-ai-models-panel">
            {(['text', 'vision'] as const).map((capability) => {
                const channel = settings.channels[capability];
                const feedback = feedbacks[capability];
                const channelCopy = PANEL_UI.channels[capability];
                return (
                    <ChannelConfigCard
                        key={capability}
                        capability={capability}
                        channel={channel}
                        feedback={feedback}
                        isFetchingModels={fetching[capability]}
                        onUpdate={(patch) => state.updateChannel(capability, patch)}
                        onTestConnection={() => void state.testChannelConnection(capability)}
                        onFetchModels={() => void state.fetchChannelModels(capability)}
                        onOpenDiagnostics={() => {
                            void showConnectionDiagnosticsModal({
                                url: feedback.targetUrl || channel.baseUrl || '',
                                message: feedback.message || '连接异常',
                                transport: 'direct',
                                directOnly: true,
                                serviceLabel: feedback.serviceLabel || channelCopy.title,
                                onRetry: () => void state.testChannelConnection(capability),
                            });
                        }}
                    />
                );
            })}
        </div>
    );
}
