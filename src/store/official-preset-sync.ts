/**
 * 官方静态预设同步、编目查询与按项卸载模块。
 *
 * @remarks
 * 从 `PresetLifecycle` 拆出的官方静态预设管理职责：
 * 1. `planOfficialPresetSync` / `executeOfficialPresetSync`：按分组增量覆盖或仅追加官方预设，并重映射依赖指针；
 * 2. `fetchStaticPresetCatalog`：比对本地预设库与官方静态库，输出各条目载入状态；
 * 3. `unloadStaticPresetEntries`：按条目 key 安全卸载官方预设，并剪枝绘图预设与角色服装的悬空引用。
 */

import type {
    DrawingPresetData,
    PresetCategory,
    PresetItem,
    PresetSettings,
    PromptPresetData,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../config/constants';
import { getTabDisplayTitle } from '../config/tab-descriptors';
import { ALL_PROVIDERS } from '../domain';
import {
    FLAT_PRESET_CATEGORIES,
    PRESET_CATALOG_REGISTRY,
    getPresetCategoryLabel,
} from '../domain/preset/preset-catalog-registry';
import { normalizePresetNameKey } from '../domain/preset/preset-validation';
import { eventBus } from '../util/event-bus';
import {
    pruneCharacterOutfitRefs,
    pruneDrawingPromptRefs,
    pruneDrawingWorkflowRefs,
    type PresetRepository,
} from './preset-repository';
import { type SettingsRepository } from './settings-repository';
import {
    loadOfficialStaticPresets,
    type LoadStaticPresetsOptions,
} from './static-preset-loader';
import type {
    DrawAssistantSettings,
    OfficialPresetCategoryDiff,
    OfficialPresetDiffItem,
    OfficialPresetSyncCategory,
    OfficialPresetSyncMode,
    OfficialPresetSyncResult,
    StaticPresetCatalogCategory,
    StaticPresetCatalogItem,
    SyncOfficialPresetsOptions,
} from './settings-store';

/** 全部官方预设更新同步分组列表（按依赖先后排列） */
export const ALL_OFFICIAL_SYNC_CATEGORIES: readonly OfficialPresetSyncCategory[] = [
    'prompts',
    'workflows',
    'drawing',
    'materialsAndThemes',
    'injectionAndRules',
    'aiPrompts',
] as const;

const OFFICIAL_SYNC_CATEGORY_LABELS: Readonly<Record<OfficialPresetSyncCategory, string>> = {
    prompts: '提示词预设',
    workflows: '工作流预设 (ComfyUI)',
    drawing: '生图参数预设',
    materialsAndThemes: '角色 / 服装 / 主题外观',
    injectionAndRules: '提示词通道与素材规则',
    aiPrompts: 'AI 助手提示词预设',
};

const INJECTION_RULE_CATEGORIES = PRESET_CATALOG_REGISTRY.filter(
    (entry) => entry.officialSyncGroup === 'injectionAndRules'
);

const INJECTION_BUCKET_ORDER: readonly Exclude<PresetCategory, 'drawing' | 'prompts'>[] = [
    'material_extractions',
    'material_formats',
    'prompt_story',
    'prompt_character',
    'prompt_vocab',
    'prompt_material',
];

function canonicalizeForCompare(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalizeForCompare);
    }
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            const v = record[key];
            if (v !== undefined) {
                sorted[key] = canonicalizeForCompare(v);
            }
        }
        return sorted;
    }
    return value;
}

function isPresetContentEqual<T>(
    localItem: PresetItem<T>,
    officialName: string,
    officialDescription: string | undefined,
    officialData: T
): boolean {
    const a = canonicalizeForCompare({
        name: (localItem.name || '').trim(),
        description: localItem.description ?? '',
        data: localItem.data,
    });
    const b = canonicalizeForCompare({
        name: (officialName || '').trim(),
        description: officialDescription ?? '',
        data: officialData,
    });
    return JSON.stringify(a) === JSON.stringify(b);
}

function resolveSafeUniquePresetId(preferredId: string, usedIds: Set<string>): string {
    if (preferredId && !usedIds.has(preferredId)) {
        return preferredId;
    }
    const base = preferredId || 'preset';
    let suffix = 1;
    let candidate = `${base}_official`;
    while (usedIds.has(candidate)) {
        suffix += 1;
        candidate = `${base}_official_${suffix}`;
    }
    return candidate;
}

