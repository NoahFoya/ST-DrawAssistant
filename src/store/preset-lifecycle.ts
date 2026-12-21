/**
 * 预设生命周期与同步重置服务 (PresetLifecycle)。
 *
 * @remarks
 * 负责宿主异步初始化，并将官方静态预设增量同步、按需载入/卸载、
 * 全局配置导入导出以及局部恢复出厂设置委派给专用子模块。
 */

import {
    FLAT_PRESET_CATEGORIES,
    PROVIDER_MAP_PRESET_CATEGORIES,
} from '../domain/preset/preset-catalog-registry';
import { sanitizeImportedObject } from '../domain/preset/preset-validation';
import { normalizeAiAssistantSettings } from '../domain';
import { getHostContext } from '../host';
import { eventBus } from '../util/event-bus';
import { logger } from '../util/logger';
import { isPlainObject } from '../util/object-safety';
import {
    executeOfficialPresetSync,
    fetchStaticPresetCatalog,
    unloadStaticPresetEntries,
} from './official-preset-sync';
import { mergeEmptyPresetCategories, type PresetRepository } from './preset-repository';
import {
    buildDefaultSettings,
    deepMerge,
    pickKnownSettingsKeys,
    SettingsRepository,
} from './settings-repository';
import {
    exportSettingsSnapshot,
    importSettingsSnapshot,
    resetPartialSettingsToDefaults,
} from './settings-transfer';
import {
    loadOfficialStaticPresets,
    type LoadStaticPresetsOptions,
} from './static-preset-loader';
import type {
    DrawAssistantSettings,
    OfficialPresetSyncResult,
    ResetPartialOptions,
    SettingsImportResult,
    StaticPresetCatalogCategory,
    SyncOfficialPresetsOptions,
} from './settings-store';

export { ALL_OFFICIAL_SYNC_CATEGORIES } from './official-preset-sync';

export class PresetLifecycle {
    private inflightInitializePromise: Promise<void> | null = null;

    public constructor(
        private readonly repo: SettingsRepository,
        private readonly presets: PresetRepository
    ) {}

