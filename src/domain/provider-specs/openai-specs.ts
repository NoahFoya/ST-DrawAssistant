/**
 * OpenAI 官方与兼容图像模型目录及能力表。
 */

import {
    type AspectRatioPreset,
    DEFAULT_ASPECT_RATIOS,
    GPT_IMAGE_ASPECT_RATIOS,
} from './dimensions';

export const OPENAI_OFFICIAL_SERVICE_ID = 'openai-official';
export const OPENAI_SILICONFLOW_SERVICE_ID = 'siliconflow';
export const OPENAI_CUSTOM_SERVICE_ID = 'custom';
export const OPENAI_API_BASE = 'https://api.openai.com/v1';
export const SILICONFLOW_API_BASE = 'https://api.siliconflow.cn/v1';

export const GPT_IMAGE_QUALITY_OPTIONS: Array<{ label: string; value: string }> = [
    { label: 'auto (自动)', value: 'auto' },
    { label: 'low (低)', value: 'low' },
    { label: 'medium (中)', value: 'medium' },
    { label: 'high (高)', value: 'high' },
];

export const GPT_IMAGE_BACKGROUND_OPTIONS: Array<{ label: string; value: string }> = [
    { label: 'auto (自动)', value: 'auto' },
    { label: 'transparent (透明背景)', value: 'transparent' },
    { label: 'opaque (不透明)', value: 'opaque' },
];

export const GPT_IMAGE_OUTPUT_FORMAT_OPTIONS: Array<{ label: string; value: string }> = [
    { label: 'png', value: 'png' },
    { label: 'jpeg', value: 'jpeg' },
    { label: 'webp', value: 'webp' },
];

export type OpenAIModelFamily = 'gpt-image' | 'compat';

export interface OpenAIModelCapabilities {
    readonly family: OpenAIModelFamily;
    /** 是否在请求体中发送 response_format: 'b64_json'（GPT Image 家族不支持该字段） */
    readonly sendResponseFormatB64: boolean;
    /** 是否支持 quality 参数 */
    readonly supportsQuality: boolean;
    /** quality 可选值 */
    readonly qualityOptions: readonly string[];
    /** 是否支持 style 参数 */
    readonly supportsStyle: boolean;
    /** 是否支持 background 参数 (auto / transparent / opaque) */
    readonly supportsBackground: boolean;
    /** 是否支持 output_format 参数 (png / jpeg / webp) */
    readonly supportsOutputFormat: boolean;
    /** 是否支持自动分辨率/尺寸（GPT Image 发送 size: "auto"，兼容后端省略 size） */
    readonly supportsAutoSize: boolean;
}

export const OPENAI_MODEL_OPTIONS: Array<{ label: string; value: string }> = [
    { label: 'gpt-image-1', value: 'gpt-image-1' },
    { label: 'gpt-image-1-mini', value: 'gpt-image-1-mini' },
    { label: 'gpt-image-1.5', value: 'gpt-image-1.5' },
];

export const SILICONFLOW_MODEL_OPTIONS: Array<{ label: string; value: string }> = [
    { label: 'black-forest-labs/FLUX.1-schnell', value: 'black-forest-labs/FLUX.1-schnell' },
    { label: 'black-forest-labs/FLUX.1-dev', value: 'black-forest-labs/FLUX.1-dev' },
    { label: 'Kwai-Kolors/Kolors', value: 'Kwai-Kolors/Kolors' },
];

export function isSiliconFlowService(serviceId?: string, serverUrl?: string): boolean {
    return (
        serviceId === OPENAI_SILICONFLOW_SERVICE_ID ||
        /(?:^|[./])siliconflow\.cn(?:[:/]|$)/i.test(serverUrl || '')
    );
}

