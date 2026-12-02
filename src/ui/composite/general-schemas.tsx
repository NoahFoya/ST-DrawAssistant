/**
 * 插件通用设置表单与快捷面板共享 Schema 构建器 (`general-schemas.tsx`)。
 *
 * @remarks
 * 将「插件设置」主页面 (`GeneralTab`) 与悬浮球快捷面板 (`QuickGeneralTab`) 收归同一份字段规范与文案数据源：
 * - 字段定义、显隐/禁用联动、选项列表与数值边界集中维护；
 * - 标准设置页使用完整密度 (`density="standard"`) 与 4 张 `CardView`；
 * - 快捷面板使用紧凑密度 (`density="compact"`)，自动隐藏仅适合主设置页的进阶输入项。
 */

import type {
    ImageDisplayMode,
    ImageStorageQuality,
    ProviderType,
    ThinkingDisplayMode,
    TransportMode,
} from '@types';
import { uiCatalog } from '../../config/ui-catalog';
import {
    IMAGE_STORAGE_QUALITY_OPTIONS,
    MAX_STORY_IMAGE_COUNT,
    MIN_STORY_IMAGE_COUNT,
    PROVIDER_SELECT_OPTIONS,
    resolvePromptTagPair,
    resolveStoryImageCount,
} from '../../domain';
import type { DrawAssistantSettings } from '../../store/settings-store';
import { TRANSPORT_MODE_OPTIONS, type HostRuntimeInfo } from '../../util/http-client';
import { TauriRelayNotice } from '../components';
import type { CardSchema, FieldSchema, SchemaFormDensity } from '../framework';

export interface GeneralFormModel {
    enabled: boolean;
    activeProvider: ProviderType;
    transport: TransportMode;
    timeoutSec: number;
    cancelOnChatChange: boolean;
    cancelOnSwipe: boolean;
    promptStartTag: string;
    promptEndTag: string;
    storyImageCount: number;
    autoGenerate: boolean;
    hideButtonOnDone: boolean;
    imageActionPanelEnabled: boolean;
    lightboxEnabled: boolean;
    lightboxHistoryLimit: number;
    cleanPromptPunctuation: boolean;
    normalizeChinesePunctuation: boolean;
    thinkingDisplayMode: ThinkingDisplayMode;
    cleanHistoryThinking: boolean;
    cleanHistoryMarkup: boolean;
    cleanHistoryArchive: boolean;
    align: 'center' | 'flex-start' | 'flex-end';
    objectFit: 'contain' | 'cover' | 'none';
    maxWidthPct: number;
    maxHeight: number;
    rounded: boolean;
    displayMode: ImageDisplayMode;
    imageQuality: ImageStorageQuality;
    saveToServer: boolean;
}

export interface BuildGeneralCardsOptions {
    readonly density?: SchemaFormDensity;
    readonly hostRuntime: HostRuntimeInfo;
}

const COMPACT_EXCLUDED_FIELDS = new Set<string>([
    'timeoutSec',
    'promptStartTag',
    'promptEndTag',
    'lightboxHistoryLimit',
    'maxWidthPct',
    'maxHeight',
]);

function resolveMappedOptions(
    rawList: ReadonlyArray<{ readonly value: string; readonly label: string }>,
    labelMap: Readonly<Record<string, string>>
): Array<{ value: string; label: string }> {
    return rawList.map((item) => ({
        value: item.value,
        label: labelMap[item.value] ?? item.label,
    }));
}

/**
 * 从当前设置快照派生「插件设置」表单视图模型（供主设置页与快捷面板共用）。
 */
export function buildGeneralFormModel(settings: DrawAssistantSettings): GeneralFormModel {
    const ui = settings.ui;
    const floorButton = ui?.floorButton;
    const imageActionPanel = ui?.imageActionPanel;
    const lightbox = ui?.lightbox;
    const img = ui?.imageDisplay;
    const { startTag, endTag } = resolvePromptTagPair(settings);

    return {
        enabled: settings.enabled ?? true,
        activeProvider: (settings.activeProvider || 'comfyui') as ProviderType,
        transport: (settings.transport || 'direct') as TransportMode,
        timeoutSec: Math.round((settings.taskTimeoutMs || 120000) / 1000),
        cancelOnChatChange: settings.cancelOnChatChange ?? true,
        cancelOnSwipe: settings.cancelOnSwipe ?? true,
        promptStartTag: startTag,
        promptEndTag: endTag,
        storyImageCount: resolveStoryImageCount(settings),
        autoGenerate: settings.autoGenerate ?? false,
        hideButtonOnDone: floorButton?.hideOnDone ?? false,
        imageActionPanelEnabled: imageActionPanel?.enabled ?? true,
        lightboxEnabled: lightbox?.enabled ?? true,
        lightboxHistoryLimit: Math.max(
            0,
            Math.min(50, Math.round(Number(lightbox?.historyLimit ?? 10)))
        ),
        cleanPromptPunctuation: settings.cleanPromptPunctuation ?? true,
        normalizeChinesePunctuation: Boolean(settings.normalizeChinesePunctuation),
        thinkingDisplayMode: (settings.thinkingDisplayMode || 'collapse') as ThinkingDisplayMode,
        cleanHistoryThinking: settings.cleanHistoryThinking ?? true,
        cleanHistoryMarkup: settings.cleanHistoryMarkup ?? true,
        cleanHistoryArchive: settings.cleanHistoryArchive ?? true,
        align: (img?.align || 'center') as GeneralFormModel['align'],
        objectFit: (img?.objectFit || 'contain') as GeneralFormModel['objectFit'],
        maxWidthPct: img?.maxWidthPct ?? 100,
        maxHeight: img?.maxHeight ?? 480,
        rounded: img?.rounded ?? true,
        displayMode: (img?.displayMode || 'normal') as ImageDisplayMode,
        imageQuality: (settings.imageQuality || 'original') as ImageStorageQuality,
        saveToServer: settings.saveToServer ?? false,
    };
}