function buildOfficialIdMap<T>(
    effectiveList: readonly PresetItem<T>[],
    officialList: readonly PresetItem<T>[]
): Map<string, string> {
    const map = new Map<string, string>();
    const byId = new Set<string>();
    const byName = new Map<string, PresetItem<T>>();
    for (const item of effectiveList) {
        if (item?.id) byId.add(item.id);
        if (!item?.name) continue;
        const key = normalizePresetNameKey(item.name);
        if (key && !byName.has(key)) {
            byName.set(key, item);
        }
    }
    for (const off of officialList) {
        if (!off?.id) continue;
        if (byId.has(off.id)) {
            map.set(off.id, off.id);
            continue;
        }
        const matched = byName.get(normalizePresetNameKey(off.name || ''));
        if (matched) {
            map.set(off.id, matched.id);
        }
    }
    return map;
}

function mergePresetListByName<T>(
    localList: readonly PresetItem<T>[],
    officialList: readonly PresetItem<T>[],
    options: {
        readonly now?: number;
        readonly category: OfficialPresetSyncCategory;
        readonly bucketKey: string;
        readonly bucketLabel: string;
        readonly mode?: OfficialPresetSyncMode;
        readonly selectedKeys?: ReadonlySet<string>;
        readonly transformData?: (data: T, officialItem: PresetItem<T>) => T;
    }
): {
    readonly nextList: PresetItem<T>[];
    readonly overwriteCount: number;
    readonly addCount: number;
    readonly customPreservedCount: number;
    readonly diffItems: OfficialPresetDiffItem[];
} {
    const now = options.now ?? Date.now();
    const mode = options.mode ?? 'selected';
    const selectedKeys = options.selectedKeys;
    const safeLocal = Array.isArray(localList) ? localList : [];
    const safeOfficial = Array.isArray(officialList) ? officialList : [];

    const nextList = safeLocal.map((item) => structuredClone(item));
    const indexById = new Map<string, number>();
    const indexByName = new Map<string, number>();
    const usedIds = new Set<string>();
    const matchedLocalIndices = new Set<number>();

    for (let idx = 0; idx < nextList.length; idx++) {
        const item = nextList[idx];
        if (item?.id) {
            usedIds.add(item.id);
            if (!indexById.has(item.id)) {
                indexById.set(item.id, idx);
            }
        }
        const key = item?.name ? normalizePresetNameKey(item.name) : '';
        if (key && !indexByName.has(key)) {
            indexByName.set(key, idx);
        }
    }

    let overwriteCount = 0;
    let addCount = 0;
    const diffItems: OfficialPresetDiffItem[] = [];

    for (const off of safeOfficial) {
        if (!off?.name) continue;
        const nameKey = normalizePresetNameKey(off.name);
        if (!nameKey) continue;

        const itemKey = `${options.category}:${options.bucketKey}:${off.id || nameKey}`;
        const transformedData = options.transformData
            ? options.transformData(structuredClone(off.data), off)
            : structuredClone(off.data);

        const idIdx = off.id ? indexById.get(off.id) : undefined;
        const nameIdx = indexByName.get(nameKey);
        const existingIdx = idIdx !== undefined ? idIdx : nameIdx;

        if (existingIdx !== undefined) {
            matchedLocalIndices.add(existingIdx);
            const localItem = nextList[existingIdx];
            if (!isPresetContentEqual(localItem, off.name, off.description, transformedData)) {
                const renamed = Boolean(
                    localItem.name && normalizePresetNameKey(localItem.name) !== nameKey
                );
                diffItems.push({
                    key: itemKey,
                    category: options.category,
                    bucketLabel: options.bucketLabel,
                    kind: 'update',
                    officialId: off.id || nameKey,
                    officialName: off.name,
                    localId: localItem.id,
                    localName: localItem.name,
                    renamed,
                    description: off.description,
                });

                const shouldApply =
                    mode !== 'add-only' && (!selectedKeys || selectedKeys.has(itemKey));
                if (shouldApply) {
                    overwriteCount += 1;
                    nextList[existingIdx] = {
                        ...localItem,
                        name: off.name,
                        ...(off.description !== undefined ? { description: off.description } : {}),
                        data: transformedData,
                        updatedAt: now,
                    };
                }
            }
        } else {
            diffItems.push({
                key: itemKey,
                category: options.category,
                bucketLabel: options.bucketLabel,
                kind: 'add',
                officialId: off.id || nameKey,
                officialName: off.name,
                renamed: false,
                description: off.description,
            });

            const shouldApply = !selectedKeys || selectedKeys.has(itemKey);
            if (shouldApply) {
                addCount += 1;
                const nextId = resolveSafeUniquePresetId(off.id, usedIds);
                usedIds.add(nextId);
                const addedItem: PresetItem<T> = {
                    ...structuredClone(off),
                    id: nextId,
                    data: transformedData,
                    updatedAt: now,
                };
                indexById.set(nextId, nextList.length);
                indexByName.set(nameKey, nextList.length);
                nextList.push(addedItem);
            }
        }
    }

    const customPreservedCount = Math.max(0, safeLocal.length - matchedLocalIndices.size);
    return { nextList, overwriteCount, addCount, customPreservedCount, diffItems };
}

