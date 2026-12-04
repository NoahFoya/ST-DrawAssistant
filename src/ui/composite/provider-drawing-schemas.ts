/**
 * 生图服务参数预设声明式字段 Schema 与状态联动辅助集合。
 *
 * @remarks
 * 统一托管 ComfyUI、SD-WebUI、NovelAI、OpenAI 兼容、Gemini、Grok 的字段定义、
 * 画幅比例选项映射与切换模型后的参数协同校准逻辑，供主设置页与悬浮球快捷面板共同消费。
 */

import type { DrawingPresetData, NovelAIUcPreset, ProviderType } from '@types';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import {
    type AspectRatioPreset,
    assertNever,
    GPT_IMAGE_BACKGROUND_OPTIONS,
    GPT_IMAGE_OUTPUT_FORMAT_OPTIONS,
    GPT_IMAGE_QUALITY_OPTIONS,
    GEMINI_ASPECT_RATIO_OPTIONS,
    GEMINI_DEFAULT_ASPECT_RATIO,
    GROK_ASPECT_RATIO_OPTIONS,
    GROK_DEFAULT_ASPECT_RATIO,
    GROK_DEFAULT_RESOLUTION,
    GROK_RESOLUTION_OPTIONS,
    HIRES_UPSCALER_OPTIONS,
    NOVELAI_RANGE_CONFIG,
    NOVELAI_SMEA_MODE_OPTIONS,
    NOVELAI_V5_EFFORT_OPTIONS,
    OPENAI_QUALITY_OPTIONS,
    OPENAI_STYLE_OPTIONS,
    SD_RANGE_CONFIG,
    buildGeminiImageSizeOptions,
    buildSelectOptionsWithCurrent,
    getNovelAIUcPresetsForModel,
    normalizeNovelAIUcPreset,
    reconcileGeminiImageSizeForModel,
    reconcileNovelAIDraftForModel,
    reconcileOpenAIDimensionsForModel,
    resolveGeminiEffectiveImageSize,
    resolveGeminiModelCapabilities,
    resolveGrokModelCapabilities,
    resolveNovelAIModelCapabilities,
    resolveNovelAIModelFamily,
    resolveNovelAIModelFromDraft,
    resolveNovelAIViewModelState,
} from '../../domain';
import type { FieldSchema } from '../framework';
import type { SelectOptGroup, SelectOption } from '../types';

const DEFAULT_PROMPT_PRESET_TOOLTIP =
    uiCatalog.providers.shared.drawingFields.promptPreset.tooltip;

export function resolveEffectiveCloudModel(
    draft: DrawingPresetData,
    fallbackModel: string
): string {
    return (draft.customModel && draft.customModel.trim()) || draft.baseModel || fallbackModel;
}

/**
 * 统一解析并计算生图参数字段修改后的单次合并补丁对象（自动衔接跨模型/跨通道参数校准）。
 */
