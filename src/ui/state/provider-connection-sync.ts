/**
 * 生图服务选项卡连接配置、服务商档案切换与后端资产同步控制模块 (`ProviderConnectionSync`)。
 *
 * @remarks
 * 从 `ProviderTabState` 拆分出服务端通信配置、健康检测、订阅额度查询与模型/VAE/CLIP/采样器异步同步状态管理，
 * 保持 `ProviderTabState` 聚焦跨控制器装配与公共门面导出。
 */

import { signal, type Signal } from '@preact/signals';
import type {
    ProviderAssetCache,
    ProviderHealthResult,
    ProviderStoredConfig,
    ProviderType,
} from '@types';
import {
    EMPTY_PROVIDER_ASSET_CACHE,
    completeProviderAssetCache,
} from '../../domain';
import { AssetSyncCoordinator } from '../../pipeline/asset-sync-coordinator';
import { hasProviderAssetSync } from '../../provider/base-provider';
import { providerRegistry } from '../../provider/registry';
import { settingsStore } from '../../store/settings-store';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import type { AssetFetchResult, ConnectionCardData } from '../composite/connection-card';
import type { SelectOption } from '../types';

export interface ProviderConnectionSyncOptions {
    readonly provider: ProviderType;
    readonly defaultServerUrl: string;
    readonly defaultServiceId?: string;
    readonly serviceProfiles?: {
        fixedUrls?: Record<string, string>;
        defaultUrls?: Record<string, string>;
    };
    readonly defaultSamplers?: SelectOption[];
    readonly defaultSchedulers?: SelectOption[];
}

export class ProviderConnectionSync {
    private readonly options: ProviderConnectionSyncOptions;

    public readonly connectionData: Signal<ConnectionCardData>;
    public readonly categorizedModels: Signal<{ checkpoints: string[]; unets: string[] } | null>;
    public readonly serverModels: Signal<string[]>;
    public readonly hasFetchedModels: Signal<boolean>;
    public readonly serverVaes: Signal<string[]>;
    public readonly hasFetchedVaes: Signal<boolean>;
    public readonly serverClips: Signal<string[]>;
    public readonly hasFetchedClips: Signal<boolean>;
    public readonly serverLoras: Signal<string[]>;
    public readonly hasFetchedLoras: Signal<boolean>;
    public readonly samplerOptions: Signal<SelectOption[]>;
    public readonly schedulerOptions: Signal<SelectOption[]>;

    private urlSyncTimer: ReturnType<typeof setTimeout> | null = null;
    private assetSyncGen = 0;
    private healthCheckAbort: AbortController | null = null;
    private activeAssetSyncAbort: AbortController | null = null;
    private isSyncingAssets = false;
    private isDisposed = false;

    public constructor(options: ProviderConnectionSyncOptions) {
        this.options = options;

        const providerCfg = this.readProviderStoreConfig();
        this.connectionData = signal<ConnectionCardData>(this.buildConnectionData(providerCfg));

        const cache = providerCfg.assetCache;
        const cachedCheckpoints = !this.supportsAssetSync ? [] : cache?.checkpoints || [];
        const cachedUnets = !this.supportsAssetSync ? [] : cache?.unets || [];
        if (cachedCheckpoints.length > 0 || cachedUnets.length > 0) {
            this.categorizedModels = signal<{ checkpoints: string[]; unets: string[] } | null>({
                checkpoints: cachedCheckpoints,
                unets: cachedUnets,
            });
            this.serverModels = signal<string[]>([...cachedCheckpoints, ...cachedUnets]);
            this.hasFetchedModels = signal<boolean>(true);
        } else {
            this.categorizedModels = signal<{ checkpoints: string[]; unets: string[] } | null>(
                null
            );
            this.serverModels = signal<string[]>([]);
            this.hasFetchedModels = signal<boolean>(false);
        }

        const cachedVaes = cache?.vaes || [];
        this.serverVaes = signal<string[]>(cachedVaes);
        this.hasFetchedVaes = signal<boolean>(cachedVaes.length > 0);

        const cachedClips = cache?.clips || [];
        this.serverClips = signal<string[]>(cachedClips);
        this.hasFetchedClips = signal<boolean>(cachedClips.length > 0);

        const cachedLoras = cache?.loras || [];
        this.serverLoras = signal<string[]>(cachedLoras);
        this.hasFetchedLoras = signal<boolean>(cachedLoras.length > 0);

        const cachedSamplers = cache?.samplers;
        this.samplerOptions = signal<SelectOption[]>(
            cachedSamplers?.length
                ? cachedSamplers.map((s) => ({ label: s, value: s }))
                : options.defaultSamplers ?? []
        );

        const cachedSchedulers = cache?.schedulers;
        this.schedulerOptions = signal<SelectOption[]>(
            cachedSchedulers?.length
                ? cachedSchedulers.map((s) => ({ label: s, value: s }))
                : options.defaultSchedulers ?? []
        );
    }