interface OfficialSyncPlan {
    readonly nextPresets: PresetSettings;
    readonly result: OfficialPresetSyncResult;
}

function planOfficialPresetSync(
    current: PresetSettings,
    official: PresetSettings,
    selectedCategories: readonly OfficialPresetSyncCategory[],
    options?: {
        readonly mode?: OfficialPresetSyncMode;
        readonly selectedItemKeys?: readonly string[];
    }
): OfficialSyncPlan {
    const selectedSet = new Set<OfficialPresetSyncCategory>(selectedCategories);
    const mode: OfficialPresetSyncMode = options?.mode ?? 'selected';
    const selectedKeys = options?.selectedItemKeys
        ? new Set<string>(options.selectedItemKeys)
        : undefined;
    const nextPresets = structuredClone(current);
    const now = Date.now();
    const diffs: OfficialPresetCategoryDiff[] = [];

    // 1. 提示词预设 (按提供商分桶)
    {
        let overwriteCount = 0;
        let addCount = 0;
        let customPreservedCount = 0;
        const items: OfficialPresetDiffItem[] = [];
        const providerKeys = new Set([
            ...Object.keys(nextPresets.prompts || {}),
            ...Object.keys(official.prompts || {}),
        ]);
        for (const provKey of providerKeys) {
            const localArr = nextPresets.prompts?.[provKey] || [];
            const offArr = official.prompts?.[provKey] || [];
            if (selectedSet.has('prompts')) {
                const merged = mergePresetListByName(localArr, offArr, {
                    now,
                    category: 'prompts',
                    bucketKey: provKey,
                    bucketLabel: getTabDisplayTitle(provKey),
                    mode,
                    selectedKeys,
                });
                nextPresets.prompts[provKey] = merged.nextList;
                overwriteCount += merged.overwriteCount;
                addCount += merged.addCount;
                customPreservedCount += merged.customPreservedCount;
                items.push(...merged.diffItems);
            }
        }
        if (selectedSet.has('prompts')) {
            diffs.push({
                category: 'prompts',
                label: OFFICIAL_SYNC_CATEGORY_LABELS.prompts,
                overwriteCount,
                addCount,
                customPreservedCount,
                items,
            });
        }
    }

    // 2. ComfyUI 工作流预设
    if (selectedSet.has('workflows')) {
        const merged = mergePresetListByName(
            nextPresets.workflows || [],
            official.workflows || [],
            {
                now,
                category: 'workflows',
                bucketKey: 'workflows',
                bucketLabel: getPresetCategoryLabel('workflows'),
                mode,
                selectedKeys,
            }
        );
        nextPresets.workflows = merged.nextList;
        diffs.push({
            category: 'workflows',
            label: OFFICIAL_SYNC_CATEGORY_LABELS.workflows,
            overwriteCount: merged.overwriteCount,
            addCount: merged.addCount,
            customPreservedCount: merged.customPreservedCount,
            items: merged.diffItems,
        });
    }

    // 3. 绘图参数预设
    if (selectedSet.has('drawing')) {
        const workflowIdMap = buildOfficialIdMap(
            nextPresets.workflows || [],
            official.workflows || []
        );
        let overwriteCount = 0;
        let addCount = 0;
        let customPreservedCount = 0;
        const items: OfficialPresetDiffItem[] = [];
        const providerKeys = new Set([
            ...Object.keys(nextPresets.drawing || {}),
            ...Object.keys(official.drawing || {}),
        ]);
        for (const provKey of providerKeys) {
            const localArr = nextPresets.drawing?.[provKey] || [];
            const offArr = official.drawing?.[provKey] || [];
            const promptIdMap = buildOfficialIdMap(
                nextPresets.prompts?.[provKey] || [],
                official.prompts?.[provKey] || []
            );
            const merged = mergePresetListByName(localArr, offArr, {
                now,
                category: 'drawing',
                bucketKey: provKey,
                bucketLabel: getTabDisplayTitle(provKey),
                mode,
                selectedKeys,
                transformData: (data) => {
                    const remapped = { ...data };
                    if (
                        remapped.promptPresetId &&
                        remapped.promptPresetId !== PROMPT_POLLING_PRESET_ID
                    ) {
                        remapped.promptPresetId =
                            promptIdMap.get(remapped.promptPresetId) ?? remapped.promptPresetId;
                    }
                    if (remapped.txt2imgWorkflowId) {
                        remapped.txt2imgWorkflowId =
                            workflowIdMap.get(remapped.txt2imgWorkflowId) ??
                            remapped.txt2imgWorkflowId;
                    }
                    if (remapped.inpaintPresetId) {
                        remapped.inpaintPresetId =
                            workflowIdMap.get(remapped.inpaintPresetId) ??
                            remapped.inpaintPresetId;
                    }
                    if (Array.isArray(remapped.promptPollingPool)) {
                        remapped.promptPollingPool = remapped.promptPollingPool.map((entry) => ({
                            ...entry,
                            presetId: promptIdMap.get(entry.presetId) ?? entry.presetId,
                        }));
                    }
                    return remapped;
                },
            });
            nextPresets.drawing[provKey] = merged.nextList;
            overwriteCount += merged.overwriteCount;
            addCount += merged.addCount;
            customPreservedCount += merged.customPreservedCount;
            items.push(...merged.diffItems);
        }
        diffs.push({
            category: 'drawing',
            label: OFFICIAL_SYNC_CATEGORY_LABELS.drawing,
            overwriteCount,
            addCount,
            customPreservedCount,
            items,
        });
    }

    // 4. 角色 / 服装 / 主题外观
    if (selectedSet.has('materialsAndThemes')) {
        const outfitsMerged = mergePresetListByName(
            nextPresets.outfits || [],
            official.outfits || [],
            {
                now,
                category: 'materialsAndThemes',
                bucketKey: 'outfits',
                bucketLabel: getPresetCategoryLabel('outfits'),
                mode,
                selectedKeys,
            }
        );
        nextPresets.outfits = outfitsMerged.nextList;
        const outfitIdMap = buildOfficialIdMap(nextPresets.outfits, official.outfits || []);

        const charsMerged = mergePresetListByName(
            nextPresets.characters || [],
            official.characters || [],
            {
                now,
                category: 'materialsAndThemes',
                bucketKey: 'characters',
                bucketLabel: getPresetCategoryLabel('characters'),
                mode,
                selectedKeys,
                transformData: (data) => {
                    if (!Array.isArray(data.boundOutfitIds)) return data;
                    return {
                        ...data,
                        boundOutfitIds: data.boundOutfitIds.map((oid) => outfitIdMap.get(oid) ?? oid),
                    };
                },
            }
        );
        nextPresets.characters = charsMerged.nextList;

        const themesMerged = mergePresetListByName(
            nextPresets.themes || [],
            official.themes || [],
            {
                now,
                category: 'materialsAndThemes',
                bucketKey: 'themes',
                bucketLabel: getPresetCategoryLabel('themes'),
                mode,
                selectedKeys,
            }
        );
        nextPresets.themes = themesMerged.nextList;

        diffs.push({
            category: 'materialsAndThemes',
            label: OFFICIAL_SYNC_CATEGORY_LABELS.materialsAndThemes,
            overwriteCount:
                outfitsMerged.overwriteCount +
                charsMerged.overwriteCount +
                themesMerged.overwriteCount,
            addCount: outfitsMerged.addCount + charsMerged.addCount + themesMerged.addCount,
            customPreservedCount:
                outfitsMerged.customPreservedCount +
                charsMerged.customPreservedCount +
                themesMerged.customPreservedCount,
            items: [
                ...outfitsMerged.diffItems,
                ...charsMerged.diffItems,
                ...themesMerged.diffItems,
            ],
        });
    }

    // 5. 提示词通道与素材规则预设
    if (selectedSet.has('injectionAndRules')) {
        let overwriteCount = 0;
        let addCount = 0;
        let customPreservedCount = 0;
        const items: OfficialPresetDiffItem[] = [];

        for (const key of INJECTION_BUCKET_ORDER) {
            const localArr = (nextPresets[key] as PresetItem<unknown>[]) || [];
            const offArr = (official[key] as PresetItem<unknown>[]) || [];
            const merged = mergePresetListByName(localArr, offArr, {
                now,
                category: 'injectionAndRules',
                bucketKey: key,
                bucketLabel: getPresetCategoryLabel(key),
                mode,
                selectedKeys,
            });
            (nextPresets as unknown as Record<string, unknown>)[key] = merged.nextList;
            overwriteCount += merged.overwriteCount;
            addCount += merged.addCount;
            customPreservedCount += merged.customPreservedCount;
            items.push(...merged.diffItems);
        }

        diffs.push({
            category: 'injectionAndRules',
            label: OFFICIAL_SYNC_CATEGORY_LABELS.injectionAndRules,
            overwriteCount,
            addCount,
            customPreservedCount,
            items,
        });
    }

    // 6. AI 助手提示词预设
    if (selectedSet.has('aiPrompts')) {
        const merged = mergePresetListByName(
            nextPresets.ai_prompts || [],
            official.ai_prompts || [],
            {
                now,
                category: 'aiPrompts',
                bucketKey: 'ai_prompts',
                bucketLabel: getPresetCategoryLabel('ai_prompts'),
                mode,
                selectedKeys,
            }
        );
        nextPresets.ai_prompts = merged.nextList;
        diffs.push({
            category: 'aiPrompts',
            label: OFFICIAL_SYNC_CATEGORY_LABELS.aiPrompts,
            overwriteCount: merged.overwriteCount,
            addCount: merged.addCount,
            customPreservedCount: merged.customPreservedCount,
            items: merged.diffItems,
        });
    }

    const totalOverwriteCount = diffs.reduce((sum, d) => sum + d.overwriteCount, 0);
    const totalAddCount = diffs.reduce((sum, d) => sum + d.addCount, 0);
    const totalCustomPreservedCount = diffs.reduce(
        (sum, d) => sum + d.customPreservedCount,
        0
    );

    return {
        nextPresets,
        result: {
            totalOverwriteCount,
            totalAddCount,
            totalCustomPreservedCount,
            categories: diffs,
        },
    };
}

