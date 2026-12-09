/**
 * Google Gemini 原生生图服务专属设置选项卡视图 (GeminiTabView)。
 */

import type { VNode } from 'preact';
import type { DrawingPresetData } from '@types';
import type { ProviderPreset } from '../composite/connection-card';
import {
    CardView,
    SchemaFieldsView,
    type FieldSchema,
} from '../framework';
import {
    PresetToolbar,
    PromptPollingPanelView,
    GEMINI_IMAGE_CONFIG_FIELDS,
    createCloudModelFields,
    resolveDrawingDraftPatch,
    resolveEffectiveCloudModel,
} from '../composite';
import { ProviderTabState, CustomBodyJsonController } from '../state';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ProviderTabLayout, createProviderTabDescriptor, type ProviderTabController } from './provider-tab-layout';
import type { StatefulSettingsTabDescriptor } from '../types';
import { CustomBodyJsonCard } from './cloud-tab-helpers';
import {
    GEMINI_API_BASE,
    GEMINI_MODEL_OPTIONS,
    GEMINI_OFFICIAL_SERVICE_ID,
    getProviderServiceProfileRules,
    getProviderServiceProfiles,
} from '../../domain';

const GEMINI_PROVIDER_PRESETS: ProviderPreset[] = [...getProviderServiceProfiles('gemini')];

function getEffectiveModel(draft: DrawingPresetData): string {
    return resolveEffectiveCloudModel(draft, 'gemini-2.5-flash-image');
}

function GeminiTab(props: {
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

    const tabCopy = uiCatalog.providers.tabs.gemini;

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle={tabCopy.connectionTitle}
            connectionSubtitle={tabCopy.connectionSubtitle}
            showApiKey={true}
            apiKeyPlaceholder={tabCopy.apiKeyPlaceholder}
            apiKeyTooltip={tabCopy.apiKeyTooltip}
            urlPlaceholder={tabCopy.urlPlaceholder}
            providerPresets={GEMINI_PROVIDER_PRESETS}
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
                            resolveDrawingDraftPatch('gemini', draft, { [key]: val })
                        )
                    }
                />

                <PromptPollingPanelView vm={vm} />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{tabCopy.sections.imageConfig}</span>
                </div>

                <SchemaFieldsView
                    fields={imageConfigFields}
                    model={draft}
                    dirtyFields={dirtyFields}
                    invalidFields={invalidFields}
                    onFieldChange={(key, val) => presetController.updateDraft(key, val)}
                />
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

export function createGeminiTabDescriptor(): StatefulSettingsTabDescriptor<ProviderTabController> {
    return createProviderTabDescriptor({
        id: 'gemini',
        title: getTabDisplayTitle('gemini'),
        className: 'da-view-gemini',
        setup: () => {
            let customBodyJson: CustomBodyJsonController | null = null;

            const geminiRules = getProviderServiceProfileRules('gemini');
            const vm = new ProviderTabState({
                provider: 'gemini',
                defaultServerUrl: GEMINI_API_BASE,
                defaultServiceId: GEMINI_OFFICIAL_SERVICE_ID,
                serviceProfiles: {
                    defaultUrls: { ...(geminiRules?.defaultUrls || {}) },
                },
                idPrefix: 'gemini_',
                promptMessageForNew: '请输入新生图参数预设名称:',
                defaultNewName: '新建预设',
                defaultModels: GEMINI_MODEL_OPTIONS,
                defaultDraftTemplate: () => ({
                    baseModel: 'gemini-2.5-flash-image',
                    aspectRatio: 'auto',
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
                    const effectiveModel = getEffectiveModel(cfg);
                    if (!effectiveModel) missing.push('模型标识 (预置或自定义)');
                    if (!cfg.aspectRatio) missing.push('画幅比例');
                    return missing;
                },
            });

            const jsonController = new CustomBodyJsonController(vm.presetController);
            customBodyJson = jsonController;

            const tabCopy = uiCatalog.providers.tabs.gemini;

            const modelFields = createCloudModelFields({
                defaultBaseModel: 'gemini-2.5-flash-image',
                getModelOptions: () => vm.effectiveModelOptions.value,
                customModelPlaceholder: tabCopy.customModelPlaceholder,
                customModelTooltip: tabCopy.customModelTooltip,
                getPromptPresetOptions: () => vm.promptPresetOptions.value,
            });

            const imageConfigFields = GEMINI_IMAGE_CONFIG_FIELDS;

            return {
                vm,
                customBodyJson: jsonController,
                render: () => (
                    <GeminiTab
                        vm={vm}
                        modelFields={modelFields}
                        imageConfigFields={imageConfigFields}
                        customBodyJson={jsonController}
                    />
                ),
            };
        },
    });
}
