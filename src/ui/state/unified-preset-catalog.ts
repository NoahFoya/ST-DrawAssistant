/**
 * 统一预设只读目录索引与筛选规则 (UnifiedPresetCatalog)。
 *
 * @remarks
 * 保持完全无 DOM 与 UI 交互副作用，供 `PresetsManagerState` 与跨分类导入导出服务共享：
 * 1. 定义全部 12 类本地预设描述符、ID 前缀、回落命名与目标跳转路由；
 * 2. 将设置仓库快照规整为统一列表项 (`UnifiedPresetEntry[]`) 并计算生效标记；
 * 3. 提供按分类、生图服务与关键字过滤的纯函数 (`filterUnifiedEntries`)。
 */

import type {
    DrawingPresetData,
    PresetCategory,
    PresetItem,
    PromptChannelId,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import { PROVIDER_SELECT_OPTIONS } from '../../domain';
import { ALL_PROVIDERS } from '../../store/preset-repository';
import type { DrawAssistantSettings } from '../../store/settings-store';
import type { SelectOption } from '../types';

export type PresetsManagerSubTab = 'overview' | 'static';

export interface PresetEditTarget {
    readonly tabId: string;
    readonly subTab?: string;
}

export interface UnifiedPresetEntry {
    readonly key: string;
    readonly category: PresetCategory;
    readonly categoryLabel: string;
    readonly provider?: ProviderType;
    readonly providerLabel?: string;
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly updatedAt?: number;
    readonly isActive: boolean;
    readonly activeHint?: string;
    readonly canActivate: boolean;
    readonly target: PresetEditTarget;
}

export interface PresetCategoryDescriptor {
    readonly category: PresetCategory;
    readonly label: string;
    readonly supportsProvider: boolean;
    readonly idPrefix: string;
    readonly defaultFallbackName: string;
    readonly targetTabId: (provider?: ProviderType) => string;
    readonly targetSubTab?: string;
}

export const PROVIDER_LABEL_MAP: Readonly<Record<ProviderType, string>> = Object.fromEntries(
    PROVIDER_SELECT_OPTIONS.map((opt) => [opt.value as ProviderType, opt.label])
) as Record<ProviderType, string>;

export const PRESET_CATEGORY_DESCRIPTORS: readonly PresetCategoryDescriptor[] = [
    {
        category: 'drawing',
        label: '生图参数',
        supportsProvider: true,
        idPrefix: 'drawing_',
        defaultFallbackName: '导入生图预设',
        targetTabId: (prov) => prov || 'comfyui',
    },
    {
        category: 'prompts',
        label: '生图提示词',
        supportsProvider: true,
        idPrefix: 'prompt_',
        defaultFallbackName: '导入提示词预设',
        targetTabId: (prov) => prov || 'comfyui',
    },
    {
        category: 'workflows',
        label: 'ComfyUI 工作流',
        supportsProvider: false,
        idPrefix: 'workflow_',
        defaultFallbackName: '导入工作流',
        targetTabId: () => 'comfyui',
    },
    {
        category: 'prompt_story',
        label: '故事插画通道',
        supportsProvider: false,
        idPrefix: 'prompt_story_',
        defaultFallbackName: '导入故事插画预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'story',
    },
    {
        category: 'prompt_vocab',
        label: '词汇指导通道',
        supportsProvider: false,
        idPrefix: 'prompt_vocab_',
        defaultFallbackName: '导入词汇指导预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'vocab',
    },
    {
        category: 'prompt_character',
        label: '素材创作通道',
        supportsProvider: false,
        idPrefix: 'prompt_character_',
        defaultFallbackName: '导入素材创作预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'character',
    },
    {
        category: 'prompt_material',
        label: '素材注入通道',
        supportsProvider: false,
        idPrefix: 'prompt_material_',
        defaultFallbackName: '导入素材注入预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'material',
    },
    {
        category: 'characters',
        label: '角色档案',
        supportsProvider: false,
        idPrefix: 'char_',
        defaultFallbackName: '导入角色档案',
        targetTabId: () => 'materials',
        targetSubTab: 'characters',
    },
    {
        category: 'outfits',
        label: '服装档案',
        supportsProvider: false,
        idPrefix: 'outfit_',
        defaultFallbackName: '导入服装档案',
        targetTabId: () => 'materials',
        targetSubTab: 'outfits',
    },
    {
        category: 'material_extractions',
        label: '档案提取规则',
        supportsProvider: false,
        idPrefix: 'mat_ext_',
        defaultFallbackName: '导入提取规则',
        targetTabId: () => 'materials',
        targetSubTab: 'extraction',
    },
    {
        category: 'material_formats',
        label: '变量与宏格式',
        supportsProvider: false,
        idPrefix: 'mat_fmt_',
        defaultFallbackName: '导入格式预设',
        targetTabId: () => 'materials',
        targetSubTab: 'format',
    },
    {
        category: 'themes',
        label: '界面主题',
        supportsProvider: false,
        idPrefix: 'theme_',
        defaultFallbackName: '导入主题预设',
        targetTabId: () => 'theme',
    },
] as const;

export const DESCRIPTOR_BY_CATEGORY: ReadonlyMap<PresetCategory, PresetCategoryDescriptor> = new Map(
    PRESET_CATEGORY_DESCRIPTORS.map((d) => [d.category, d])
);

export const VALID_CATEGORIES = new Set<string>(
    PRESET_CATEGORY_DESCRIPTORS.map((d) => d.category)
);

export const VALID_PROVIDERS = new Set<string>(ALL_PROVIDERS);

export const PROMPT_CHANNEL_KEY_MAP: Readonly<Partial<Record<PresetCategory, PromptChannelId>>> = {
    prompt_story: 'story',
    prompt_vocab: 'vocab',
    prompt_character: 'character',
    prompt_material: 'material',
};

export const MATERIAL_CONFIG_ACTIVE_FIELD_MAP: Readonly<
    Partial<
        Record<
            PresetCategory,
            | 'activeCharacterPresetId'
            | 'activeOutfitPresetId'
            | 'activeExtractionPresetId'
            | 'activeFormatPresetId'
        >
    >
> = {
    characters: 'activeCharacterPresetId',
    outfits: 'activeOutfitPresetId',
    material_extractions: 'activeExtractionPresetId',
    material_formats: 'activeFormatPresetId',
};

export function buildUnifiedPresetKey(
    category: PresetCategory,
    id: string,
    provider?: ProviderType
): string {
    return `${category}:${provider ?? ''}:${id}`;
}

export const PRESET_CATEGORY_FILTER_OPTIONS: readonly SelectOption[] = [
    { value: 'all', label: '全部分类 (12 类)' },
    ...PRESET_CATEGORY_DESCRIPTORS.map((d) => ({ value: d.category, label: d.label })),
];

export const PRESET_PROVIDER_FILTER_OPTIONS: readonly SelectOption[] = [
    { value: 'all', label: '全部生图服务' },
    ...PROVIDER_SELECT_OPTIONS.map((p) => ({ value: p.value, label: p.label })),
];

export function isInpaintWorkflowPreset(item: PresetItem<WorkflowPresetData>): boolean {
    const wf = item?.data?.workflow;
    if (!wf) return false;
    try {
        return JSON.stringify(wf).includes('%input_image%');
    } catch {
        return false;
    }
}

export function resolveActiveDrawingItem(
    settings: DrawAssistantSettings,
    provider: ProviderType
): PresetItem<DrawingPresetData> | undefined {
    const provCfg = settings.providers[provider] as { activeDrawingPresetId?: string } | undefined;
    const activeDrawingId = (provCfg?.activeDrawingPresetId || '').trim();
    const drawingList = settings.presets.drawing?.[provider] || [];
    return drawingList.find((d) => d.id === activeDrawingId);
}

export function collectUnifiedEntries(settings: DrawAssistantSettings): UnifiedPresetEntry[] {
    const entries: UnifiedPresetEntry[] = [];

    for (const desc of PRESET_CATEGORY_DESCRIPTORS) {
        if (desc.supportsProvider) {
            const catMap = (settings.presets[desc.category] || {}) as Record<
                string,
                PresetItem<unknown>[]
            >;
            for (const prov of ALL_PROVIDERS) {
                const list = Array.isArray(catMap[prov]) ? catMap[prov] : [];
                const activeDrawing = resolveActiveDrawingItem(settings, prov);
                const provCfg = settings.providers[prov] as
                    | { activeDrawingPresetId?: string }
                    | undefined;
                const activeDrawingId = (provCfg?.activeDrawingPresetId || '').trim();

                for (const item of list) {
                    if (!item?.id) continue;
                    let isActive = false;
                    let activeHint: string | undefined;
                    let canActivate = true;

                    if (desc.category === 'drawing') {
                        isActive = item.id === activeDrawingId;
                        activeHint = isActive ? '当前使用中' : undefined;
                    } else if (desc.category === 'prompts') {
                        isActive = Boolean(activeDrawing?.data?.promptPresetId === item.id);
                        activeHint = isActive ? '当前绑定' : undefined;
                        canActivate = Boolean(activeDrawing);
                    }

                    entries.push({
                        key: buildUnifiedPresetKey(desc.category, item.id, prov),
                        category: desc.category,
                        categoryLabel: desc.label,
                        provider: prov,
                        providerLabel: PROVIDER_LABEL_MAP[prov] || prov,
                        id: item.id,
                        name: item.name || item.id,
                        description: item.description,
                        updatedAt: item.updatedAt,
                        isActive,
                        activeHint,
                        canActivate,
                        target: {
                            tabId: desc.targetTabId(prov),
                            ...(desc.targetSubTab ? { subTab: desc.targetSubTab } : {}),
                        },
                    });
                }
            }
            continue;
        }

        const list = (settings.presets[desc.category] || []) as PresetItem<unknown>[];
        if (!Array.isArray(list)) continue;

        const comfyActiveDrawing = resolveActiveDrawingItem(settings, 'comfyui');

        for (const item of list) {
            if (!item?.id) continue;
            let isActive = false;
            let activeHint: string | undefined;
            let canActivate = true;

            if (desc.category === 'themes') {
                isActive = item.id === settings.activeThemePresetId;
                activeHint = isActive ? '当前主题' : undefined;
            } else if (desc.category === 'workflows') {
                const isTxt = comfyActiveDrawing?.data?.txt2imgWorkflowId === item.id;
                const isInp = comfyActiveDrawing?.data?.inpaintPresetId === item.id;
                isActive = Boolean(isTxt || isInp);
                activeHint = isTxt ? '当前文生图' : isInp ? '当前局部重绘' : undefined;
                canActivate = Boolean(comfyActiveDrawing);
            } else if (desc.category in PROMPT_CHANNEL_KEY_MAP) {
                const channel = PROMPT_CHANNEL_KEY_MAP[desc.category]!;
                isActive = settings.promptInjection?.[channel]?.activePresetId === item.id;
                activeHint = isActive ? '当前选用' : undefined;
            } else if (desc.category in MATERIAL_CONFIG_ACTIVE_FIELD_MAP) {
                const field = MATERIAL_CONFIG_ACTIVE_FIELD_MAP[desc.category]!;
                isActive = settings.materialConfig?.[field] === item.id;
                activeHint = isActive ? '当前选用' : undefined;
            }

            entries.push({
                key: buildUnifiedPresetKey(desc.category, item.id),
                category: desc.category,
                categoryLabel: desc.label,
                id: item.id,
                name: item.name || item.id,
                description: item.description,
                updatedAt: item.updatedAt,
                isActive,
                activeHint,
                canActivate,
                target: {
                    tabId: desc.targetTabId(),
                    ...(desc.targetSubTab ? { subTab: desc.targetSubTab } : {}),
                },
            });
        }
    }

    return entries;
}

export function filterUnifiedEntries(
    entries: readonly UnifiedPresetEntry[],
    category: 'all' | PresetCategory,
    provider: 'all' | ProviderType,
    searchQuery: string
): UnifiedPresetEntry[] {
    const query = searchQuery.trim().toLowerCase();
    const showProv = category === 'all' || category === 'drawing' || category === 'prompts';

    return entries.filter((entry) => {
        if (category !== 'all' && entry.category !== category) {
            return false;
        }
        if (showProv && provider !== 'all') {
            const matchesComfyWorkflow =
                category === 'all' && provider === 'comfyui' && entry.category === 'workflows';
            if (entry.provider !== provider && !matchesComfyWorkflow) {
                return false;
            }
        }
        if (query) {
            const haystack = [
                entry.name,
                entry.id,
                entry.description || '',
                entry.categoryLabel,
                entry.providerLabel || '',
            ]
                .join('\n')
                .toLowerCase();
            if (!haystack.includes(query)) {
                return false;
            }
        }
        return true;
    });
}
