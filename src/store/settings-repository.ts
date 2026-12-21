/**
 * 核心配置状态仓库 (SettingsRepository) 与细粒度只读响应式 Signal Slice。
 *
 * @remarks
 * 负责扩展核心运行配置的读取、合并更新、细粒度 Preact Signal 分发、
 * 宿主持久化同步以及敏感凭据隔离脱敏。
 */

import { batch, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type {
    MaterialLibraryConfig,
    PresetSettings,
    PromptInjectionConfig,
    ProviderStoredConfig,
    ProviderType,
    TransportMode,
} from '@types';
import defaultSettingsData from '../../config/default-settings.json';
import {
    normalizeAiAssistantSettings,
    resolveProviderServiceSwitchPatch,
    type AiAssistantSettings,
    type ProviderServiceSwitchOverrides,
    type ProviderServiceSwitchResult,
} from '../domain';
import { getHostContext, saveHostSettingsDebounced } from '../host';
import { EXTENSION_NAME } from '../config/constants';
import { eventBus } from '../util/event-bus';
import { createEmptyPresetSettings } from './static-preset-loader';
import {
    LOCAL_AI_SECRETS_KEY,
    LOCAL_SECRETS_KEY,
    persistAiAssistantSecretsToStorage,
    persistProviderSecretsToStorage,
    restoreAiAssistantSecretsFromStorage,
    restoreProviderSecretsFromStorage,
    SECRET_FIELD_PATTERN,
    stripAiAssistantSecrets,
    stripSecretsDeep,
} from './secret-vault';
import { FORBIDDEN_MERGE_KEYS, isPlainObject } from '../util/object-safety';
import type { DrawAssistantSettings } from './settings-store';

/** 递归深度合并两个纯对象，跳过危险原型属性并隔离外部对象引用 */
export function deepMerge<T extends object>(target: T, source?: unknown): T {
    if (!isPlainObject(source)) {
        return target;
    }

    const result = { ...target } as Record<string, unknown>;

    for (const key of Object.keys(source)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) {
            continue;
        }
        const sourceVal = source[key];
        const targetVal = result[key];

        if (isPlainObject(sourceVal) && isPlainObject(targetVal)) {
            result[key] = deepMerge(targetVal, sourceVal);
        } else if (sourceVal !== undefined) {
            result[key] =
                isPlainObject(sourceVal) || Array.isArray(sourceVal)
                    ? structuredClone(sourceVal)
                    : sourceVal;
        }
    }

    return result as T;
}

/** 构建轻量初始配置骨架（不含任何内嵌预设数据） */
export function buildDefaultSettings(): DrawAssistantSettings {
    const base = structuredClone(defaultSettingsData) as unknown as DrawAssistantSettings;
    return {
        ...base,
        isInitialized: false,
        presets: createEmptyPresetSettings(),
    };
}

/** 提取当前配置 Schema 允许的顶层键，忽略原型风险键与未声明的外部顶层属性 */
export function pickKnownSettingsKeys(
    source: Readonly<Record<string, unknown>>,
    baseDefaults: DrawAssistantSettings = buildDefaultSettings()
): Partial<DrawAssistantSettings> {
    const allowedTopKeys = new Set(Object.keys(baseDefaults));
    const filtered: Record<string, unknown> = {};
    for (const key of Object.keys(source)) {
        if (!FORBIDDEN_MERGE_KEYS.has(key) && allowedTopKeys.has(key)) {
            filtered[key] = source[key];
        }
    }
    return filtered as Partial<DrawAssistantSettings>;
}

/**
 * 细粒度只读配置信号切片集合。
 * UI 层直接订阅对应切片，避免整体快照 `structuredClone` 与无关组件重渲染。
 */
export interface SettingsSignals {
    readonly settings: ReadonlySignal<DrawAssistantSettings>;
    readonly enabled: ReadonlySignal<boolean>;
    readonly activeProvider: ReadonlySignal<ProviderType>;
    readonly transport: ReadonlySignal<TransportMode>;
    readonly taskTimeoutMs: ReadonlySignal<number>;
    readonly activeThemePresetId: ReadonlySignal<string>;
    readonly ui: ReadonlySignal<DrawAssistantSettings['ui']>;
    readonly providers: ReadonlySignal<DrawAssistantSettings['providers']>;
    readonly presets: ReadonlySignal<PresetSettings>;
    readonly promptInjection: ReadonlySignal<PromptInjectionConfig>;
    readonly materialConfig: ReadonlySignal<MaterialLibraryConfig>;
    readonly aiAssistant: ReadonlySignal<AiAssistantSettings>;
}

