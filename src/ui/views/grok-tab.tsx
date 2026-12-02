/**
 * xAI Grok 原生生图服务专属设置选项卡视图 (GrokTabView)。
 */

import type { VNode } from 'preact';
import type { DrawingPresetData } from '@types';
import type { ProviderPreset } from '../composite/connection-card';
import {
    CardView,
    SchemaFieldsView,
    type FieldSchema,
    PromptPollingPanelView,
} from '../framework';
import {
    PresetToolbar,
    GROK_IMAGE_CONFIG_FIELDS,
    createCloudModelFields,
    resolveEffectiveCloudModel,
} from '../composite';
import { ProviderTabState, CustomBodyJsonController } from '../state';
import { ProviderTabLayout, createProviderTabView } from './provider-tab-layout';
import { CustomBodyJsonCard } from './cloud-tab-helpers';
import {
    GROK_API_BASE,
    GROK_MODEL_OPTIONS,
    GROK_OFFICIAL_SERVICE_ID,
    getProviderServiceProfileRules,
    getProviderServiceProfiles,
    resolveGrokModelCapabilities,
} from '../../domain';

const GROK_PROVIDER_PRESETS: ProviderPreset[] = [...getProviderServiceProfiles('grok')];

function getEffectiveModel(draft: DrawingPresetData): string {
    return resolveEffectiveCloudModel(draft, 'grok-imagine-image');
}

export function GrokTab(props: {
    vm: ProviderTabState;
    modelFields: FieldSchema<DrawingPresetData>[];
    imageConfigFields: FieldSchema<DrawingPresetData>[];
    customBodyJson: CustomBodyJsonController;
}): VNode {
    const { vm, modelFields, imageConfigFields, customBodyJson } = props;
    const { presetController } = vm;
    const draft = presetController.draftConfig.value;
    const dirtyFields = presetController.dirtyFields.value;
    const invalidFields = presetController.invalidFields.value;
    const capabilities = resolveGrokModelCapabilities(getEffectiveModel(draft));

    return (
        <ProviderTabLayout
            vm={vm}
            showApiKey={true}
            apiKeyPlaceholder="输入 xAI API Key (Bearer)"
            urlPlaceholder="https://api.x.ai/v1"
            providerPresets={GROK_PROVIDER_PRESETS}
            showWorkflowManager={false}
            showLoraInPromptManager={false}
            showNegativeInPromptManager={false}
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
                    <span className="da-section-banner__title">生图模型</span>
                </div>

                <SchemaFieldsView
                    fields={modelFields}
                    model={draft}
                    dirtyFields={dirtyFields}
                    invalidFields={invalidFields}
                    onFieldChange={(key, val) => presetController.updateDraft(key, val)}
                />

                <PromptPollingPanelView vm={vm} />

                {(capabilities.supportsAspectRatio || capabilities.supportsResolution) && (
                    <>
                        <div className="da-section-banner">
                            <span className="da-section-banner__title">原生图像参数</span>
                        </div>

                        <SchemaFieldsView
                            fields={imageConfigFields}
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
                placeholder={'{\n  "user": "st-draw"\n}'}
            />
        </ProviderTabLayout>
    );
}

export function createGrokTabView() {
    let customBodyJson: CustomBodyJsonController | null = null;

    const grokRules = getProviderServiceProfileRules('grok');
    const vm = new ProviderTabState({
        provider: 'grok',
        defaultServerUrl: GROK_API_BASE,
        defaultServiceId: GROK_OFFICIAL_SERVICE_ID,
        serviceProfiles: {
            defaultUrls: { ...(grokRules?.defaultUrls || {}) },
        },
        idPrefix: 'grok_',
        promptMessageForNew: '请输入新生图参数预设名称:',
        defaultNewName: '新建预设',
        defaultModels: GROK_MODEL_OPTIONS,
        defaultDraftTemplate: () => ({
            baseModel: 'grok-imagine-image',
            aspectRatio: 'auto',
            resolution: '1k',
        }),
        onPresetApplied: (_preset, draft) => {
            customBodyJson?.syncFromDraft((draft.customBodyJson as string) || '');
        },
        canPerformAction: (action) => {
            if ((action === 'save' || action === 'saveAs') && customBodyJson && !customBodyJson.isValid.value) {
                return {
                    allowed: false,
                    message: '自定义请求体 JSON 语法格式不正确，无法保存预设。请检查括号与双引号',
                };
            }
            return { allowed: true };
        },
        validateRequired: (cfg) => {
            const missing: string[] = [];
            const effectiveModel = getEffectiveModel(cfg);
            if (!effectiveModel) missing.push('模型标识 (预置或自定义)');
            if (
                resolveGrokModelCapabilities(effectiveModel).supportsAspectRatio &&
                !cfg.aspectRatio
            ) {
                missing.push('画幅比例');
            }
            return missing;
        },
    });

    customBodyJson = new CustomBodyJsonController(vm.presetController);

    const modelFields = createCloudModelFields({
        defaultBaseModel: 'grok-imagine-image',
        getModelOptions: () => vm.effectiveModelOptions.value,
        customModelPlaceholder: '可选填写模型 ID（如 grok-imagine-image-pro）',
        customModelTooltip: '若填写，将覆盖上方下拉选择并直接使用该模型名称发起请求。',
        getPromptPresetOptions: () => vm.promptPresetOptions.value,
    });

    const imageConfigFields = GROK_IMAGE_CONFIG_FIELDS;

    return createProviderTabView({
        id: 'grok',
        title: 'xAI Grok',
        className: 'da-tab-pane da-view-grok',
        vm,
        customBodyJson,
        render: () => (
            <GrokTab
                vm={vm}
                modelFields={modelFields}
                imageConfigFields={imageConfigFields}
                customBodyJson={customBodyJson!}
            />
        ),
    });
}
