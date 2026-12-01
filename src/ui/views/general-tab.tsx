/**
 * 插件设置选项卡视图 (GeneralTabView)。
 *
 * @remarks
 * 基于 Preact JSX 与 SchemaForm 声明式构建常规配置卡片，
 * 涵盖基础运行参数、交互触发逻辑、楼层图像显示规则以及存储策略。
 * 当插件总开关处于关闭状态时，从属配置项自动联动置灰。
 */

import type { VNode } from 'preact';
import type { SettingsView } from '../types';
import type {
    ImageDisplayMode,
    ImageStorageQuality,
    ProviderType,
    ThinkingDisplayMode,
    TransportMode,
} from '@types';
import { createPreactSettingsView, SchemaForm, type CardSchema } from '../framework';
import { TauriRelayNotice } from '../components';
import { settingsStore } from '../../store/settings-store';
import { promptInjector } from '../../pipeline/prompt-injector';
import { hostRegexService } from '../../pipeline/host-regex-service';
import {
    detectHostRuntime,
    getTransportModeTooltip,
    TRANSPORT_MODE_OPTIONS,
} from '../../util/http-client';
import {
    IMAGE_STORAGE_QUALITY_OPTIONS,
    IMAGE_STORAGE_QUALITY_TOOLTIP,
    MAX_STORY_IMAGE_COUNT,
    MIN_STORY_IMAGE_COUNT,
    PROVIDER_SELECT_OPTIONS,
    resolvePromptTagPair,
    resolveStoryImageCount,
} from '../../domain';

