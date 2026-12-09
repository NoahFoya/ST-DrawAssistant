/**
 * SD-WebUI / Forge 生图服务专属设置选项卡视图 (SDWebUITab)。
 *
 * @remarks
 * 基于 Preact JSX、ProviderTabLayout、SchemaCard 与 ProviderTabState 构建：
 * 1. 顶部服务连接与状态检测卡片 (ConnectionCard)；
 * 2. 生图参数预设主控卡片 (CardView + PresetToolbar)：包含模型与网络架构字段 (SchemaFieldsView)、画幅尺寸 (DimensionPicker) 与采样控制 (SamplerCard)；
 * 3. 高清修复 (Hires. fix) 级联声明式卡片 (SchemaCard，子项通过 disabledWhen 联动)；
 * 4. 底部提示词与通用 LoRA 预设卡片 (PromptPresetCard)。
 */

import type { VNode } from 'preact';
import type { DrawingPresetData } from '@types';
import {
    CardView,
    SchemaCard,
    SchemaFieldsView,
    type FieldSchema,
} from '../framework';
import {
    DimensionPicker,
    SamplerCard,
    PresetToolbar,
    PromptPollingPanelView,
    SDWEBUI_HIRES_FIELDS,
    createSDWebUIModelFields,
} from '../composite';
import { SDWEBUI_DEFAULT_SAMPLERS, SDWEBUI_DEFAULT_SCHEDULERS } from '../../domain';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ProviderTabState } from '../state';
import { ProviderTabLayout, createProviderTabDescriptor, type ProviderTabController } from './provider-tab-layout';
import type { StatefulSettingsTabDescriptor } from '../types';

function SDWebUITab(props: {
    vm: ProviderTabState;
    modelFields: FieldSchema<DrawingPresetData>[];
    hiresFields: FieldSchema<DrawingPresetData>[];
}): VNode {
    const { vm, modelFields, hiresFields } = props;
    const { presetController } = vm;
    const draft = presetController.draftConfig.value;
    const dirtyFields = presetController.dirtyFields.value;
    const invalidFields = presetController.invalidFields.value;

    const isDimsDirty = dirtyFields.has('width') || dirtyFields.has('height');
    const isSamplerDirty =
        dirtyFields.has('samplerName') ||
        dirtyFields.has('scheduler') ||
        dirtyFields.has('steps') ||
        dirtyFields.has('cfgScale') ||
        dirtyFields.has('seed');

    const tabCopy = uiCatalog.providers.tabs.sdwebui;

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle={tabCopy.connectionTitle}
            connectionSubtitle={tabCopy.connectionSubtitle}
            urlPlaceholder={tabCopy.urlPlaceholder}
            showApiKey={false}
            showWorkflowManager={false}
            showLoraInPromptManager={true}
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
                    onFieldChange={(key, val) => presetController.updateDraft(key, val)}
                />

                <PromptPollingPanelView vm={vm} />

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{tabCopy.sections.dimensions}</span>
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
                    <span className="da-section-banner__title">{tabCopy.sections.sampler}</span>
                </div>

                <SamplerCard
                    embedded={true}
                    showScheduler={true}
                    samplers={vm.samplerOptions.value}
                    schedulers={vm.schedulerOptions.value}
                    dirty={isSamplerDirty}
                    data={{
                        samplerName: draft.samplerName || 'Euler a',
                        scheduler: draft.scheduler || 'Automatic',
                        steps: draft.steps ?? 28,
                        cfgScale: draft.cfgScale ?? 5.5,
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
            </CardView>

            <SchemaCard
                schema={{
                    id: 'sdwebui-hires',
                    title: tabCopy.hiresCardTitle,
                    subtitle: tabCopy.hiresCardSubtitle,
                    fields: hiresFields,
                }}
                model={draft}
                dirtyFields={dirtyFields}
                invalidFields={invalidFields}
                onFieldChange={(key, val) => presetController.updateDraft(key, val)}
            />
        </ProviderTabLayout>
    );
}

export function createSDWebUITabDescriptor(): StatefulSettingsTabDescriptor<ProviderTabController> {
    return createProviderTabDescriptor({
        id: 'sdwebui',
        title: getTabDisplayTitle('sdwebui'),
        className: 'da-view-sdwebui',
        setup: () => {
            const vm = new ProviderTabState({
                provider: 'sdwebui',
                defaultServerUrl: 'http://127.0.0.1:7860',
                idPrefix: 'sdwebui_preset_',
                promptMessageForNew: '请输入新生图参数预设名称:',
                defaultNewName: '新建预设',
                defaultSamplers: [...SDWEBUI_DEFAULT_SAMPLERS],
                defaultSchedulers: [...SDWEBUI_DEFAULT_SCHEDULERS],
                defaultDraftTemplate: () => ({
                    width: 832,
                    height: 1216,
                    samplerName: 'Euler a',
                    scheduler: 'Automatic',
                    steps: 28,
                    cfgScale: 5.5,
                    seed: -1,
                }),
                validateRequired: (cfg) => {
                    const missing: string[] = [];
                    if (!cfg.baseModel) missing.push('主模型');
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

            const tabCopy = uiCatalog.providers.tabs.sdwebui;

            const modelFields = createSDWebUIModelFields({
                getModelOptions: () => vm.effectiveModelOptions.value,
                getVaeOptions: () => vm.effectiveVaeOptions.value,
                getPromptPresetOptions: () => vm.promptPresetOptions.value,
                modelPlaceholder: tabCopy.modelPlaceholder,
                promptPresetTooltip: tabCopy.promptPresetTooltip,
            });

            const hiresFields = SDWEBUI_HIRES_FIELDS;

            return {
                vm,
                render: () => (
                    <SDWebUITab vm={vm} modelFields={modelFields} hiresFields={hiresFields} />
                ),
            };
        },
    });
}
