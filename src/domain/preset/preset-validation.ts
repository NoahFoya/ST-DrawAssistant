/**
 * 预设名称归一化、导入对象安全清洗与分类校验纯函数。
 */

import type { PresetCategory } from '@types';
import { AppValidationError } from '../errors';
import { validateAiPromptPresetPayload } from '../llm/prompt-preset';

const FORBIDDEN_IMPORT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 判断值是否为普通键值对象（非 null / 数组） */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 预设名称归一化键（用于 UI 判重与存储写入保持一致） */
export function normalizePresetNameKey(name: string): string {
    return name.trim().toLowerCase();
}

/** 剥离文件名末尾 `.json` 扩展名作为导入预设的默认名称 */
export function stripJsonExtension(fileName?: string): string {
    return typeof fileName === 'string' ? fileName.replace(/\.json$/i, '').trim() : '';
}

/** 递归剔除 `__proto__` / `constructor` / `prototype` 等危险原型键，防止导入外部 JSON 时引入原型污染属性 */
export function sanitizeImportedObject<T>(value: T): T {
    if (Array.isArray(value)) {
        return value.map((item) => sanitizeImportedObject(item)) as unknown as T;
    }
    if (!value || typeof value !== 'object') {
        return value;
    }
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
        if (FORBIDDEN_IMPORT_KEYS.has(key)) continue;
        result[key] = sanitizeImportedObject((value as Record<string, unknown>)[key]);
    }
    return result as T;
}

const OUTFIT_ONLY_PART_KEYS = [
    'style',
    'headwear',
    'outerwear',
    'top',
    'bottom',
    'bra',
    'panties',
    'legwear',
    'shoes',
];
const CHARACTER_ONLY_PART_KEYS = [
    'appearance',
    'hair',
    'face',
    'features',
    'neck_shoulders',
    'breasts',
    'upper_back',
    'abdomen',
    'arms',
    'hands',
    'hips',
    'genitals',
    'anus',
    'legs',
    'feet',
];

function hasAnyKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
    return keys.some((key) => key in obj);
}

function hasDrawingFields(data: Record<string, unknown>): boolean {
    return (
        'samplerName' in data ||
        'scheduler' in data ||
        'steps' in data ||
        'cfgScale' in data ||
        'aspectRatio' in data ||
        'txt2imgWorkflowId' in data ||
        'baseModel' in data
    );
}

function hasPromptPresetFields(data: Record<string, unknown>): boolean {
    return (
        'positivePrefix' in data ||
        'positiveSuffix' in data ||
        'negativePrompt' in data ||
        Array.isArray(data.loras)
    );
}

function hasArchiveOrThemeRuleMarkers(data: Record<string, unknown>): boolean {
    return (
        'characterRules' in data ||
        'characterTemplate' in data ||
        'charStartTag' in data ||
        ('accent' in data && 'bgPrimary' in data)
    );
}

function hasMaterialOrThemeMarkers(data: Record<string, unknown>): boolean {
    return 'parts' in data || hasArchiveOrThemeRuleMarkers(data);
}

export function validateThemePayload(data: Record<string, unknown>): AppValidationError | null {
    if (typeof data.accent !== 'string' || !data.accent.trim()) {
        return new AppValidationError('主题预设格式错误：缺少有效的 accent 主强调色字段');
    }
    return null;
}

export function validateWorkflowPayload(data: Record<string, unknown>): AppValidationError | null {
    if (
        Array.isArray(data.entries) ||
        hasMaterialOrThemeMarkers(data) ||
        hasDrawingFields(data) ||
        hasPromptPresetFields(data)
    ) {
        return new AppValidationError('导入文件属于其他类别预设，与当前「工作流预设」不兼容');
    }
    if (!isPlainRecord(data.workflow)) {
        return new AppValidationError('工作流预设格式错误：缺少有效的 workflow 节点图对象');
    }
    return null;
}

export function validatePromptChannelPayload(data: Record<string, unknown>): AppValidationError | null {
    if (
        'workflow' in data ||
        hasMaterialOrThemeMarkers(data) ||
        hasDrawingFields(data) ||
        hasPromptPresetFields(data)
    ) {
        return new AppValidationError('导入文件属于其他类别预设，与当前「提示词注入预设」不兼容');
    }
    if (!Array.isArray(data.entries)) {
        return new AppValidationError('提示词注入预设格式错误：缺少有效的 entries 条目数组');
    }
    return null;
}

