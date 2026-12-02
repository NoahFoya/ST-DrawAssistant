/**
 * 悬浮球快捷设置面板无 DOM 状态模型 (QuickPanelState)。
 *
 * @remarks
 * 管理当前激活分页、配置信号订阅、各设置分组的状态更新与宿主同步调度；
 * 不持有任何 DOM 节点或浮层坐标计算逻辑，所有视图通过 signals 响应式读取。
 */

import { signal } from '@preact/signals';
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
    ThinkingDisplayMode,
} from '@types';
import type { Disposable } from '../types';
import { reconcileOpenAIDimensionsForModel } from '../../domain';
import {
    sessionMaterialStore,
    settingsStore,
    type DrawAssistantSettings,
} from '../../store/settings-store';
import { AssetSyncCoordinator } from '../../pipeline/asset-sync-coordinator';
import { promptInjector } from '../../pipeline/prompt-injector';
import { hostRegexService } from '../../pipeline/host-regex-service';
import { eventBus } from '../../util/event-bus';
import { importGlobalPresetToSessionWithPrompt } from './materials-state';

export type QuickPanelTabId = 'general' | 'provider' | 'prompts' | 'materials';

export interface QuickSelectOption {
    label: string;
    value: string;
}

export interface QuickPanelStateOptions {
    readonly onSettingsUpdated?: () => void;
}

/** 构建确保包含当前已选值的下拉选项列表 */
export function buildSelectOptionsWithCurrent(
    baseOptions: ReadonlyArray<QuickSelectOption>,
    currentVal: string | undefined,
    emptyPlaceholder?: string
): QuickSelectOption[] {
    const list: QuickSelectOption[] = [];
    if (emptyPlaceholder !== undefined) {
        list.push({ label: emptyPlaceholder, value: '' });
    }
    const seen = new Set<string>(list.map((o) => o.value));
    for (const opt of baseOptions) {
        if (!seen.has(opt.value)) {
            seen.add(opt.value);
            list.push({ label: opt.label, value: opt.value });
        }
    }
    const trimmed = (currentVal || '').trim();
    if (trimmed && !seen.has(trimmed)) {
        list.unshift({ label: trimmed, value: trimmed });
    }
    return list;
}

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
        this.unlistenSettings = eventBus.on('settings:updated', () => {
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

    public setEnabled(enabled: boolean): void {
        settingsStore.set('enabled', enabled);
        void promptInjector.scheduleSyncToHost();
    }

    public setSetting<K extends keyof DrawAssistantSettings>(
        key: K,
        value: DrawAssistantSettings[K]
    ): void {
        settingsStore.set(key, value);
    }

    public setThinkingDisplayMode(mode: ThinkingDisplayMode): void {
        settingsStore.set('thinkingDisplayMode', mode);
        hostRegexService.syncToHost({ reloadChatOnDisplayChange: true });
    }

    private setHistoryCleanSetting(
        key: 'cleanHistoryThinking' | 'cleanHistoryMarkup' | 'cleanHistoryArchive',
        val: boolean
    ): void {
        settingsStore.set(key, val);
        hostRegexService.syncToHost();
    }

    public setCleanHistoryThinking(val: boolean): void {
        this.setHistoryCleanSetting('cleanHistoryThinking', val);
    }

    public setCleanHistoryMarkup(val: boolean): void {
        this.setHistoryCleanSetting('cleanHistoryMarkup', val);
    }

    public setCleanHistoryArchive(val: boolean): void {
        this.setHistoryCleanSetting('cleanHistoryArchive', val);
    }

    public updateUiImageDisplay(
        patch: Partial<DrawAssistantSettings['ui']['imageDisplay']>
    ): void {
        const curUi = settingsStore.get('ui');
        settingsStore.set('ui', {
            ...curUi,
            imageDisplay: {
                ...curUi.imageDisplay,
                ...patch,
            },
        });
    }

    public updateUiFloorHideOnDone(val: boolean): void {
        const curUi = settingsStore.get('ui');
        settingsStore.set('ui', {
            ...curUi,
            floorButton: { ...curUi.floorButton, hideOnDone: val },
        });
    }

    public updateUiImageActionPanelEnabled(val: boolean): void {
        const curUi = settingsStore.get('ui');
        settingsStore.set('ui', {
            ...curUi,
            imageActionPanel: { ...curUi.imageActionPanel, enabled: val },
        });
    }

    public updateUiLightboxEnabled(val: boolean): void {
        const curUi = settingsStore.get('ui');
        settingsStore.set('ui', {
            ...curUi,
            lightbox: { ...curUi.lightbox, enabled: val },
        });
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
        void promptInjector.scheduleSyncToHost();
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
        void promptInjector.scheduleSyncToHost();
    }

    public updateMaterialConfig(patch: Partial<MaterialLibraryConfig>): void {
        const cur = settingsStore.get('materialConfig');
        settingsStore.set('materialConfig', {
            ...cur,
            ...patch,
        });
        void promptInjector.scheduleSyncToHost();
    }

    public updateSessionMaterialConfig(patch: { scanDepth?: number }): void {
        sessionMaterialStore.updateConfig(patch);
        void promptInjector.scheduleSyncToHost();
    }

    public updateSessionMaterialRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ): void {
        sessionMaterialStore.setRule(kind, materialId, patch);
        void promptInjector.scheduleSyncToHost();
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
