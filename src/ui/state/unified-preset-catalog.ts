/**
 * 统一预设只读目录索引与筛选规则 (UnifiedPresetCatalog)。
 *
 * @remarks
 * 保持完全无 DOM 与 UI 交互副作用，供 `PresetsManagerState` 与跨分类导入导出服务共享：
 * 1. 基于 `@domain` 预设目录注册表派生 12 类预设描述符、指针映射与生图服务过滤条件；
 * 2. 将设置仓库快照规整为统一列表项 (`UnifiedPresetEntry[]`) 并计算生效标记；
 * 3. 提供按分类、生图服务与关键字过滤的纯函数 (`filterUnifiedEntries`)。
 */

import type {
    DrawingPresetData,
    PresetCategory,
    PresetItem,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import {
    MATERIAL_CONFIG_ACTIVE_FIELD_MAP,
    PRESET_CATALOG_BY_CATEGORY,
    PRESET_CATALOG_REGISTRY,
    PROMPT_CHANNEL_CATEGORY_MAP,
    PROVIDER_SELECT_OPTIONS,
    VALID_PRESET_CATEGORIES,
    isProviderMapPresetCategory,
    type PresetCategoryMeta,
} from '../../domain';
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

export type PresetCategoryDescriptor = PresetCategoryMeta;

const PROVIDER_LABEL_MAP: Readonly<Record<ProviderType, string>> = Object.fromEntries(
    PROVIDER_SELECT_OPTIONS.map((opt) => [opt.value as ProviderType, opt.label])
) as Record<ProviderType, string>;

export const PRESET_CATEGORY_DESCRIPTORS: readonly PresetCategoryDescriptor[] =
    PRESET_CATALOG_REGISTRY;

export const DESCRIPTOR_BY_CATEGORY: ReadonlyMap<PresetCategory, PresetCategoryDescriptor> =
    PRESET_CATALOG_BY_CATEGORY;

export const VALID_CATEGORIES: ReadonlySet<string> = VALID_PRESET_CATEGORIES;

export const VALID_PROVIDERS = new Set<string>(ALL_PROVIDERS);

export const PROMPT_CHANNEL_KEY_MAP = PROMPT_CHANNEL_CATEGORY_MAP;

export { MATERIAL_CONFIG_ACTIVE_FIELD_MAP };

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
    const showProv = category === 'all' || isProviderMapPresetCategory(category);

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