export function resolveDrawingDraftPatch(
    provider: ProviderType,
    draft: DrawingPresetData,
    patch: Partial<DrawingPresetData>,
    serviceContext?: { readonly serviceId?: string; readonly serverUrl?: string }
): Partial<DrawingPresetData> {
    switch (provider) {
        case 'novelai': {
            if (!('baseModel' in patch || 'customModel' in patch || 'v5Effort' in patch)) {
                return patch;
            }
            const reconciled = reconcileNovelAIDraftForModel(draft, {
                ...('baseModel' in patch ? { baseModel: String(patch.baseModel || '') } : {}),
                ...('customModel' in patch ? { customModel: String(patch.customModel || '') } : {}),
                ...('v5Effort' in patch
                    ? { v5Effort: patch.v5Effort === 'medium' ? 'medium' : 'high' }
                    : {}),
            });
            return { ...patch, ...reconciled };
        }
        case 'openai': {
            if (!('baseModel' in patch || 'customModel' in patch)) {
                return patch;
            }
            const merged: DrawingPresetData = { ...draft, ...patch };
            const dimPatch = reconcileOpenAIDimensionsForModel({
                baseModel: merged.baseModel,
                customModel: merged.customModel,
                serviceId: serviceContext?.serviceId,
                serverUrl: serviceContext?.serverUrl,
                aspectRatio: merged.aspectRatio,
                width: merged.width,
                height: merged.height,
                quality: merged.quality,
            });
            return { ...patch, ...dimPatch };
        }
        case 'gemini': {
            if (!('baseModel' in patch || 'customModel' in patch)) {
                return patch;
            }
            const merged: DrawingPresetData = { ...draft, ...patch };
            const effectiveModel = resolveEffectiveCloudModel(merged, 'gemini-2.5-flash-image');
            const sizePatch = reconcileGeminiImageSizeForModel(effectiveModel, merged.imageSize);
            return sizePatch ? { ...patch, ...sizePatch } : patch;
        }
        case 'comfyui':
        case 'sdwebui':
        case 'grok':
            return patch;
        default:
            return assertNever(provider, '未处理的生图草稿校准服务类型');
    }
}

/**
 * 为紧凑下拉选择器构建画幅比例当前匹配项与选项列表。
 */
export function buildAspectRatioSelectState(params: {
    readonly ratios: ReadonlyArray<AspectRatioPreset>;
    readonly width?: number;
    readonly height?: number;
    readonly defaultWidth: number;
    readonly defaultHeight: number;
    readonly supportsAuto?: boolean;
    readonly aspectRatio?: string;
}): { readonly matchedId: string; readonly options: SelectOption[] } {
    const width = Number(params.width || params.defaultWidth);
    const height = Number(params.height || params.defaultHeight);
    const isAuto =
        Boolean(params.supportsAuto) &&
        String(params.aspectRatio || '').trim().toLowerCase() === 'auto';
    const matchedId = isAuto
        ? 'auto'
        : params.ratios.find((p) => p.width === width && p.height === height)?.id || 'custom';
    const options: SelectOption[] = [
        ...(params.supportsAuto ? [{ value: 'auto', label: '自动 (由模型决定)' }] : []),
        ...params.ratios.map((p) => ({
            value: p.id,
            label: p.label.includes('(') ? p.label : `${p.label} (${p.width}×${p.height})`,
        })),
        ...(matchedId === 'custom'
            ? [{ value: 'custom', label: `自定义 (${width}×${height})` }]
            : []),
    ];
    return { matchedId, options };
}

/**
 * 将紧凑画幅比例选择值转换为预设数据更新补丁。
 */
export function buildAspectRatioSelectPatch(params: {
    readonly selectedId: string;
    readonly ratios: ReadonlyArray<AspectRatioPreset>;
    readonly supportsAuto?: boolean;
}): Partial<DrawingPresetData> | null {
    if (params.supportsAuto && params.selectedId === 'auto') {
        return { aspectRatio: 'auto' };
    }
    const preset = params.ratios.find((p) => p.id === params.selectedId);
    if (!preset) {
        return null;
    }
    return params.supportsAuto !== undefined
        ? { aspectRatio: undefined, width: preset.width, height: preset.height }
        : { width: preset.width, height: preset.height };
}

/** 构建共用的「提示词预设」字段声明 */
export function createPromptPresetField(
    getOptions: () => Array<SelectOption | SelectOptGroup>,
    tooltip = DEFAULT_PROMPT_PRESET_TOOLTIP
): FieldSchema<DrawingPresetData> {
    const fieldCopy = uiCatalog.providers.shared.drawingFields.promptPreset;
    return {
        key: 'promptPresetId',
        label: fieldCopy.label,
        type: 'select',
        tooltip,
        options: getOptions,
        invalidTooltip: (m) =>
            formatUiText(fieldCopy.invalidTooltipTemplate, { id: m.promptPresetId || '' }),
    };
}