interface GeneralFormModel {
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
    cleanPrompt: boolean;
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

const GENERAL_CARDS_SCHEMA: CardSchema<GeneralFormModel>[] = [
    {
        id: 'general-basic',
        title: '基础配置',
        fields: [
            {
                key: 'enabled',
                label: '启用插件',
                type: 'switch',
                width: 'w-toggle',
            },
            {
                key: 'activeProvider',
                label: '生图服务',
                type: 'select',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                options: [...PROVIDER_SELECT_OPTIONS],
            },
            {
                key: 'transport',
                label: '连接方式',
                type: 'segmented',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                isInvalidWhen: (_, m) => m.transport === 'relay' && !detectHostRuntime().supportsRelayProxy,
                tooltip: getTransportModeTooltip(),
                options: [...TRANSPORT_MODE_OPTIONS],
            },
            {
                key: 'transportNotice',
                type: 'custom',
                bare: true,
                visibleWhen: (m) => m.transport === 'relay' && !detectHostRuntime().supportsRelayProxy,
                renderCustom: (ctx) => (
                    <TauriRelayNotice
                        disabled={ctx.disabled || !ctx.model.enabled}
                        onSwitchToDirect={() => ctx.updateField('transport', 'direct')}
                    />
                ),
            },
            {
                key: 'timeoutSec',
                label: '请求超时',
                type: 'number',
                width: 'w-240',
                min: 30,
                max: 600,
                step: 10,
                unit: '秒',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '单次出图或等待接口响应的最长等待时间；高清放大或生图较慢时建议适当调大，避免中途提前中断。',
            },
            {
                key: 'cancelOnChatChange',
                label: '切换聊天时取消任务',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '默认开启：切到其他聊天会话时取消未完成的任务；关闭后任务继续在后台完成，成图仅保存到「本地图库」。',
            },
            {
                key: 'cancelOnSwipe',
                label: '重 roll 时取消旧分支任务',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '默认开启：右滑重 roll 生成新回复分支时，自动取消旧分支尚未完成的出图；仅左右翻看已有分支时保留后台队列，关闭后允许旧分支继续完成。',
            },
        ],
    },
    {
        id: 'general-interact',
        title: '交互与触发',
        fields: [
            {
                key: 'promptStartTag',
                label: '生图开始标记',
                type: 'text',
                width: 'w-240',
                placeholder: '例如: image###',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '用于在 AI 回复正文中成对识别生图指令，支持使用“|”同时填写正负向提示词（如 image### 1girl | lowres ###），也可在提示词模板中通过 {{生图开始标记}} 引用。',
            },
            {
                key: 'promptEndTag',
                label: '生图结束标记',
                type: 'text',
                width: 'w-240',
                placeholder: '例如: ###',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '与生图开始标记成对闭合（默认 ###），可在提示词模板中通过 {{生图结束标记}} 引用。',
            },
            {
                key: 'storyImageCount',
                label: '出图数量',
                type: 'number',
                width: 'w-240',
                min: MIN_STORY_IMAGE_COUNT,
                max: MAX_STORY_IMAGE_COUNT,
                step: 1,
                unit: '处',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '向提示词注入的 {{出图数量}} 变量（1 至 10，默认 2）；内置故事插画预设会据此要求模型每次至少安排对应数量的画面，模型只决定插入位置。',
            },
            {
                key: 'autoGenerate',
                label: 'AI 回复后自动出图',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
            },
            {
                key: 'hideButtonOnDone',
                label: '出图后隐藏按钮',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '开启后，出图完成将隐藏该楼层下方的生图按钮；如需重绘，可通过右键、长按或大图预览菜单操作。',
            },
            {
                key: 'imageActionPanelEnabled',
                label: '图片编辑面板',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '开启后，桌面端右键图片、移动端长按图片（500ms）或在大图预览菜单中可打开编辑与重绘面板。',
            },
            {
                key: 'lightboxEnabled',
                label: '点击查看大图',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
            },
            {
                key: 'lightboxHistoryLimit',
                label: '历史对比保留上限',
                type: 'number',
                width: 'w-240',
                min: 0,
                max: 50,
                step: 1,
                unit: '张',
                visibleWhen: (m) => m.lightboxEnabled,
                disabledWhen: (m) => !m.enabled || !m.lightboxEnabled,
                tooltip:
                    '楼层图片重新生成或局部重绘后，在放大预览中按时间顺序保留的可翻页对比历史数量（默认 10 张；设为 0 则不保留）。超出上限仅移除关联，不会删除图库中的原图。',
            },
            {
                key: 'cleanPrompt',
                label: '提示词 Tags 自动去重',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '开启后仅剔除前后缀及负向预设中与原始提示词重复的英文标签，不改动原始提示词自身内容；完整保留多角色隔离标签、中英文自然句式与 <lora:...> / <wlr:...> 语法。',
            },
            {
                key: 'cleanPromptPunctuation',
                label: '标点与空行自动整理',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '开启后自动合并连续重复的同类标点、清理多余逗号分隔，并去除多余空白行（保留单次有效换行）；关闭后保留原始标点与空行。',
            },
            {
                key: 'normalizeChinesePunctuation',
                label: '中文标点转英文逗号',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '开启后将中文全角逗号「，」与顿号「、」转为英文半角逗号「, 」，兼容仅按英文逗号分割的标签模型；默认关闭以保留中文自然语义。',
            },
            {
                key: 'thinkingDisplayMode',
                label: '思考标签显示',
                type: 'segmented',
                width: 'w-240',
                tooltip:
                    '设置对话中 <imagethink> 与 <designthink> 标签块的前端展示方式，不影响通用思考链 <think>（若所用提示词模板不生成这两类标签则无额外变化）。选择「折叠」或「隐藏」时将同步写入酒馆全局正则，停用插件后仍保留生效。',
                options: [
                    { label: '显示', value: 'show' },
                    { label: '折叠', value: 'collapse' },
                    { label: '隐藏', value: 'hide' },
                ],
            },
            {
                key: 'cleanHistoryThinking',
                label: '清理历史思考标签',
                type: 'switch',
                width: 'w-toggle',
                tooltip:
                    '同步写入酒馆全局正则：发送对话上下文前自动剥离历史消息中的 <imagethink> 与 <designthink> 标签块（不影响通用 <think>；若当前模板未生成这两类标签则无额外效果），节省上下文 Token，停用插件后仍保持生效。',
            },
            {
                key: 'cleanHistoryMarkup',
                label: '清理历史绘画指令',
                type: 'switch',
                width: 'w-toggle',
                tooltip:
                    '同步写入酒馆全局正则：发送对话上下文前自动剥离历史消息中的生图指令块，节省 Token 且不影响楼层已出图片，停用插件后仍保持生效。',
            },
            {
                key: 'cleanHistoryArchive',
                label: '清理历史档案标签',
                type: 'switch',
                width: 'w-toggle',
                tooltip:
                    '同步写入酒馆全局正则：发送对话上下文前自动剥离历史消息中的 <character>、<outfit> 及自定义档案提取标签块，节省 Token 且不影响已收录素材，停用插件后仍保持生效。',
            },
        ],
    },
    {
        id: 'general-display',
        title: '图片显示',
        fields: [
            {
                key: 'align',
                label: '对齐方式',
                type: 'segmented',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                options: [
                    { label: '靠左对齐', value: 'flex-start' },
                    { label: '居中对齐', value: 'center' },
                    { label: '靠右对齐', value: 'flex-end' },
                ],
            },
            {
                key: 'objectFit',
                label: '缩放模式',
                type: 'segmented',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '完整显示：保持比例完整展示；裁剪填充：铺满容器并裁切多余部分；原始尺寸：按原图像素呈现。',
                options: [
                    { label: '完整显示', value: 'contain' },
                    { label: '裁剪填充', value: 'cover' },
                    { label: '原始尺寸', value: 'none' },
                ],
            },
            {
                key: 'maxWidthPct',
                label: '最大宽度',
                type: 'number',
                width: 'w-240',
                min: 10,
                max: 100,
                step: 5,
                unit: '%',
                disabledWhen: (m) => !m.enabled,
            },
            {
                key: 'maxHeight',
                label: '最大高度',
                type: 'number',
                width: 'w-240',
                min: 100,
                max: 2048,
                step: 20,
                unit: 'px',
                disabledWhen: (m) => !m.enabled,
            },
            {
                key: 'rounded',
                label: '圆角显示',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
            },
            {
                key: 'displayMode',
                label: '显示模式',
                type: 'segmented',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '正常：直接展示完整图片；模糊：图片默认高斯模糊遮罩，鼠标悬停或点击查看大图后清晰；折叠：默认收起图片，点击折叠栏按需展开或收起。',
                options: [
                    { label: '正常', value: 'normal' },
                    { label: '模糊', value: 'blur' },
                    { label: '折叠', value: 'collapse' },
                ],
            },
        ],
    },
    {
        id: 'general-storage',
        title: '存储设置',
        fields: [
            {
                key: 'imageQuality',
                label: '图片存储格式',
                type: 'select',
                width: 'w-240',
                disabledWhen: (m) => !m.enabled,
                tooltip: IMAGE_STORAGE_QUALITY_TOOLTIP,
                options: [...IMAGE_STORAGE_QUALITY_OPTIONS],
            },
            {
                key: 'saveToServer',
                label: '同步转存至酒馆',
                type: 'switch',
                width: 'w-toggle',
                disabledWhen: (m) => !m.enabled,
                tooltip:
                    '出图成功后，同步上传一份图片到酒馆服务器目录，方便更换设备同步或备份聊天数据时直接保留图片。',
            },
        ],
    },
];

function buildGeneralFormModel(): GeneralFormModel {
    const s = settingsStore.signals.settings.value;
    const ui = s.ui;
    const floorButton = ui?.floorButton;
    const imageActionPanel = ui?.imageActionPanel;
    const lightbox = ui?.lightbox;
    const img = ui?.imageDisplay;

    const { startTag, endTag } = resolvePromptTagPair(s);

    return {
        enabled: s.enabled ?? true,
        activeProvider: (s.activeProvider || 'comfyui') as ProviderType,
        transport: (s.transport || 'direct') as TransportMode,
        timeoutSec: Math.round((s.taskTimeoutMs || 120000) / 1000),
        cancelOnChatChange: s.cancelOnChatChange ?? true,
        cancelOnSwipe: s.cancelOnSwipe ?? true,
        promptStartTag: startTag,
        promptEndTag: endTag,
        storyImageCount: resolveStoryImageCount(s),
        autoGenerate: s.autoGenerate ?? false,
        hideButtonOnDone: floorButton?.hideOnDone ?? false,
        imageActionPanelEnabled: imageActionPanel?.enabled ?? true,
        lightboxEnabled: lightbox?.enabled ?? true,
        lightboxHistoryLimit: Math.max(
            0,
            Math.min(50, Math.round(Number(lightbox?.historyLimit ?? 10)))
        ),
        cleanPrompt: s.cleanPrompt ?? true,
        cleanPromptPunctuation: s.cleanPromptPunctuation ?? true,
        normalizeChinesePunctuation: Boolean(s.normalizeChinesePunctuation),
        thinkingDisplayMode: (s.thinkingDisplayMode || 'collapse') as ThinkingDisplayMode,
        cleanHistoryThinking: s.cleanHistoryThinking ?? true,
        cleanHistoryMarkup: s.cleanHistoryMarkup ?? true,
        cleanHistoryArchive: s.cleanHistoryArchive ?? true,
        align: (img?.align || 'center') as GeneralFormModel['align'],
        objectFit: (img?.objectFit || 'contain') as GeneralFormModel['objectFit'],
        maxWidthPct: img?.maxWidthPct ?? 100,
        maxHeight: img?.maxHeight ?? 480,
        rounded: img?.rounded ?? true,
        displayMode: (img?.displayMode || 'normal') as ImageDisplayMode,
        imageQuality: (s.imageQuality || 'original') as ImageStorageQuality,
        saveToServer: s.saveToServer ?? false,
    };
}

function updateImageDisplay(patch: {
    align?: 'center' | 'flex-start' | 'flex-end';
    objectFit?: 'contain' | 'cover' | 'none';
    maxWidthPct?: number;
    maxHeight?: number;
    rounded?: boolean;
    displayMode?: ImageDisplayMode;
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
    'cleanPrompt',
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
                | 'cleanPrompt'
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
    const model = buildGeneralFormModel();
    const hostRuntime = detectHostRuntime();
    const cards = GENERAL_CARDS_SCHEMA.map((card) => {
        if (card.id !== 'general-basic') {
            return card;
        }
        return {
            ...card,
            fields: card.fields.map((field) =>
                field.key === 'transport'
                    ? { ...field, tooltip: getTransportModeTooltip(hostRuntime) }
                    : field
            ),
        };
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
        title: '插件设置',
        className: 'da-tab-pane',
        render: () => <GeneralTab />,
    });
}