    public get hasServiceProfiles(): boolean {
        return Boolean(this.options.serviceProfiles);
    }

    public get supportsAssetSync(): boolean {
        return hasProviderAssetSync(providerRegistry.getProvider(this.options.provider));
    }

    public readProviderStoreConfig(): ProviderStoredConfig {
        return (
            settingsStore.getProviderConfig<ProviderStoredConfig>(this.options.provider) || {}
        );
    }

    public buildConnectionData(cfg: ProviderStoredConfig): ConnectionCardData {
        return {
            serverUrl: cfg.serverUrl !== undefined ? cfg.serverUrl : this.options.defaultServerUrl,
            apiKey: cfg.apiKey || '',
            activePresetId: cfg.serviceId || this.options.defaultServiceId,
        };
    }

    public updateConnection(data: ConnectionCardData): void {
        const prevUrl = this.connectionData.value.serverUrl;
        const prevApiKey = this.connectionData.value.apiKey;
        this.connectionData.value = { ...data };
        const patch: Record<string, unknown> = {
            serverUrl: data.serverUrl,
        };
        if (data.apiKey !== undefined) {
            patch.apiKey = data.apiKey;
        }
        if (data.activePresetId !== undefined) {
            patch.serviceId = data.activePresetId;
        }

        const urlChanged = data.serverUrl !== prevUrl;
        const apiKeyChanged =
            data.apiKey !== undefined &&
            data.apiKey !== (prevApiKey ?? '');
        const endpointChanged = urlChanged || apiKeyChanged;
        if (endpointChanged) {
            AssetSyncCoordinator.invalidateSyncFingerprint(this.options.provider);
            providerRegistry.getProvider(this.options.provider)?.clearAssetCache?.();
            if (this.supportsAssetSync) {
                this.cancelInFlightAssetSync();
                patch.assetCache = EMPTY_PROVIDER_ASSET_CACHE;
            }
        }
        settingsStore.setProviderConfig(this.options.provider, patch);

        if (endpointChanged && this.supportsAssetSync) {
            this.loadAssetSignals(undefined);
            this.scheduleAssetSync();
        }
    }

    public switchService(nextId: string): void {
        const prevId = this.connectionData.value.activePresetId || this.options.defaultServiceId;
        if (!this.hasServiceProfiles || !prevId || nextId === prevId) {
            return;
        }
        this.cancelInFlightAssetSync();

        const res = settingsStore.switchProviderService(this.options.provider, nextId, {
            defaultServiceId: prevId,
            fixedUrls: this.options.serviceProfiles?.fixedUrls,
            defaultUrls: this.options.serviceProfiles?.defaultUrls,
        });
        if (!res.switched) {
            return;
        }

        const nextCache = completeProviderAssetCache(
            this.readProviderStoreConfig().serviceProfiles?.[nextId]?.assetCache ??
                res.nextAssetCache
        );
        this.connectionData.value = {
            serverUrl: res.nextUrl,
            apiKey: res.nextApiKey,
            activePresetId: nextId,
        };
        if (this.supportsAssetSync) {
            this.loadAssetSignals(nextCache);
            const hasModels =
                Boolean(nextCache.checkpoints?.length) || Boolean(nextCache.unets?.length);
            if (!hasModels) {
                this.scheduleAssetSync(0);
            }
        }
    }

    private scheduleAssetSync(delayMs = 800): void {
        if (this.urlSyncTimer) {
            clearTimeout(this.urlSyncTimer);
        }
        this.urlSyncTimer = setTimeout(() => {
            this.urlSyncTimer = null;
            void this.runBackgroundAssetSync();
        }, delayMs);
    }

