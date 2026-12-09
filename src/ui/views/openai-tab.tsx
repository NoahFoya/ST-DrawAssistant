/**
 * OpenAI 兼容生图服务专属设置选项卡视图 (OpenAITab)。
 *
 * @remarks
 * 基于 Preact JSX、ProviderTabLayout 与 ProviderTabState 构建：
 * 1. 顶部服务连接与状态检测卡片 (ConnectionCard，支持服务商模板与 Bearer Token)；
 * 2. 生图参数预设主控卡片 (CardView + PresetToolbar)：包含模型选择、画幅比例 (DimensionPicker) 及 GPT Image 专属参数；
 * 3. 自定义请求参数 JSON 扩展卡片（支持实时语法校验，非法时标红 .is-invalid 并拦截保存）；
 * 4. 底部提示词预设卡片 (PromptPresetCard，showLoraInPromptManager: false, showNegativeInPromptManager: false)。
 */

import type { VNode } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type { DrawingPresetData } from '@types';
import type { ProviderPreset } from '../composite/connection-card';
import {
    CardView,
    SchemaFieldsView,
    type FieldSchema,
} from '../framework';
import {
    DimensionPicker,
    PresetToolbar,
    PromptPollingPanelView,
    OPENAI_GPT_IMAGE_FIELDS,
    createCloudModelFields,
    resolveDrawingDraftPatch,
} from '../composite';
import { ProviderTabState, CustomBodyJsonController } from '../state';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ProviderTabLayout, createProviderTabDescriptor, type ProviderTabController } from './provider-tab-layout';
import type { StatefulSettingsTabDescriptor } from '../types';
import { CustomBodyJsonCard } from './cloud-tab-helpers';
import {
    OPENAI_API_BASE,
    OPENAI_MODEL_OPTIONS,
    OPENAI_OFFICIAL_SERVICE_ID,
    getProviderServiceProfileRules,
    getProviderServiceProfiles,
    isSiliconFlowService,
    reconcileOpenAIDimensionsForModel,
    resolveOpenAIAspectRatiosForFamily,
    resolveOpenAIDefaultModelOptions,
    resolveOpenAIModelCapabilities,
} from '../../domain';

const OPENAI_PROVIDER_PRESETS: ProviderPreset[] = [...getProviderServiceProfiles('openai')];

function OpenAITab(props: {
    vm: ProviderTabState;
    modelFields: FieldSchema<DrawingPresetData>[];
    customBodyJson: CustomBodyJsonController;
}): VNode {
    const { vm, modelFields, customBodyJson } = props;
    const { presetController } = vm;
    const draft = presetController.draftConfig.value;
    const dirtyFields = presetController.dirtyFields.value;
    const invalidFields = presetController.invalidFields.value;
    const conn = vm.connectionData.value;
    const isSiliconFlow = isSiliconFlowService(conn?.activePresetId, conn?.serverUrl);

    const effectiveModel =
        (draft.customModel && draft.customModel.trim()) || draft.baseModel || 'gpt-image-1';
    const capabilities = resolveOpenAIModelCapabilities(effectiveModel);
    const isGptImage = capabilities.family === 'gpt-image';
    const supportsAutoSize = capabilities.supportsAutoSize && !isSiliconFlow;

    const isDimsDirty =
        dirtyFields.has('width') || dirtyFields.has('height') || dirtyFields.has('aspectRatio');

    const prevSupportsAutoRef = useRef(supportsAutoSize);
    useEffect(() => {
        const wasSupported = prevSupportsAutoRef.current;
        prevSupportsAutoRef.current = supportsAutoSize;
        if (!wasSupported || supportsAutoSize) {
            return;
        }
        const latest = presetController.draftConfig.value;
        const patch = reconcileOpenAIDimensionsForModel({
            baseModel: latest.baseModel,
            customModel: latest.customModel,
            serviceId: conn?.activePresetId,
            serverUrl: conn?.serverUrl,
            aspectRatio: latest.aspectRatio,
            width: latest.width,
            height: latest.height,
            quality: latest.quality,
        });
        if (Object.keys(patch).length > 0) {
            presetController.patchDraft(patch);
        }
    }, [supportsAutoSize]);

    const tabCopy = uiCatalog.providers.tabs.openai;

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle={tabCopy.connectionTitle}
            connectionSubtitle={tabCopy.connectionSubtitle}
            showApiKey={true}
            providerPresets={OPENAI_PROVIDER_PRESETS}
            showWorkflowManager={false}
            showLoraInPromptManager={false}
            showNegativeInPromptManager={false}
        >
            <CardView title={tabCopy.configCardTitle} subtitle={tabCopy.configCardSubtitle}>
                <PresetToolbar
                    presets={presetController.toolbarItems.value}
                    activePresetId={presetController.activePresetId.value}
                    dirty={presetController.isDirty.value}
                    onAction={(action, id) => presetController.handleAction(action, id)}
                    onImportFiles={(files) => void presetController.handleImportFiles(files)}
                />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{tabCopy.sections.model}</span>
                </div>

                <SchemaFieldsView
                    fields={modelFields}
                    model={draft}
                    dirtyFields={dirtyFields}
                    invalidFields={invalidFields}
                    onFieldChange={(key, val) =>
                        presetController.patchDraft(
                            resolveDrawingDraftPatch('openai', draft, { [key]: val }, {
                                serviceId: conn?.activePresetId,
                                serverUrl: conn?.serverUrl,
                            })
                        )
                    }
                />

                <PromptPollingPanelView vm={vm} />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{tabCopy.sections.dimensions}</span>
                </div>

                <DimensionPicker
                    key={`${capabilities.family}:${supportsAutoSize ? 'auto' : 'fixed'}`}
                    embedded={true}
                    allowAuto={supportsAutoSize}
                    aspectRatio={supportsAutoSize ? draft.aspectRatio : undefined}
                    width={draft.width ?? 1024}
                    height={draft.height ?? (isGptImage ? 1536 : 1024)}
                    aspectRatios={resolveOpenAIAspectRatiosForFamily(capabilities.family)}
                    dirty={isDimsDirty}
                    onChange={(dims) =>
                        presetController.patchDraft({
                            aspectRatio:
                                supportsAutoSize && dims.aspectRatio === 'auto'
                                    ? 'auto'
                                    : undefined,
                            width: dims.width,
                            height: dims.height,
                        })
                    }
                />

                {isGptImage && (
                    <>
                        <div className="da-section-banner">
                            <span className="da-section-banner__title">
                                {tabCopy.sections.gptImage}
                            </span>
                        </div>

                        <SchemaFieldsView
                            fields={OPENAI_GPT_IMAGE_FIELDS}
                            model={draft}
                            dirtyFields={dirtyFields}
                            invalidFields={invalidFields}
                            onFieldChange={(key, val) => presetController.updateDraft(key, val)}
                        />
                    </>
                )}
            </CardView>

            <CustomBodyJsonCard
                controller={customBodyJson}
                dirtyFields={dirtyFields}
                invalidFields={invalidFields}
                placeholder={tabCopy.customBodyPlaceholder}
            />
        </ProviderTabLayout>
    );
}