/** 构建 ComfyUI 工作流绑定字段组 */
export function createComfyWorkflowFields(params: {
    readonly getTxt2ImgOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getInpaintOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getPromptPresetOptions?: () => Array<SelectOption | SelectOptGroup>;
    readonly txt2imgPlaceholder?: string;
    readonly promptPresetTooltip?: string;
}): FieldSchema<DrawingPresetData>[] {
    const wfCopy = uiCatalog.providers.shared.drawingFields.comfyWorkflow;
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'txt2imgWorkflowId',
            label: wfCopy.txt2img.label,
            compactLabel: wfCopy.txt2img.compactLabel,
            type: 'select',
            placeholder: params.txt2imgPlaceholder,
            tooltip: wfCopy.txt2img.tooltip,
            options: params.getTxt2ImgOptions,
            invalidTooltip: (m) =>
                formatUiText(wfCopy.txt2img.invalidTooltipTemplate, {
                    id: m.txt2imgWorkflowId || '',
                }),
        },
        {
            key: 'inpaintPresetId',
            label: wfCopy.inpaint.label,
            compactLabel: wfCopy.inpaint.compactLabel,
            type: 'select',
            tooltip: wfCopy.inpaint.tooltip,
            options: params.getInpaintOptions,
            invalidTooltip: (m) =>
                formatUiText(wfCopy.inpaint.invalidTooltipTemplate, {
                    id: m.inpaintPresetId || '',
                }),
        },
    ];
    if (params.getPromptPresetOptions) {
        fields.push(
            createPromptPresetField(params.getPromptPresetOptions, params.promptPresetTooltip)
        );
    }
    return fields;
}

/** 构建 ComfyUI 模型与编码器字段组 */
export function createComfyModelFields(params: {
    readonly getModelOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getClipOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getVaeOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly modelPlaceholder?: string;
}): FieldSchema<DrawingPresetData>[] {
    const modelCopy = uiCatalog.providers.shared.drawingFields.comfyModel;
    return [
        {
            key: 'baseModel',
            label: modelCopy.baseModel.label,
            type: 'select',
            placeholder: params.modelPlaceholder,
            tooltip: modelCopy.baseModel.tooltip,
            options: params.getModelOptions,
            invalidTooltip: (m) =>
                formatUiText(modelCopy.baseModel.invalidTooltipTemplate, {
                    name: m.baseModel || '',
                }),
        },
        {
            key: 'clipName',
            label: modelCopy.clipName.label,
            type: 'select',
            tooltip: modelCopy.clipName.tooltip,
            options: params.getClipOptions,
            invalidTooltip: (m) =>
                formatUiText(modelCopy.clipName.invalidTooltipTemplate, {
                    name: m.clipName || '',
                }),
        },
        {
            key: 'vaeName',
            label: modelCopy.vaeName.label,
            type: 'select',
            tooltip: modelCopy.vaeName.tooltip,
            options: params.getVaeOptions,
            invalidTooltip: (m) =>
                formatUiText(modelCopy.vaeName.invalidTooltipTemplate, {
                    name: m.vaeName || '',
                }),
        },
    ];
}

const sdwebuiDrawingCopy = uiCatalog.providers.shared.drawingFields.sdwebui;

/** SD-WebUI CLIP Skip 字段声明 */
export const SDWEBUI_CLIP_SKIP_FIELD: FieldSchema<DrawingPresetData> = {
    key: 'clipSkip',
    label: sdwebuiDrawingCopy.clipSkip.label,
    compactLabel: sdwebuiDrawingCopy.clipSkip.compactLabel,
    type: 'number',
    min: 1,
    max: 4,
    step: 1,
    precision: 0,
    defaultValue: 2,
    unit: sdwebuiDrawingCopy.clipSkip.unit,
    tooltip: sdwebuiDrawingCopy.clipSkip.tooltip,
    transform: {
        toView: (v) => Number(v ?? 2),
        fromView: (v) => Math.round(Number(v)),
    },
};

