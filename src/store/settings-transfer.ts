/**
 * 全局配置导入导出与局部恢复出厂设置模块。
 *
 * @remarks
 * 从 `PresetLifecycle` 拆出的配置迁移/备份与重置职责：
 * 1. `exportSettingsSnapshot`：导出全量或脱敏配置快照 JSON；
 * 2. `importSettingsSnapshot`：执行原型安全清洗、结构验证、空白密钥保留回填及深度合并写入；
 * 3. `resetPartialSettingsToDefaults`：按勾选区块恢复默认值或重置本地词库与图库。
 */

import type {
    PresetCategory,
    ProviderType,
} from '@types';
import {
    getPresetCategoryMeta,
    isProviderMapPresetCategory,
    isValidPresetCategory,
} from '../domain/preset/preset-catalog-registry';
import {
    normalizePresetNameKey,
    sanitizeImportedObject,
    validatePresetPayloadError,
} from '../domain/preset/preset-validation';
import { normalizeAiAssistantSettings } from '../domain';
import { eventBus } from '../util/event-bus';
import { logger } from '../util/logger';
import { FORBIDDEN_MERGE_KEYS, isPlainObject } from '../util/object-safety';
import { imageStorage } from './image-storage';
import { EMBEDDED_AVATAR_FIELD } from './material-image-storage';
import {
    pruneCharacterOutfitRefs,
    pruneDrawingPromptRefs,
    pruneDrawingWorkflowRefs,
    type PresetRepository,
} from './preset-repository';
import { preserveBlankSecretsDeep, SECRET_FIELD_PATTERN } from './secret-vault';
import {
    buildDefaultSettings,
    deepMerge,
    pickKnownSettingsKeys,
    type SettingsRepository,
} from './settings-repository';
import { loadOfficialStaticPresets } from './static-preset-loader';
import type {
    DrawAssistantSettings,
    ResetPartialOptions,
    SettingsImportResult,
} from './settings-store';

/** 局部重置「常规设置 (general)」时需恢复默认值的顶层标量配置键 */
const GENERAL_RESET_SCALAR_KEYS = [
    'enabled',
    'activeProvider',
    'transport',
    'taskTimeoutMs',
    'cancelOnChatChange',
    'cancelOnSwipe',
    'saveToServer',
    'imageQuality',
    'autoGenerate',
    'cleanPromptPunctuation',
    'normalizeChinesePunctuation',
    'thinkingDisplayMode',
    'cleanHistoryThinking',
    'cleanHistoryMarkup',
    'cleanHistoryArchive',
    'promptStartTag',
    'promptEndTag',
    'storyImageCount',
] as const satisfies ReadonlyArray<keyof DrawAssistantSettings>;

const ROOT_OBJECT_SECTION_KEYS: ReadonlyArray<string> = [
    'presets',
    'providers',
    'aiAssistant',
    'ui',
    'promptInjection',
    'materialConfig',
];

type ImportedPresetValidationOutcome =
    | { readonly ok: true; readonly list: unknown[] }
    | { readonly ok: false; readonly error: string };

type ImportedPresetsSectionOutcome =
    | { readonly ok: true; readonly presets: Record<string, unknown> }
    | { readonly ok: false; readonly error: string };

