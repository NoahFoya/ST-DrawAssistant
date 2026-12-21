/**
 * 12 类预设目录统一领域注册表 (`preset-catalog-registry.ts`)。
 *
 * @remarks
 * 作为全仓唯一且零上层/宿主依赖的 `PresetCategory` 元数据统一定义，集中维护存储桶键、分组方式、
 * 默认名称与前缀、跳转目标、指针关联字段及校验器映射，供 `store/` 与 `ui/state/` 共同消费。
 */

import type {
    PresetCategory,
    PromptChannelId,
    ProviderType,
} from '@types';
import type { AppValidationError } from '../errors';
import { validateAiPromptPresetPayload } from '../llm/prompt-preset';
import {
    validateCharacterPayload,
    validateDrawingPayload,
    validateMaterialExtractionPayload,
    validateMaterialFormatPayload,
    validateOutfitPayload,
    validatePromptChannelPayload,
    validatePromptsPayload,
    validateThemePayload,
    validateWorkflowPayload,
} from './preset-validation';

/** 预设桶存储结构形态：`provider-map` 按提供商分桶，`flat-list` 为单层数组 */
export type PresetStorageKind = 'provider-map' | 'flat-list';

/** 官方预设更新同步所属高层分组 */
export type OfficialSyncGroupKey =
    | 'prompts'
    | 'workflows'
    | 'drawing'
    | 'materialsAndThemes'
    | 'injectionAndRules'
    | 'aiPrompts';

/** 持久化在 `materialConfig` 中的当前激活指针键名 */
export type MaterialActiveConfigField =
    | 'activeCharacterPresetId'
    | 'activeOutfitPresetId'
    | 'activeExtractionPresetId'
    | 'activeFormatPresetId';

export type PresetPayloadValidator = (data: Record<string, unknown>) => AppValidationError | null;

/** 单类预设在领域层的完整分类信息 */
export interface PresetCategoryMeta {
    readonly category: PresetCategory;
    /** 对应 `PresetSettings` 中的存储桶字段名 */
    readonly storageBucketKey: PresetCategory;
    readonly storageKind: PresetStorageKind;
    readonly supportsProvider: boolean;
    readonly label: string;
    readonly idPrefix: string;
    readonly defaultNewName: string;
    readonly defaultFallbackName: string;
    readonly officialSyncGroup: OfficialSyncGroupKey;
    readonly targetTabId: (provider?: ProviderType) => string;
    readonly targetSubTab?: string;
    readonly promptChannelId?: PromptChannelId;
    readonly materialConfigActiveField?: MaterialActiveConfigField;
    readonly materialDefaultActiveId?: string;
    readonly allowEmptyPointerWhenPopulated?: boolean;
    readonly requiresUniqueName: boolean;
    readonly minRemainingOnDelete: number;
    readonly validatePayload: PresetPayloadValidator;
}

/**
 * 全部 12 类预设规范注册表（有序）。
 */
