/**
 * 悬浮球快捷设置面板无 DOM 状态模型 (QuickPanelState)。
 *
 * @remarks
 * 管理当前激活分页、配置信号订阅、各设置分组的状态更新与宿主同步调度；
 * 不持有任何 DOM 节点或浮层坐标计算逻辑，所有视图通过 signals 响应式读取。
 */

import { effect, signal } from '@preact/signals';
import type {
    ActivationTriggerMode,
    DrawingPresetData,
    MaterialExtractionPresetData,
    MaterialLibraryConfig,
    PromptChannelId,
    PromptChannelPresetData,
    PromptInjectionConfig,
    ProviderStoredConfig,
    ProviderType,
    SessionMaterialState,
} from '@types';
import type { Disposable } from '../types';
import {
    buildSelectOptionsWithCurrent,
    reconcileOpenAIDimensionsForModel,
} from '../../domain';
import {
    sessionMaterialStore,
    settingsStore,
    type DrawAssistantSettings,
} from '../../store/settings-store';
import { AssetSyncCoordinator } from '../../pipeline/asset-sync-coordinator';
import { hostRegexService } from '../../pipeline/host-regex-service';
import { eventBus } from '../../util/event-bus';
import type { GeneralFormModel } from '../composite/general-schemas';
import { GeneralSettingsActions } from './general-settings-actions';
import { importGlobalPresetToSessionWithPrompt } from './materials-state';

export type QuickPanelTabId = 'general' | 'provider' | 'prompts' | 'materials';

export interface QuickPanelStateOptions {
    readonly onSettingsUpdated?: () => void;
}

export { buildSelectOptionsWithCurrent };

export class QuickPanelState implements Disposable {
    public readonly activeTab = signal<QuickPanelTabId>('general');
    public readonly settingsSignal = signal<DrawAssistantSettings>(settingsStore.getSettings());
    public readonly expandedPromptChannels = signal<Record<PromptChannelId, boolean>>({
        story: true,
        vocab: false,
        character: false,
        material: false,
    });
    public readonly sessionMaterialSignal = signal<SessionMaterialState>(
        sessionMaterialStore.getState()
    );
    public readonly hasActiveChatSignal = signal<boolean>(
        sessionMaterialStore.hasHostMetadataBacking()
    );

    private unlistenSettings: (() => void) | null = null;
    private unlistenSessionMaterials: (() => void) | null = null;
    private activeServiceSyncAbort: AbortController | null = null;

    public constructor(options: QuickPanelStateOptions = {}) {
        let isInitialSettingsSync = true;
        this.unlistenSettings = effect(() => {
            // 读取响应式设置信号建立依赖追踪；首次建立订阅时不触发变更通知
            void settingsStore.signals.settings.value;
            if (isInitialSettingsSync) {
                isInitialSettingsSync = false;
                return;
            }
            this.settingsSignal.value = settingsStore.getSettings();
            options.onSettingsUpdated?.();
        });
        this.unlistenSessionMaterials = eventBus.on('session-materials:updated', () => {
            this.sessionMaterialSignal.value = sessionMaterialStore.getState();
            this.hasActiveChatSignal.value = sessionMaterialStore.hasHostMetadataBacking();
            options.onSettingsUpdated?.();
        });
    }

    public syncFromStore(): void {
        this.settingsSignal.value = settingsStore.getSettings();
        this.sessionMaterialSignal.value = sessionMaterialStore.getState();
        this.hasActiveChatSignal.value = sessionMaterialStore.hasHostMetadataBacking();
    }

    public setActiveTab(tab: QuickPanelTabId): void {
        this.activeTab.value = tab;
    }

    public togglePromptChannelExpanded(channelId: PromptChannelId): void {
        const current = this.expandedPromptChannels.value;
        this.expandedPromptChannels.value = {
            ...current,
            [channelId]: !current[channelId],
        };
    }

    public applyGeneralFieldChange<K extends keyof GeneralFormModel>(
        key: K,
        value: GeneralFormModel[K]
    ): void {
        GeneralSettingsActions.applyFieldChange(key, value);
    }

    public setProviderConfig(
        provider: ProviderType,
        patch: Partial<ProviderStoredConfig>
    ): void {
        settingsStore.setProviderConfig(provider, patch);
    }

    /** 中止快捷面板发起的在途服务商资产同步请求 */
    private cancelInFlightServiceAssetSync(): void {
        if (this.activeServiceSyncAbort) {
            this.activeServiceSyncAbort.abort();
            this.activeServiceSyncAbort = null;
        }
    }