/** 构建 SD-WebUI / Forge 模型与编码器字段组 */
export function createSDWebUIModelFields(params: {
    readonly getModelOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getVaeOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getPromptPresetOptions?: () => Array<SelectOption | SelectOptGroup>;
    readonly modelPlaceholder?: string;
    readonly includeClipSkip?: boolean;
    readonly promptPresetTooltip?: string;
}): FieldSchema<DrawingPresetData>[] {
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'baseModel',
            label: sdwebuiDrawingCopy.baseModel.label,
            type: 'select',
            placeholder: params.modelPlaceholder,
            options: params.getModelOptions,
            invalidTooltip: (m) =>
                formatUiText(sdwebuiDrawingCopy.baseModel.invalidTooltipTemplate, {
                    name: m.baseModel || '',
                }),
        },
        {
            key: 'vaeName',
            label: sdwebuiDrawingCopy.vaeName.label,
            type: 'select',
            tooltip: sdwebuiDrawingCopy.vaeName.tooltip,
            options: params.getVaeOptions,
            invalidTooltip: (m) =>
                formatUiText(sdwebuiDrawingCopy.vaeName.invalidTooltipTemplate, {
                    name: m.vaeName || '',
                }),
            transform: {
                toView: (v) => (v as string) || 'automatic',
                fromView: (v) => String(v),
            },
        },
    ];
    if (params.includeClipSkip !== false) {
        fields.push(SDWEBUI_CLIP_SKIP_FIELD);
    }
    if (params.getPromptPresetOptions) {
        fields.push(
            createPromptPresetField(params.getPromptPresetOptions, params.promptPresetTooltip)
        );
    }
    return fields;
}

/** SD-WebUI 高清修复 (Hires. fix) 级联字段声明列表 */
export const SDWEBUI_HIRES_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'enableHires',
        label: sdwebuiDrawingCopy.enableHires.label,
        compactLabel: sdwebuiDrawingCopy.enableHires.compactLabel,
        type: 'switch',
    },
    {
        key: 'hiresUpscaler',
        label: sdwebuiDrawingCopy.hiresUpscaler.label,
        type: 'select',
        options: (m) =>
            buildSelectOptionsWithCurrent(
                HIRES_UPSCALER_OPTIONS,
                (m.hiresUpscaler as string) || 'R-ESRGAN 4x+ Anime6B'
            ),
        tooltip: sdwebuiDrawingCopy.hiresUpscaler.tooltip,
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => (v as string) || 'R-ESRGAN 4x+ Anime6B',
            fromView: (v) => String(v),
        },
    },
    {
        key: 'hiresScale',
        label: sdwebuiDrawingCopy.hiresScale.label,
        type: 'number',
        min: 1.0,
        max: 4.0,
        step: 0.05,
        defaultValue: 1.5,
        precision: 2,
        unit: sdwebuiDrawingCopy.hiresScale.unit,
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 1.5),
            fromView: (v) => Number(v),
        },
    },
    {
        key: 'hiresSteps',
        label: sdwebuiDrawingCopy.hiresSteps.label,
        type: 'number',
        min: 0,
        max: 50,
        step: 1,
        precision: 0,
        defaultValue: 15,
        unit: sdwebuiDrawingCopy.hiresSteps.unit,
        tooltip: sdwebuiDrawingCopy.hiresSteps.tooltip,
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 15),
            fromView: (v) => Math.round(Number(v)),
        },
    },
    {
        key: 'hiresDenoise',
        label: sdwebuiDrawingCopy.hiresDenoise.label,
        type: 'number',
        min: 0.0,
        max: 1.0,
        step: 0.01,
        defaultValue: 0.45,
        precision: 2,
        tooltip: sdwebuiDrawingCopy.hiresDenoise.tooltip,
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 0.45),
            fromView: (v) => Number(v),
        },
    },
];

const novelaiDrawingCopy = uiCatalog.providers.shared.drawingFields.novelai;