export const PRESET_CATALOG_REGISTRY: readonly PresetCategoryMeta[] = [
    {
        category: 'drawing',
        storageBucketKey: 'drawing',
        storageKind: 'provider-map',
        supportsProvider: true,
        label: '生图参数',
        idPrefix: 'drawing_',
        defaultNewName: '新建生图预设',
        defaultFallbackName: '导入生图预设',
        officialSyncGroup: 'drawing',
        targetTabId: (prov) => prov || 'comfyui',
        requiresUniqueName: false,
        minRemainingOnDelete: 0,
        validatePayload: validateDrawingPayload,
    },
    {
        category: 'prompts',
        storageBucketKey: 'prompts',
        storageKind: 'provider-map',
        supportsProvider: true,
        label: '生图提示词',
        idPrefix: 'prompt_',
        defaultNewName: '新建提示词预设',
        defaultFallbackName: '导入提示词预设',
        officialSyncGroup: 'prompts',
        targetTabId: (prov) => prov || 'comfyui',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validatePromptsPayload,
    },
    {
        category: 'workflows',
        storageBucketKey: 'workflows',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: 'ComfyUI 工作流',
        idPrefix: 'workflow_',
        defaultNewName: '新建工作流预设',
        defaultFallbackName: '导入工作流',
        officialSyncGroup: 'workflows',
        targetTabId: () => 'comfyui',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validateWorkflowPayload,
    },
    {
        category: 'prompt_story',
        storageBucketKey: 'prompt_story',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '故事插画通道',
        idPrefix: 'prompt_story_',
        defaultNewName: '新建故事插画预设',
        defaultFallbackName: '导入故事插画预设',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'prompts',
        targetSubTab: 'story',
        promptChannelId: 'story',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validatePromptChannelPayload,
    },
    {
        category: 'prompt_vocab',
        storageBucketKey: 'prompt_vocab',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '词汇指导通道',
        idPrefix: 'prompt_vocab_',
        defaultNewName: '新建词汇指导预设',
        defaultFallbackName: '导入词汇指导预设',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'prompts',
        targetSubTab: 'vocab',
        promptChannelId: 'vocab',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validatePromptChannelPayload,
    },
    {
        category: 'prompt_character',
        storageBucketKey: 'prompt_character',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '素材创作通道',
        idPrefix: 'prompt_character_',
        defaultNewName: '新建素材创作预设',
        defaultFallbackName: '导入素材创作预设',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'prompts',
        targetSubTab: 'character',
        promptChannelId: 'character',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validatePromptChannelPayload,
    },
    {
        category: 'prompt_material',
        storageBucketKey: 'prompt_material',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '素材注入通道',
        idPrefix: 'prompt_material_',
        defaultNewName: '新建素材注入预设',
        defaultFallbackName: '导入素材注入预设',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'prompts',
        targetSubTab: 'material',
        promptChannelId: 'material',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validatePromptChannelPayload,
    },
    {
        category: 'characters',
        storageBucketKey: 'characters',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '角色档案',
        idPrefix: 'char_',
        defaultNewName: '新角色',
        defaultFallbackName: '导入角色档案',
        officialSyncGroup: 'materialsAndThemes',
        targetTabId: () => 'materials',
        targetSubTab: 'characters',
        materialConfigActiveField: 'activeCharacterPresetId',
        allowEmptyPointerWhenPopulated: true,
        requiresUniqueName: true,
        minRemainingOnDelete: 0,
        validatePayload: validateCharacterPayload,
    },
    {
        category: 'outfits',
        storageBucketKey: 'outfits',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '服装档案',
        idPrefix: 'outfit_',
        defaultNewName: '新服装',
        defaultFallbackName: '导入服装档案',
        officialSyncGroup: 'materialsAndThemes',
        targetTabId: () => 'materials',
        targetSubTab: 'outfits',
        materialConfigActiveField: 'activeOutfitPresetId',
        allowEmptyPointerWhenPopulated: true,
        requiresUniqueName: true,
        minRemainingOnDelete: 0,
        validatePayload: validateOutfitPayload,
    },
    {
        category: 'material_extractions',
        storageBucketKey: 'material_extractions',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '档案提取规则',
        idPrefix: 'mat_ext_',
        defaultNewName: '新解析预设',
        defaultFallbackName: '导入提取规则',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'materials',
        targetSubTab: 'extraction',
        materialConfigActiveField: 'activeExtractionPresetId',
        materialDefaultActiveId: 'material_extraction_default',
        allowEmptyPointerWhenPopulated: false,
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validateMaterialExtractionPayload,
    },
    {
        category: 'material_formats',
        storageBucketKey: 'material_formats',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '变量与宏格式',
        idPrefix: 'mat_fmt_',
        defaultNewName: '新变量与宏预设',
        defaultFallbackName: '导入格式预设',
        officialSyncGroup: 'injectionAndRules',
        targetTabId: () => 'materials',
        targetSubTab: 'format',
        materialConfigActiveField: 'activeFormatPresetId',
        materialDefaultActiveId: 'material_format_default',
        allowEmptyPointerWhenPopulated: false,
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validateMaterialFormatPayload,
    },
    {
        category: 'themes',
        storageBucketKey: 'themes',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: '界面主题',
        idPrefix: 'theme_',
        defaultNewName: '新主题',
        defaultFallbackName: '导入主题预设',
        officialSyncGroup: 'materialsAndThemes',
        targetTabId: () => 'theme',
        requiresUniqueName: false,
        minRemainingOnDelete: 1,
        validatePayload: validateThemePayload,
    },
    {
        category: 'ai_prompts',
        storageBucketKey: 'ai_prompts',
        storageKind: 'flat-list',
        supportsProvider: false,
        label: 'AI 助手提示词',
        idPrefix: 'ai_prompt_',
        defaultNewName: '新建 AI 提示词预设',
        defaultFallbackName: '导入 AI 提示词预设',
        officialSyncGroup: 'aiPrompts',
        targetTabId: () => 'ai-assistant',
        targetSubTab: 'prompts',
        requiresUniqueName: true,
        minRemainingOnDelete: 1,
        validatePayload: validateAiPromptPresetPayload,
    },
] as const;