/** 同步官方静态预设至本地仓库，并在变更时持久化及广播 */
export async function executeOfficialPresetSync(
    repo: SettingsRepository,
    presets: PresetRepository,
    options?: SyncOfficialPresetsOptions
): Promise<OfficialPresetSyncResult> {
    const official = await loadOfficialStaticPresets(options?.loaderOptions);
    const categories =
        options?.categories && options.categories.length > 0
            ? options.categories
            : ALL_OFFICIAL_SYNC_CATEGORIES;
    const current = repo.getRaw();
    const plan = planOfficialPresetSync(current.presets, official, categories, {
        mode: options?.mode,
        selectedItemKeys: options?.selectedItemKeys,
    });

    if (plan.result.totalOverwriteCount > 0 || plan.result.totalAddCount > 0) {
        const next: DrawAssistantSettings = {
            ...current,
            presets: plan.nextPresets,
        };
        if (next.isInitialized) {
            presets.reconcileActivePresetPointers(next);
        }
        repo.replaceRaw(next);
        repo.saveToHost(false);
        eventBus.emit('settings:updated', {
            isReset: true,
            keys: [
                'presets',
                'activeThemePresetId',
                'promptInjection',
                'materialConfig',
                'providers',
                'aiAssistant',
            ],
        });
    }

    return plan.result;
}