/** NovelAI CFG 重缩放字段声明 */
export const NOVELAI_CFG_RESCALE_FIELD: FieldSchema<DrawingPresetData> = {
    key: 'cfgRescale',
    label: novelaiDrawingCopy.cfgRescale.label,
    compactLabel: novelaiDrawingCopy.cfgRescale.compactLabel,
    type: 'number',
    min: 0.0,
    max: 1.0,
    step: 0.02,
    defaultValue: 0.0,
    precision: 2,
    tooltip: novelaiDrawingCopy.cfgRescale.tooltip,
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

/** NovelAI 画质、负向与模型代际增强特性字段集合 */
export const NOVELAI_QUALITY_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'qualityToggle',
        label: novelaiDrawingCopy.qualityToggle.label,
        type: 'switch',
        defaultValue: true,
        tooltip: novelaiDrawingCopy.qualityToggle.tooltip,
        transform: {
            toView: (v) => v !== false,
            fromView: (v) => Boolean(v),
        },
    },
    {
        key: 'ucPreset',
        label: novelaiDrawingCopy.ucPreset.label,
        type: 'select',
        defaultValue: 'heavy',
        options: (m) => [...getNovelAIUcPresetsForModel(resolveNovelAIModelFromDraft(m))],
        tooltip: novelaiDrawingCopy.ucPreset.tooltip,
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
        label: novelaiDrawingCopy.variety.label,
        type: 'switch',
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsVariety,
        tooltip: novelaiDrawingCopy.variety.tooltip,
    },
    {
        key: 'smeaMode',
        label: novelaiDrawingCopy.smeaMode.label,
        type: 'select',
        options: [...NOVELAI_SMEA_MODE_OPTIONS],
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsSmea,
        tooltip: novelaiDrawingCopy.smeaMode.tooltip,
        disabledWhen: (m) => resolveNovelAIViewModelState(m).isV3Ddim,
        transform: {
            toView: (v) => (v as string) || 'smea_dyn',
            fromView: (v) => String(v),
        },
    },
    {
        key: 'decrisper',
        label: novelaiDrawingCopy.decrisper.label,
        type: 'switch',
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsDecrisper,
        tooltip: novelaiDrawingCopy.decrisper.tooltip,
    },
    {
        key: 'v5Effort',
        label: novelaiDrawingCopy.v5Effort.label,
        type: 'select',
        options: [...NOVELAI_V5_EFFORT_OPTIONS],
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsV5Effort,
        tooltip: novelaiDrawingCopy.v5Effort.tooltip,
        transform: {
            toView: (_v, m) => resolveNovelAIViewModelState(m).v5Effort,
            fromView: (v) => (v === 'medium' ? 'medium' : 'high'),
        },
    },
    {
        key: 'straightAlpha',
        label: novelaiDrawingCopy.straightAlpha.label,
        type: 'switch',
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsStraightAlpha,
        tooltip: novelaiDrawingCopy.straightAlpha.tooltip,
    },
];

/** 构建 NovelAI 主模型选择字段 */
export function createNovelAIBaseModelField(
    getModelOptions: () => Array<SelectOption | SelectOptGroup>
): FieldSchema<DrawingPresetData> {
    return {
        key: 'baseModel',
        label: novelaiDrawingCopy.baseModel.label,
        type: 'select',
        options: getModelOptions,
        tooltip: novelaiDrawingCopy.baseModel.tooltip,
        transform: {
            toView: (v) => (v as string) || 'nai-diffusion-4-5-full',
            fromView: (v) => String(v),
        },
    };
}

