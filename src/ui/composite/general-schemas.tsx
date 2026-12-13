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
import type { HostRuntimeInfo } from '../../util/http-client';
import { TauriRelayNotice } from '../components';
import type { CardSchema, FieldSchema, SchemaFormDensity } from '../framework';

const TRANSPORT_MODE_OPTIONS: ReadonlyArray<{ label: string; value: TransportMode }> = [
    { label: '浏览器直连', value: 'direct' },
    { label: '酒馆代理', value: 'relay' },
];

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
 * 根据宿主环境与展示密度构建「插件设置」全部 4 张声明式卡片 Schema（核心设置 / 生图设置 / 楼层交互 / 图像显示和存储）。
 */
export function buildGeneralCardsSchema(
    options: BuildGeneralCardsOptions
): CardSchema<GeneralFormModel>[] {
    const density: SchemaFormDensity = options.density ?? 'standard';
    const isCompact = density === 'compact';
    const cardsCopy = uiCatalog.general.cards;
    const coreFields = cardsCopy.core.fields;
    const generationFields = cardsCopy.generation.fields;
    const floorInteractFields = cardsCopy.floorInteract.fields;
    const displayStorageFields = cardsCopy.displayAndStorage.fields;

    const transportTooltip = options.hostRuntime.isTauriTavern
        ? `${coreFields.transport.tooltip}${coreFields.transport.tooltipTauriSuffix}`
        : coreFields.transport.tooltip;

    const filterFields = (
        fields: FieldSchema<GeneralFormModel>[]
    ): FieldSchema<GeneralFormModel>[] =>
        isCompact ? fields.filter((field) => !COMPACT_EXCLUDED_FIELDS.has(field.key)) : fields;

    const alignLabels = isCompact
        ? displayStorageFields.align.compactOptions
        : displayStorageFields.align.options;
    const objectFitLabels = isCompact
        ? displayStorageFields.objectFit.compactOptions
        : displayStorageFields.objectFit.options;

    return [
        {
            id: cardsCopy.core.id,
            title: cardsCopy.core.title,
            subtitle: cardsCopy.core.subtitle,
            fields: filterFields([
                {
                    key: 'enabled',
                    label: coreFields.enabled.label,
                    tooltip: coreFields.enabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'activeProvider',
                    label: coreFields.activeProvider.label,
                    tooltip: coreFields.activeProvider.tooltip,
                    type: 'select',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [...PROVIDER_SELECT_OPTIONS],
                },
                {
                    key: 'transport',
                    label: coreFields.transport.label,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    isInvalidWhen: (_, m) =>
                        m.transport === 'relay' && !options.hostRuntime.supportsRelayProxy,
                    tooltip: transportTooltip,
                    options: resolveMappedOptions(
                        TRANSPORT_MODE_OPTIONS,
                        coreFields.transport.options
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
                    label: coreFields.timeoutSec.label,
                    tooltip: coreFields.timeoutSec.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 30,
                    max: 600,
                    step: 10,
                    precision: 0,
                    unit: coreFields.timeoutSec.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'cancelOnChatChange',
                    label: coreFields.cancelOnChatChange.label,
                    tooltip: coreFields.cancelOnChatChange.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'cancelOnSwipe',
                    label: coreFields.cancelOnSwipe.label,
                    tooltip: coreFields.cancelOnSwipe.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
            ]),
        },
        {
            id: cardsCopy.generation.id,
            title: cardsCopy.generation.title,
            subtitle: cardsCopy.generation.subtitle,
            fields: filterFields([
                {
                    key: 'autoGenerate',
                    label: generationFields.autoGenerate.label,
                    tooltip: generationFields.autoGenerate.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'storyImageCount',
                    label: generationFields.storyImageCount.label,
                    tooltip: generationFields.storyImageCount.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: MIN_STORY_IMAGE_COUNT,
                    max: MAX_STORY_IMAGE_COUNT,
                    step: 1,
                    precision: 0,
                    unit: generationFields.storyImageCount.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'promptStartTag',
                    label: generationFields.promptStartTag.label,
                    placeholder: generationFields.promptStartTag.placeholder,
                    tooltip: generationFields.promptStartTag.tooltip,
                    type: 'text',
                    align: 'center',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'promptEndTag',
                    label: generationFields.promptEndTag.label,
                    placeholder: generationFields.promptEndTag.placeholder,
                    tooltip: generationFields.promptEndTag.tooltip,
                    type: 'text',
                    align: 'center',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'cleanPromptPunctuation',
                    label: generationFields.cleanPromptPunctuation.label,
                    tooltip: generationFields.cleanPromptPunctuation.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'normalizeChinesePunctuation',
                    label: generationFields.normalizeChinesePunctuation.label,
                    tooltip: generationFields.normalizeChinesePunctuation.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
            ]),
        },
        {
            id: cardsCopy.floorInteract.id,
            title: cardsCopy.floorInteract.title,
            subtitle: cardsCopy.floorInteract.subtitle,
            fields: filterFields([
                {
                    key: 'hideButtonOnDone',
                    label: floorInteractFields.hideButtonOnDone.label,
                    tooltip: floorInteractFields.hideButtonOnDone.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'imageActionPanelEnabled',
                    label: floorInteractFields.imageActionPanelEnabled.label,
                    tooltip: floorInteractFields.imageActionPanelEnabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'lightboxEnabled',
                    label: floorInteractFields.lightboxEnabled.label,
                    tooltip: floorInteractFields.lightboxEnabled.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'lightboxHistoryLimit',
                    label: floorInteractFields.lightboxHistoryLimit.label,
                    tooltip: floorInteractFields.lightboxHistoryLimit.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 0,
                    max: 50,
                    step: 1,
                    precision: 0,
                    unit: floorInteractFields.lightboxHistoryLimit.unit,
                    visibleWhen: (m) => m.lightboxEnabled,
                    disabledWhen: (m) => !m.enabled || !m.lightboxEnabled,
                },
                {
                    key: 'thinkingDisplayMode',
                    label: floorInteractFields.thinkingDisplayMode.label,
                    tooltip: floorInteractFields.thinkingDisplayMode.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    options: [
                        { label: floorInteractFields.thinkingDisplayMode.options.show, value: 'show' },
                        { label: floorInteractFields.thinkingDisplayMode.options.collapse, value: 'collapse' },
                        { label: floorInteractFields.thinkingDisplayMode.options.hide, value: 'hide' },
                    ],
                },
                {
                    key: 'cleanHistoryThinking',
                    label: floorInteractFields.cleanHistoryThinking.label,
                    tooltip: floorInteractFields.cleanHistoryThinking.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'cleanHistoryMarkup',
                    label: floorInteractFields.cleanHistoryMarkup.label,
                    tooltip: floorInteractFields.cleanHistoryMarkup.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
                {
                    key: 'cleanHistoryArchive',
                    label: floorInteractFields.cleanHistoryArchive.label,
                    tooltip: floorInteractFields.cleanHistoryArchive.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                },
            ]),
        },
        {
            id: cardsCopy.displayAndStorage.id,
            title: cardsCopy.displayAndStorage.title,
            subtitle: cardsCopy.displayAndStorage.subtitle,
            fields: filterFields([
                {
                    key: 'align',
                    label: displayStorageFields.align.label,
                    tooltip: displayStorageFields.align.tooltip,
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
                    label: displayStorageFields.objectFit.label,
                    tooltip: displayStorageFields.objectFit.tooltip,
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
                    label: displayStorageFields.maxWidthPct.label,
                    tooltip: displayStorageFields.maxWidthPct.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 10,
                    max: 100,
                    step: 5,
                    precision: 0,
                    unit: displayStorageFields.maxWidthPct.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'maxHeight',
                    label: displayStorageFields.maxHeight.label,
                    tooltip: displayStorageFields.maxHeight.tooltip,
                    type: 'number',
                    width: 'w-240',
                    min: 100,
                    max: 2048,
                    step: 20,
                    precision: 0,
                    unit: displayStorageFields.maxHeight.unit,
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'rounded',
                    label: displayStorageFields.rounded.label,
                    tooltip: displayStorageFields.rounded.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
                {
                    key: 'displayMode',
                    label: displayStorageFields.displayMode.label,
                    tooltip: displayStorageFields.displayMode.tooltip,
                    type: 'segmented',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: [
                        { label: displayStorageFields.displayMode.options.normal, value: 'normal' },
                        { label: displayStorageFields.displayMode.options.blur, value: 'blur' },
                        { label: displayStorageFields.displayMode.options.collapse, value: 'collapse' },
                    ],
                },
                {
                    key: 'imageQuality',
                    label: displayStorageFields.imageQuality.label,
                    tooltip: displayStorageFields.imageQuality.tooltip,
                    type: 'select',
                    width: 'w-240',
                    disabledWhen: (m) => !m.enabled,
                    options: resolveMappedOptions(
                        IMAGE_STORAGE_QUALITY_OPTIONS,
                        displayStorageFields.imageQuality.options
                    ),
                },
                {
                    key: 'saveToServer',
                    label: displayStorageFields.saveToServer.label,
                    tooltip: displayStorageFields.saveToServer.tooltip,
                    type: 'switch',
                    width: 'w-toggle',
                    disabledWhen: (m) => !m.enabled,
                },
            ]),
        },
    ];
}
