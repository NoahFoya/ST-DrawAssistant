/**
 * ComfyUI 生图服务专属设置选项卡视图 (ComfyUITab)。
 *
 * @remarks
 * 基于 Preact JSX、ProviderTabLayout 与 ProviderTabState 构建：
 * 1. 顶部服务连接与状态检测卡片 (ProviderTabLayout 内置 ConnectionCard)；
 * 2. 生图参数预设工具栏 (PresetToolbar) 与统一配置卡片 (CardView)：包含模型/工作流字段 (SchemaFieldsView)、画幅尺寸 (DimensionPicker) 与采样控制 (SamplerCard)；
 * 3. 底部工作流管理器 (WorkflowCard) 与提示词/LoRA 预设卡片 (PromptPresetCard)。
 */

import type { VNode } from 'preact';
import type { DrawingPresetData } from '@types';
import {
    CardView,
    SchemaFieldsView,
    type FieldSchema,
} from '../framework';
import {
    DimensionPicker,
    SamplerCard,
    PresetToolbar,
    PromptPollingPanelView,
    createComfyModelFields,
    createComfyWorkflowFields,
} from '../composite';
import { COMFY_DEFAULT_SAMPLERS, COMFY_DEFAULT_SCHEDULERS } from '../../domain';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ProviderTabState } from '../state';
import { ProviderTabLayout, createProviderTabDescriptor, type ProviderTabController } from './provider-tab-layout';
import type { StatefulSettingsTabDescriptor } from '../types';

function ComfyUITab(props: {
    vm: ProviderTabState;
    workflowFields: FieldSchema<DrawingPresetData>[];
    modelFields: FieldSchema<DrawingPresetData>[];
}): VNode {
    const { vm, workflowFields, modelFields } = props;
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

    const tabCopy = uiCatalog.providers.tabs.comfyui;

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle={tabCopy.connectionTitle}
            connectionSubtitle={tabCopy.connectionSubtitle}
            urlPlaceholder={tabCopy.urlPlaceholder}
            showApiKey={false}
            showWorkflowManager={true}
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
                    <span className="da-section-banner__title">{tabCopy.sections.workflow}</span>
                </div>

                <SchemaFieldsView
                    fields={workflowFields}
                    model={draft}
                    dirtyFields={dirtyFields}
                    invalidFields={invalidFields}
                    onFieldChange={(key, val) => presetController.updateDraft(key, val)}
                />

                <PromptPollingPanelView vm={vm} />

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
                        samplerName: draft.samplerName || 'euler_ancestral',
                        scheduler: draft.scheduler || 'normal',
                        steps: draft.steps ?? 28,
                        cfgScale: draft.cfgScale ?? 6,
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
        </ProviderTabLayout>
    );
}

export function createComfyUITabDescriptor(): StatefulSettingsTabDescriptor<ProviderTabController> {
    return createProviderTabDescriptor({
        id: 'comfyui',
        title: getTabDisplayTitle('comfyui'),
        className: 'da-view-comfyui',
        setup: () => {
            const vm = new ProviderTabState({
                provider: 'comfyui',
                defaultServerUrl: 'http://127.0.0.1:8188',
                idPrefix: 'comfyui_preset_',
                promptMessageForNew: '请输入新生图参数预设名称:',
                defaultNewName: '新建预设',
                defaultSamplers: [...COMFY_DEFAULT_SAMPLERS],
                defaultSchedulers: [...COMFY_DEFAULT_SCHEDULERS],
                defaultDraftTemplate: () => ({
                    width: 832,
                    height: 1216,
                    samplerName: 'euler_ancestral',
                    scheduler: 'normal',
                    steps: 28,
                    cfgScale: 6,
                    seed: -1,
                }),
                checkWorkflowBindings: true,
                validateRequired: (cfg) => {
                    const missing: string[] = [];
                    if (!cfg.baseModel) missing.push('主模型');
                    if (!cfg.txt2imgWorkflowId) missing.push('文生图工作流');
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

            const tabCopy = uiCatalog.providers.tabs.comfyui;

            const workflowFields = createComfyWorkflowFields({
                getTxt2ImgOptions: () => vm.txt2imgWorkflowOptions.value,
                getInpaintOptions: () => vm.inpaintPresetOptions.value,
                getPromptPresetOptions: () => vm.promptPresetOptions.value,
                txt2imgPlaceholder: tabCopy.txt2imgPlaceholder,
                promptPresetTooltip: tabCopy.promptPresetTooltip,
            });

            const modelFields = createComfyModelFields({
                getModelOptions: () => vm.effectiveModelOptions.value,
                getClipOptions: () => vm.effectiveClipOptions.value,
                getVaeOptions: () => vm.effectiveVaeOptions.value,
                modelPlaceholder: tabCopy.modelPlaceholder,
            });

            return {
                vm,
                render: () => (
                    <ComfyUITab
                        vm={vm}
                        workflowFields={workflowFields}
                        modelFields={modelFields}
                    />
                ),
            };
        },
    });
}