/** 获取全部官方静态预设目录及其本地载入状态对照列表 */
export async function fetchStaticPresetCatalog(
    repo: SettingsRepository,
    loaderOptions?: LoadStaticPresetsOptions
): Promise<StaticPresetCatalogCategory[]> {
    const official = await loadOfficialStaticPresets(loaderOptions);
    const local = repo.getRaw().presets;

    const bucketsForCategory = (
        category: OfficialPresetSyncCategory
    ): Array<{
        bucketKey: string;
        bucketLabel: string;
        officialList: PresetItem<unknown>[];
        localList: PresetItem<unknown>[];
    }> => {
        switch (category) {
            case 'prompts':
                return ALL_PROVIDERS.map((prov) => ({
                    bucketKey: prov,
                    bucketLabel: getTabDisplayTitle(prov),
                    officialList: (official.prompts?.[prov] || []) as PresetItem<unknown>[],
                    localList: (local.prompts?.[prov] || []) as PresetItem<unknown>[],
                }));
            case 'workflows':
                return [
                    {
                        bucketKey: 'workflows',
                        bucketLabel: getPresetCategoryLabel('workflows'),
                        officialList: (official.workflows || []) as PresetItem<unknown>[],
                        localList: (local.workflows || []) as PresetItem<unknown>[],
                    },
                ];
            case 'drawing':
                return ALL_PROVIDERS.map((prov) => ({
                    bucketKey: prov,
                    bucketLabel: getTabDisplayTitle(prov),
                    officialList: (official.drawing?.[prov] || []) as PresetItem<unknown>[],
                    localList: (local.drawing?.[prov] || []) as PresetItem<unknown>[],
                }));
            case 'materialsAndThemes':
                return (['themes', 'characters', 'outfits'] as const).map((cat) => ({
                    bucketKey: cat,
                    bucketLabel: getPresetCategoryLabel(cat),
                    officialList: (official[cat] || []) as PresetItem<unknown>[],
                    localList: (local[cat] || []) as PresetItem<unknown>[],
                }));
            case 'injectionAndRules':
                return INJECTION_RULE_CATEGORIES.map((entry) => {
                    const cat = entry.category as Exclude<PresetCategory, 'drawing' | 'prompts'>;
                    return {
                        bucketKey: cat,
                        bucketLabel: entry.label,
                        officialList: (official[cat] || []) as PresetItem<unknown>[],
                        localList: (local[cat] || []) as PresetItem<unknown>[],
                    };
                });
            case 'aiPrompts':
                return [
                    {
                        bucketKey: 'ai_prompts',
                        bucketLabel: getPresetCategoryLabel('ai_prompts'),
                        officialList: (official.ai_prompts || []) as PresetItem<unknown>[],
                        localList: (local.ai_prompts || []) as PresetItem<unknown>[],
                    },
                ];
        }
    };

    return ALL_OFFICIAL_SYNC_CATEGORIES.map((category) => {
        const items: StaticPresetCatalogItem[] = [];
        for (const bucket of bucketsForCategory(category)) {
            const idMap = buildOfficialIdMap(bucket.localList, bucket.officialList);
            for (const offItem of bucket.officialList) {
                const localId = idMap.get(offItem.id);
                const nameKey = normalizePresetNameKey(offItem.name || '');
                items.push({
                    key: `${category}:${bucket.bucketKey}:${offItem.id || nameKey}`,
                    category,
                    bucketLabel: bucket.bucketLabel,
                    officialId: offItem.id,
                    officialName: offItem.name,
                    description: offItem.description,
                    loaded: Boolean(localId),
                    localId,
                });
            }
        }
        const loadedCount = items.filter((i) => i.loaded).length;
        return {
            category,
            label: OFFICIAL_SYNC_CATEGORY_LABELS[category],
            loadedCount,
            totalCount: items.length,
            items,
        };
    });
}