    public loadAssetSignals(cache: ProviderAssetCache | undefined): void {
        const checkpoints = !this.supportsAssetSync ? [] : cache?.checkpoints ?? [];
        const unets = !this.supportsAssetSync ? [] : cache?.unets ?? [];
        const hasModels = checkpoints.length > 0 || unets.length > 0;
        this.categorizedModels.value = hasModels ? { checkpoints, unets } : null;
        this.serverModels.value = [...checkpoints, ...unets];
        this.hasFetchedModels.value = hasModels;

        this.serverVaes.value = cache?.vaes ?? [];
        this.hasFetchedVaes.value = this.serverVaes.value.length > 0;
        this.serverClips.value = cache?.clips ?? [];
        this.hasFetchedClips.value = this.serverClips.value.length > 0;
        this.serverLoras.value = cache?.loras ?? [];
        this.hasFetchedLoras.value = this.serverLoras.value.length > 0;

        this.samplerOptions.value = cache?.samplers?.length
            ? cache.samplers.map((s) => ({ label: s, value: s }))
            : this.options.defaultSamplers ?? [];

        this.schedulerOptions.value = cache?.schedulers?.length
            ? cache.schedulers.map((s) => ({ label: s, value: s }))
            : this.options.defaultSchedulers ?? [];
    }

    public async testPing(signal?: AbortSignal): Promise<ProviderHealthResult> {
        if (this.urlSyncTimer) {
            clearTimeout(this.urlSyncTimer);
            this.urlSyncTimer = null;
        }
        if (this.healthCheckAbort) {
            this.healthCheckAbort.abort();
            this.healthCheckAbort = null;
        }
        const provider = providerRegistry.getProvider(this.options.provider);
        if (!provider?.checkHealth) {
            throw new Error(`未注册 ${this.options.provider} 服务提供方`);
        }
        return await provider.checkHealth(signal);
    }

    public async querySubscription(signal?: AbortSignal): Promise<{
        readonly supported: boolean;
        readonly ok: boolean;
        readonly isAuthError?: boolean;
        readonly corsBlocked?: boolean;
        readonly unavailable?: boolean;
        readonly summary: string;
    }> {
        const provider = providerRegistry.getProvider(this.options.provider) as
            | {
                  fetchSubscriptionInfo?: (abortSignal?: AbortSignal) => Promise<{
                      readonly supported: boolean;
                      readonly ok: boolean;
                      readonly isAuthError?: boolean;
                      readonly corsBlocked?: boolean;
                      readonly unavailable?: boolean;
                      readonly summary: string;
                  }>;
              }
            | undefined;
        if (!provider || typeof provider.fetchSubscriptionInfo !== 'function') {
            return {
                supported: false,
                ok: false,
                unavailable: true,
                summary: `当前 ${this.options.provider} 服务暂不支持订阅额度查询`,
            };
        }
        return await provider.fetchSubscriptionInfo(signal);
    }