/** 控制同步写回本地 SecretVault 的作用域（`false` 不同步、`true` 全量同步，或按提供方/通道细粒度同步） */
export type SecretSyncScope =
    | boolean
    | {
          readonly providers?: boolean | readonly ProviderType[];
          readonly aiAssistant?: boolean | readonly ('text' | 'vision')[];
      };

function hasSecretSyncTarget(scope: SecretSyncScope): boolean {
    if (typeof scope === 'boolean') {
        return scope;
    }
    const hasProviderTarget =
        scope.providers === true || (Array.isArray(scope.providers) && scope.providers.length > 0);
    const hasAiTarget =
        scope.aiAssistant === true ||
        (Array.isArray(scope.aiAssistant) && scope.aiAssistant.length > 0);
    return hasProviderTarget || hasAiTarget;
}

export interface SettingsRepositoryOptions {
    readonly initialData?: Partial<DrawAssistantSettings>;
    readonly onSaveToHost?: (syncSecrets: SecretSyncScope) => void;
}

export class SettingsRepository {
    public static readonly EXTENSION_NAME = EXTENSION_NAME;

    private _settings: DrawAssistantSettings;
    private readonly onSaveToHost?: (syncSecrets: SecretSyncScope) => void;

    private readonly _settingsSig: Signal<DrawAssistantSettings>;
    private readonly _enabledSig: Signal<boolean>;
    private readonly _activeProviderSig: Signal<ProviderType>;
    private readonly _transportSig: Signal<TransportMode>;
    private readonly _taskTimeoutMsSig: Signal<number>;
    private readonly _activeThemePresetIdSig: Signal<string>;
    private readonly _uiSig: Signal<DrawAssistantSettings['ui']>;
    private readonly _providersSig: Signal<DrawAssistantSettings['providers']>;
    private readonly _presetsSig: Signal<PresetSettings>;
    private readonly _promptInjectionSig: Signal<PromptInjectionConfig>;
    private readonly _materialConfigSig: Signal<MaterialLibraryConfig>;
    private readonly _aiAssistantSig: Signal<AiAssistantSettings>;

    public readonly signals: SettingsSignals;

    public constructor(options: SettingsRepositoryOptions = {}) {
        const initialData = options.initialData;
        this.onSaveToHost = options.onSaveToHost;
        const baseDefaults = buildDefaultSettings();
        const normalizedInitial = isPlainObject(initialData)
            ? pickKnownSettingsKeys(initialData, baseDefaults)
            : undefined;
        const mergedInitial = deepMerge(baseDefaults, normalizedInitial);
        this._settings = {
            ...mergedInitial,
            aiAssistant: normalizeAiAssistantSettings(
                mergedInitial.aiAssistant,
                baseDefaults.aiAssistant
            ),
        };

        this._settingsSig = signal(this._settings);
        this._enabledSig = signal(this._settings.enabled);
        this._activeProviderSig = signal(this._settings.activeProvider);
        this._transportSig = signal(this._settings.transport);
        this._taskTimeoutMsSig = signal(this._settings.taskTimeoutMs);
        this._activeThemePresetIdSig = signal(this._settings.activeThemePresetId);
        this._uiSig = signal(this._settings.ui);
        this._providersSig = signal(this._settings.providers);
        this._presetsSig = signal(this._settings.presets);
        this._promptInjectionSig = signal(this._settings.promptInjection);
        this._materialConfigSig = signal(this._settings.materialConfig);
        this._aiAssistantSig = signal(this._settings.aiAssistant);

        this.signals = {
            settings: this._settingsSig,
            enabled: this._enabledSig,
            activeProvider: this._activeProviderSig,
            transport: this._transportSig,
            taskTimeoutMs: this._taskTimeoutMsSig,
            activeThemePresetId: this._activeThemePresetIdSig,
            ui: this._uiSig,
            providers: this._providersSig,
            presets: this._presetsSig,
            promptInjection: this._promptInjectionSig,
            materialConfig: this._materialConfigSig,
            aiAssistant: this._aiAssistantSig,
        };
    }

    /** 读取内部只读引用（仅供仓库家族协作，禁止外部直接修改） */
    public getRaw(): DrawAssistantSettings {
        return this._settings;
    }

    /** 替换内部状态对象并同步细粒度信号切片 */
    public replaceRaw(
        nextSettings: DrawAssistantSettings,
        options?: { readonly forceAllSlices?: boolean }
    ): void {
        const prev = this._settings;
        this._settings = nextSettings;
        this.syncSignals(prev, nextSettings, Boolean(options?.forceAllSlices));
    }

