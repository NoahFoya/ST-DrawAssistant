/**
 * NovelAI 生图服务专属设置选项卡视图 (NovelAITabView)。
 *
 * @remarks
 * 基于 Preact JSX、ProviderTabLayout、SchemaCard 与 ProviderTabState 构建：
 * 1. 顶部服务连接与状态检测卡片 (ConnectionCardView，支持 NovelAI 官方 / NovelAI 反代 / 第三方中转三档切换、Bearer Token 与账户订阅额度查询)；
 * 2. 生图参数预设主控卡片 (CardView + PresetToolbarView)：在「模型与画质」分组下集中提供模型选择、官方画质标签 (`qualityToggle`)、官方负向预设 (`ucPreset`) 与随模型代际自动显隐的增强参数（V3: SMEA / Decrisper / Variety+；V4-V4.5: Variety+；V5: Effort / Straight Alpha）、提示词预设与轮询候选池入口 (`PromptPollingPanelView`)，并在下方提供画幅尺寸 (`DimensionPickerView`)、采样与调度控制 (`SamplerCardView`) 及 CFG Rescale；
 * 3. 底部提示词预设卡片 (PromptPresetCardView，showLoraInPromptManager: false)。
 */

import type { VNode } from 'preact';
import { useMemo } from 'preact/hooks';
import { effect, signal, type Signal } from '@preact/signals';
import type { DrawingPresetData, NovelAIUcPreset } from '@types';
import {
    ButtonControl,
    CardView,
    FormFieldView,
    SchemaFieldsView,
    SchemaFieldRenderer,
    type FieldSchema,
    PromptPollingPanelView,
} from '../framework';
import { DimensionPicker, SamplerCard, PresetToolbar } from '../composite';
import {
    NOVELAI_RANGE_CONFIG,
    NOVELAI_OFFICIAL_SERVICE_ID,
    NOVELAI_CUSTOM_SERVICE_ID,
    NOVELAI_IMAGE_HOST,
    NOVELAI_V5_EFFORT_OPTIONS,
    OFFICIAL_NOVELAI_MODELS,
    NOVELAI_SAMPLER_OPTIONS,
    NOVELAI_SCHEDULER_OPTIONS,
    NOVELAI_SMEA_MODE_OPTIONS,
    formatNovelAIModelLabel,
    getNovelAIUcPresetsForModel,
    getProviderServiceProfileRules,
    getProviderServiceProfiles,
    normalizeNovelAIUcPreset,
    reconcileNovelAIDraftForModel,
    resolveNovelAIModelCapabilities,
    resolveNovelAIModelFamily,
} from '../../domain';
import type { ProviderPreset } from '../composite/connection-card';
import { ProviderTabState } from '../state';
import { ProviderTabLayout, createProviderTabView } from './provider-tab-layout';

const NOVELAI_PROVIDER_PRESETS: ProviderPreset[] = [...getProviderServiceProfiles('novelai')];

function resolveNovelAIModelFromDraft(draft: DrawingPresetData): string {
    return (draft.customModel && String(draft.customModel).trim()) || draft.baseModel || 'nai-diffusion-4-5-full';
}

const CFG_RESCALE_FIELD: FieldSchema<DrawingPresetData> = {
    key: 'cfgRescale',
    label: 'CFG 重缩放 (CFG Rescale)',
    type: 'number',
    min: 0.0,
    max: 1.0,
    step: 0.02,
    defaultValue: 0.0,
    precision: 2,
    tooltip:
        'CFG 动态重缩放 (Rescale)。高引导系数下用于平衡色彩，有效防止画面过饱和、高光过曝或边缘发焦（推荐 0.0~0.4；V5 Medium 档位下自动禁用）。',
    disabledWhen: (m) => {
        const modelId = resolveNovelAIModelFromDraft(m);
        const effort = m.v5Effort === 'medium' ? 'medium' : 'high';
        return !resolveNovelAIModelCapabilities(modelId, effort).supportsCfgRescale;
    },
    transform: {
        toView: (v) => Number(v ?? 0.0),
        fromView: (v) => Number(v),
    },
};

interface NovelAIQuotaViewState {
    readonly tone: 'neutral' | 'ok' | 'warn' | 'error';
    readonly text: string;
}

const DEFAULT_QUOTA_TEXT = '尚未查询（点击右侧按钮校验密钥并读取 Anlas 与订阅等级）';

interface NovelAIQuotaController {
    readonly quotaState: Signal<NovelAIQuotaViewState>;
    readonly quotaLoading: Signal<boolean>;
    readonly queryQuota: () => Promise<void>;
    readonly dispose: () => void;
}