/** 构建 NovelAI 完整「模型与画质」字段列表 */
export function createNovelAIModelFields(params: {
    readonly getModelOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly getPromptPresetOptions?: () => Array<SelectOption | SelectOptGroup>;
    readonly includeCustomModel?: boolean;
}): FieldSchema<DrawingPresetData>[] {
    const fields: FieldSchema<DrawingPresetData>[] = [createNovelAIBaseModelField(params.getModelOptions)];
    if (params.includeCustomModel !== false) {
        fields.push({
            key: 'customModel',
            label: novelaiDrawingCopy.customModel.label,
            type: 'text',
            placeholder: novelaiDrawingCopy.customModel.placeholder,
            tooltip: novelaiDrawingCopy.customModel.tooltip,
            transform: {
                toView: (v) => (v as string) || '',
                fromView: (v) => String(v || '').trim(),
            },
        });
    }
    fields.push(...NOVELAI_QUALITY_FIELDS);
    if (params.getPromptPresetOptions) {
        fields.push(
            createPromptPresetField(
                params.getPromptPresetOptions,
                uiCatalog.providers.tabs.novelai.promptPresetTooltip
            )
        );
    }
    return fields;
}

/** 构建云端服务商共用的「生图模型 + 自定义模型 + 提示词预设」字段列表 */
export function createCloudModelFields(params: {
    readonly defaultBaseModel: string;
    readonly getModelOptions: () => Array<SelectOption | SelectOptGroup>;
    readonly customModelPlaceholder?: string;
    readonly customModelTooltip?: string;
    readonly includeCustomModel?: boolean;
    readonly getPromptPresetOptions?: () => Array<SelectOption | SelectOptGroup>;
}): FieldSchema<DrawingPresetData>[] {
    const fieldsCopy = uiCatalog.providers.shared.drawingFields;
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'baseModel',
            label: fieldsCopy.baseModelCloud.label,
            type: 'select',
            options: params.getModelOptions,
            transform: {
                toView: (v) => (v as string) || params.defaultBaseModel,
                fromView: (v) => String(v),
            },
        },
    ];
    if (params.includeCustomModel !== false) {
        fields.push({
            key: 'customModel',
            label: fieldsCopy.customModel.label,
            type: 'text',
            placeholder: params.customModelPlaceholder,
            tooltip: params.customModelTooltip,
            transform: {
                toView: (v) => (v as string) || '',
                fromView: (v) => String(v || '').trim(),
            },
        });
    }
    if (params.getPromptPresetOptions) {
        fields.push(createPromptPresetField(params.getPromptPresetOptions));
    }
    return fields;
}

const openaiDrawingCopy = uiCatalog.providers.shared.drawingFields.openai;

/** OpenAI DALL-E 3 专属参数字段声明 */
export const OPENAI_DALLE3_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'quality',
        label: openaiDrawingCopy.qualityDallE3.label,
        compactLabel: openaiDrawingCopy.qualityDallE3.compactLabel,
        type: 'select',
        options: OPENAI_QUALITY_OPTIONS,
        tooltip: openaiDrawingCopy.qualityDallE3.tooltip,
        transform: {
            toView: (v) => {
                const s = String(v || '');
                return s === 'standard' || s === 'hd' ? s : 'standard';
            },
            fromView: (v) => String(v),
        },
    },
    {
        key: 'style',
        label: openaiDrawingCopy.styleDallE3.label,
        compactLabel: openaiDrawingCopy.styleDallE3.compactLabel,
        type: 'select',
        options: OPENAI_STYLE_OPTIONS,
        tooltip: openaiDrawingCopy.styleDallE3.tooltip,
        transform: {
            toView: (v) => (v as string) || 'vivid',
            fromView: (v) => String(v),
        },
    },
];