    public async refreshServerAssets(
        silent = false,
        options?: { skipHealthCheck?: boolean; signal?: AbortSignal }
    ): Promise<AssetFetchResult> {
        const provider = providerRegistry.getProvider(this.options.provider);

        if (!provider) {
            throw new Error(`未注册 ${this.options.provider} 服务提供方`);
        }

        if (!hasProviderAssetSync(provider)) {
            return {
                count: 0,
                message: '当前服务不支持模型列表拉取',
            };
        }

        const externalSignal = options?.signal;
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        this.cancelInFlightAssetSync();
        const reqGen = this.assetSyncGen;
        const localAbort = new AbortController();
        this.activeAssetSyncAbort = localAbort;
        const onExternalAbort = () => localAbort.abort();
        externalSignal?.addEventListener('abort', onExternalAbort, { once: true });

        try {
            const syncRes = await AssetSyncCoordinator.syncProviderAssets(this.options.provider, {
                isManual: !silent,
                silentIfNoChange: silent,
                skipHealthCheck: options?.skipHealthCheck,
                signal: localAbort.signal,
                throwOnError: true,
            });

            if (!syncRes || this.isDisposed || reqGen !== this.assetSyncGen) {
                return { count: 0, message: '请求已过期' };
            }

            const updatedCache = this.readProviderStoreConfig().assetCache;
            this.loadAssetSignals(updatedCache);

            if (
                typeof provider.fetchCategorizedModels === 'function' ||
                typeof provider.fetchModels === 'function'
            ) {
                this.hasFetchedModels.value = true;
            }
            if (typeof provider.fetchVaes === 'function') {
                this.hasFetchedVaes.value = true;
            }
            if (typeof provider.fetchClips === 'function') {
                this.hasFetchedClips.value = true;
            }
            if (typeof provider.fetchLoras === 'function') {
                this.hasFetchedLoras.value = true;
            }
            if (typeof provider.fetchSamplers === 'function') {
                this.samplerOptions.value = updatedCache?.samplers?.length
                    ? updatedCache.samplers.map((s) => ({ label: s, value: s }))
                    : this.options.defaultSamplers ?? [];
            }
            const schedProvider = provider as {
                fetchSchedulers?: (sig?: AbortSignal) => Promise<string[]>;
            };
            if (typeof schedProvider.fetchSchedulers === 'function') {
                this.schedulerOptions.value = updatedCache?.schedulers?.length
                    ? updatedCache.schedulers.map((s) => ({ label: s, value: s }))
                    : this.options.defaultSchedulers ?? [];
            }

            return {
                count: syncRes.totalCount,
                message: syncRes.message,
            };
        } catch (err: unknown) {
            if (externalSignal?.aborted) {
                throw err instanceof DOMException && err.name === 'AbortError'
                    ? err
                    : new DOMException('Aborted', 'AbortError');
            }
            if (this.isDisposed || reqGen !== this.assetSyncGen) {
                return { count: 0, message: '请求已过期' };
            }
            throw err;
        } finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
            if (this.activeAssetSyncAbort === localAbort) {
                this.activeAssetSyncAbort = null;
            }
        }
    }

    public async runBackgroundAssetSync(): Promise<void> {
        if (this.isSyncingAssets || this.isDisposed) return;

        const provider = providerRegistry.getProvider(this.options.provider);
        if (
            !provider ||
            typeof provider.checkHealth !== 'function' ||
            !hasProviderAssetSync(provider)
        ) {
            return;
        }

        const syncGen = this.assetSyncGen;
        const healthAbort = new AbortController();
        this.healthCheckAbort = healthAbort;
        try {
            this.isSyncingAssets = true;
            const health = await provider.checkHealth(healthAbort.signal);
            if (this.healthCheckAbort === healthAbort) {
                this.healthCheckAbort = null;
            }
            if (
                this.isDisposed ||
                healthAbort.signal.aborted ||
                syncGen !== this.assetSyncGen
            ) {
                return;
            }

            eventBus.emit('provider:health-updated', {
                providerType: this.options.provider,
                result: health,
            });
            if (health.status !== 'ok') {
                logger.warn(
                    `[${this.options.provider}] 后台连通检测未就绪: ${health.message || '连接失败'}`
                );
                return;
            }

            const cfg = this.readProviderStoreConfig();
            const cache = cfg.assetCache;
            const hasModels =
                Boolean(cache?.checkpoints?.length) || Boolean(cache?.unets?.length);
            const needsInitialFetch = !cache || !cache.updatedAt || !hasModels;

            if (needsInitialFetch && !this.isDisposed && syncGen === this.assetSyncGen) {
                await this.refreshServerAssets(true, { skipHealthCheck: true });
            }
        } catch (err: unknown) {
            const isAbort =
                healthAbort.signal.aborted ||
                (err instanceof DOMException && err.name === 'AbortError');
            if (!isAbort && !this.isDisposed && syncGen === this.assetSyncGen) {
                const msg = err instanceof Error ? err.message : String(err || '网络异常');
                eventBus.emit('provider:health-updated', {
                    providerType: this.options.provider,
                    result: { status: 'error', message: msg },
                });
                logger.debug(`[${this.options.provider}] 后台资产同步捕获异常 (已忽略):`, err);
            }
        } finally {
            if (this.healthCheckAbort === healthAbort) {
                this.healthCheckAbort = null;
            }
            this.isSyncingAssets = false;
        }
    }

    public syncOnActivate(): ProviderStoredConfig {
        const cfg = this.readProviderStoreConfig();
        this.connectionData.value = this.buildConnectionData(cfg);
        return cfg;
    }

    public syncOnSettingsUpdated(payloadKey?: string): ProviderStoredConfig {
        const freshCfg = this.readProviderStoreConfig();
        this.connectionData.value = this.buildConnectionData(freshCfg);
        if (
            !this.activeAssetSyncAbort &&
            this.supportsAssetSync &&
            payloadKey === `providers.${this.options.provider}`
        ) {
            this.loadAssetSignals(freshCfg.assetCache);
        }
        return freshCfg;
    }

    private cancelInFlightAssetSync(): void {
        if (this.urlSyncTimer) {
            clearTimeout(this.urlSyncTimer);
            this.urlSyncTimer = null;
        }
        this.assetSyncGen += 1;
        if (this.healthCheckAbort) {
            this.healthCheckAbort.abort();
            this.healthCheckAbort = null;
        }
        if (this.activeAssetSyncAbort) {
            this.activeAssetSyncAbort.abort();
            this.activeAssetSyncAbort = null;
        }
    }

    public deactivate(): void {
        this.cancelInFlightAssetSync();
        if (this.urlSyncTimer) {
            clearTimeout(this.urlSyncTimer);
            this.urlSyncTimer = null;
        }
    }

    public dispose(): void {
        this.isDisposed = true;
        this.deactivate();
    }
}