function validateImportedPresetBucket(
    cat: PresetCategory,
    rawList: ReadonlyArray<unknown>,
    bucketLabel: string
): ImportedPresetValidationOutcome {
    const validatedList: unknown[] = [];
    const seenIds = new Set<string>();
    const seenMaterialNames = new Set<string>();
    const enforceUniqueName = getPresetCategoryMeta(cat).requiresUniqueName;

    for (const rawItem of rawList) {
        if (!isPlainObject(rawItem)) {
            return {
                ok: false,
                error: `配置备份格式无效：presets.${bucketLabel} 包含非对象预设条目`,
            };
        }
        const cleanItem = sanitizeImportedObject(rawItem);
        const cleanId = typeof cleanItem.id === 'string' ? cleanItem.id.trim() : '';
        if (!cleanId) {
            return {
                ok: false,
                error: `配置备份格式无效：presets.${bucketLabel} 存在缺少有效 id 的预设条目`,
            };
        }
        if (seenIds.has(cleanId)) {
            return {
                ok: false,
                error: `配置备份格式无效：presets.${bucketLabel} 存在重复预设 ID ("${cleanId}")`,
            };
        }
        seenIds.add(cleanId);

        if (!isPlainObject(cleanItem.data)) {
            return {
                ok: false,
                error: `配置备份格式无效：presets.${bucketLabel} 条目 "${cleanId}" 缺少有效的 data 对象`,
            };
        }
        const dataObj = cleanItem.data;
        if (EMBEDDED_AVATAR_FIELD in dataObj) {
            delete dataObj[EMBEDDED_AVATAR_FIELD];
        }

        const rawName = typeof cleanItem.name === 'string' ? cleanItem.name.trim() : '';
        const dataName = typeof dataObj.name === 'string' ? dataObj.name.trim() : '';
        const effectiveName = rawName || (enforceUniqueName ? dataName : '');
        if (!effectiveName) {
            return {
                ok: false,
                error: `配置备份格式无效：presets.${bucketLabel} 条目 "${cleanId}" 缺少有效 name 名称`,
            };
        }

        if (enforceUniqueName) {
            const nameKey = normalizePresetNameKey(dataName || rawName);
            if (seenMaterialNames.has(nameKey)) {
                return {
                    ok: false,
                    error: `配置备份格式无效：presets.${bucketLabel} 存在重名档案 ("${dataName || rawName}")`,
                };
            }
            seenMaterialNames.add(nameKey);
            if (!dataName) {
                dataObj.name = effectiveName;
            }
        }

        const payloadErr = validatePresetPayloadError(cat, dataObj);
        if (payloadErr) {
            return {
                ok: false,
                error: `配置备份格式无效（presets.${bucketLabel} / ${effectiveName}）：${payloadErr.userMessage}`,
            };
        }

        validatedList.push({
            ...cleanItem,
            id: cleanId,
            name: rawName || effectiveName,
            data: dataObj,
        });
    }

    return { ok: true, list: validatedList };
}

function validateImportedPresetsSection(
    rawPresets: Readonly<Record<string, unknown>>
): ImportedPresetsSectionOutcome {
    const cleanedPresets: Record<string, unknown> = {};
    for (const [catKey, catVal] of Object.entries(rawPresets)) {
        if (FORBIDDEN_MERGE_KEYS.has(catKey) || !isValidPresetCategory(catKey)) continue;
        if (isProviderMapPresetCategory(catKey)) {
            if (!isPlainObject(catVal)) {
                return {
                    ok: false,
                    error: `配置备份格式无效：presets.${catKey} 必须为按服务商分组的对象`,
                };
            }
            const subMap: Record<string, unknown> = {};
            for (const [subKey, subArr] of Object.entries(catVal)) {
                if (FORBIDDEN_MERGE_KEYS.has(subKey)) continue;
                if (!Array.isArray(subArr)) {
                    return {
                        ok: false,
                        error: `配置备份格式无效：presets.${catKey}.${subKey} 必须为数组`,
                    };
                }
                const checked = validateImportedPresetBucket(
                    catKey,
                    subArr,
                    `${catKey}.${subKey}`
                );
                if (!checked.ok) {
                    return checked;
                }
                subMap[subKey] = checked.list;
            }
            cleanedPresets[catKey] = subMap;
        } else {
            if (!Array.isArray(catVal)) {
                return {
                    ok: false,
                    error: `配置备份格式无效：presets.${catKey} 必须为数组`,
                };
            }
            const checked = validateImportedPresetBucket(catKey, catVal, catKey);
            if (!checked.ok) {
                return checked;
            }
            cleanedPresets[catKey] = checked.list;
        }
    }
    return { ok: true, presets: cleanedPresets };
}