function createNovelAIQuotaController(vm: ProviderTabState): NovelAIQuotaController {
    const quotaState = signal<NovelAIQuotaViewState>({
        tone: 'neutral',
        text: DEFAULT_QUOTA_TEXT,
    });
    const quotaLoading = signal(false);
    let abortController: AbortController | null = null;
    let isDisposed = false;
    let prevConnKey = '';

    const stopWatch = effect(() => {
        const conn = vm.connectionData.value;
        const serviceId = conn.activePresetId || NOVELAI_OFFICIAL_SERVICE_ID;
        const connKey = `${serviceId}\0${conn.serverUrl || ''}\0${conn.apiKey || ''}`;
        if (!prevConnKey) {
            prevConnKey = connKey;
            return;
        }
        if (prevConnKey === connKey) {
            return;
        }
        prevConnKey = connKey;
        abortController?.abort();
        abortController = null;
        quotaLoading.value = false;
        quotaState.value = { tone: 'neutral', text: DEFAULT_QUOTA_TEXT };
    });

    const queryQuota = async (): Promise<void> => {
        if (isDisposed) return;
        const conn = vm.connectionData.value;
        if (!conn.apiKey?.trim()) {
            quotaState.value = { tone: 'warn', text: '请先填写 API Key' };
            return;
        }

        abortController?.abort();
        const controller = new AbortController();
        abortController = controller;
        quotaLoading.value = true;
        try {
            const sub = await vm.querySubscription(controller.signal);
            if (isDisposed || abortController !== controller || controller.signal.aborted) {
                return;
            }
            if (sub.ok) {
                quotaState.value = { tone: 'ok', text: sub.summary };
            } else if (sub.isAuthError) {
                quotaState.value = { tone: 'error', text: sub.summary };
            } else {
                quotaState.value = { tone: 'warn', text: sub.summary };
            }
        } catch (err: unknown) {
            if (controller.signal.aborted || isDisposed) return;
            quotaState.value = {
                tone: 'error',
                text: err instanceof Error ? err.message : '订阅额度查询失败',
            };
        } finally {
            if (!isDisposed && abortController === controller) {
                abortController = null;
                quotaLoading.value = false;
            }
        }
    };

    const dispose = (): void => {
        isDisposed = true;
        abortController?.abort();
        abortController = null;
        stopWatch();
    };

    return { quotaState, quotaLoading, queryQuota, dispose };
}