/** OpenAI GPT Image 专属参数字段声明 */
export const OPENAI_GPT_IMAGE_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'quality',
        label: openaiDrawingCopy.qualityGptImage.label,
        compactLabel: openaiDrawingCopy.qualityGptImage.compactLabel,
        type: 'select',
        options: GPT_IMAGE_QUALITY_OPTIONS,
        tooltip: openaiDrawingCopy.qualityGptImage.tooltip,
        transform: {
            toView: (v) => {
                const s = String(v || '');
                return ['auto', 'low', 'medium', 'high'].includes(s) ? s : 'medium';
            },
            fromView: (v) => String(v),
        },
    },
    {
        key: 'background',
        label: openaiDrawingCopy.backgroundGptImage.label,
        compactLabel: openaiDrawingCopy.backgroundGptImage.compactLabel,
        type: 'select',
        options: GPT_IMAGE_BACKGROUND_OPTIONS,
        tooltip: openaiDrawingCopy.backgroundGptImage.tooltip,
        transform: {
            toView: (v) => (v as string) || 'auto',
            fromView: (v) => String(v),
        },
    },
    {
        key: 'outputFormat',
        label: openaiDrawingCopy.outputFormatGptImage.label,
        compactLabel: openaiDrawingCopy.outputFormatGptImage.compactLabel,
        type: 'segmented',
        options: GPT_IMAGE_OUTPUT_FORMAT_OPTIONS,
        tooltip: openaiDrawingCopy.outputFormatGptImage.tooltip,
        transform: {
            toView: (v) => (v as string) || 'png',
            fromView: (v) => String(v),
        },
    },
];

const geminiDrawingCopy = uiCatalog.providers.shared.drawingFields.gemini;

/** Google Gemini 原生图像配置字段声明 */
export const GEMINI_IMAGE_CONFIG_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'aspectRatio',
        label: geminiDrawingCopy.aspectRatio.label,
        type: 'select',
        options: GEMINI_ASPECT_RATIO_OPTIONS,
        tooltip: geminiDrawingCopy.aspectRatio.tooltip,
        transform: {
            toView: (v) => (v as string) || GEMINI_DEFAULT_ASPECT_RATIO,
            fromView: (v) => String(v),
        },
    },
    {
        key: 'imageSize',
        label: geminiDrawingCopy.imageSize.label,
        type: 'segmented',
        options: (m) => {
            const capabilities = resolveGeminiModelCapabilities(
                resolveEffectiveCloudModel(m, 'gemini-2.5-flash-image')
            );
            return buildGeminiImageSizeOptions(capabilities);
        },
        tooltip: geminiDrawingCopy.imageSize.tooltip,
        visibleWhen: (m) =>
            resolveGeminiModelCapabilities(resolveEffectiveCloudModel(m, 'gemini-2.5-flash-image'))
                .supportsImageSize,
        transform: {
            toView: (v, m) =>
                resolveGeminiEffectiveImageSize(
                    v,
                    resolveGeminiModelCapabilities(
                        resolveEffectiveCloudModel(m, 'gemini-2.5-flash-image')
                    )
                ),
            fromView: (v) => String(v || ''),
        },
    },
];

const grokDrawingCopy = uiCatalog.providers.shared.drawingFields.grok;

/** xAI Grok 原生图像配置字段声明 */
export const GROK_IMAGE_CONFIG_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'aspectRatio',
        label: grokDrawingCopy.aspectRatio.label,
        type: 'select',
        options: GROK_ASPECT_RATIO_OPTIONS,
        tooltip: grokDrawingCopy.aspectRatio.tooltip,
        visibleWhen: (m) =>
            resolveGrokModelCapabilities(resolveEffectiveCloudModel(m, 'grok-imagine-image'))
                .supportsAspectRatio,
        transform: {
            toView: (v) => (v as string) || GROK_DEFAULT_ASPECT_RATIO,
            fromView: (v) => String(v),
        },
    },
    {
        key: 'resolution',
        label: grokDrawingCopy.resolution.label,
        type: 'segmented',
        options: GROK_RESOLUTION_OPTIONS,
        tooltip: grokDrawingCopy.resolution.tooltip,
        visibleWhen: (m) =>
            resolveGrokModelCapabilities(resolveEffectiveCloudModel(m, 'grok-imagine-image'))
                .supportsResolution,
        transform: {
            toView: (v) => (v as string) || GROK_DEFAULT_RESOLUTION,
            fromView: (v) => String(v),
        },
    },
];

