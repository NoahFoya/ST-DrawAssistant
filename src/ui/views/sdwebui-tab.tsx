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
    PromptPollingPanelView,
} from '../framework';
import {
    DimensionPicker,
    SamplerCard,
    PresetToolbar,
    SDWEBUI_HIRES_FIELDS,
    createSDWebUIModelFields,
} from '../composite';
import { SDWEBUI_DEFAULT_SAMPLERS, SDWEBUI_DEFAULT_SCHEDULERS } from '../../domain';
import { ProviderTabState } from '../state';
import { ProviderTabLayout, createProviderTabView } from './provider-tab-layout';

export function SDWebUITab(props: {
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

    return (
        <ProviderTabLayout
            vm={vm}
            connectionTitle="服务连接"
            urlPlaceholder="http://127.0.0.1:7860"
            showApiKey={false}
            showWorkflowManager={false}
            showLoraInPromptManager={true}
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
                    <span className="da-section-banner__title">模型与 VAE</span>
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
                    title: '高清修复 (Hires. fix)',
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

export function createSDWebUITabView() {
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

    const modelFields = createSDWebUIModelFields({
        getModelOptions: () => vm.effectiveModelOptions.value,
        getVaeOptions: () => vm.effectiveVaeOptions.value,
        getPromptPresetOptions: () => vm.promptPresetOptions.value,
        modelPlaceholder: '选择主模型文件',
        promptPresetTooltip:
            '出图时自动拼接在画面描述前后的正负向画风/质量词预设（也支持切换随机轮询，轮流套用不同画风）。如果想完全由剧情 AI 或手写指令决定画风，选「未选择提示词预设」留空即可。',
    });

    const hiresFields = SDWEBUI_HIRES_FIELDS;

    return createProviderTabView({
        id: 'sdwebui',
        title: 'SD-WebUI / Forge',
        className: 'da-tab-pane da-view-sdwebui',
        vm,
        render: () => <SDWebUITab vm={vm} modelFields={modelFields} hiresFields={hiresFields} />,
    });
}
