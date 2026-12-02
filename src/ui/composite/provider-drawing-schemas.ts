/**
 * 生图服务参数预设声明式字段 Schema 与状态联动辅助集合。
 *
 * @remarks
 * 统一托管 ComfyUI、SD-WebUI、NovelAI、OpenAI 兼容、Gemini、Grok 的字段定义、
 * 画幅比例选项映射与切换模型后的参数协同校准逻辑，供主设置页与悬浮球快捷面板共同消费。
 */

import type { DrawingPresetData, NovelAIUcPreset, ProviderType } from '@types';
import {
    type AspectRatioPreset,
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
    '出图时自动附加在画面描述前后的画风与构图补充预设（也支持多预设随机轮询）。如果希望完全按剧情指令或原句出图，选「未选择提示词预设」留空即可。';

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
    if (
        provider === 'novelai' &&
        ('baseModel' in patch || 'customModel' in patch || 'v5Effort' in patch)
    ) {
        const reconciled = reconcileNovelAIDraftForModel(draft, {
            ...('baseModel' in patch ? { baseModel: String(patch.baseModel || '') } : {}),
            ...('customModel' in patch ? { customModel: String(patch.customModel || '') } : {}),
            ...('v5Effort' in patch
                ? { v5Effort: patch.v5Effort === 'medium' ? 'medium' : 'high' }
                : {}),
        });
        return { ...patch, ...reconciled };
    }

    if (provider === 'openai' && ('baseModel' in patch || 'customModel' in patch)) {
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

    if (provider === 'gemini' && ('baseModel' in patch || 'customModel' in patch)) {
        const merged: DrawingPresetData = { ...draft, ...patch };
        const effectiveModel = resolveEffectiveCloudModel(merged, 'gemini-2.5-flash-image');
        const sizePatch = reconcileGeminiImageSizeForModel(effectiveModel, merged.imageSize);
        return sizePatch ? { ...patch, ...sizePatch } : patch;
    }

    return patch;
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
    return {
        key: 'promptPresetId',
        label: '提示词预设',
        type: 'select',
        tooltip,
        options: getOptions,
        invalidTooltip: (m) => `关联的提示词预设不存在或已失效 (ID: ${m.promptPresetId || ''})`,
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
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'txt2imgWorkflowId',
            label: '文生图工作流 (txt2img)',
            compactLabel: '文生图工作流',
            type: 'select',
            placeholder: params.txt2imgPlaceholder,
            tooltip:
                '选择 API 格式的出图工作流：单文件底模选「Checkpoint」，分立底模（如 Flux / Qwen / MOSS）选「UNet」，两者均自动串联内置 LoraLoader 注入所选 LoRA。',
            options: params.getTxt2ImgOptions,
            invalidTooltip: (m) =>
                `关联的文生图工作流不存在或已失效 (ID: ${m.txt2imgWorkflowId || ''})`,
        },
        {
            key: 'inpaintPresetId',
            label: '局部重绘工作流 (Inpaint)',
            compactLabel: '局部重绘工作流',
            type: 'select',
            tooltip: '画板局部重绘专用，需选用包含底图与蒙版输入节点的工作流。',
            options: params.getInpaintOptions,
            invalidTooltip: (m) =>
                `关联的局部重绘工作流不存在或已失效 (ID: ${m.inpaintPresetId || ''})`,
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
    return [
        {
            key: 'baseModel',
            label: '主模型',
            type: 'select',
            placeholder: params.modelPlaceholder,
            tooltip:
                '单文件整合模型请配合「Checkpoint」工作流，分立扩散模型（diffusion_models / unet）请配合「UNet」工作流并在下方指定 CLIP 与 VAE。',
            options: params.getModelOptions,
            invalidTooltip: (m) => `当前服务端未检测到该主模型 (${m.baseModel || ''})`,
        },
        {
            key: 'clipName',
            label: 'CLIP 模型',
            type: 'select',
            tooltip:
                'Checkpoint 整合模型通常保留「使用模型内置」即可；UNet 分立模型须在此选定配套 CLIP 编码器。',
            options: params.getClipOptions,
            invalidTooltip: (m) => `当前服务端未检测到该 CLIP (${m.clipName || ''})`,
        },
        {
            key: 'vaeName',
            label: 'VAE 模型',
            type: 'select',
            tooltip:
                'Checkpoint 整合模型通常保留「使用模型内置」即可；UNet 分立模型须在此选定配套 VAE。',
            options: params.getVaeOptions,
            invalidTooltip: (m) => `当前服务端未检测到该 VAE (${m.vaeName || ''})`,
        },
    ];
}

/** SD-WebUI CLIP Skip 字段声明 */
export const SDWEBUI_CLIP_SKIP_FIELD: FieldSchema<DrawingPresetData> = {
    key: 'clipSkip',
    label: 'CLIP 跳过层数 (CLIP Skip)',
    compactLabel: 'CLIP 跳过层数',
    type: 'number',
    min: 1,
    max: 4,
    step: 1,
    precision: 0,
    defaultValue: 2,
    unit: ' 层',
    tooltip:
        'CLIP 文本编码器截断层数。二次元/动漫模型通常在第 2 层（倒数第 2 层）捕获最丰富的特征，推荐设为 2；传统真实系模型或 SDXL 多推荐设为 1。',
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
            label: '主模型',
            type: 'select',
            placeholder: params.modelPlaceholder,
            options: params.getModelOptions,
            invalidTooltip: (m) => `当前服务端未检测到该主模型 (${m.baseModel || ''})`,
        },
        {
            key: 'vaeName',
            label: 'VAE 模型',
            type: 'select',
            tooltip:
                '负责将潜空间特征解码为正常色彩与画质。若出图发灰、泛白或色彩失真，通常为未挂载或错配 VAE 所致；若主模型已内置烘焙 VAE，选择 automatic 即可。',
            options: params.getVaeOptions,
            invalidTooltip: (m) => `当前服务端未检测到该 VAE (${m.vaeName || ''})`,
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
        label: '启用高清修复 (Hires. fix)',
        compactLabel: '启用高清修复',
        type: 'switch',
    },
    {
        key: 'hiresUpscaler',
        label: '放大算法',
        type: 'select',
        options: (m) =>
            buildSelectOptionsWithCurrent(
                HIRES_UPSCALER_OPTIONS,
                (m.hiresUpscaler as string) || 'R-ESRGAN 4x+ Anime6B'
            ),
        tooltip:
            '高清放大算法。Latent 系列通过二次去噪丰富细节（较消耗显存）；R-ESRGAN 系列与 4x-UltraSharp 专注于增强边缘清晰度（显存开销小，动漫风格推荐 R-ESRGAN 4x+ Anime6B）。',
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => (v as string) || 'R-ESRGAN 4x+ Anime6B',
            fromView: (v) => String(v),
        },
    },
    {
        key: 'hiresScale',
        label: '放大倍率',
        type: 'number',
        min: 1.0,
        max: 4.0,
        step: 0.05,
        defaultValue: 1.5,
        precision: 2,
        unit: 'x',
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 1.5),
            fromView: (v) => Number(v),
        },
    },
    {
        key: 'hiresSteps',
        label: '高清修复步数',
        type: 'number',
        min: 0,
        max: 50,
        step: 1,
        precision: 0,
        defaultValue: 15,
        unit: ' 步',
        tooltip:
            '二次重绘去噪步数。设为 0 时直接复用基准采样步数；通常推荐 10~20 步，过高容易产生杂质伪影并拖慢出图速度。',
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 15),
            fromView: (v) => Math.round(Number(v)),
        },
    },
    {
        key: 'hiresDenoise',
        label: '重绘幅度',
        type: 'number',
        min: 0.0,
        max: 1.0,
        step: 0.01,
        defaultValue: 0.45,
        precision: 2,
        tooltip:
            '放大后的二次去噪幅度。决定放大阶段允许重塑细节的程度：推荐 0.35~0.50；低于 0.3 画面易出现模糊涂抹感；高于 0.6 可能改变原有面部结构或产生多肢体错误。',
        disabledWhen: (m) => !m.enableHires,
        transform: {
            toView: (v) => Number(v ?? 0.45),
            fromView: (v) => Number(v),
        },
    },
];