    private syncSignals(
        prev: DrawAssistantSettings,
        next: DrawAssistantSettings,
        forceAll: boolean
    ): void {
        batch(() => {
            if (forceAll || this._settingsSig.peek() !== next) {
                this._settingsSig.value = next;
            }
            if (forceAll || prev.enabled !== next.enabled) {
                this._enabledSig.value = next.enabled;
            }
            if (forceAll || prev.activeProvider !== next.activeProvider) {
                this._activeProviderSig.value = next.activeProvider;
            }
            if (forceAll || prev.transport !== next.transport) {
                this._transportSig.value = next.transport;
            }
            if (forceAll || prev.taskTimeoutMs !== next.taskTimeoutMs) {
                this._taskTimeoutMsSig.value = next.taskTimeoutMs;
            }
            if (forceAll || prev.activeThemePresetId !== next.activeThemePresetId) {
                this._activeThemePresetIdSig.value = next.activeThemePresetId;
            }
            if (forceAll || prev.ui !== next.ui) {
                this._uiSig.value = next.ui;
            }
            if (forceAll || prev.providers !== next.providers) {
                this._providersSig.value = next.providers;
            }
            if (forceAll || prev.presets !== next.presets) {
                this._presetsSig.value = next.presets;
            }
            if (forceAll || prev.promptInjection !== next.promptInjection) {
                this._promptInjectionSig.value = next.promptInjection;
            }
            if (forceAll || prev.materialConfig !== next.materialConfig) {
                this._materialConfigSig.value = next.materialConfig;
            }
            if (forceAll || prev.aiAssistant !== next.aiAssistant) {
                this._aiAssistantSig.value = next.aiAssistant;
            }
        });
    }

    /** 获取当前完整配置深拷贝快照 */
    public getSettings(): Readonly<DrawAssistantSettings> {
        return structuredClone(this._settings);
    }

    /** 读取指定根级配置项的值 */
    public get<K extends keyof DrawAssistantSettings>(key: K): DrawAssistantSettings[K] {
        return this._settings[key];
    }

    /** 更新单个根级配置项的值 */
    public set<K extends keyof DrawAssistantSettings>(
        key: K,
        value: DrawAssistantSettings[K]
    ): void {
        if (this._settings[key] === value) {
            return;
        }

        const next: DrawAssistantSettings = {
            ...this._settings,
            [key]: value,
        };
        this.replaceRaw(next);

        eventBus.emit('settings:updated', { key: String(key), value, keys: [String(key)] });
        const secretScope: SecretSyncScope =
            key === 'providers'
                ? { providers: true }
                : key === 'aiAssistant'
                  ? { aiAssistant: true }
                  : false;
        this.saveToHost(secretScope);
    }

    /** 批量合并更新配置 */
    public update(patch: Partial<DrawAssistantSettings>): void {
        const next = deepMerge(this._settings, patch);
        this.replaceRaw(next);
        const allKeys = Object.keys(patch);

        eventBus.emit('settings:updated', { keys: allKeys, patch });
        const touchedProviders = isPlainObject(patch.providers)
            ? (Object.keys(patch.providers).filter((k) => !FORBIDDEN_MERGE_KEYS.has(k)) as ProviderType[])
            : undefined;
        const secretScope: SecretSyncScope =
            patch.providers !== undefined || patch.aiAssistant !== undefined
                ? {
                      providers:
                          touchedProviders && touchedProviders.length > 0
                              ? touchedProviders
                              : patch.providers !== undefined,
                      aiAssistant: patch.aiAssistant !== undefined,
                  }
                : false;
        this.saveToHost(secretScope);
    }

    /** 深度合并更新 UI 交互子配置项 */
    public updateUi(patch: Partial<NonNullable<DrawAssistantSettings['ui']>>): void {
        const currentUi =
            this._settings.ui || ({} as NonNullable<DrawAssistantSettings['ui']>);
        this.update({
            ui: {
                ...currentUi,
                ...patch,
                fab: patch.fab
                    ? { ...(currentUi.fab || {}), ...patch.fab }
                    : currentUi.fab,
                floorButton: patch.floorButton
                    ? { ...(currentUi.floorButton || {}), ...patch.floorButton }
                    : currentUi.floorButton,
                imageActionPanel: patch.imageActionPanel
                    ? { ...(currentUi.imageActionPanel || {}), ...patch.imageActionPanel }
                    : currentUi.imageActionPanel,
                lightbox: patch.lightbox
                    ? { ...(currentUi.lightbox || {}), ...patch.lightbox }
                    : currentUi.lightbox,
                imageDisplay: patch.imageDisplay
                    ? { ...(currentUi.imageDisplay || {}), ...patch.imageDisplay }
                    : currentUi.imageDisplay,
            },
        });
    }