/**
 * 构建快捷面板的采样与步数紧凑字段列表（共用 `NOVELAI_RANGE_CONFIG` / `SD_RANGE_CONFIG` 与特征字段）。
 */
export function createQuickSamplerFields(params: {
    readonly provider: 'comfyui' | 'sdwebui' | 'novelai';
    readonly getSamplerOptions: (draft: DrawingPresetData) => SelectOption[];
    readonly getSchedulerOptions: (draft: DrawingPresetData) => SelectOption[];
}): FieldSchema<DrawingPresetData>[] {
    const isNovelAI = params.provider === 'novelai';
    let rangeConfig = SD_RANGE_CONFIG;
    let defaultCfg: number;
    let extraField: FieldSchema<DrawingPresetData> | null = null;

    switch (params.provider) {
        case 'comfyui':
            rangeConfig = SD_RANGE_CONFIG;
            defaultCfg = 6;
            break;
        case 'sdwebui':
            rangeConfig = SD_RANGE_CONFIG;
            defaultCfg = 5.5;
            extraField = SDWEBUI_CLIP_SKIP_FIELD;
            break;
        case 'novelai':
            rangeConfig = NOVELAI_RANGE_CONFIG;
            defaultCfg = rangeConfig.cfgScale?.defaultValue ?? 5;
            extraField = NOVELAI_CFG_RESCALE_FIELD;
            break;
        default:
            return assertNever(params.provider, '未支持的采样器快捷字段服务类型');
    }

    const stepsCfg = rangeConfig.steps ?? { min: 1, max: 100, step: 1, defaultValue: 25 };
    const cfgScaleCfg = rangeConfig.cfgScale ?? {
        min: 0.0,
        max: 20.0,
        step: 0.1,
        defaultValue: 7.0,
    };

    const samplerCopy = uiCatalog.providers.shared.samplerCard.fields;
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'samplerName',
            label: samplerCopy.samplerName.label,
            type: 'select',
            options: params.getSamplerOptions,
            disabledWhen: (m) =>
                isNovelAI && Boolean(resolveNovelAIViewModelState(m).capabilities.locksSamplerTo),
            transform: {
                toView: (v, m) =>
                    isNovelAI
                        ? resolveNovelAIViewModelState(m).effectiveSampler
                        : String(v ?? ''),
                fromView: (v) => String(v),
            },
        },
        {
            key: 'scheduler',
            label: samplerCopy.scheduler.label,
            type: 'select',
            options: params.getSchedulerOptions,
            disabledWhen: (m) => isNovelAI && resolveNovelAIViewModelState(m).isV3Ddim,
            transform: {
                toView: (v, m) =>
                    isNovelAI
                        ? resolveNovelAIViewModelState(m).effectiveScheduler
                        : String(v ?? ''),
                fromView: (v) => String(v),
            },
        },
        {
            key: 'steps',
            label: samplerCopy.steps.label,
            type: 'number',
            min: stepsCfg.min,
            max: stepsCfg.max,
            step: stepsCfg.step,
            precision: 0,
            defaultValue: 28,
            disabledWhen: (m) =>
                isNovelAI &&
                resolveNovelAIViewModelState(m).capabilities.locksStepsTo !== undefined,
            transform: {
                toView: (v, m) =>
                    isNovelAI
                        ? (resolveNovelAIViewModelState(m).capabilities.locksStepsTo ??
                          Number(v ?? 28))
                        : Number(v ?? 28),
                fromView: (v) => Math.round(Number(v)),
            },
        },
        {
            key: 'cfgScale',
            label: samplerCopy.cfgScale.label,
            type: 'number',
            min: cfgScaleCfg.min,
            max: cfgScaleCfg.max,
            step: cfgScaleCfg.step,
            precision: 1,
            defaultValue: defaultCfg,
            transform: {
                toView: (v) => Number(v ?? defaultCfg),
                fromView: (v) => Number(v),
            },
        },
    ];

    if (extraField) {
        fields.push(extraField);
    }

    return fields;
}