export function createOpenAITabDescriptor(): StatefulSettingsTabDescriptor<ProviderTabController> {
    return createProviderTabDescriptor({
        id: 'openai',
        title: getTabDisplayTitle('openai'),
        className: 'da-view-openai',
        setup: () => {
            let customBodyJson: CustomBodyJsonController | null = null;

            const openaiRules = getProviderServiceProfileRules('openai');
            const vm = new ProviderTabState({
                provider: 'openai',
                defaultServerUrl: OPENAI_API_BASE,
                defaultServiceId: OPENAI_OFFICIAL_SERVICE_ID,
                serviceProfiles: {
                    defaultUrls: { ...(openaiRules?.defaultUrls || {}) },
                },
                idPrefix: 'openai_',
                promptMessageForNew: '请输入新生图参数预设名称:',
                defaultNewName: '新建预设',
                defaultModels: OPENAI_MODEL_OPTIONS,
                getDefaultModels: (conn) =>
                    resolveOpenAIDefaultModelOptions(conn.activePresetId, conn.serverUrl),
                defaultDraftTemplate: () => ({
                    baseModel: 'gpt-image-1',
                    aspectRatio: 'auto',
                    width: 1024,
                    height: 1536,
                    quality: 'medium',
                    background: 'auto',
                    outputFormat: 'png',
                    promptPresetId: '',
                }),
                onPresetApplied: (_preset, draft) => {
                    customBodyJson?.syncFromDraft((draft.customBodyJson as string) || '');
                },
                canPerformAction: (action) => {
                    if (
                        (action === 'save' || action === 'saveAs') &&
                        customBodyJson &&
                        !customBodyJson.isValid.value
                    ) {
                        return {
                            allowed: false,
                            message:
                                '自定义请求体 JSON 语法格式不正确，无法保存预设。请检查括号与双引号',
                        };
                    }
                    return { allowed: true };
                },
                validateRequired: (cfg) => {
                    const missing: string[] = [];
                    const effectiveModel =
                        (cfg.customModel && cfg.customModel.trim()) || cfg.baseModel;
                    if (!effectiveModel) missing.push('模型标识 (预置或自定义)');
                    const conn = vm?.connectionData.value;
                    const isSiliconFlow = isSiliconFlowService(
                        conn?.activePresetId,
                        conn?.serverUrl
                    );
                    const supportsAutoSize =
                        resolveOpenAIModelCapabilities(effectiveModel).supportsAutoSize &&
                        !isSiliconFlow;
                    const isAutoSize =
                        supportsAutoSize &&
                        String(cfg.aspectRatio || '').trim().toLowerCase() === 'auto';
                    if (
                        !isAutoSize &&
                        (typeof cfg.width !== 'number' ||
                            !Number.isFinite(cfg.width) ||
                            cfg.width <= 0 ||
                            typeof cfg.height !== 'number' ||
                            !Number.isFinite(cfg.height) ||
                            cfg.height <= 0)
                    ) {
                        missing.push('画幅尺寸 (宽/高)');
                    }
                    return missing;
                },
            });

            const jsonController = new CustomBodyJsonController(vm.presetController);
            customBodyJson = jsonController;

            const tabCopy = uiCatalog.providers.tabs.openai;

            const modelFields = createCloudModelFields({
                defaultBaseModel: 'gpt-image-1',
                getModelOptions: () => vm.effectiveModelOptions.value,
                customModelPlaceholder: tabCopy.customModelPlaceholder,
                customModelTooltip: tabCopy.customModelTooltip,
                getPromptPresetOptions: () => vm.promptPresetOptions.value,
            });

            return {
                vm,
                customBodyJson: jsonController,
                render: () => (
                    <OpenAITab
                        vm={vm}
                        modelFields={modelFields}
                        customBodyJson={jsonController}
                    />
                ),
            };
        },
    });
}