/** 按服务商模板或服务端地址返回对应 OpenAI 兼容通道的内置模型列表 */
export function resolveOpenAIDefaultModelOptions(
    serviceId?: string,
    serverUrl?: string
): Array<{ label: string; value: string }> {
    return isSiliconFlowService(serviceId, serverUrl)
        ? SILICONFLOW_MODEL_OPTIONS
        : OPENAI_MODEL_OPTIONS;
}

/** 从 GET ${v1Base}/models 响应中过滤图像相关模型标识 */
export function filterOpenAIImageModels(
    models: Array<{ id?: string } | null | undefined>
): string[] {
    const IMAGE_KEYWORDS = ['image', 'flux', 'kolors', 'stable-diffusion'];
    return models
        .filter((m): m is { id: string } => typeof m?.id === 'string' && m.id.trim().length > 0)
        .map((m) => m.id.trim())
        .filter((id) => IMAGE_KEYWORDS.some((kw) => id.toLowerCase().includes(kw)));
}

export function resolveOpenAIModelCapabilities(modelId?: string): OpenAIModelCapabilities {
    const lower = (modelId || '').trim().toLowerCase();

    if (lower.includes('gpt-image')) {
        return {
            family: 'gpt-image',
            sendResponseFormatB64: false,
            supportsQuality: true,
            qualityOptions: ['auto', 'low', 'medium', 'high'],
            supportsStyle: false,
            supportsBackground: true,
            supportsOutputFormat: true,
            supportsAutoSize: true,
        };
    }

    return {
        family: 'compat',
        sendResponseFormatB64: false,
        supportsQuality: false,
        qualityOptions: [],
        supportsStyle: false,
        supportsBackground: false,
        supportsOutputFormat: false,
        supportsAutoSize: true,
    };
}

export function resolveOpenAIAspectRatiosForFamily(
    family: OpenAIModelFamily
): AspectRatioPreset[] {
    if (family === 'gpt-image') return GPT_IMAGE_ASPECT_RATIOS;
    return DEFAULT_ASPECT_RATIOS;
}

/**
 * 切换 OpenAI 生图模型或服务商通道时清理不兼容的尺寸（如从支持 auto 的模型切向不支持 auto 的模型/硅基通道）与画质枚举值。
 */
export function reconcileOpenAIDimensionsForModel(params: {
    baseModel?: string;
    customModel?: string;
    serviceId?: string;
    serverUrl?: string;
    aspectRatio?: string;
    width?: number;
    height?: number;
    quality?: string;
}): {
    aspectRatio?: string | undefined;
    width?: number;
    height?: number;
    quality?: string;
} {
    const effectiveModel =
        (params.customModel && params.customModel.trim()) || params.baseModel || 'gpt-image-1';
    const caps = resolveOpenAIModelCapabilities(effectiveModel);
    const isSiliconFlow = isSiliconFlowService(params.serviceId, params.serverUrl);
    const supportsAutoSize = caps.supportsAutoSize && !isSiliconFlow;
    const patch: {
        aspectRatio?: string | undefined;
        width?: number;
        height?: number;
        quality?: string;
    } = {};

    if (!supportsAutoSize && String(params.aspectRatio || '').trim().toLowerCase() === 'auto') {
        patch.aspectRatio = undefined;
        const ratios = resolveOpenAIAspectRatiosForFamily(caps.family);
        const fallbackDim = ratios[0] || { width: 1024, height: 1024 };
        if (
            typeof params.width !== 'number' ||
            !Number.isFinite(params.width) ||
            params.width <= 0
        ) {
            patch.width = fallbackDim.width;
        }
        if (
            typeof params.height !== 'number' ||
            !Number.isFinite(params.height) ||
            params.height <= 0
        ) {
            patch.height = fallbackDim.height;
        }
    }

    if (
        caps.supportsQuality &&
        caps.qualityOptions.length > 0 &&
        params.quality &&
        !caps.qualityOptions.includes(params.quality)
    ) {
        patch.quality = caps.qualityOptions.includes('medium') ? 'medium' : caps.qualityOptions[0];
    }

    return patch;
}
