/**
 * 通用设置与显示参数写操作统一分发模块 (`general-settings-actions.ts`)。
 *
 * @remarks
 * 将「插件设置」主页签 (`GeneralTab`) 与悬浮球快捷面板 (`QuickPanelState` / `QuickGeneralTab`)
 * 共用的配置写入、数值规范化、UI 深合并与宿主正则同步副作用集中维护：
 * 1. 遵循 `src/ui/state/` 无 DOM 全局约束，仅依赖 store、domain 与 pipeline 协调器；
 * 2. 所有 UI 显示分支变更均经 `settingsStore.updateUi(...)` 执行浅合并更新。
 */

import type {
    ImageStorageQuality,
    ProviderType,
    ThinkingDisplayMode,
    TransportMode,
} from '@types';
import { resolvePromptTagPair, resolveStoryImageCount } from '../../domain';
import { hostRegexService } from '../../pipeline/host-regex-service';
import { settingsStore, type DrawAssistantSettings } from '../../store/settings-store';
import type { GeneralFormModel } from '../composite/general-schemas';

const DIRECT_BOOLEAN_SETTING_KEYS = new Set<keyof GeneralFormModel>([
    'cancelOnChatChange',
    'cancelOnSwipe',
    'autoGenerate',
    'cleanPromptPunctuation',
    'normalizeChinesePunctuation',
    'saveToServer',
]);

const HISTORY_CLEAN_REGEX_KEYS = new Set<keyof GeneralFormModel>([
    'cleanHistoryThinking',
    'cleanHistoryMarkup',
    'cleanHistoryArchive',
]);

const IMAGE_DISPLAY_FIELD_KEYS = new Set<keyof GeneralFormModel>([
    'align',
    'objectFit',
    'maxWidthPct',
    'maxHeight',
    'rounded',
    'displayMode',
]);

/**
 * 通用设置表单与快捷面板共享写入协调器。
 */
export const GeneralSettingsActions = {
    setEnabled(enabled: boolean): void {
        settingsStore.set('enabled', enabled);
    },

    setSetting<K extends keyof DrawAssistantSettings>(
        key: K,
        value: DrawAssistantSettings[K]
    ): void {
        settingsStore.set(key, value);
    },

    setThinkingDisplayMode(mode: ThinkingDisplayMode): void {
        settingsStore.set('thinkingDisplayMode', mode);
        hostRegexService.syncToHost({ reloadChatOnDisplayChange: true });
    },

    setHistoryCleanSetting(
        key: 'cleanHistoryThinking' | 'cleanHistoryMarkup' | 'cleanHistoryArchive',
        val: boolean
    ): void {
        settingsStore.set(key, val);
        hostRegexService.syncToHost();
    },

    updateUiImageDisplay(
        patch: Partial<DrawAssistantSettings['ui']['imageDisplay']>
    ): void {
        const current = settingsStore.get('ui')?.imageDisplay ?? {
            align: 'center' as const,
            objectFit: 'contain' as const,
            maxWidthPct: 100,
            maxHeight: 480,
            rounded: true,
            displayMode: 'normal' as const,
        };
        settingsStore.updateUi({
            imageDisplay: {
                ...current,
                ...patch,
            },
        });
    },

    updateUiFloorHideOnDone(val: boolean): void {
        const current = settingsStore.get('ui')?.floorButton;
        settingsStore.updateUi({
            floorButton: {
                ...(current || {}),
                hideOnDone: val,
            },
        });
    },

    updateUiImageActionPanelEnabled(val: boolean): void {
        const current = settingsStore.get('ui')?.imageActionPanel;
        settingsStore.updateUi({
            imageActionPanel: {
                ...(current || {}),
                enabled: val,
            },
        });
    },

    updateUiLightboxEnabled(val: boolean): void {
        const current = settingsStore.get('ui')?.lightbox;
        settingsStore.updateUi({
            lightbox: {
                ...(current || {}),
                enabled: val,
            },
        });
    },

    updateUiLightboxHistoryLimit(rawLimit: number): void {
        const parsed = Number(rawLimit);
        const clamped = Number.isFinite(parsed)
            ? Math.max(0, Math.min(50, Math.round(parsed)))
            : 10;
        const current = settingsStore.get('ui')?.lightbox;
        settingsStore.updateUi({
            lightbox: {
                enabled: current?.enabled ?? true,
                historyLimit: clamped,
            },
        });
    },

    applyFieldChange<K extends keyof GeneralFormModel>(
        key: K,
        val: GeneralFormModel[K]
    ): void {
        if (DIRECT_BOOLEAN_SETTING_KEYS.has(key)) {
            settingsStore.set(
                key as
                    | 'cancelOnChatChange'
                    | 'cancelOnSwipe'
                    | 'autoGenerate'
                    | 'cleanPromptPunctuation'
                    | 'normalizeChinesePunctuation'
                    | 'saveToServer',
                Boolean(val)
            );
            return;
        }

        if (HISTORY_CLEAN_REGEX_KEYS.has(key)) {
            this.setHistoryCleanSetting(
                key as 'cleanHistoryThinking' | 'cleanHistoryMarkup' | 'cleanHistoryArchive',
                Boolean(val)
            );
            return;
        }

        if (IMAGE_DISPLAY_FIELD_KEYS.has(key)) {
            this.updateUiImageDisplay({
                [key]:
                    key === 'rounded'
                        ? Boolean(val)
                        : key === 'maxWidthPct' || key === 'maxHeight'
                          ? Number(val)
                          : val,
            });
            return;
        }

        switch (key) {
            case 'enabled':
                this.setEnabled(Boolean(val));
                break;
            case 'activeProvider':
                this.setSetting('activeProvider', val as ProviderType);
                break;
            case 'transport':
                this.setSetting('transport', val as TransportMode);
                break;
            case 'timeoutSec':
                this.setSetting('taskTimeoutMs', Math.max(30, Number(val)) * 1000);
                break;
            case 'promptStartTag':
                this.setSetting(
                    'promptStartTag',
                    resolvePromptTagPair({ promptStartTag: String(val) }).startTag
                );
                hostRegexService.syncToHost();
                break;
            case 'promptEndTag':
                this.setSetting(
                    'promptEndTag',
                    resolvePromptTagPair({ promptEndTag: String(val) }).endTag
                );
                hostRegexService.syncToHost();
                break;
            case 'storyImageCount':
                this.setSetting(
                    'storyImageCount',
                    resolveStoryImageCount({ storyImageCount: Number(val) })
                );
                break;
            case 'hideButtonOnDone':
                this.updateUiFloorHideOnDone(Boolean(val));
                break;
            case 'imageActionPanelEnabled':
                this.updateUiImageActionPanelEnabled(Boolean(val));
                break;
            case 'lightboxEnabled':
                this.updateUiLightboxEnabled(Boolean(val));
                break;
            case 'lightboxHistoryLimit':
                this.updateUiLightboxHistoryLimit(Number(val));
                break;
            case 'thinkingDisplayMode':
                this.setThinkingDisplayMode(val as ThinkingDisplayMode);
                break;
            case 'imageQuality':
                this.setSetting('imageQuality', val as ImageStorageQuality);
                break;
        }
    },
};