export function NovelAITab(props: {
    vm: ProviderTabState;
    quotaController: NovelAIQuotaController;
    modelFields: FieldSchema<DrawingPresetData>[];
}): VNode {
    const { vm, quotaController, modelFields } = props;
    const { presetController } = vm;
    const draft = presetController.draftConfig.value;
    const dirtyFields = presetController.dirtyFields.value;
    const invalidFields = presetController.invalidFields.value;
    const connData = vm.connectionData.value;
    const serviceId = connData.activePresetId || NOVELAI_OFFICIAL_SERVICE_ID;
    const showQuotaRow = serviceId !== NOVELAI_CUSTOM_SERVICE_ID;
    const quotaView = quotaController.quotaState.value;
    const quotaBusy = quotaController.quotaLoading.value;

    const isDimsDirty = dirtyFields.has('width') || dirtyFields.has('height');
    const isSamplerDirty =
        dirtyFields.has('samplerName') ||
        dirtyFields.has('scheduler') ||
        dirtyFields.has('steps') ||
        dirtyFields.has('cfgScale') ||
        dirtyFields.has('seed');

    const effectiveModel = resolveNovelAIModelFromDraft(draft);
    const v5Effort = draft.v5Effort === 'medium' ? 'medium' : 'high';
    const capabilities = resolveNovelAIModelCapabilities(effectiveModel, v5Effort);
    const isV3Ddim =
        capabilities.family === 'v3' && (draft.samplerName || capabilities.defaultSampler) === 'ddim_v3';

    const samplerOptions = useMemo(
        () => [...capabilities.samplers],
        [capabilities.family]
    );
    const schedulerOptions = useMemo(
        () => [...capabilities.schedulers],
        [capabilities.family]
    );
    const effectiveSamplerValue = capabilities.samplers.some(
        (s) => s.value === draft.samplerName
    )
        ? (draft.samplerName as string)
        : capabilities.defaultSampler;
    const effectiveSchedulerValue = capabilities.schedulers.some(
        (s) => s.value === draft.scheduler
    )
        ? (draft.scheduler as string)
        : capabilities.defaultScheduler;

    const effectiveModelDraft: DrawingPresetData =
        capabilities.locksStepsTo !== undefined && draft.v5Effort !== 'medium'
            ? { ...draft, v5Effort: 'medium' }
            : draft;

    const quotaRowNode = showQuotaRow ? (
        <FormFieldView
            label="账户额度"
            tooltip="向官方 https://api.novelai.net/user/subscription 或 NovelAI 反代 /user/subscription 查询当前订阅等级、Anlas 与能量余额。官网直连受浏览端跨域限制时可切换「酒馆代理」或使用支持跨域的反代。"
        >
            <div className="da-nai-quota-row">
                <span className={`da-nai-quota-row__text is-${quotaView.tone}`}>
                    {quotaView.text}
                </span>
                <ButtonControl
                    label="查询额度"
                    variant="secondary"
                    size="sm"
                    loading={quotaBusy}
                    className="da-nai-quota-row__btn"
                    onClick={() => void quotaController.queryQuota()}
                />
            </div>
        </FormFieldView>
    ) : undefined;

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle="服务连接"
            showApiKey={true}
            providerPresets={NOVELAI_PROVIDER_PRESETS}
            presetLabel="服务商"
            presetTooltip="选择 NovelAI 官方服务、仅走标准请求头的 NovelAI 反代，或需在请求体附带 token 的第三方中转服务"
            urlPlaceholder="例如 https://example.com/novelai"
            showWorkflowManager={false}
            showLoraInPromptManager={false}
            connectionExtra={quotaRowNode}
        >
            <CardView title="生图配置">
                <PresetToolbar
                    presets={presetController.toolbarItems.value}
                    activePresetId={presetController.activePresetId.value}
                    dirty={presetController.isDirty.value}
                    onAction={(action, id) => presetController.handleAction(action, id)}
                    onImportFiles={(files) => void presetController.handleImportFiles(files)}
                />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">模型与画质</span>
                </div>

                <SchemaFieldsView
                    fields={modelFields}
                    model={effectiveModelDraft}
                    dirtyFields={dirtyFields}
                    invalidFields={invalidFields}
                    onFieldChange={(key, val) => {
                        if (key === 'baseModel' || key === 'customModel') {
                            presetController.patchDraft(
                                reconcileNovelAIDraftForModel(draft, { [key]: String(val || '') })
                            );
                            return;
                        }
                        if (key === 'v5Effort') {
                            presetController.patchDraft(
                                reconcileNovelAIDraftForModel(draft, {
                                    v5Effort: val === 'medium' ? 'medium' : 'high',
                                })
                            );
                            return;
                        }
                        presetController.updateDraft(key, val);
                    }}
                />

                <PromptPollingPanelView vm={vm} />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">分辨率与画幅</span>
                </div>

                <DimensionPicker
                    embedded={true}
                    width={draft.width || 832}
                    height={draft.height || 1216}
                    dirty={isDimsDirty}
                    onChange={(dims) =>
                        presetController.patchDraft({
                            width: dims.width,
                            height: dims.height,
                        })
                    }
                />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">采样与步数</span>
                </div>

                <SamplerCard
                    embedded={true}
                    showScheduler={true}
                    rangeConfig={NOVELAI_RANGE_CONFIG}
                    samplers={samplerOptions}
                    schedulers={schedulerOptions}
                    disabledSampler={Boolean(capabilities.locksSamplerTo)}
                    lockedSamplerName={capabilities.locksSamplerTo}
                    disabledScheduler={isV3Ddim}
                    disabledSteps={capabilities.locksStepsTo !== undefined}
                    lockedSteps={capabilities.locksStepsTo}
                    samplerTooltip={
                        capabilities.locksSamplerTo
                            ? '当前 V5 Medium 快速档位在服务端固定使用 k_euler_ancestral（切换回 High 档位可恢复自由选择）'
                            : undefined
                    }
                    schedulerTooltip={
                        isV3Ddim
                            ? 'V3 DDIM 采样器不使用独立调度器'
                            : capabilities.family === 'v5'
                              ? 'V5 噪点调度表：默认建议选「不指定」，由模型使用原生调度策略'
                              : undefined
                    }
                    stepsTooltip={
                        capabilities.locksStepsTo !== undefined
                            ? '当前 V5 Medium 快速档位固定为 14 步推理，原步数已保留（切回 High 档位自动恢复）'
                            : undefined
                    }
                    dirty={isSamplerDirty}
                    data={{
                        samplerName: effectiveSamplerValue,
                        scheduler: effectiveSchedulerValue,
                        steps: draft.steps ?? 28,
                        cfgScale: draft.cfgScale ?? 5.0,
                        seed: draft.seed ?? -1,
                    }}
                    onChange={(s) =>
                        presetController.patchDraft({
                            samplerName: s.samplerName,
                            scheduler: s.scheduler,
                            steps: s.steps,
                            cfgScale: s.cfgScale,
                            seed: s.seed,
                        })
                    }
                />
                <SchemaFieldRenderer
                    schema={CFG_RESCALE_FIELD}
                    model={draft}
                    dirty={dirtyFields.has('cfgRescale')}
                    invalid={invalidFields.has('cfgRescale')}
                    onChange={(val) =>
                        presetController.updateDraft('cfgRescale', val as number | undefined)
                    }
                />
            </CardView>
        </ProviderTabLayout>
    );
}