/** NovelAI CFG 重缩放字段声明 */
export const NOVELAI_CFG_RESCALE_FIELD: FieldSchema<DrawingPresetData> = {
    key: 'cfgRescale',
    label: 'CFG 重缩放 (CFG Rescale)',
    compactLabel: 'CFG 重缩放',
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

/** NovelAI 画质、负向与模型代际增强特性字段集合 */
export const NOVELAI_QUALITY_FIELDS: FieldSchema<DrawingPresetData>[] = [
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
        disabledWhen: (m) => resolveNovelAIViewModelState(m).isV3Ddim,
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
            toView: (_v, m) => resolveNovelAIViewModelState(m).v5Effort,
            fromView: (v) => (v === 'medium' ? 'medium' : 'high'),
        },
    },
    {
        key: 'straightAlpha',
        label: '透明背景 (Straight Alpha)',
        type: 'switch',
        visibleWhen: (m) =>
            resolveNovelAIModelCapabilities(resolveNovelAIModelFromDraft(m)).supportsStraightAlpha,
        tooltip:
            '仅 V5 架构模型可用：原生透明通道输出（straight_alpha: true 并同步附加透明背景提示标识），适合立绘与去背景素材直出。',
    },
];

/** 构建 NovelAI 主模型选择字段 */
export function createNovelAIBaseModelField(
    getModelOptions: () => Array<SelectOption | SelectOptGroup>
): FieldSchema<DrawingPresetData> {
    return {
        key: 'baseModel',
        label: '生图模型',
        type: 'select',
        options: getModelOptions,
        tooltip:
            '选择 NovelAI 官方生图模型。Full 完整模型数据集更广，适合多样化构图与多画师串风格融合；Curated 精选模型倾向标准简洁画风，搭配复杂画师串时建议优先选用 Full 模型。',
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
            label: '自定义模型标识',
            type: 'text',
            placeholder: '可选填写第三方接口模型标识（若填写将覆盖上述下拉选项）',
            tooltip:
                '可选填尚未内置的新版官方模型 ID，或反代/第三方中转服务端自建的模型标识名；填写后将覆盖上方预置下拉选项并以此名称向服务端发起请求。',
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
                '选择生图时自动拼接的正负向提示词预设（或启用多预设随机轮询）；插件会原样保留并直接传递预设与正文中的 weight::tag:: 与 {}/[] 语法。'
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
    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'baseModel',
            label: '生图模型',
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
            label: '自定义模型标识',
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

/** OpenAI DALL-E 3 专属参数字段声明 */
export const OPENAI_DALLE3_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'quality',
        label: '生成画质 (Quality)',
        compactLabel: '生成画质',
        type: 'select',
        options: OPENAI_QUALITY_OPTIONS,
        tooltip:
            'DALL-E 3 官方画质选项。hd（超清）在面部轮廓、文字细节与微小纹理上具有更高的解析度与一致性，单张计费约为标准版两倍；standard（标准）兼顾生成速度与经济性。',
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
        label: '画面风格 (Style)',
        compactLabel: '画面风格',
        type: 'select',
        options: OPENAI_STYLE_OPTIONS,
        tooltip:
            'DALL-E 3 画面风格选项。vivid（鲜明生动）具有更高饱和度、强烈戏剧光影与超现实艺术张力；natural（自然写实）色彩更柔和真实，类似相机直接拍摄的质感。',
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
        label: '生成画质 (Quality)',
        compactLabel: '生成画质',
        type: 'select',
        options: GPT_IMAGE_QUALITY_OPTIONS,
        tooltip: 'GPT Image 系列模型画质档位（auto / low / medium / high）。',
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
        label: '背景模式 (Background)',
        compactLabel: '背景模式',
        type: 'select',
        options: GPT_IMAGE_BACKGROUND_OPTIONS,
        tooltip: 'GPT Image 支持生成透明背景图像（需配合 png 或 webp 输出格式）。',
        transform: {
            toView: (v) => (v as string) || 'auto',
            fromView: (v) => String(v),
        },
    },
    {
        key: 'outputFormat',
        label: '输出格式 (Output Format)',
        compactLabel: '输出格式',
        type: 'segmented',
        options: GPT_IMAGE_OUTPUT_FORMAT_OPTIONS,
        tooltip: 'GPT Image 返回图像编码格式（png / jpeg / webp）。',
        transform: {
            toView: (v) => (v as string) || 'png',
            fromView: (v) => String(v),
        },
    },
];

