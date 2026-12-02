/**
 * 插件设置选项卡视图 (GeneralTab)。
 *
 * @remarks
 * 基于 Preact JSX 与 `SchemaForm` 渲染通用配置卡片；
 * 表单字段、标签文案与联级显隐规则与 `QuickGeneralTab` 共享自 `general-schemas.tsx`。
 * 当插件总开关处于关闭状态时，从属配置项自动联动置灰。
 */

import type { VNode } from 'preact';
import type { SettingsView } from '../types';
import type {
    ImageStorageQuality,
    ProviderType,
    ThinkingDisplayMode,
    TransportMode,
} from '@types';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { createPreactSettingsView, SchemaForm } from '../framework';
import {
    buildGeneralCardsSchema,
    buildGeneralFormModel,
    type GeneralFormModel,
} from '../composite/general-schemas';
import { settingsStore } from '../../store/settings-store';
import { promptInjector } from '../../pipeline/prompt-injector';
import { hostRegexService } from '../../pipeline/host-regex-service';
import { detectHostRuntime } from '../../util/http-client';
import { resolvePromptTagPair, resolveStoryImageCount } from '../../domain';

function updateImageDisplay(patch: {
    align?: 'center' | 'flex-start' | 'flex-end';
    objectFit?: 'contain' | 'cover' | 'none';
    maxWidthPct?: number;
    maxHeight?: number;
    rounded?: boolean;
    displayMode?: 'normal' | 'blur' | 'collapse';
}): void {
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
}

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

function handleGeneralFieldChange<K extends keyof GeneralFormModel>(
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
        settingsStore.set(
            key as 'cleanHistoryThinking' | 'cleanHistoryMarkup' | 'cleanHistoryArchive',
            Boolean(val)
        );
        hostRegexService.syncToHost();
        return;
    }

    if (IMAGE_DISPLAY_FIELD_KEYS.has(key)) {
        updateImageDisplay({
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
            settingsStore.set('enabled', Boolean(val));
            void promptInjector.scheduleSyncToHost();
            break;
        case 'activeProvider':
            settingsStore.set('activeProvider', val as ProviderType);
            break;
        case 'transport':
            settingsStore.set('transport', val as TransportMode);
            break;
        case 'timeoutSec':
            settingsStore.set('taskTimeoutMs', Math.max(30, Number(val)) * 1000);
            break;
        case 'promptStartTag':
            settingsStore.set('promptStartTag', resolvePromptTagPair({ promptStartTag: String(val) }).startTag);
            hostRegexService.syncToHost();
            break;
        case 'promptEndTag':
            settingsStore.set('promptEndTag', resolvePromptTagPair({ promptEndTag: String(val) }).endTag);
            hostRegexService.syncToHost();
            break;
        case 'storyImageCount':
            settingsStore.set(
                'storyImageCount',
                resolveStoryImageCount({ storyImageCount: Number(val) })
            );
            break;
        case 'hideButtonOnDone':
            settingsStore.updateUi({
                floorButton: {
                    hideOnDone: Boolean(val),
                },
            });
            break;
        case 'imageActionPanelEnabled':
            settingsStore.updateUi({
                imageActionPanel: {
                    enabled: Boolean(val),
                },
            });
            break;
        case 'lightboxEnabled': {
            const current = settingsStore.get('ui')?.lightbox;
            settingsStore.updateUi({
                lightbox: {
                    ...(current || {}),
                    enabled: Boolean(val),
                },
            });
            break;
        }
        case 'lightboxHistoryLimit': {
            const parsed = Number(val);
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
            break;
        }
        case 'thinkingDisplayMode':
            settingsStore.set('thinkingDisplayMode', val as ThinkingDisplayMode);
            hostRegexService.syncToHost({ reloadChatOnDisplayChange: true });
            break;
        case 'imageQuality':
            settingsStore.set('imageQuality', val as ImageStorageQuality);
            break;
    }
}

export function GeneralTab(): VNode {
    const model = buildGeneralFormModel(settingsStore.signals.settings.value);
    const cards = buildGeneralCardsSchema({
        density: 'standard',
        hostRuntime: detectHostRuntime(),
    });
    return (
        <SchemaForm
            cards={cards}
            model={model}
            onFieldChange={(key, val) => handleGeneralFieldChange(key, val)}
        />
    );
}

export function createGeneralTabView(): SettingsView {
    return createPreactSettingsView({
        id: 'general',
        title: getTabDisplayTitle('general'),
        className: 'da-tab-pane',
        render: () => <GeneralTab />,
    });
}
