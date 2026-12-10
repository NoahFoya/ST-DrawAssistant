/**
 * 设置中心健康监控、主题快捷选择状态与引导上下文纯逻辑 (SettingsHealthMonitor)。
 *
 * @remarks
 * 保持完全无 DOM 依赖（遵循 `src/ui/state/**` 架构边界）：
 * 1. 管理底栏当前生效生图服务的健康检测状态、动态失败退避（15s -> 30s -> 60s，连续 4 次失败挂起）与在途请求中止；
 * 2. 提供页签与七大使用引导板块映射、首次访问引导消费逻辑；
 * 3. 构建顶栏快捷主题下拉选项与失效主题 ID 判别状态。
 */

import { signal } from '@preact/signals';
import type {
    ProviderHealthResult,
    ProviderStoredConfig,
    ProviderType,
} from '@types';
import { PROVIDER_SELECT_OPTIONS } from '../../domain';
import {
    resolveTabGuideContext,
    type UiGuideSectionId,
} from '../../config/tab-descriptors';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { providerRegistry } from '../../provider/registry';
import { updateService } from '../../pipeline/update-service';
import { settingsStore } from '../../store/settings-store';
import { logConnectionFailure } from '../feedback/error-feedback';
import { themeService } from '../theme/theme-service';

export type SettingsGuideSectionId = UiGuideSectionId;

export interface SettingsHealthErrorDetails {
    readonly providerType: ProviderType;
    readonly url: string;
    readonly message: string;
}

export interface SettingsHealthStatusSnapshot {
    readonly dotClass: string;
    readonly text: string;
    readonly tooltip: string;
    readonly errorDetails: SettingsHealthErrorDetails | null;
}

export interface SettingsThemeSelectorState {
    readonly options: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly value: string;
    readonly isDangling: boolean;
    readonly activeThemeId: string;
    readonly title: string;
    readonly disabled: boolean;
}

const KNOWN_PROVIDER_IDS = new Set<string>(PROVIDER_SELECT_OPTIONS.map((item) => item.value));

function getProviderDisplayName(providerType: ProviderType): string {
    return (
        PROVIDER_SELECT_OPTIONS.find((item) => item.value === providerType)?.label ??
        providerType
    );
}

/**
 * 构建顶栏快捷换肤下拉选择器状态。
 */
export function buildSettingsThemeSelectorState(): SettingsThemeSelectorState {
    const availableThemes = themeService.getAvailableThemes();
    const activeThemeId = ((settingsStore.get('activeThemePresetId') as string) || '').trim();
    const shellCopy = uiCatalog.settingsShell;
    const isDangling = Boolean(
        activeThemeId && !availableThemes.some((item) => item.id === activeThemeId)
    );
    const title = isDangling
        ? formatUiText(shellCopy.themeInvalidTitleTemplate, { id: activeThemeId })
        : shellCopy.themeDefaultTitle;

    if (availableThemes.length === 0) {
        return {
            options: isDangling
                ? [{ id: activeThemeId, name: activeThemeId }]
                : [{ id: '', name: shellCopy.themeEmptyOption }],
            value: isDangling ? activeThemeId : '',
            isDangling,
            activeThemeId,
            title,
            disabled: true,
        };
    }

    const options = isDangling
        ? [{ id: activeThemeId, name: activeThemeId }, ...availableThemes]
        : availableThemes;

    return {
        options,
        value: activeThemeId || availableThemes[0].id,
        isDangling,
        activeThemeId,
        title,
        disabled: false,
    };
}

/**
 * 按当前所在选项卡推导出所属新手引导定位参数（匹配全量 17 个页签至 7 大引导板块）。
 */
export function resolveGuideContextForTab(
    tabId: string,
    activeProvider: ProviderType
): {
    readonly section: SettingsGuideSectionId;
    readonly provider: ProviderType;
} {
    if (KNOWN_PROVIDER_IDS.has(tabId)) {
        return { section: 'provider', provider: tabId as ProviderType };
    }
    return resolveTabGuideContext(tabId, activeProvider);
}

/**
 * 判断并消费对应页面的首次引导状态，若需要自动弹出引导则返回其定位上下文，否则返回 null。
 */