/** 卸载指定静态预设条目，并清理绘图与角色依赖中的失效引用 */
export async function unloadStaticPresetEntries(
    repo: SettingsRepository,
    presets: PresetRepository,
    itemKeys: readonly string[],
    loaderOptions?: LoadStaticPresetsOptions
): Promise<number> {
    if (itemKeys.length === 0) return 0;
    const catalog = await fetchStaticPresetCatalog(repo, loaderOptions);
    const targetSet = new Set(itemKeys);
    const removeIdsByBucket = new Map<string, Set<string>>();

    for (const cat of catalog) {
        for (const item of cat.items) {
            if (!targetSet.has(item.key) || !item.loaded || !item.localId) continue;
            const parts = item.key.split(':');
            const bucketScopeKey =
                cat.category === 'prompts' || cat.category === 'drawing'
                    ? `${cat.category}:${parts[1]}`
                    : parts[1];
            let idSet = removeIdsByBucket.get(bucketScopeKey);
            if (!idSet) {
                idSet = new Set<string>();
                removeIdsByBucket.set(bucketScopeKey, idSet);
            }
            idSet.add(item.localId);
        }
    }

    if (removeIdsByBucket.size === 0) return 0;

    const current = repo.getRaw();
    const nextPresets = structuredClone(current.presets);
    let removedCount = 0;

    const filterBucket = (
        bucketKey: string,
        list: PresetItem<unknown>[] | undefined
    ): PresetItem<unknown>[] => {
        const arr = list || [];
        const ids = removeIdsByBucket.get(bucketKey);
        if (!ids || ids.size === 0) return arr;
        const filtered = arr.filter((p) => !ids.has(p.id));
        removedCount += arr.length - filtered.length;
        return filtered;
    };

    for (const prov of ALL_PROVIDERS) {
        nextPresets.prompts[prov] = filterBucket(
            `prompts:${prov}`,
            nextPresets.prompts[prov] as PresetItem<unknown>[]
        ) as PresetItem<PromptPresetData>[];
        nextPresets.drawing[prov] = filterBucket(
            `drawing:${prov}`,
            nextPresets.drawing[prov] as PresetItem<unknown>[]
        ) as PresetItem<DrawingPresetData>[];
    }
    for (const cat of FLAT_PRESET_CATEGORIES) {
        (nextPresets as unknown as Record<string, unknown>)[cat] = filterBucket(
            cat,
            nextPresets[cat] as PresetItem<unknown>[]
        );
    }

    if (removedCount > 0) {
        const removedWorkflowIds = removeIdsByBucket.get('workflows');
        const removedOutfitIds = removeIdsByBucket.get('outfits');

        for (const prov of ALL_PROVIDERS) {
            const removedPromptIds = removeIdsByBucket.get(`prompts:${prov}`);
            if (!removedPromptIds?.size || !Array.isArray(nextPresets.drawing[prov])) continue;
            const fallbackPromptId = nextPresets.prompts[prov]?.[0]?.id || '';
            const pruned = pruneDrawingPromptRefs(
                nextPresets.drawing[prov],
                (pid) => removedPromptIds.has(pid),
                fallbackPromptId
            );
            if (pruned.changed) {
                nextPresets.drawing[prov] = pruned.list;
            }
        }

        if (removedWorkflowIds?.size) {
            const pruned = pruneDrawingWorkflowRefs(
                nextPresets.drawing,
                (wid) => removedWorkflowIds.has(wid)
            );
            if (pruned.changed) {
                nextPresets.drawing = pruned.map;
            }
        }

        if (removedOutfitIds?.size) {
            const prunedChars = pruneCharacterOutfitRefs(
                nextPresets.characters,
                (oid) => removedOutfitIds.has(oid)
            );
            if (prunedChars.changed && prunedChars.list) {
                nextPresets.characters = prunedChars.list;
            }
        }

        const next: DrawAssistantSettings = {
            ...current,
            presets: nextPresets,
        };
        presets.reconcileActivePresetPointers(next);
        repo.replaceRaw(next);
        repo.saveToHost(false);
        eventBus.emit('settings:updated', {
            isReset: true,
            keys: [
                'presets',
                'activeThemePresetId',
                'promptInjection',
                'materialConfig',
                'providers',
                'aiAssistant',
            ],
        });
    }

    return removedCount;
}
