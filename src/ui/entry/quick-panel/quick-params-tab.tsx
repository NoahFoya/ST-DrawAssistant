/**
 * 悬浮球快捷面板 - 服务参数与模型配置页 (`provider`)。
 */

import type { VNode } from 'preact';
import type {
    DrawingPresetData,
    PromptPresetData,
    ProviderStoredConfig,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../../../config/constants';
import { getTabDisplayTitle } from '../../../config/tab-descriptors';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';
import { settingsStore } from '../../../store/settings-store';
import {
    COMFY_DEFAULT_SAMPLERS,
    COMFY_DEFAULT_SCHEDULERS,
    DEFAULT_ASPECT_RATIOS,
    GEMINI_MODEL_OPTIONS,
    GROK_MODEL_OPTIONS,
    OFFICIAL_NOVELAI_MODELS,
    OPENAI_MODEL_OPTIONS,
    SDWEBUI_DEFAULT_SAMPLERS,
    SDWEBUI_DEFAULT_SCHEDULERS,
    assertNever,
    buildSelectOptionsWithCurrent,
    formatNovelAIModelLabel,
    getProviderServiceProfileRules,
    getProviderServiceProfiles,
    isSiliconFlowService,
    resolveGrokModelCapabilities,
    resolveNovelAIViewModelState,
    resolveOpenAIAspectRatiosForFamily,
    resolveOpenAIModelCapabilities,
} from '../../../domain';
import { SchemaFieldsView, SelectControl, type FieldSchema } from '../../framework';
import {
    GEMINI_IMAGE_CONFIG_FIELDS,
    GROK_IMAGE_CONFIG_FIELDS,
    NOVELAI_QUALITY_FIELDS,
    OPENAI_DALLE3_FIELDS,
    OPENAI_GPT_IMAGE_FIELDS,
    SDWEBUI_HIRES_FIELDS,
    buildAspectRatioSelectPatch,
    buildAspectRatioSelectState,
    createCloudModelFields,
    createComfyModelFields,
    createComfyWorkflowFields,
    createNovelAIBaseModelField,
    createPromptPresetField,
    createQuickSamplerFields,
    createSDWebUIModelFields,
    resolveDrawingDraftPatch,
    resolveEffectiveCloudModel,
} from '../../composite';
import type { SelectOption } from '../../types';
import { QuickFormRow, QuickSection, type QuickPanelSubViewProps } from './quick-shared';

export function QuickProviderTab(props: QuickPanelSubViewProps): VNode {
    const { state, settings: s } = props;
    const quickCopy = uiCatalog.providers.quickParams;
    const provider = (s.activeProvider || 'comfyui') as ProviderType;
    const providerLabel = getTabDisplayTitle(provider);
    const providerCfg = settingsStore.getProviderConfig<ProviderStoredConfig>(provider) || {};
    const assetCache = providerCfg.assetCache;

    const drawingPresets = settingsStore.getPresets<DrawingPresetData>('drawing', provider);
    const promptPresets = settingsStore.getPresets<PromptPresetData>('prompts', provider);
    const workflowPresets = settingsStore.getPresets<WorkflowPresetData>('workflows');

    const activeDrawingPreset =
        drawingPresets.find((d) => d.id === providerCfg.activeDrawingPresetId) ||
        drawingPresets[0];
    const activeDrawingId = activeDrawingPreset?.id || '';
    const drawingData: DrawingPresetData = activeDrawingPreset?.data || {};
    const activePromptId = drawingData.promptPresetId || '';

    const updateDrawingPatch = (patch: Partial<DrawingPresetData>) => {
        if (!activeDrawingId) return;
        state.updateActiveDrawingPresetData(provider, activeDrawingId, patch);
    };

    const updateDrawingField = (key: keyof DrawingPresetData | string, val: unknown) => {
        updateDrawingPatch(
            resolveDrawingDraftPatch(
                provider,
                drawingData,
                { [key]: val } as Partial<DrawingPresetData>,
                { serviceId: providerCfg.serviceId, serverUrl: providerCfg.serverUrl }
            )
        );
    };

    const promptSelectOptions: SelectOption[] = [
        { label: quickCopy.unselectedOption, value: '' },
        { label: quickCopy.pollingOption, value: PROMPT_POLLING_PRESET_ID },
        ...promptPresets.map((pp) => ({ label: pp.name, value: pp.id })),
    ];
    const promptPresetField = createPromptPresetField(() =>
        buildSelectOptionsWithCurrent(promptSelectOptions, activePromptId)
    );

    const cachedModels: SelectOption[] = [
        ...(assetCache?.checkpoints || []),
        ...(assetCache?.unets || []),
    ].map((m) => ({ label: m, value: m }));
    const cachedClips: SelectOption[] = (assetCache?.clips || []).map((c) => ({
        label: c,
        value: c,
    }));
    const cachedVaes: SelectOption[] = (assetCache?.vaes || []).map((v) => ({
        label: v,
        value: v,
    }));
    const cachedSamplers: SelectOption[] = (assetCache?.samplers || []).map((sp) => ({
        label: sp,
        value: sp,
    }));
    const cachedSchedulers: SelectOption[] = (assetCache?.schedulers || []).map((sc) => ({
        label: sc,
        value: sc,
    }));

    const workflowOptions = workflowPresets.map((w) => ({ label: w.name, value: w.id }));
    const serviceProfiles = getProviderServiceProfiles(provider);
    const defaultServiceId = getProviderServiceProfileRules(provider)?.defaultServiceId || '';

    const renderServiceProfileRow = (): VNode | null => {
        if (serviceProfiles.length === 0) return null;
        return (
            <QuickFormRow label={quickCopy.serviceProfileLabel}>
                <SelectControl
                    value={providerCfg.serviceId || defaultServiceId}
                    options={serviceProfiles.map((p) => ({ label: p.label, value: p.id }))}
                    onChange={(val) => state.switchProviderService(provider, val)}
                />
            </QuickFormRow>
        );
    };

    const topModelFields = ((): FieldSchema<DrawingPresetData>[] => {
        switch (provider) {
            case 'comfyui':
                return [
                    ...createComfyWorkflowFields({
                        getTxt2ImgOptions: () =>
                            buildSelectOptionsWithCurrent(
                                workflowOptions,
                                drawingData.txt2imgWorkflowId,
                                quickCopy.unselectedOption
                            ),
                        getInpaintOptions: () =>
                            buildSelectOptionsWithCurrent(
                                workflowOptions,
                                drawingData.inpaintPresetId,
                                quickCopy.unselectedOption
                            ),
                    }),
                    ...createComfyModelFields({
                        getModelOptions: () =>
                            buildSelectOptionsWithCurrent(
                                cachedModels,
                                drawingData.baseModel,
                                quickCopy.unselectedOption
                            ),
                        getClipOptions: () =>
                            buildSelectOptionsWithCurrent(
                                cachedClips,
                                drawingData.clipName,
                                quickCopy.builtinOption
                            ),
                        getVaeOptions: () =>
                            buildSelectOptionsWithCurrent(
                                cachedVaes,
                                drawingData.vaeName,
                                quickCopy.builtinOption
                            ),
                    }),
                ];
            case 'sdwebui':
                return createSDWebUIModelFields({
                    includeClipSkip: false,
                    getModelOptions: () =>
                        buildSelectOptionsWithCurrent(
                            cachedModels,
                            drawingData.baseModel,
                            quickCopy.unselectedOption
                        ),
                    getVaeOptions: () =>
                        buildSelectOptionsWithCurrent(
                            [
                                { label: quickCopy.vaeAutomaticOption, value: 'automatic' },
                                { label: quickCopy.vaeNoneOption, value: 'None' },
                                ...cachedVaes,
                            ],
                            drawingData.vaeName || 'automatic'
                        ),
                });
            case 'novelai':
                return [
                    createNovelAIBaseModelField(() =>
                        buildSelectOptionsWithCurrent(
                            OFFICIAL_NOVELAI_MODELS.map((id) => ({
                                label: formatNovelAIModelLabel(id),
                                value: id,
                            })),
                            drawingData.baseModel || 'nai-diffusion-4-5-full'
                        )
                    ),
                ];
            case 'openai':
                return createCloudModelFields({
                    defaultBaseModel: 'gpt-image-1',
                    includeCustomModel: false,
                    getModelOptions: () =>
                        buildSelectOptionsWithCurrent(
                            [...cachedModels, ...OPENAI_MODEL_OPTIONS],
                            drawingData.baseModel || 'gpt-image-1'
                        ),
                });
            case 'gemini':
                return createCloudModelFields({
                    defaultBaseModel: 'gemini-2.5-flash-image',
                    includeCustomModel: false,
                    getModelOptions: () =>
                        buildSelectOptionsWithCurrent(
                            [...cachedModels, ...GEMINI_MODEL_OPTIONS],
                            drawingData.baseModel || 'gemini-2.5-flash-image'
                        ),
                });
            case 'grok':
                return createCloudModelFields({
                    defaultBaseModel: 'grok-imagine-image',
                    includeCustomModel: false,
                    getModelOptions: () =>
                        buildSelectOptionsWithCurrent(
                            [...cachedModels, ...GROK_MODEL_OPTIONS],
                            drawingData.baseModel || 'grok-imagine-image'
                        ),
                });
            default:
                return assertNever(provider, '未支持的快捷面板顶部模型服务类型');
        }
    })();

    const buildClassicSamplerFields = (classicProvider: 'comfyui' | 'sdwebui' | 'novelai') =>
        createQuickSamplerFields({
            provider: classicProvider,
            getSamplerOptions: (m) =>
                classicProvider === 'novelai'
                    ? buildSelectOptionsWithCurrent(
                          resolveNovelAIViewModelState(m).capabilities.samplers,
                          resolveNovelAIViewModelState(m).effectiveSampler
                      )
                    : buildSelectOptionsWithCurrent(
                          cachedSamplers.length > 0
                              ? cachedSamplers
                              : classicProvider === 'comfyui'
                                ? COMFY_DEFAULT_SAMPLERS
                                : SDWEBUI_DEFAULT_SAMPLERS,
                          m.samplerName
                      ),
            getSchedulerOptions: (m) =>
                classicProvider === 'novelai'
                    ? buildSelectOptionsWithCurrent(
                          resolveNovelAIViewModelState(m).capabilities.schedulers,
                          resolveNovelAIViewModelState(m).effectiveScheduler
                      )
                    : buildSelectOptionsWithCurrent(
                          cachedSchedulers.length > 0
                              ? cachedSchedulers
                              : classicProvider === 'comfyui'
                                ? COMFY_DEFAULT_SCHEDULERS
                                : SDWEBUI_DEFAULT_SCHEDULERS,
                          m.scheduler
                      ),
        });

    const renderClassicDimensionAndSampler = (
        classicProvider: 'comfyui' | 'sdwebui' | 'novelai'
    ): VNode => {
        const classicRatioState = buildAspectRatioSelectState({
            ratios: DEFAULT_ASPECT_RATIOS,
            width: drawingData.width,
            height: drawingData.height,
            defaultWidth: 832,
            defaultHeight: 1216,
        });
        const samplerFields = buildClassicSamplerFields(classicProvider);
        return (
            <>
                <QuickSection title={quickCopy.dimensionsSectionTitle}>
                    <QuickFormRow label={quickCopy.aspectRatioLabel}>
                        <SelectControl
                            value={classicRatioState.matchedId}
                            options={classicRatioState.options}
                            onChange={(val) => {
                                const patch = buildAspectRatioSelectPatch({
                                    selectedId: val,
                                    ratios: DEFAULT_ASPECT_RATIOS,
                                });
                                if (patch) updateDrawingPatch(patch);
                            }}
                        />
                    </QuickFormRow>
                </QuickSection>
                <QuickSection title={quickCopy.samplerSectionTitle}>
                    <SchemaFieldsView
                        density="compact"
                        fields={samplerFields}
                        model={drawingData}
                        onFieldChange={updateDrawingField}
                    />
                </QuickSection>
            </>
        );
    };

    const renderProviderSpecificSections = (): VNode | null => {
        if (!activeDrawingPreset) {
            return null;
        }
        switch (provider) {
            case 'comfyui':
                return renderClassicDimensionAndSampler('comfyui');
            case 'sdwebui':
                return (
                    <>
                        {renderClassicDimensionAndSampler('sdwebui')}
                        <QuickSection title={quickCopy.sdwebuiHiresSectionTitle}>
                            <SchemaFieldsView
                                density="compact"
                                fields={SDWEBUI_HIRES_FIELDS}
                                model={drawingData}
                                onFieldChange={updateDrawingField}
                            />
                        </QuickSection>
                    </>
                );
            case 'novelai':
                return (
                    <>
                        {renderClassicDimensionAndSampler('novelai')}
                        <QuickSection title={quickCopy.novelaiQualitySectionTitle}>
                            <SchemaFieldsView
                                density="compact"
                                fields={NOVELAI_QUALITY_FIELDS}
                                model={drawingData}
                                onFieldChange={updateDrawingField}
                            />
                        </QuickSection>
                    </>
                );
            case 'openai': {
                const openaiCaps = resolveOpenAIModelCapabilities(
                    resolveEffectiveCloudModel(drawingData, 'gpt-image-1')
                );
                const openaiSupportsAuto = Boolean(
                    openaiCaps.supportsAutoSize &&
                        !isSiliconFlowService(providerCfg.serviceId, providerCfg.serverUrl)
                );
                const openaiRatios = resolveOpenAIAspectRatiosForFamily(openaiCaps.family);
                const openaiRatioState = buildAspectRatioSelectState({
                    ratios: openaiRatios,
                    width: drawingData.width,
                    height: drawingData.height,
                    defaultWidth: 1024,
                    defaultHeight: openaiCaps.family === 'gpt-image' ? 1536 : 1024,
                    supportsAuto: openaiSupportsAuto,
                    aspectRatio: drawingData.aspectRatio,
                });
                return (
                    <QuickSection title={quickCopy.cloudParamsSectionTitle}>
                        <QuickFormRow label={quickCopy.aspectRatioLabel}>
                            <SelectControl
                                value={openaiRatioState.matchedId}
                                options={openaiRatioState.options}
                                onChange={(val) => {
                                    const patch = buildAspectRatioSelectPatch({
                                        selectedId: val,
                                        ratios: openaiRatios,
                                        supportsAuto: openaiSupportsAuto,
                                    });
                                    if (patch) updateDrawingPatch(patch);
                                }}
                            />
                        </QuickFormRow>
                        {openaiCaps.family === 'dall-e-3' && (
                            <SchemaFieldsView
                                density="compact"
                                fields={OPENAI_DALLE3_FIELDS}
                                model={drawingData}
                                onFieldChange={updateDrawingField}
                            />
                        )}
                        {openaiCaps.family === 'gpt-image' && (
                            <SchemaFieldsView
                                density="compact"
                                fields={OPENAI_GPT_IMAGE_FIELDS}
                                model={drawingData}
                                onFieldChange={updateDrawingField}
                            />
                        )}
                    </QuickSection>
                );
            }
            case 'gemini':
                return (
                    <QuickSection title={quickCopy.cloudParamsSectionTitle}>
                        <SchemaFieldsView
                            density="compact"
                            fields={GEMINI_IMAGE_CONFIG_FIELDS}
                            model={drawingData}
                            onFieldChange={updateDrawingField}
                        />
                    </QuickSection>
                );
            case 'grok': {
                const grokCaps = resolveGrokModelCapabilities(
                    resolveEffectiveCloudModel(drawingData, 'grok-imagine-image')
                );
                if (!grokCaps.supportsAspectRatio && !grokCaps.supportsResolution) {
                    return null;
                }
                return (
                    <QuickSection title={quickCopy.cloudParamsSectionTitle}>
                        <SchemaFieldsView
                            density="compact"
                            fields={GROK_IMAGE_CONFIG_FIELDS}
                            model={drawingData}
                            onFieldChange={updateDrawingField}
                        />
                    </QuickSection>
                );
            }
            default:
                return assertNever(provider, '未支持的快捷面板后端参数渲染服务类型');
        }
    };

    return (
        <div className="da-fqp-tab-content" data-tab="provider">
            <QuickSection
                title={quickCopy.presetSectionTitle}
                hint={formatUiText(quickCopy.currentServiceHintTemplate, { label: providerLabel })}
            >
                <QuickFormRow label={quickCopy.drawingPresetLabel}>
                    <SelectControl
                        value={activeDrawingId}
                        disabled={drawingPresets.length === 0}
                        options={
                            drawingPresets.length === 0
                                ? [{ label: quickCopy.noDrawingPresetOption, value: '' }]
                                : drawingPresets.map((dp) => ({ label: dp.name, value: dp.id }))
                        }
                        onChange={(val) =>
                            state.setProviderConfig(provider, {
                                activeDrawingPresetId: val,
                            })
                        }
                    />
                </QuickFormRow>

                {activeDrawingPreset && (
                    <SchemaFieldsView
                        density="compact"
                        fields={[promptPresetField]}
                        model={drawingData}
                        onFieldChange={updateDrawingField}
                    />
                )}

                {activeDrawingPreset && renderServiceProfileRow()}

                {activeDrawingPreset && topModelFields.length > 0 && (
                    <SchemaFieldsView
                        density="compact"
                        fields={topModelFields}
                        model={drawingData}
                        onFieldChange={updateDrawingField}
                    />
                )}
            </QuickSection>

            {renderProviderSpecificSections()}
        </div>
    );
}