/** 导出插件完整或脱敏配置 JSON 字符串 */
export function exportSettingsSnapshot(
    repo: SettingsRepository,
    includeSecrets = false
): string {
    const raw = repo.getRaw();
    const snapshot = includeSecrets ? raw : repo.stripSecretsFromSettings(raw);
    return JSON.stringify(snapshot, null, 2);
}

/** 解析、校验并合入配置备份 JSON 字符串 */
export function importSettingsSnapshot(
    repo: SettingsRepository,
    presets: PresetRepository,
    jsonString: string
): SettingsImportResult {
    if (!jsonString || typeof jsonString !== 'string') {
        logger.error('导入配置失败: 传入的 JSON 字符串为空');
        return { success: false, error: '配置内容不能为空' };
    }

    try {
        const parsed = JSON.parse(jsonString);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            logger.error('导入配置失败: JSON 解析结果不是合法的键值对象');
            return { success: false, error: '配置格式必须为 JSON 对象' };
        }

        // 入口统一做原型键过滤与结构校验，防止嵌套字段携带 __proto__/constructor 等属性
        const parsedRecord = sanitizeImportedObject(parsed as Record<string, unknown>);
        const baseDefaults = buildDefaultSettings();
        const knownSettingsKeys = Object.keys(baseDefaults);
        const hasKnownKey = knownSettingsKeys.some((k) => k in parsedRecord);
        const looksLikeSinglePreset = !hasKnownKey && isPlainObject(parsedRecord.data);
        const looksLikeComfyWorkflow =
            !hasKnownKey &&
            (Array.isArray(parsedRecord.nodes) ||
                Object.values(parsedRecord).some(
                    (v) =>
                        isPlainObject(v) &&
                        typeof v.class_type === 'string' &&
                        isPlainObject(v.inputs)
                ));
        if (!hasKnownKey || looksLikeSinglePreset || looksLikeComfyWorkflow) {
            return {
                success: false,
                error: looksLikeComfyWorkflow
                    ? '检测到该文件为 ComfyUI 工作流 JSON，请前往「ComfyUI → 工作流设置」导入'
                    : looksLikeSinglePreset
                      ? '检测到该文件为单项预设 JSON，请前往对应功能选项卡的预设栏导入'
                      : '配置备份格式无效：未包含有效的插件全局配置字段',
            };
        }

        for (const sectionKey of ROOT_OBJECT_SECTION_KEYS) {
            if (sectionKey in parsedRecord && !isPlainObject(parsedRecord[sectionKey])) {
                return {
                    success: false,
                    error: `配置备份格式无效：${sectionKey} 字段必须为对象`,
                };
            }
        }

        const filteredRecord = pickKnownSettingsKeys(parsedRecord, baseDefaults) as Record<
            string,
            unknown
        >;
        const hasIncomingAiAssistant = 'aiAssistant' in filteredRecord;

        if (isPlainObject(filteredRecord.presets)) {
            const validatedPresets = validateImportedPresetsSection(filteredRecord.presets);
            if (!validatedPresets.ok) {
                return { success: false, error: validatedPresets.error };
            }
            filteredRecord.presets = validatedPresets.presets;
        }

        if (isPlainObject(filteredRecord.providers)) {
            for (const [pKey, pCfg] of Object.entries(filteredRecord.providers)) {
                if (FORBIDDEN_MERGE_KEYS.has(pKey)) continue;
                if (pCfg && typeof pCfg === 'object') {
                    const localCfg = repo.getProviderConfig<Record<string, unknown>>(
                        pKey as ProviderType
                    );
                    if (localCfg) {
                        preserveBlankSecretsDeep(
                            pCfg as Record<string, unknown>,
                            localCfg,
                            SECRET_FIELD_PATTERN
                        );
                    }
                }
            }
        }

        if (
            isPlainObject(filteredRecord.aiAssistant) &&
            isPlainObject(filteredRecord.aiAssistant.channels)
        ) {
            const localChannels = repo.get('aiAssistant')?.channels;
            if (isPlainObject(localChannels)) {
                preserveBlankSecretsDeep(
                    filteredRecord.aiAssistant.channels as Record<string, unknown>,
                    localChannels as unknown as Record<string, unknown>,
                    SECRET_FIELD_PATTERN
                );
            }
        }

        const current = repo.getRaw();
        const importedPatch = filteredRecord as Partial<DrawAssistantSettings>;
        const patchKeys = new Set<string>(Object.keys(importedPatch));
        const mergedNext = deepMerge(current, importedPatch);
        const importedAiRaw = isPlainObject(importedPatch.aiAssistant)
            ? (importedPatch.aiAssistant as unknown as Record<string, unknown>)
            : undefined;
        const next: DrawAssistantSettings = hasIncomingAiAssistant
            ? {
                  ...mergedNext,
                  aiAssistant: normalizeAiAssistantSettings(
                      {
                          ...mergedNext.aiAssistant,
                          ...(importedAiRaw && 'activePromptPresetIds' in importedAiRaw
                              ? { activePromptPresetIds: importedAiRaw.activePromptPresetIds }
                              : {}),
                          ...(importedAiRaw && 'taskEnabled' in importedAiRaw
                              ? { taskEnabled: importedAiRaw.taskEnabled }
                              : {}),
                      },
                      baseDefaults.aiAssistant
                  ),
              }
            : mergedNext;
        if (
            (next.isInitialized || 'presets' in filteredRecord) &&
            presets.reconcileActivePresetPointers(next)
        ) {
            patchKeys.add('activeThemePresetId');
            patchKeys.add('promptInjection');
            patchKeys.add('materialConfig');
            patchKeys.add('providers');
            patchKeys.add('aiAssistant');
        }
        repo.replaceRaw(next, { forceAllSlices: true });
        eventBus.emit('settings:updated', { keys: Array.from(patchKeys), patch: importedPatch });
        const touchedProviders = isPlainObject(filteredRecord.providers)
            ? (Object.keys(filteredRecord.providers).filter(
                  (k) => !FORBIDDEN_MERGE_KEYS.has(k)
              ) as ProviderType[])
            : undefined;
        repo.saveToHost({
            providers:
                touchedProviders && touchedProviders.length > 0 ? touchedProviders : false,
            aiAssistant: hasIncomingAiAssistant,
        });
        return { success: true };
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error('导入配置发生 JSON 解析异常:', message);
        return { success: false, error: `JSON 解析失败: ${message}` };
    }
}