export const PRESET_CATEGORIES: readonly PresetCategory[] = PRESET_CATALOG_REGISTRY.map(
    (entry) => entry.category
);

export const FLAT_PRESET_CATEGORIES: readonly Exclude<PresetCategory, 'drawing' | 'prompts'>[] =
    PRESET_CATALOG_REGISTRY.filter((entry) => entry.storageKind === 'flat-list').map(
        (entry) => entry.category as Exclude<PresetCategory, 'drawing' | 'prompts'>
    );

export const PROVIDER_MAP_PRESET_CATEGORIES: readonly ('drawing' | 'prompts')[] =
    PRESET_CATALOG_REGISTRY.filter((entry) => entry.storageKind === 'provider-map').map(
        (entry) => entry.category as 'drawing' | 'prompts'
    );

export const PRESET_CATALOG_BY_CATEGORY: ReadonlyMap<PresetCategory, PresetCategoryMeta> = new Map(
    PRESET_CATALOG_REGISTRY.map((entry) => [entry.category, entry])
);

export const VALID_PRESET_CATEGORIES: ReadonlySet<string> = new Set(PRESET_CATEGORIES);

export const PRESET_VALIDATOR_MAP: Readonly<Record<PresetCategory, PresetPayloadValidator>> =
    Object.fromEntries(
        PRESET_CATALOG_REGISTRY.map((entry) => [entry.category, entry.validatePayload])
    ) as Record<PresetCategory, PresetPayloadValidator>;

export const PROMPT_CHANNEL_ENTRIES: ReadonlyArray<{
    readonly channelId: PromptChannelId;
    readonly category:
        | 'prompt_story'
        | 'prompt_vocab'
        | 'prompt_character'
        | 'prompt_material';
    readonly meta: PresetCategoryMeta;
}> = PRESET_CATALOG_REGISTRY.filter(
    (entry): entry is PresetCategoryMeta & {
        readonly promptChannelId: PromptChannelId;
        readonly category:
            | 'prompt_story'
            | 'prompt_vocab'
            | 'prompt_character'
            | 'prompt_material';
    } => Boolean(entry.promptChannelId)
).map((entry) => ({
    channelId: entry.promptChannelId,
    category: entry.category,
    meta: entry,
}));

export const PROMPT_CHANNEL_CATEGORY_MAP: Readonly<Partial<Record<PresetCategory, PromptChannelId>>> =
    Object.fromEntries(PROMPT_CHANNEL_ENTRIES.map((e) => [e.category, e.channelId])) as Partial<
        Record<PresetCategory, PromptChannelId>
    >;

export const MATERIAL_ACTIVE_POINTER_SPECS: ReadonlyArray<{
    readonly category:
        | 'characters'
        | 'outfits'
        | 'material_extractions'
        | 'material_formats';
    readonly field: MaterialActiveConfigField;
    readonly allowEmptyWhenPopulated: boolean;
}> = PRESET_CATALOG_REGISTRY.filter(
    (entry): entry is PresetCategoryMeta & {
        readonly materialConfigActiveField: MaterialActiveConfigField;
        readonly category:
            | 'characters'
            | 'outfits'
            | 'material_extractions'
            | 'material_formats';
    } => Boolean(entry.materialConfigActiveField)
).map((entry) => ({
    category: entry.category,
    field: entry.materialConfigActiveField,
    allowEmptyWhenPopulated: entry.allowEmptyPointerWhenPopulated === true,
}));

export const MATERIAL_CONFIG_ACTIVE_FIELD_MAP: Readonly<
    Partial<Record<PresetCategory, MaterialActiveConfigField>>
> = Object.fromEntries(
    MATERIAL_ACTIVE_POINTER_SPECS.map((spec) => [spec.category, spec.field])
) as Partial<Record<PresetCategory, MaterialActiveConfigField>>;

export function isValidPresetCategory(value: unknown): value is PresetCategory {
    return typeof value === 'string' && VALID_PRESET_CATEGORIES.has(value);
}

export function isProviderMapPresetCategory(
    category: PresetCategory
): category is 'drawing' | 'prompts' {
    return PRESET_CATALOG_BY_CATEGORY.get(category)?.storageKind === 'provider-map';
}

export function getPresetCategoryMeta(category: PresetCategory): PresetCategoryMeta {
    const meta = PRESET_CATALOG_BY_CATEGORY.get(category);
    if (!meta) {
        throw new Error(`未知的预设分类: ${String(category)}`);
    }
    return meta;
}

export function getPresetCategoryLabel(category: PresetCategory): string {
    return PRESET_CATALOG_BY_CATEGORY.get(category)?.label ?? String(category);
}