/** Google Gemini 原生图像配置字段声明 */
export const GEMINI_IMAGE_CONFIG_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'aspectRatio',
        label: '画幅比例',
        type: 'select',
        options: GEMINI_ASPECT_RATIO_OPTIONS,
        tooltip:
            'Gemini 原生 imageConfig.aspectRatio 参数；选择「自动」时由模型或参考图自行决定构图比例。',
        transform: {
            toView: (v) => (v as string) || GEMINI_DEFAULT_ASPECT_RATIO,
            fromView: (v) => String(v),
        },
    },
    {
        key: 'imageSize',
        label: '分辨率档位',
        type: 'segmented',
        options: (m) => {
            const capabilities = resolveGeminiModelCapabilities(
                resolveEffectiveCloudModel(m, 'gemini-2.5-flash-image')
            );
            return buildGeminiImageSizeOptions(capabilities);
        },
        tooltip:
            '仅部分高阶模型支持该参数（gemini-3.1-flash-image-preview 支持 512px/1K/2K/4K；gemini-3-pro-image-preview 支持 1K/2K/4K）；选用「自动」时不显式传递档位，交由模型默认决定；2.5 Flash Image 自动隐藏。',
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

/** xAI Grok 原生图像配置字段声明 */
export const GROK_IMAGE_CONFIG_FIELDS: FieldSchema<DrawingPresetData>[] = [
    {
        key: 'aspectRatio',
        label: '画幅比例',
        type: 'select',
        options: GROK_ASPECT_RATIO_OPTIONS,
        tooltip:
            'xAI Grok Imagine 原生 aspect_ratio 参数（选择「自动」时由模型决定构图）。旧版 grok-2-image 不支持该参数。',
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
        label: '分辨率档位',
        type: 'segmented',
        options: GROK_RESOLUTION_OPTIONS,
        tooltip: 'Grok Imagine 支持 1K 与 2K 分辨率档位输出。',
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
    const rangeConfig = isNovelAI ? NOVELAI_RANGE_CONFIG : SD_RANGE_CONFIG;
    const stepsCfg = rangeConfig.steps ?? { min: 1, max: 100, step: 1, defaultValue: 25 };
    const cfgScaleCfg = rangeConfig.cfgScale ?? {
        min: 0.0,
        max: 20.0,
        step: 0.1,
        defaultValue: 7.0,
    };
    const defaultCfg =
        params.provider === 'sdwebui'
            ? 5.5
            : params.provider === 'comfyui'
              ? 6
              : (cfgScaleCfg.defaultValue ?? 5);

    const fields: FieldSchema<DrawingPresetData>[] = [
        {
            key: 'samplerName',
            label: '采样算法',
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
            label: '调度器',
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
            label: '采样步数',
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
            label: '引导系数 (CFG)',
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

    if (params.provider === 'sdwebui') {
        fields.push(SDWEBUI_CLIP_SKIP_FIELD);
    } else if (isNovelAI) {
        fields.push(NOVELAI_CFG_RESCALE_FIELD);
    }

    return fields;
}
