/**
 * 统一预设跨分类导入导出服务 (PresetCollectionTransfer)。
 *
 * @remarks
 * 保持无 DOM 依赖，专门负责统一预设中心的单预设导出、合集/跨分类集合导出与跨文件解析导入：
 * 1. 自动嵌入角色/服装参考图 (`_embeddedAvatarDataUrl`) 并在导入时重新持久化至 IndexedDB；
 * 2. 先导入服装档案再导入角色档案，以便角色绑定服装 ID 自动完成新 ID 重映射。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
    PresetCategory,
    PresetItem,
    ProviderType,
} from '@types';
import {
    AppValidationError,
    buildPresetBundlePayload,
    buildPresetCollectionPayload,
    formatBatchImportSummary,
    normalizePresetNameKey,
    parseComfyWorkflowBatchData,
    parsePresetBatchData,
    resolveBatchUniquePresetName,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
    type ParsedPresetCandidate,
    type PresetBundlePayload,
} from '../../domain';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    resolveOutfitIdsFromRefs,
} from '../../pipeline/material-definitions';
import { settingsStore } from '../../store/settings-store';
import {
    attachEmbeddedAvatarToData,
    importEmbeddedAvatarFromData,
    materialImageStorage,
} from '../../store/material-image-storage';
import { downloadJsonFile, readFileAsText } from '../../util/browser-io';
import { logger } from '../../util/logger';
import { isPlainObject } from '../../util/object-safety';
import { Toast } from '../feedback/toast';
import { exportSinglePresetToFile, generateUniquePresetId } from './preset-crud-ops';
import {
    DESCRIPTOR_BY_CATEGORY,
    VALID_CATEGORIES,
    VALID_PROVIDERS,
    type UnifiedPresetEntry,
} from './unified-preset-catalog';

export interface PresetCollectionTransferCallbacks {
    readonly isDisposed: () => boolean;
    readonly getSelectedCategoryFilter: () => 'all' | PresetCategory;
    readonly getSelectedProviderFilter: () => 'all' | ProviderType;
    readonly setBusy: (busy: boolean) => void;
    readonly onPresetsMutated: (categories: ReadonlySet<PresetCategory>) => void;
}

async function buildExportablePresetItem(
    entry: UnifiedPresetEntry
): Promise<PresetItem<Record<string, unknown>> | null> {
    const item = settingsStore.getPreset<Record<string, unknown>>(
        entry.category,
        entry.id,
        entry.provider
    );
    if (!item) return null;

    const clonedData = structuredClone(item.data);
    if (
        (entry.category === 'characters' || entry.category === 'outfits') &&
        isPlainObject(clonedData)
    ) {
        await attachEmbeddedAvatarToData(clonedData);
    }
    return {
        ...item,
        data: clonedData,
    };
}

export async function exportSingleUnifiedPreset(
    entry: UnifiedPresetEntry,
    isDisposed: () => boolean
): Promise<void> {
    const exportable = await buildExportablePresetItem(entry);
    if (!exportable || isDisposed()) {
        Toast.show('未找到可导出的预设数据', { level: 'warning' });
        return;
    }
    const prefix = entry.provider
        ? `${entry.category}_${entry.provider}_`
        : `${entry.category}_`;
    exportSinglePresetToFile(exportable, exportable.data, prefix, {
        category: entry.category,
        ...(entry.provider ? { provider: entry.provider } : {}),
    });
    Toast.show(`已导出预设: ${entry.name}`, { level: 'success' });
}

export async function exportUnifiedPresetBundle(
    sourceEntries: readonly UnifiedPresetEntry[],
    deps: Pick<PresetCollectionTransferCallbacks, 'isDisposed' | 'setBusy'>
): Promise<void> {
    if (sourceEntries.length === 0) {
        Toast.show('当前没有可导出的预设条目', { level: 'warning' });
        return;
    }

    const groups = new Map<
        string,
        { category: PresetCategory; provider?: ProviderType; entries: UnifiedPresetEntry[] }
    >();
    for (const entry of sourceEntries) {
        const groupKey = `${entry.category}:${entry.provider || ''}`;
        let group = groups.get(groupKey);
        if (!group) {
            group = { category: entry.category, provider: entry.provider, entries: [] };
            groups.set(groupKey, group);
        }
        group.entries.push(entry);
    }

    deps.setBusy(true);
    try {
        const bundles: PresetBundlePayload<Record<string, unknown>>[] = [];
        let singleBucketFilename = '';

        for (const group of groups.values()) {
            const payloadItems: PresetItem<Record<string, unknown>>[] = [];
            for (const entry of group.entries) {
                const item = await buildExportablePresetItem(entry);
                if (deps.isDisposed()) return;
                if (item) payloadItems.push(item);
            }
            if (payloadItems.length === 0) continue;

            bundles.push(buildPresetBundlePayload(group.category, payloadItems, group.provider));
            singleBucketFilename = group.provider
                ? `st_da_bundle_${group.category}_${group.provider}_${payloadItems.length}.json`
                : `st_da_bundle_${group.category}_${payloadItems.length}.json`;
        }

        if (bundles.length === 1) {
            const count = bundles[0].presets.length;
            downloadJsonFile(singleBucketFilename, bundles[0]);
            Toast.show(`已导出预设合集（共 ${count} 项）`, { level: 'success' });
        } else if (bundles.length > 1) {
            const totalItems = bundles.reduce((sum, b) => sum + b.presets.length, 0);
            const collection = buildPresetCollectionPayload(bundles);
            downloadJsonFile(`st_da_presets_collection_${totalItems}.json`, collection);
            Toast.show(
                `已导出跨分类预设合集包（涵盖 ${bundles.length} 个分类分组，共 ${totalItems} 项）`,
                { level: 'success' }
            );
        }
    } finally {
        deps.setBusy(false);
    }
}

function resolveBucketTarget(
    params: {
        fileName: string;
        category?: unknown;
        provider?: unknown;
        strictTagOnly: boolean;
    },
    getSelectedCategoryFilter: () => 'all' | PresetCategory,
    getSelectedProviderFilter: () => 'all' | ProviderType
): { targetCategory: PresetCategory; targetProvider?: ProviderType } {
    let targetCategory: PresetCategory | null =
        typeof params.category === 'string' && VALID_CATEGORIES.has(params.category)
            ? (params.category as PresetCategory)
            : null;
    let targetProvider: ProviderType | undefined =
        typeof params.provider === 'string' && VALID_PROVIDERS.has(params.provider)
            ? (params.provider as ProviderType)
            : undefined;

    if (!targetCategory) {
        if (params.strictTagOnly) {
            throw new AppValidationError(`${params.fileName} 合集分组缺少有效分类标识`);
        }
        const filterCat = getSelectedCategoryFilter();
        if (filterCat === 'all') {
            throw new AppValidationError(
                `${params.fileName} 未携带分类标记：请先在上方筛选栏选定具体分类后再导入单预设/数组文件`
            );
        }
        targetCategory = filterCat;
    }

    const desc = DESCRIPTOR_BY_CATEGORY.get(targetCategory);
    if (!desc) {
        throw new AppValidationError(`不支持的预设分类: ${targetCategory}`);
    }
    if (desc.supportsProvider && !targetProvider) {
        if (params.strictTagOnly) {
            throw new AppValidationError(
                `${params.fileName} 中「${desc.label}」分组缺少有效生图服务标识`
            );
        }
        const filterProv = getSelectedProviderFilter();
        if (filterProv === 'all') {
            throw new AppValidationError(
                `${params.fileName} 属于「${desc.label}」但未指定生图服务：请在上方筛选栏选定具体服务后再导入`
            );
        }
        targetProvider = filterProv;
    }

    return { targetCategory, targetProvider };
}

async function commitBucketCandidates(params: {
    targetCategory: PresetCategory;
    targetProvider?: ProviderType;
    candidates: ReadonlyArray<ParsedPresetCandidate>;
    fallbackBaseName: string;
    existingNamesCache: Map<string, Set<string>>;
    touchedCategories: Set<PresetCategory>;
    importedOutfitIdMap: Map<string, string>;
    isDisposed: () => boolean;
}): Promise<{ importedCount: number; failedCount: number; firstError?: string }> {
    const {
        targetCategory,
        targetProvider,
        candidates,
        fallbackBaseName,
        existingNamesCache,
        touchedCategories,
        importedOutfitIdMap,
        isDisposed,
    } = params;
    const desc = DESCRIPTOR_BY_CATEGORY.get(targetCategory);
    if (!desc) {
        throw new AppValidationError(`不支持的预设分类: ${targetCategory}`);
    }

    const cacheKey = `${targetCategory}:${targetProvider || ''}`;
    let nameSet = existingNamesCache.get(cacheKey);
    if (!nameSet) {
        const list = settingsStore.getPresets<Record<string, unknown>>(
            targetCategory,
            targetProvider
        );
        nameSet = new Set(list.map((p) => normalizePresetNameKey(p.name)));
        existingNamesCache.set(cacheKey, nameSet);
    }

    const idPrefix = targetProvider ? `${targetProvider}_${desc.idPrefix}` : desc.idPrefix;
    const usedIds = new Set(
        settingsStore
            .getPresets<Record<string, unknown>>(targetCategory, targetProvider)
            .map((p) => p.id)
    );

    let importedCount = 0;
    let failedCount = 0;
    let firstError: string | undefined;

    for (const candidate of candidates) {
        const sanitizedData = sanitizeImportedObject(candidate.data);
        const validationErr = validatePresetPayloadError(targetCategory, sanitizedData);
        if (validationErr) {
            failedCount += 1;
            firstError ??= validationErr.userMessage;
            continue;
        }

        const rawName =
            candidate.name ||
            (typeof sanitizedData.name === 'string' && sanitizedData.name.trim()) ||
            fallbackBaseName ||
            desc.defaultFallbackName;
        const finalName = resolveBatchUniquePresetName(
            rawName,
            nameSet,
            desc.defaultFallbackName
        );
        const newId = generateUniquePresetId(usedIds, idPrefix);
        usedIds.add(newId);

        let finalData: Record<string, unknown> = sanitizedData;
        let importedAvatarId = '';

        if (targetCategory === 'characters' || targetCategory === 'outfits') {
            const avatarRes = await importEmbeddedAvatarFromData(sanitizedData, isDisposed);
            if (avatarRes.aborted) {
                return { importedCount, failedCount, firstError };
            }
            importedAvatarId = avatarRes.avatarId;
            if (targetCategory === 'characters') {
                const baseChar = normalizeCharacterData({
                    ...sanitizedData,
                    name: finalName,
                    avatarId: importedAvatarId,
                });
                const remappedRefs = (baseChar.boundOutfitIds || []).map(
                    (ref) => importedOutfitIdMap.get(ref) ?? ref
                );
                const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                const charData: CharacterPresetData = {
                    ...baseChar,
                    boundOutfitIds: resolveOutfitIdsFromRefs(remappedRefs, existingOutfits),
                };
                finalData = charData as unknown as Record<string, unknown>;
            } else {
                const outfitData: OutfitPresetData = normalizeOutfitData({
                    ...sanitizedData,
                    name: finalName,
                    avatarId: importedAvatarId,
                });
                finalData = outfitData as unknown as Record<string, unknown>;
            }
        }

        try {
            settingsStore.savePreset(
                targetCategory,
                {
                    id: newId,
                    name: finalName,
                    ...(candidate.description
                        ? { description: candidate.description }
                        : typeof finalData.description === 'string' &&
                            finalData.description.trim()
                          ? { description: finalData.description.trim() }
                          : {}),
                    data: finalData,
                    updatedAt: Date.now(),
                },
                targetProvider
            );
            if (targetCategory === 'outfits' && candidate.sourceId) {
                importedOutfitIdMap.set(candidate.sourceId, newId);
            }
            touchedCategories.add(targetCategory);
            importedCount += 1;
        } catch (saveErr: unknown) {
            if (importedAvatarId) {
                void materialImageStorage.deleteAvatar(importedAvatarId);
            }
            failedCount += 1;
            firstError ??= saveErr instanceof Error ? saveErr.message : String(saveErr);
        }
    }

    return { importedCount, failedCount, firstError };
}

function parseBucketForTarget(
    targetCategory: PresetCategory,
    dataObj: unknown,
    fileName: string
) {
    if (targetCategory === 'workflows') {
        try {
            const parsedStandard = parsePresetBatchData(dataObj, fileName);
            if (
                parsedStandard.candidates.length > 0 ||
                parsedStandard.skippedErrors.length === 0
            ) {
                return parsedStandard;
            }
        } catch {
            // 非标准 preset 封装格式，回退按原生 ComfyUI API 工作流节点图解析
        }
        return parseComfyWorkflowBatchData(dataObj, fileName);
    }
    return parsePresetBatchData(dataObj, fileName);
}

export async function importUnifiedPresetCollectionFiles(
    files: readonly File[],
    callbacks: PresetCollectionTransferCallbacks
): Promise<void> {
    if (callbacks.isDisposed() || files.length === 0) return;

    callbacks.setBusy(true);
    let importedCount = 0;
    let failedCount = 0;
    let skippedLegacyBuckets = 0;
    let firstError: string | undefined;
    const touchedCategories = new Set<PresetCategory>();
    const existingNamesCache = new Map<string, Set<string>>();
    const importedOutfitIdMap = new Map<string, string>();
    const pendingBuckets: Array<{
        targetCategory: PresetCategory;
        targetProvider?: ProviderType;
        candidates: ReadonlyArray<ParsedPresetCandidate>;
        fallbackBaseName: string;
    }> = [];

    try {
        for (const file of files) {
            try {
                const rawText = await readFileAsText(file);
                if (callbacks.isDisposed()) return;

                let parsedJson: unknown;
                try {
                    parsedJson = JSON.parse(rawText);
                } catch (err: unknown) {
                    throw new AppValidationError(
                        `${file.name} 非有效 JSON 格式`,
                        err instanceof Error ? err.message : String(err)
                    );
                }

                const fallbackBaseName = stripJsonExtension(file.name);

                if (
                    isPlainObject(parsedJson) &&
                    parsedJson.kind === 'st-da-preset-collection'
                ) {
                    const rawBundles = Array.isArray(parsedJson.bundles)
                        ? parsedJson.bundles
                        : [];
                    if (rawBundles.length === 0) {
                        throw new AppValidationError(`${file.name} 跨分类合集包为空`);
                    }

                    for (const subBundle of rawBundles) {
                        if (!isPlainObject(subBundle)) {
                            failedCount += 1;
                            firstError ??= `${file.name} 包含无效合集分组`;
                            continue;
                        }
                        if (subBundle.category === 'material_activations') {
                            skippedLegacyBuckets += 1;
                            continue;
                        }
                        try {
                            const { targetCategory, targetProvider } = resolveBucketTarget(
                                {
                                    fileName: file.name,
                                    category: subBundle.category,
                                    provider: subBundle.provider,
                                    strictTagOnly: true,
                                },
                                callbacks.getSelectedCategoryFilter,
                                callbacks.getSelectedProviderFilter
                            );
                            const { candidates, skippedErrors } = parseBucketForTarget(
                                targetCategory,
                                subBundle,
                                file.name
                            );
                            if (skippedErrors.length > 0) {
                                failedCount += skippedErrors.length;
                                firstError ??= skippedErrors[0].userMessage;
                            }
                            if (candidates.length > 0) {
                                pendingBuckets.push({
                                    targetCategory,
                                    targetProvider,
                                    candidates,
                                    fallbackBaseName,
                                });
                            }
                        } catch (subErr: unknown) {
                            failedCount += 1;
                            firstError ??=
                                subErr instanceof AppValidationError
                                    ? subErr.userMessage
                                    : subErr instanceof Error
                                      ? subErr.message
                                      : String(subErr);
                        }
                    }
                    continue;
                }

                const isExplicitBundle =
                    isPlainObject(parsedJson) && parsedJson.kind === 'st-da-preset-bundle';
                const taggedMeta = isPlainObject(parsedJson)
                    ? {
                          category: parsedJson.category,
                          provider: parsedJson.provider,
                      }
                    : {};

                const { targetCategory, targetProvider } = resolveBucketTarget(
                    {
                        fileName: file.name,
                        category: taggedMeta.category,
                        provider: taggedMeta.provider,
                        strictTagOnly: isExplicitBundle,
                    },
                    callbacks.getSelectedCategoryFilter,
                    callbacks.getSelectedProviderFilter
                );

                const { candidates, skippedErrors } = parseBucketForTarget(
                    targetCategory,
                    parsedJson,
                    file.name
                );
                if (skippedErrors.length > 0) {
                    failedCount += skippedErrors.length;
                    firstError ??= skippedErrors[0].userMessage;
                }
                if (candidates.length === 0 && skippedErrors.length === 0) {
                    throw new AppValidationError(`${file.name} 未包含有效预设`);
                }
                if (candidates.length > 0) {
                    pendingBuckets.push({
                        targetCategory,
                        targetProvider,
                        candidates,
                        fallbackBaseName,
                    });
                }
            } catch (fileErr: unknown) {
                failedCount += 1;
                logger.warn(`[PresetsManagerState] 导入文件失败 (${file.name}):`, fileErr);
                firstError ??=
                    fileErr instanceof AppValidationError
                        ? fileErr.userMessage
                        : fileErr instanceof Error
                          ? fileErr.message
                          : String(fileErr);
            }
        }

        // 先导入 outfits 再导入 characters，使角色可直接解析并重映射关联服装 ID
        const getCategoryPriority = (cat: PresetCategory): number =>
            cat === 'outfits' ? 0 : cat === 'characters' ? 2 : 1;
        pendingBuckets.sort(
            (a, b) => getCategoryPriority(a.targetCategory) - getCategoryPriority(b.targetCategory)
        );

        for (const bucket of pendingBuckets) {
            const stats = await commitBucketCandidates({
                targetCategory: bucket.targetCategory,
                targetProvider: bucket.targetProvider,
                candidates: bucket.candidates,
                fallbackBaseName: bucket.fallbackBaseName,
                existingNamesCache,
                touchedCategories,
                importedOutfitIdMap,
                isDisposed: callbacks.isDisposed,
            });
            importedCount += stats.importedCount;
            failedCount += stats.failedCount;
            firstError ??= stats.firstError;
            if (callbacks.isDisposed()) return;
        }

        if (touchedCategories.size > 0) {
            callbacks.onPresetsMutated(touchedCategories);
        }

        const legacyNote =
            skippedLegacyBuckets > 0
                ? `已跳过 ${skippedLegacyBuckets} 组已废弃的「启用设置」合集分类（现已由聊天元数据自动隔离管理）`
                : '';
        if (importedCount === 0 && failedCount === 0 && skippedLegacyBuckets > 0) {
            Toast.show(legacyNote, { level: 'info' });
            return;
        }
        const summary = formatBatchImportSummary(importedCount, failedCount, firstError);
        const finalMessage = legacyNote ? `${summary}；${legacyNote}` : summary;
        const toastLevel =
            importedCount === 0 ? 'error' : failedCount > 0 ? 'warning' : 'success';
        Toast.show(finalMessage, { level: toastLevel });
    } finally {
        callbacks.setBusy(false);
    }
}