/** 按局部选项恢复默认配置并同步剪枝跨预设引用 */
export async function resetPartialSettingsToDefaults(
    repo: SettingsRepository,
    presets: PresetRepository,
    options: ResetPartialOptions
): Promise<void> {
    const baseDefaults = buildDefaultSettings();
    const needsOfficialPresets = Boolean(
        options.drawingPresets ||
            options.promptPresets ||
            options.workflowPresets ||
            options.themePresets ||
            options.characterPresets ||
            options.outfitPresets ||
            options.materialExtractionPresets ||
            options.materialFormatPresets ||
            options.promptStoryPresets ||
            options.promptCharacterPresets ||
            options.promptVocabPresets ||
            options.promptMaterialPresets ||
            options.aiPrompts
    );

    const officialPresets = needsOfficialPresets
        ? await loadOfficialStaticPresets(options.loaderOptions)
        : null;

    // 构造深拷贝副本后再修改各区块，保证 Signal 切片的引用比较严格感知变更
    const prevRaw = repo.getRaw();
    const next = structuredClone(prevRaw);
    const changedKeys = new Set<string>();
    if (!prevRaw.isInitialized) {
        changedKeys.add('isInitialized');
    }

    if (options.general) {
        const nextRecord = next as unknown as Record<string, unknown>;
        for (const key of GENERAL_RESET_SCALAR_KEYS) {
            nextRecord[key] = baseDefaults[key];
            changedKeys.add(key);
        }
    }

    if (options.providers) {
        next.providers = structuredClone(baseDefaults.providers);
        changedKeys.add('providers');
    }

    if (options.ui) {
        next.ui = structuredClone(baseDefaults.ui);
        changedKeys.add('ui');
    }

    if (options.aiAssistant) {
        next.aiAssistant = {
            ...next.aiAssistant,
            channels: structuredClone(baseDefaults.aiAssistant.channels),
            taskEnabled: structuredClone(baseDefaults.aiAssistant.taskEnabled ?? {}),
        };
        changedKeys.add('aiAssistant');
    }

    if (options.aiPrompts && officialPresets) {
        next.presets.ai_prompts = structuredClone(officialPresets.ai_prompts);
        const validIds = new Set(next.presets.ai_prompts.map((p) => p.id));
        const restoredBindings: Record<string, string> = {};
        for (const [taskId, presetId] of Object.entries(
            baseDefaults.aiAssistant.activePromptPresetIds || {}
        )) {
            if (presetId && validIds.has(presetId)) {
                restoredBindings[taskId] = presetId;
            }
        }
        next.aiAssistant = {
            ...next.aiAssistant,
            activePromptPresetIds: restoredBindings,
        };
        changedKeys.add('presets');
        changedKeys.add('aiAssistant');
    }

    if (options.themePresets && officialPresets) {
        next.presets.themes = structuredClone(officialPresets.themes);
        next.activeThemePresetId = officialPresets.themes[0]?.id || '';
        changedKeys.add('presets');
        changedKeys.add('activeThemePresetId');
    }

    if (options.drawingPresets && officialPresets) {
        next.presets.drawing = structuredClone(officialPresets.drawing);
        changedKeys.add('presets');
        changedKeys.add('providers');
        for (const provKey of Object.keys(officialPresets.drawing)) {
            const provCfg = next.providers[provKey];
            if (isPlainObject(provCfg)) {
                const defaultActive =
                    (
                        baseDefaults.providers[provKey] as
                            | { activeDrawingPresetId?: string }
                            | undefined
                    )?.activeDrawingPresetId ||
                    officialPresets.drawing[provKey]?.[0]?.id ||
                    '';
                provCfg.activeDrawingPresetId = defaultActive;
            }
        }
    }

    if (options.promptPresets && officialPresets) {
        next.presets.prompts = structuredClone(officialPresets.prompts);
        changedKeys.add('presets');
    }

    if (options.workflowPresets && officialPresets) {
        next.presets.workflows = structuredClone(officialPresets.workflows);
        changedKeys.add('presets');
    }

    if (options.characterPresets && officialPresets) {
        next.presets.characters = structuredClone(officialPresets.characters);
        next.materialConfig.activeCharacterPresetId =
            officialPresets.characters[0]?.id || '';
        changedKeys.add('presets');
        changedKeys.add('materialConfig');
    }

    if (options.outfitPresets && officialPresets) {
        next.presets.outfits = structuredClone(officialPresets.outfits);
        next.materialConfig.activeOutfitPresetId = officialPresets.outfits[0]?.id || '';
        changedKeys.add('presets');
        changedKeys.add('materialConfig');
    }

    if (options.materialExtractionPresets && officialPresets) {
        next.presets.material_extractions = structuredClone(
            officialPresets.material_extractions
        );
        next.materialConfig.activeExtractionPresetId =
            officialPresets.material_extractions[0]?.id ||
            getPresetCategoryMeta('material_extractions').materialDefaultActiveId ||
            '';
        changedKeys.add('presets');
        changedKeys.add('materialConfig');
    }

    if (options.materialFormatPresets && officialPresets) {
        next.presets.material_formats = structuredClone(officialPresets.material_formats);
        next.materialConfig.activeFormatPresetId =
            officialPresets.material_formats[0]?.id ||
            getPresetCategoryMeta('material_formats').materialDefaultActiveId ||
            '';
        changedKeys.add('presets');
        changedKeys.add('materialConfig');
    }

    if (
        options.promptPresets &&
        !options.drawingPresets &&
        isPlainObject(next.presets.drawing)
    ) {
        const promptsByProvider = next.presets.prompts || {};
        for (const [provKey, dpList] of Object.entries(next.presets.drawing)) {
            if (!Array.isArray(dpList)) continue;
            const validPromptIds = new Set((promptsByProvider[provKey] || []).map((p) => p.id));
            const fallbackPromptId = promptsByProvider[provKey]?.[0]?.id || '';
            const pruned = pruneDrawingPromptRefs(
                dpList,
                (pid) => !validPromptIds.has(pid),
                fallbackPromptId
            );
            if (pruned.changed) {
                next.presets.drawing[provKey] = pruned.list;
            }
        }
    }

    if (
        options.workflowPresets &&
        !options.drawingPresets &&
        isPlainObject(next.presets.drawing)
    ) {
        const validWorkflowIds = new Set((next.presets.workflows || []).map((w) => w.id));
        const pruned = pruneDrawingWorkflowRefs(
            next.presets.drawing,
            (wid) => !validWorkflowIds.has(wid)
        );
        if (pruned.changed) {
            next.presets.drawing = pruned.map;
        }
    }

    if (options.outfitPresets || options.characterPresets) {
        const validOutfitIds = new Set((next.presets.outfits || []).map((o) => o.id));
        if (options.outfitPresets && !options.characterPresets) {
            const prunedChars = pruneCharacterOutfitRefs(
                next.presets.characters,
                (oid) => !validOutfitIds.has(oid)
            );
            if (prunedChars.changed && prunedChars.list) {
                next.presets.characters = prunedChars.list;
            }
        }
    }

    if (options.promptStoryPresets && officialPresets) {
        next.presets.prompt_story = structuredClone(officialPresets.prompt_story);
        next.promptInjection.story = structuredClone(baseDefaults.promptInjection.story);
        changedKeys.add('presets');
        changedKeys.add('promptInjection');
    }
    if (options.promptCharacterPresets && officialPresets) {
        next.presets.prompt_character = structuredClone(officialPresets.prompt_character);
        next.promptInjection.character = structuredClone(
            baseDefaults.promptInjection.character
        );
        changedKeys.add('presets');
        changedKeys.add('promptInjection');
    }
    if (options.promptVocabPresets && officialPresets) {
        next.presets.prompt_vocab = structuredClone(officialPresets.prompt_vocab);
        next.promptInjection.vocab = structuredClone(baseDefaults.promptInjection.vocab);
        changedKeys.add('presets');
        changedKeys.add('promptInjection');
    }
    if (options.promptMaterialPresets && officialPresets) {
        next.presets.prompt_material = structuredClone(officialPresets.prompt_material);
        next.promptInjection.material = structuredClone(baseDefaults.promptInjection.material);
        changedKeys.add('presets');
        changedKeys.add('promptInjection');
    }

    if (options.resetLocalLexicon) {
        const { localLexiconStorage } = await import('./local-lexicon-storage');
        await localLexiconStorage.clearAll();
    }

    if (options.resetLocalGallery) {
        await imageStorage.clearAllImages();
    }

    next.isInitialized = true;
    if (presets.reconcileActivePresetPointers(next)) {
        changedKeys.add('activeThemePresetId');
        changedKeys.add('promptInjection');
        changedKeys.add('materialConfig');
        changedKeys.add('providers');
        changedKeys.add('aiAssistant');
    }
    repo.replaceRaw(next, { forceAllSlices: true });

    repo.saveToHost({
        providers: Boolean(options.providers),
        aiAssistant: Boolean(options.aiAssistant),
    });

    eventBus.emit('settings:updated', {
        isReset: true,
        keys: Array.from(changedKeys),
    });
}