    /** 读取指定绘图服务提供方的私有配置对象快照 */
    public getProviderConfig<T = Record<string, unknown>>(type: ProviderType): T | undefined {
        const providers = this._settings.providers as Record<string, unknown> | undefined;
        const config = providers?.[type];
        if (!config || typeof config !== 'object') {
            return undefined;
        }
        return structuredClone(config as Record<string, unknown>) as T;
    }

    /** 更新指定绘图服务提供方的私有配置 */
    public setProviderConfig<T = Record<string, unknown>>(
        type: ProviderType,
        patch: Partial<T>
    ): void {
        const current = (this.getProviderConfig<T>(type) || {}) as T;
        const updated = deepMerge(
            current as Record<string, unknown>,
            patch as Record<string, unknown>
        ) as T;

        const next: DrawAssistantSettings = {
            ...this._settings,
            providers: {
                ...this._settings.providers,
                [type]: updated,
            },
        };
        this.replaceRaw(next);

        eventBus.emit('settings:updated', {
            key: `providers.${type}`,
            value: updated,
            keys: ['providers', `providers.${type}`],
        });
        this.saveToHost({ providers: [type] });
    }

    /**
     * 一次性切换提供方的当前服务商档位，自动归档切出档位并恢复目标档位的连接信息与资产缓存。
     */
    public switchProviderService(
        type: ProviderType,
        nextServiceId: string,
        overrides?: ProviderServiceSwitchOverrides
    ): ProviderServiceSwitchResult {
        const current = this.getProviderConfig<ProviderStoredConfig>(type);
        const resolved = resolveProviderServiceSwitchPatch(
            type,
            current,
            nextServiceId,
            overrides
        );
        if (resolved.switched) {
            this.setProviderConfig<ProviderStoredConfig>(type, resolved.patch);
        }
        return resolved;
    }

    public restoreLocalSecrets(): void {
        restoreProviderSecretsFromStorage(this._settings.providers);
        restoreAiAssistantSecretsFromStorage(this._settings.aiAssistant);
    }

    public persistLocalSecrets(scope: SecretSyncScope = true): void {
        if (scope === false) {
            return;
        }
        if (scope === true) {
            persistProviderSecretsToStorage(this._settings.providers);
            persistAiAssistantSecretsToStorage(this._settings.aiAssistant);
            return;
        }
        if (scope.providers === true) {
            persistProviderSecretsToStorage(this._settings.providers);
        } else if (Array.isArray(scope.providers) && scope.providers.length > 0) {
            persistProviderSecretsToStorage(this._settings.providers, LOCAL_SECRETS_KEY, {
                scopeKeys: scope.providers,
            });
        }
        if (scope.aiAssistant === true) {
            persistAiAssistantSecretsToStorage(this._settings.aiAssistant);
        } else if (Array.isArray(scope.aiAssistant) && scope.aiAssistant.length > 0) {
            persistAiAssistantSecretsToStorage(this._settings.aiAssistant, LOCAL_AI_SECRETS_KEY, {
                scopeKeys: scope.aiAssistant,
            });
        }
    }

    public stripSecretsFromSettings(settings: DrawAssistantSettings): DrawAssistantSettings {
        const cloned = structuredClone(settings);
        if (cloned.providers && typeof cloned.providers === 'object') {
            for (const [pKey, pCfg] of Object.entries(cloned.providers)) {
                if (pCfg && typeof pCfg === 'object' && !Array.isArray(pCfg)) {
                    (cloned.providers as Record<string, unknown>)[pKey] = stripSecretsDeep(
                        pCfg,
                        SECRET_FIELD_PATTERN
                    );
                }
            }
        }
        if (cloned.aiAssistant && typeof cloned.aiAssistant === 'object') {
            cloned.aiAssistant = stripAiAssistantSecrets(cloned.aiAssistant);
        }
        return cloned;
    }

    /** 将当前内存配置持久化同步至 SillyTavern 宿主 */
    public saveToHost(syncSecrets: SecretSyncScope = false): void {
        if (this.onSaveToHost) {
            this.onSaveToHost(syncSecrets);
            return;
        }
        this.persistToHost(syncSecrets);
    }

    /** 实际执行宿主持久化与按需本地密钥写入 */
    public persistToHost(syncSecrets: SecretSyncScope = false): void {
        if (hasSecretSyncTarget(syncSecrets)) {
            this.persistLocalSecrets(syncSecrets);
        }

        const hostContext = getHostContext();
        if (hostContext?.extensionSettings) {
            const sanitized = this.stripSecretsFromSettings(this._settings);
            hostContext.extensionSettings[SettingsRepository.EXTENSION_NAME] =
                sanitized as unknown as Record<string, unknown>;
        }

        saveHostSettingsDebounced();
    }
}