    /**
     * 切换服务商档位，与主设置面板共享 `serviceProfiles` 存档切换并在无缓存模型时触发静默资产同步。
     */
    public switchProviderService(provider: ProviderType, nextServiceId: string): void {
        this.cancelInFlightServiceAssetSync();
        const res = settingsStore.switchProviderService(provider, nextServiceId);
        if (!res.switched) {
            return;
        }
        if (provider === 'openai') {
            const pCfg = settingsStore.getProviderConfig<ProviderStoredConfig>('openai');
            const activeId = pCfg?.activeDrawingPresetId;
            if (activeId) {
                const preset = settingsStore.getPreset<DrawingPresetData>('drawing', activeId, 'openai');
                if (preset?.data) {
                    const patch = reconcileOpenAIDimensionsForModel({
                        baseModel: preset.data.baseModel,
                        customModel: preset.data.customModel,
                        serviceId: nextServiceId,
                        serverUrl: pCfg?.serverUrl,
                        aspectRatio: preset.data.aspectRatio,
                        width: preset.data.width,
                        height: preset.data.height,
                        quality: preset.data.quality,
                    });
                    if (Object.keys(patch).length > 0) {
                        this.updateActiveDrawingPresetData('openai', activeId, patch);
                    }
                }
            }
        }
        const cache = res.nextAssetCache;
        const hasModels =
            Boolean(cache?.checkpoints?.length) || Boolean(cache?.unets?.length);
        if (!hasModels) {
            const controller = new AbortController();
            this.activeServiceSyncAbort = controller;
            void AssetSyncCoordinator.syncProviderAssets(provider, {
                isManual: false,
                silentIfNoChange: true,
                signal: controller.signal,
            }).finally(() => {
                if (this.activeServiceSyncAbort === controller) {
                    this.activeServiceSyncAbort = null;
                }
            });
        }
    }

    public updateActiveDrawingPresetData(
        provider: ProviderType,
        activePresetId: string,
        patch: Partial<DrawingPresetData>
    ): void {
        const preset = settingsStore.getPreset<DrawingPresetData>(
            'drawing',
            activePresetId,
            provider
        );
        if (!preset) return;
        settingsStore.savePreset<DrawingPresetData>(
            'drawing',
            {
                ...preset,
                data: {
                    ...preset.data,
                    ...patch,
                },
                updatedAt: Date.now(),
            },
            provider
        );
    }

    public updatePromptChannel(
        channelId: PromptChannelId,
        patch: Partial<{ enabled: boolean; activePresetId: string; hideWhenEmpty: boolean }>
    ): void {
        const cur = settingsStore.get('promptInjection');
        const next: PromptInjectionConfig = {
            ...cur,
            [channelId]: {
                ...(cur?.[channelId] || { enabled: false, activePresetId: '' }),
                ...patch,
            },
        };
        settingsStore.set('promptInjection', next);
    }

    public updatePromptChannelEntry(
        category: 'prompt_story' | 'prompt_vocab' | 'prompt_character' | 'prompt_material',
        presetId: string,
        entryId: string,
        patch: Partial<{ enabled: boolean; triggerMode: ActivationTriggerMode }>
    ): void {
        const preset = settingsStore.getPreset<PromptChannelPresetData>(category, presetId);
        if (!preset || !Array.isArray(preset.data?.entries)) return;
        const nextEntries = preset.data.entries.map((entry) =>
            entry.id === entryId ? { ...entry, ...patch } : entry
        );
        settingsStore.savePreset<PromptChannelPresetData>(category, {
            ...preset,
            data: {
                ...preset.data,
                entries: nextEntries,
            },
            updatedAt: Date.now(),
        });
    }

    public updateMaterialConfig(patch: Partial<MaterialLibraryConfig>): void {
        const cur = settingsStore.get('materialConfig');
        settingsStore.set('materialConfig', {
            ...cur,
            ...patch,
        });
    }

    public updateSessionMaterialConfig(patch: { scanDepth?: number }): void {
        sessionMaterialStore.updateConfig(patch);
    }

    public updateSessionMaterialRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ): void {
        sessionMaterialStore.setRule(kind, materialId, patch);
    }

    public async importGlobalPresetToSession(
        kind: 'character' | 'outfit',
        globalId: string
    ): Promise<void> {
        await importGlobalPresetToSessionWithPrompt(kind, globalId);
    }

    public updateActiveExtractionData(
        activeExtPreset: { id: string; name: string; data: MaterialExtractionPresetData },
        patch: Partial<MaterialExtractionPresetData>
    ): void {
        settingsStore.savePreset<MaterialExtractionPresetData>('material_extractions', {
            ...activeExtPreset,
            data: {
                ...activeExtPreset.data,
                ...patch,
            },
            updatedAt: Date.now(),
        });
        hostRegexService.syncToHost();
    }

    public dispose(): void {
        this.cancelInFlightServiceAssetSync();
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.unlistenSessionMaterials) {
            this.unlistenSessionMaterials();
            this.unlistenSessionMaterials = null;
        }
    }
}