export function validatePromptsPayload(data: Record<string, unknown>): AppValidationError | null {
    if (
        'workflow' in data ||
        Array.isArray(data.entries) ||
        hasMaterialOrThemeMarkers(data) ||
        hasDrawingFields(data)
    ) {
        return new AppValidationError('导入文件属于其他类别预设，与当前「提示词预设」不兼容');
    }
    if (data.loras !== undefined && !Array.isArray(data.loras)) {
        return new AppValidationError('提示词预设格式错误：loras 字段必须为数组');
    }
    return null;
}

export function validateCharacterPayload(data: Record<string, unknown>): AppValidationError | null {
    const parts = isPlainRecord(data.parts) ? data.parts : undefined;
    const crossArchiveMismatch = parts !== undefined && hasAnyKey(parts, OUTFIT_ONLY_PART_KEYS);
    if (
        'workflow' in data ||
        Array.isArray(data.entries) ||
        hasArchiveOrThemeRuleMarkers(data) ||
        hasDrawingFields(data) ||
        hasPromptPresetFields(data) ||
        (data.parts !== undefined && !parts) ||
        crossArchiveMismatch
    ) {
        return new AppValidationError('导入文件与当前「角色档案」预设格式不兼容');
    }
    return null;
}

export function validateOutfitPayload(data: Record<string, unknown>): AppValidationError | null {
    const parts = isPlainRecord(data.parts) ? data.parts : undefined;
    const crossArchiveMismatch =
        'boundOutfitIds' in data ||
        (parts !== undefined && hasAnyKey(parts, CHARACTER_ONLY_PART_KEYS));
    if (
        'workflow' in data ||
        Array.isArray(data.entries) ||
        hasArchiveOrThemeRuleMarkers(data) ||
        hasDrawingFields(data) ||
        hasPromptPresetFields(data) ||
        (data.parts !== undefined && !parts) ||
        crossArchiveMismatch
    ) {
        return new AppValidationError('导入文件与当前「服装档案」预设格式不兼容');
    }
    return null;
}

export function validateMaterialExtractionPayload(
    data: Record<string, unknown>
): AppValidationError | null {
    if (!('charStartTag' in data) && !('outfitStartTag' in data) && !('enabled' in data)) {
        return new AppValidationError('解析设置预设格式错误：未包含有效的档案提取规则字段');
    }
    return null;
}

export function validateMaterialFormatPayload(
    data: Record<string, unknown>
): AppValidationError | null {
    if (!('characterTemplate' in data) && !('outfitTemplate' in data)) {
        return new AppValidationError('变量与宏预设格式错误：缺少有效的渲染模板字段');
    }
    return null;
}

export function validateDrawingPayload(data: Record<string, unknown>): AppValidationError | null {
    if (
        'workflow' in data ||
        Array.isArray(data.entries) ||
        hasMaterialOrThemeMarkers(data) ||
        hasPromptPresetFields(data)
    ) {
        return new AppValidationError('导入文件属于其他类别预设，与当前「生图参数预设」不兼容');
    }
    return null;
}

/**
 * 按预设分类校验导入 `data` 对象的结构特征，返回结构化 {@link AppValidationError}；合法时返回 `null`。
 */
export function validatePresetPayloadError(
    category: PresetCategory,
    data: Record<string, unknown>
): AppValidationError | null {
    switch (category) {
        case 'themes':
            return validateThemePayload(data);
        case 'workflows':
            return validateWorkflowPayload(data);
        case 'prompt_story':
        case 'prompt_character':
        case 'prompt_vocab':
        case 'prompt_material':
            return validatePromptChannelPayload(data);
        case 'prompts':
            return validatePromptsPayload(data);
        case 'characters':
            return validateCharacterPayload(data);
        case 'outfits':
            return validateOutfitPayload(data);
        case 'material_extractions':
            return validateMaterialExtractionPayload(data);
        case 'material_formats':
            return validateMaterialFormatPayload(data);
        case 'drawing':
            return validateDrawingPayload(data);
        case 'ai_prompts':
            return validateAiPromptPresetPayload(data);
    }
}