export function createNovelAITabView() {
    const vm = new ProviderTabState({
        provider: 'novelai',
        defaultServerUrl: NOVELAI_IMAGE_HOST,
        defaultServiceId: NOVELAI_OFFICIAL_SERVICE_ID,
        idPrefix: 'novelai_',
        promptMessageForNew: '请输入新生图参数预设名称:',
        defaultNewName: '新建预设',
        defaultModels: OFFICIAL_NOVELAI_MODELS.map((id) => ({
            label: formatNovelAIModelLabel(id),
            value: id,
        })),
        serviceProfiles: {
            fixedUrls: {
                ...(getProviderServiceProfileRules('novelai')?.fixedUrls || {}),
            },
        },
        defaultSamplers: [...NOVELAI_SAMPLER_OPTIONS],
        defaultSchedulers: [...NOVELAI_SCHEDULER_OPTIONS],
        defaultDraftTemplate: () => ({
            baseModel: 'nai-diffusion-4-5-full',
            width: 832,
            height: 1216,
            steps: 28,
            cfgScale: 5,
            samplerName: 'k_euler_ancestral',
            scheduler: 'karras',
            cfgRescale: 0,
            qualityToggle: true,
            ucPreset: 'heavy',
            variety: false,
            promptPresetId: '',
        }),
        validateRequired: (cfg) => {
            const missing: string[] = [];
            const effectiveModel = (cfg.customModel && cfg.customModel.trim()) || cfg.baseModel;
            if (!effectiveModel) missing.push('生图模型 (预置或自定义)');
            if (!cfg.width || !cfg.height) missing.push('画幅尺寸 (宽/高)');
            if (!cfg.samplerName) missing.push('采样算法');
            if (cfg.steps === undefined || cfg.steps === null || Number.isNaN(cfg.steps)) {
                missing.push('采样步数');
            }
            if (
                cfg.cfgScale === undefined ||
                cfg.cfgScale === null ||
                Number.isNaN(cfg.cfgScale)
            ) {
                missing.push('提示词引导系数 (CFG)');
            }
            return missing;
        },
    });

    const modelFields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'baseModel',
            label: '生图模型',
            type: 'select',
            options: () => vm.effectiveModelOptions.value,
            tooltip:
                '选择 NovelAI 官方生图模型。Full 完整模型数据集更广，适合多样化构图与多画师串风格融合；Curated 精选模型倾向标准简洁画风，搭配复杂画师串时建议优先选用 Full 模型。',
            transform: {
                toView: (v) => (v as string) || 'nai-diffusion-4-5-full',
                fromView: (v) => String(v),
            },
        },
        {
            key: 'customModel',
            label: '自定义模型标识',
            type: 'text',
            placeholder: '可选填写第三方接口模型标识（若填写将覆盖上述下拉选项）',
            tooltip:
                '可选填尚未内置的新版官方模型 ID，或反代/第三方中转服务端自建的模型标识名；填写后将覆盖上方预置下拉选项并以此名称向服务端发起请求。',
            transform: {
                toView: (v) => (v as string) || '',
                fromView: (v) => String(v || '').trim(),
            },
        },
        {
            key: 'qualityToggle',
            label: '官方画质标签',
            type: 'switch',
            defaultValue: true,
            tooltip:
                '对应 NovelAI 请求体中的 qualityToggle（网页端 Add Quality Tags）。默认开启，由服务端按所选模型代际自动附加官方画质标签（如 V4.5 Full 为 very aesthetic, masterpiece, no text）。',
            transform: {
                toView: (v) => v !== false,
                fromView: (v) => Boolean(v),
            },
        },
        {
            key: 'ucPreset',
            label: '官方负向预设',
            type: 'select',
            defaultValue: 'heavy',
            options: (m) => [...getNovelAIUcPresetsForModel(resolveNovelAIModelFromDraft(m))],
            tooltip:
                '对应 NovelAI 请求体中的 ucPreset（网页端 Undesired Content Preset），按模型代际自动适配选项并默认使用 Heavy。若所选第三方提示词预设已自带完整负向词且不希望叠加，可切换为「关闭 (None)」。',
            transform: {
                toView: (v, m) =>
                    normalizeNovelAIUcPreset(
                        v,
                        resolveNovelAIModelFamily(resolveNovelAIModelFromDraft(m))
                    ),
                fromView: (v, m) =>
                    normalizeNovelAIUcPreset(
                        v,
                        resolveNovelAIModelFamily(resolveNovelAIModelFromDraft(m))
                    ) as NovelAIUcPreset,
            },
        },
        {
            key: 'variety',
            label: '多样性增强 (Variety+)',
            type: 'switch',
            visibleWhen: (m) =>
                resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsVariety,
            tooltip:
                '按当前画幅分辨率动态计算 skip_cfg_above_sigma 阈值，在高噪阶段适当放宽 CFG 引导；可显著改善多画师串或复杂角色场景下的画面僵硬感（仅 V3 / V4 / V4.5 支持，V5 自动隐藏）。',
        },
        {
            key: 'smeaMode',
            label: 'SMEA 采样增强',
            type: 'select',
            options: [...NOVELAI_SMEA_MODE_OPTIONS],
            visibleWhen: (m) =>
                resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsSmea,
            tooltip:
                '仅 V3 架构模型可用：在高分辨率生图时减少多肢体与构图畸变；选用 ddim_v3 时自动禁用。',
            disabledWhen: (m) => (m.samplerName || 'k_euler_ancestral') === 'ddim_v3',
            transform: {
                toView: (v) => (v as string) || 'smea_dyn',
                fromView: (v) => String(v),
            },
        },
        {
            key: 'decrisper',
            label: '焦黑抑制 (Decrisper)',
            type: 'switch',
            visibleWhen: (m) =>
                resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsDecrisper,
            tooltip:
                '仅 V3 架构模型可用：高频噪点平滑技术，通过衰减极端像素极值消除高对比度边缘产生的焦黑噪点与过锐化伪影。',
        },
        {
            key: 'v5Effort',
            label: '推理档位 (Effort)',
            type: 'select',
            options: [...NOVELAI_V5_EFFORT_OPTIONS],
            visibleWhen: (m) =>
                resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsV5Effort,
            tooltip:
                '仅 nai-diffusion-5-full 支持：选择 Medium 省流快速档将请求 nai-diffusion-5-full-medium（固定 14 步与 k_euler_ancestral，不发送 cfg_rescale）；切回 High 即可恢复原步数与采样器配置。',
            transform: {
                toView: (v) => (v === 'medium' ? 'medium' : 'high'),
                fromView: (v) => (v === 'medium' ? 'medium' : 'high'),
            },
        },
        {
            key: 'straightAlpha',
            label: '透明背景 (Straight Alpha)',
            type: 'switch',
            visibleWhen: (m) =>
                resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m))
                    .supportsStraightAlpha,
            tooltip:
                '仅 V5 架构模型可用：原生透明通道输出（straight_alpha: true 并同步附加透明背景提示标识），适合立绘与去背景素材直出。',
        },
        {
            key: 'promptPresetId',
            label: '提示词预设',
            type: 'select',
            options: () => vm.promptPresetOptions.value,
            tooltip:
                '选择生图时自动拼接的正负向提示词预设（或启用多预设随机轮询）；插件会原样保留并直接传递预设与正文中的 weight::tag:: 与 {}/[] 语法。',
            invalidTooltip: (m) => `关联的提示词预设不存在或已失效 (ID: ${m.promptPresetId || ''})`,
        },
    ];

    const quotaController = createNovelAIQuotaController(vm);

    return createProviderTabView({
        id: 'novelai',
        title: 'NovelAI',
        className: 'da-tab-pane da-view-novelai',
        vm,
        onDispose: () => quotaController.dispose(),
        render: () => {
            void quotaController.quotaState.value;
            void quotaController.quotaLoading.value;
            return (
                <NovelAITab
                    vm={vm}
                    quotaController={quotaController}
                    modelFields={modelFields}
                />
            );
        },
    });
}