/**
 * 根据宿主环境与展示密度构建「插件设置」全部 4 张声明式卡片 Schema。
 */
export function buildGeneralCardsSchema(
    options: BuildGeneralCardsOptions
): CardSchema<GeneralFormModel>[] {
    const density: SchemaFormDensity = options.density ?? 'standard';
    const isCompact = density === 'compact';
    const cardsCopy = uiCatalog.general.cards;
    const basicFields = cardsCopy.basic.fields;
    const interactFields = cardsCopy.interact.fields;
    const displayFields = cardsCopy.display.fields;
    const storageFields = cardsCopy.storage.fields;

    const transportTooltip = options.hostRuntime.isTauriTavern
        ? `${basicFields.transport.tooltip}${basicFields.transport.tooltipTauriSuffix}`
        : basicFields.transport.tooltip;

    const filterFields = (
        fields: FieldSchema<GeneralFormModel>[]
    ): FieldSchema<GeneralFormModel>[] =>
        isCompact ? fields.filter((field) => !COMPACT_EXCLUDED_FIELDS.has(field.key)) : fields;

    const alignLabels = isCompact
        ? displayFields.align.compactOptions
        : displayFields.align.options;
    const objectFitLabels = isCompact
        ? displayFields.objectFit.compactOptions
        : displayFields.objectFit.options;

    return [
        {
            id: cardsCopy.basic.id,
            title: cardsCopy.basic.title,
            subtitle: cardsCopy.basic.subtitle,
            fields: filterFields([
                {
                    key: 'enabled',
                    label: basicFields.enabled.label,
                    tooltip: basicFields.enabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'activeProvider',
                    label: basicFields.activeProvider.label,
                    tooltip: basicFields.activeProvider.tooltip,
                    type: 'select',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [...PROVIDER_SELECT_OPTIONS],
                },
                {
                    key: 'transport',
                    label: basicFields.transport.label,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    isInvalidWhen: (_, m) =>
                        m.transport === 'relay' && !options.hostRuntime.supportsRelayProxy,
                    tooltip: transportTooltip,
                    options: resolveMappedOptions(
                        TRANSPORT_MODE_OPTIONS,
                        basicFields.transport.options
                    ),
                },
                {
                    key: 'transportNotice',
                    type: 'custom',
                    bare: true,
                    visibleWhen: (m) =>
                        m.transport === 'relay' && !options.hostRuntime.supportsRelayProxy,
                    renderCustom: (ctx) => (
                        <TauriRelayNotice
                            compact={isCompact}
                            disabled={ctx.disabled || !ctx.model.enabled}
                            onSwitchToDirect={() => ctx.updateField('transport', 'direct')}
                        />
                    ),
                },
                {
                    key: 'timeoutSec',
                    label: basicFields.timeoutSec.label,
                    tooltip: basicFields.timeoutSec.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 30,
                    max: 600,
                    step: 10,
                    precision: 0,
                    unit: basicFields.timeoutSec.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'cancelOnChatChange',
                    label: basicFields.cancelOnChatChange.label,
                    tooltip: basicFields.cancelOnChatChange.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'cancelOnSwipe',
                    label: basicFields.cancelOnSwipe.label,
                    tooltip: basicFields.cancelOnSwipe.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
            ]),
        },
        {
            id: cardsCopy.interact.id,
            title: cardsCopy.interact.title,
            subtitle: cardsCopy.interact.subtitle,
            fields: filterFields([
                {
                    key: 'promptStartTag',
                    label: interactFields.promptStartTag.label,
                    placeholder: interactFields.promptStartTag.placeholder,
                    tooltip: interactFields.promptStartTag.tooltip,
                    type: 'text',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'promptEndTag',
                    label: interactFields.promptEndTag.label,
                    placeholder: interactFields.promptEndTag.placeholder,
                    tooltip: interactFields.promptEndTag.tooltip,
                    type: 'text',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'storyImageCount',
                    label: interactFields.storyImageCount.label,
                    tooltip: interactFields.storyImageCount.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: MIN_STORY_IMAGE_COUNT,
                    max: MAX_STORY_IMAGE_COUNT,
                    step: 1,
                    precision: 0,
                    unit: interactFields.storyImageCount.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'autoGenerate',
                    label: interactFields.autoGenerate.label,
                    tooltip: interactFields.autoGenerate.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'hideButtonOnDone',
                    label: interactFields.hideButtonOnDone.label,
                    tooltip: interactFields.hideButtonOnDone.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'imageActionPanelEnabled',
                    label: interactFields.imageActionPanelEnabled.label,
                    tooltip: interactFields.imageActionPanelEnabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'lightboxEnabled',
                    label: interactFields.lightboxEnabled.label,
                    tooltip: interactFields.lightboxEnabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'lightboxHistoryLimit',
                    label: interactFields.lightboxHistoryLimit.label,
                    tooltip: interactFields.lightboxHistoryLimit.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 0,
                    max: 50,
                    step: 1,
                    precision: 0,
                    unit: interactFields.lightboxHistoryLimit.unit,
                    visibleWhen: (m) => m.lightboxEnabled,
                    disabledWhen: (m) => !m.enabled || !m.lightboxEnabled,
                },
                {
                    key: 'cleanPromptPunctuation',
                    label: interactFields.cleanPromptPunctuation.label,
                    tooltip: interactFields.cleanPromptPunctuation.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'normalizeChinesePunctuation',
                    label: interactFields.normalizeChinesePunctuation.label,
                    tooltip: interactFields.normalizeChinesePunctuation.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'thinkingDisplayMode',
                    label: interactFields.thinkingDisplayMode.label,
                    tooltip: interactFields.thinkingDisplayMode.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    options: [
                        { label: interactFields.thinkingDisplayMode.options.show, value: 'show' },
                        { label: interactFields.thinkingDisplayMode.options.collapse, value: 'collapse' },
                        { label: interactFields.thinkingDisplayMode.options.hide, value: 'hide' },
                    ],
                },
                {
                    key: 'cleanHistoryThinking',
                    label: interactFields.cleanHistoryThinking.label,
                    tooltip: interactFields.cleanHistoryThinking.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'cleanHistoryMarkup',
                    label: interactFields.cleanHistoryMarkup.label,
                    tooltip: interactFields.cleanHistoryMarkup.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'cleanHistoryArchive',
                    label: interactFields.cleanHistoryArchive.label,
                    tooltip: interactFields.cleanHistoryArchive.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
            ]),
        },
        {
            id: cardsCopy.display.id,
            title: cardsCopy.display.title,
            subtitle: cardsCopy.display.subtitle,
            fields: filterFields([
                {
                    key: 'align',
                    label: displayFields.align.label,
                    tooltip: displayFields.align.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [
                        { label: alignLabels['flex-start'], value: 'flex-start' },
                        { label: alignLabels.center, value: 'center' },
                        { label: alignLabels['flex-end'], value: 'flex-end' },
                    ],
                },
                {
                    key: 'objectFit',
                    label: displayFields.objectFit.label,
                    tooltip: displayFields.objectFit.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [
                        { label: objectFitLabels.contain, value: 'contain' },
                        { label: objectFitLabels.cover, value: 'cover' },
                        { label: objectFitLabels.none, value: 'none' },
                    ],
                },
                {
                    key: 'maxWidthPct',
                    label: displayFields.maxWidthPct.label,
                    tooltip: displayFields.maxWidthPct.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 10,
                    max: 100,
                    step: 5,
                    precision: 0,
                    unit: displayFields.maxWidthPct.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'maxHeight',
                    label: displayFields.maxHeight.label,
                    tooltip: displayFields.maxHeight.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 100,
                    max: 2048,
                    step: 20,
                    precision: 0,
                    unit: displayFields.maxHeight.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'rounded',
                    label: displayFields.rounded.label,
                    tooltip: displayFields.rounded.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'displayMode',
                    label: displayFields.displayMode.label,
                    tooltip: displayFields.displayMode.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [
                        { label: displayFields.displayMode.options.normal, value: 'normal' },
                        { label: displayFields.displayMode.options.blur, value: 'blur' },
                        { label: displayFields.displayMode.options.collapse, value: 'collapse' },
                    ],
                },
            ]),
        },
        {
            id: cardsCopy.storage.id,
            title: cardsCopy.storage.title,
            subtitle: cardsCopy.storage.subtitle,
            fields: filterFields([
                {
                    key: 'imageQuality',
                    label: storageFields.imageQuality.label,
                    tooltip: storageFields.imageQuality.tooltip,
                    type: 'select',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: resolveMappedOptions(
                        IMAGE_STORAGE_QUALITY_OPTIONS,
                        storageFields.imageQuality.options
                    ),
                },
                {
                    key: 'saveToServer',
                    label: storageFields.saveToServer.label,
                    tooltip: storageFields.saveToServer.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
            ]),
        },
    ];
}