export function tryConsumeContextualGuide(
    resolvedTabId: string,
    activeProvider: ProviderType
): { readonly section: SettingsGuideSectionId; readonly provider: ProviderType } | null {
    if (!Boolean(settingsStore.get('isInitialized'))) {
        return null;
    }

    const uiCfg = settingsStore.get('ui');
    const seenGuides = uiCfg?.seenGuides ?? {};

    if (resolvedTabId === 'general') {
        if (Boolean(seenGuides.plugin)) {
            return null;
        }
        settingsStore.set('ui', {
            ...uiCfg,
            seenGuides: {
                ...seenGuides,
                plugin: true,
            },
        });
        updateService.markChangelogAsSeen();
        return { section: 'plugin', provider: activeProvider };
    }

    if (resolvedTabId === 'prompts' || resolvedTabId === 'materials') {
        if (Boolean(seenGuides.prompts)) {
            return null;
        }
        settingsStore.set('ui', {
            ...uiCfg,
            seenGuides: {
                ...seenGuides,
                prompts: true,
            },
        });
        return {
            section: resolvedTabId === 'materials' ? 'materials' : 'prompts',
            provider: activeProvider,
        };
    }

    if (resolvedTabId === 'ai-assistant') {
        if (Boolean(seenGuides.aiAssistant)) {
            return null;
        }
        settingsStore.set('ui', {
            ...uiCfg,
            seenGuides: {
                ...seenGuides,
                aiAssistant: true,
            },
        });
        return { section: 'ai-assistant', provider: activeProvider };
    }

    if (KNOWN_PROVIDER_IDS.has(resolvedTabId)) {
        const prov = resolvedTabId as ProviderType;
        if (Boolean(seenGuides.providers?.[prov])) {
            return null;
        }
        settingsStore.set('ui', {
            ...uiCfg,
            seenGuides: {
                ...seenGuides,
                providers: {
                    ...(seenGuides.providers ?? {}),
                    [prov]: true,
                },
            },
        });
        return { section: 'provider', provider: prov };
    }

    return null;
}

export interface SettingsHealthMonitorOptions {
    readonly isModalOpen: () => boolean;
    readonly getActiveProviderType: () => ProviderType;
    readonly isPageHidden: () => boolean;
    readonly onHealthReady?: (providerType: ProviderType, signal: AbortSignal) => void;
}

/**
 * 设置面板底栏服务健康检测与退避轮询控制器。
 */
export class SettingsHealthMonitor {
    public readonly snapshot = signal<SettingsHealthStatusSnapshot>({
        dotClass: 'da-status-dot da-status-idle',
        text: '就绪',
        tooltip: '点击重新检测服务连接',
        errorDetails: null,
    });

    private healthTimer: ReturnType<typeof setTimeout> | null = null;
    private consecutiveHealthFailures = 0;
    private abortController: AbortController | null = null;

    public constructor(private readonly options: SettingsHealthMonitorOptions) {}

    public shouldPollActiveProviderHealth(): boolean {
        const provider = providerRegistry.getProvider(this.options.getActiveProviderType());
        return provider?.supportsHealthPolling !== false;
    }

    public resetFailures(): void {
        this.consecutiveHealthFailures = 0;
    }

    public stop(): void {
        if (this.healthTimer !== null) {
            clearTimeout(this.healthTimer);
            this.healthTimer = null;
        }
        if (this.abortController !== null) {
            this.abortController.abort();
            this.abortController = null;
        }
    }

    public handleExternalHealthUpdate(
        providerType: ProviderType,
        result: ProviderHealthResult | null
    ): void {
        if (!this.options.isModalOpen() || providerType !== this.options.getActiveProviderType()) {
            return;
        }
        if (this.abortController) {
            this.abortController.abort();
            this.abortController = null;
        }
        this.applyHealthStatus(providerType, result, { logFailure: false });
        this.scheduleNextHealthCheck();
    }

    public handlePageVisibilityChange(isVisible: boolean): void {
        if (
            isVisible &&
            this.options.isModalOpen() &&
            this.shouldPollActiveProviderHealth()
        ) {
            void this.checkActiveProviderHealth();
        } else if (!isVisible && this.healthTimer !== null) {
            clearTimeout(this.healthTimer);
            this.healthTimer = null;
        }
    }

    private resolveProviderServerUrl(providerType: ProviderType): string {
        const provider = providerRegistry.getProvider(providerType);
        if (typeof provider?.getServerUrl === 'function') {
            return provider.getServerUrl();
        }
        return settingsStore.getProviderConfig<ProviderStoredConfig>(providerType)?.serverUrl ?? '';
    }

    public scheduleNextHealthCheck(delayMs?: number): void {
        if (!this.options.isModalOpen() || !this.shouldPollActiveProviderHealth()) {
            return;
        }

        if (this.healthTimer !== null) {
            clearTimeout(this.healthTimer);
            this.healthTimer = null;
        }

        if (this.options.isPageHidden()) {
            return;
        }

        let interval = delayMs;
        if (interval === undefined) {
            if (this.consecutiveHealthFailures === 0) {
                interval = 15000;
            } else if (this.consecutiveHealthFailures < 2) {
                interval = 30000;
            } else if (this.consecutiveHealthFailures < 4) {
                interval = 60000;
            } else {
                return;
            }
        }

        this.healthTimer = setTimeout(() => {
            this.healthTimer = null;
            void this.checkActiveProviderHealth();
        }, interval);
    }