    public async initializeFromHost(loaderOptions?: LoadStaticPresetsOptions): Promise<void> {
        if (this.inflightInitializePromise) {
            return this.inflightInitializePromise;
        }

        const task = (async (): Promise<void> => {
            const hostContext = getHostContext();
            const rawSettings = hostContext?.extensionSettings?.[SettingsRepository.EXTENSION_NAME] as
                | Record<string, unknown>
                | undefined;

            const baseDefaults = buildDefaultSettings();
            if (isPlainObject(rawSettings)) {
                const cleanHostRecord = sanitizeImportedObject(rawSettings);
                const knownHostPatch = pickKnownSettingsKeys(cleanHostRecord, baseDefaults);
                for (const sectionKey of [
                    'presets',
                    'providers',
                    'aiAssistant',
                    'ui',
                    'promptInjection',
                    'materialConfig',
                ] as const) {
                    if (sectionKey in knownHostPatch && !isPlainObject(knownHostPatch[sectionKey])) {
                        delete knownHostPatch[sectionKey];
                    }
                }
                if (isPlainObject(knownHostPatch.presets)) {
                    const presetsObj = knownHostPatch.presets as Record<string, unknown>;
                    for (const cat of PROVIDER_MAP_PRESET_CATEGORIES) {
                        const bucket = presetsObj[cat];
                        if (bucket !== undefined && !isPlainObject(bucket)) {
                            delete presetsObj[cat];
                            continue;
                        }
                        if (isPlainObject(bucket)) {
                            for (const [subKey, subVal] of Object.entries(bucket)) {
                                if (!Array.isArray(subVal)) {
                                    delete bucket[subKey];
                                }
                            }
                        }
                    }
                    for (const cat of FLAT_PRESET_CATEGORIES) {
                        if (presetsObj[cat] !== undefined && !Array.isArray(presetsObj[cat])) {
                            delete presetsObj[cat];
                        }
                    }
                }
                const mergedRaw = deepMerge(this.repo.getRaw(), knownHostPatch);
                this.repo.replaceRaw({
                    ...mergedRaw,
                    aiAssistant: normalizeAiAssistantSettings(
                        mergedRaw.aiAssistant,
                        baseDefaults.aiAssistant
                    ),
                });
            }

            this.repo.restoreLocalSecrets();

            const current = this.repo.getRaw();
            if (!current.isInitialized) {
                try {
                    const officialPresets = await loadOfficialStaticPresets(loaderOptions);
                    // await 期间可能有异步状态变更，回到最新的仓库快照执行合并
                    const latest = this.repo.getRaw();
                    const mergedPresets = mergeEmptyPresetCategories(
                        latest.presets,
                        officialPresets
                    );

                    const resolvedThemePreset =
                        latest.activeThemePresetId || mergedPresets.themes[0]?.id || '';

                    const next: DrawAssistantSettings = {
                        ...latest,
                        isInitialized: true,
                        activeThemePresetId: resolvedThemePreset,
                        presets: mergedPresets,
                    };
                    this.presets.reconcileActivePresetPointers(next);
                    this.repo.replaceRaw(next, { forceAllSlices: true });
                    this.repo.saveToHost();
                    eventBus.emit('settings:updated', {
                        keys: [
                            'isInitialized',
                            'presets',
                            'activeThemePresetId',
                            'promptInjection',
                            'materialConfig',
                            'providers',
                        ],
                    });
                } catch (err) {
                    logger.error('[SettingsStore] 初始化加载默认静态预设失败:', err);
                    throw err;
                }
            } else {
                const pointersReconciled = this.presets.reconcileActivePresetPointers();
                if (pointersReconciled) {
                    this.repo.saveToHost();
                    eventBus.emit('settings:updated', {
                        keys: [
                            'activeThemePresetId',
                            'promptInjection',
                            'materialConfig',
                            'providers',
                        ],
                    });
                }
            }
        })();

        this.inflightInitializePromise = task;
        try {
            await task;
        } finally {
            if (this.inflightInitializePromise === task) {
                this.inflightInitializePromise = null;
            }
        }
    }

    public exportSettings(includeSecrets = false): string {
        return exportSettingsSnapshot(this.repo, includeSecrets);
    }

    public importSettings(jsonString: string): SettingsImportResult {
        return importSettingsSnapshot(this.repo, this.presets, jsonString);
    }

    public async resetPartialToDefaults(options: ResetPartialOptions): Promise<void> {
        await resetPartialSettingsToDefaults(this.repo, this.presets, options);
    }

    public async syncOfficialPresets(
        options?: SyncOfficialPresetsOptions
    ): Promise<OfficialPresetSyncResult> {
        return await executeOfficialPresetSync(this.repo, this.presets, options);
    }

    public async getStaticPresetCatalog(
        loaderOptions?: LoadStaticPresetsOptions
    ): Promise<StaticPresetCatalogCategory[]> {
        return await fetchStaticPresetCatalog(this.repo, loaderOptions);
    }

    public async loadStaticPresetItems(
        itemKeys: readonly string[],
        loaderOptions?: LoadStaticPresetsOptions
    ): Promise<number> {
        if (itemKeys.length === 0) return 0;
        const result = await this.syncOfficialPresets({
            mode: 'selected',
            selectedItemKeys: itemKeys,
            loaderOptions,
        });
        return result.totalAddCount + result.totalOverwriteCount;
    }

    public async unloadStaticPresetItems(
        itemKeys: readonly string[],
        loaderOptions?: LoadStaticPresetsOptions
    ): Promise<number> {
        return await unloadStaticPresetEntries(
            this.repo,
            this.presets,
            itemKeys,
            loaderOptions
        );
    }
}