    public applyHealthStatus(
        providerType: ProviderType,
        result: ProviderHealthResult | null,
        opts?: { logFailure?: boolean; isManual?: boolean; rawError?: unknown }
    ): void {
        const providerName = getProviderDisplayName(providerType);

        if (result === null) {
            this.consecutiveHealthFailures = 0;
            this.snapshot.value = {
                dotClass: 'da-status-dot da-status-idle',
                text: `${providerName}: 待检测`,
                tooltip: '点击检测服务连接',
                errorDetails: null,
            };
            return;
        }

        if (result.status === 'ok') {
            this.consecutiveHealthFailures = 0;
            const latencyStr =
                typeof result.latencyMs === 'number' ? ` (${result.latencyMs}ms)` : '';
            if (result.warning) {
                const serverUrl = this.resolveProviderServerUrl(providerType);
                const warnMsg =
                    result.message || `${providerName} 接口可达，但存在需要留意的使用提示`;
                this.snapshot.value = {
                    dotClass: 'da-status-dot da-status-warn',
                    text: `${providerName}: 可达${latencyStr}`,
                    tooltip: `${warnMsg}（点击查看详情）`,
                    errorDetails: { providerType, url: serverUrl, message: warnMsg },
                };
                return;
            }
            this.snapshot.value = {
                dotClass: 'da-status-dot da-status-ok',
                text: `${providerName}: 在线${latencyStr}`,
                tooltip: `${providerName} 响应正常${latencyStr}`,
                errorDetails: null,
            };
            return;
        }

        const serverUrl = this.resolveProviderServerUrl(providerType);
        if (result.suggestedUrl) {
            this.consecutiveHealthFailures++;
            const msg = result.message || `检测到可用地址: ${result.suggestedUrl}`;
            this.snapshot.value = {
                dotClass: 'da-status-dot da-status-warn',
                text: `${providerName}: 地址需补全`,
                tooltip: '点击查看建议地址与排查指引',
                errorDetails: { providerType, url: serverUrl, message: msg },
            };
            return;
        }

        this.consecutiveHealthFailures++;
        const rawMsg = result.message || '网络连接异常';
        const isManual = opts?.isManual === true;
        const shouldLog =
            opts?.logFailure !== false && (isManual || this.consecutiveHealthFailures === 1);
        if (shouldLog) {
            logConnectionFailure({
                scope: 'SettingsModal',
                providerType,
                url: serverUrl,
                message: rawMsg,
                rawError: opts?.rawError,
                level: isManual ? 'error' : 'warn',
            });
        }
        this.snapshot.value = {
            dotClass: 'da-status-dot da-status-error',
            text: `${providerName}: 连接失败`,
            tooltip: '点击查看排查指引与重新检测',
            errorDetails: { providerType, url: serverUrl, message: rawMsg },
        };
    }

    public async checkActiveProviderHealth(options?: { isManual?: boolean }): Promise<void> {
        if (!this.options.isModalOpen()) {
            return;
        }
        const isManual = options?.isManual === true;

        if (this.abortController) {
            this.abortController.abort();
        }
        const currentController = new AbortController();
        this.abortController = currentController;

        const activeProvider = this.options.getActiveProviderType();
        const providerName = getProviderDisplayName(activeProvider);

        this.snapshot.value = {
            dotClass: 'da-status-dot da-status-checking',
            text: `${providerName}: 检测中...`,
            tooltip: '正在检测服务连接...',
            errorDetails: null,
        };

        try {
            const provider = providerRegistry.getProvider(activeProvider);
            if (!provider || typeof provider.checkHealth !== 'function') {
                this.snapshot.value = {
                    dotClass: 'da-status-dot da-status-warn',
                    text: `${providerName}: 未注册`,
                    tooltip: '点击重新检测服务连接',
                    errorDetails: null,
                };
                return;
            }

            const result = await provider.checkHealth(currentController.signal);
            if (
                currentController.signal.aborted ||
                this.abortController !== currentController ||
                !this.options.isModalOpen()
            ) {
                return;
            }

            this.applyHealthStatus(activeProvider, result, {
                logFailure: true,
                isManual,
            });
            if (result?.status === 'ok') {
                this.options.onHealthReady?.(activeProvider, currentController.signal);
            }
        } catch (err: unknown) {
            const isAbort = err instanceof Error && err.name === 'AbortError';
            if (
                isAbort ||
                currentController.signal.aborted ||
                this.abortController !== currentController ||
                !this.options.isModalOpen()
            ) {
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '网络异常');
            this.applyHealthStatus(
                activeProvider,
                { status: 'error', message: msg },
                { logFailure: true, isManual, rawError: err }
            );
        } finally {
            if (
                this.options.isModalOpen() &&
                this.abortController === currentController &&
                !currentController.signal.aborted
            ) {
                this.scheduleNextHealthCheck();
            }
        }
    }
}
