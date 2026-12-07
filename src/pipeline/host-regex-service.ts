/**
 * 酒馆宿主原生全局正则持久化同步服务 (HostRegexService)。
 *
 * @remarks
 * 负责将插件「思考标签显示（显示 / 折叠 / 隐藏）」、「清理历史思考标签」、「清理历史绘画指令」
 * 及「清理历史档案标签」4 项规则，按固定前缀清理旧条目并幂等重写至 SillyTavern 原生
 * `extensionSettings.regex` 全局正则列表中：
 * 1. 固定前缀统管与先清后写：统一匹配 `st_da_regex_` ID 前缀与 `ST-DrawAssistant · ` 名称前缀，
 *    每次重写或同步时先剥离全部本插件历史及重复条目、完整保留用户自定义正则，再按规则表写入当前激活条目；
 * 2. 跨停用持久生效：正则条目直接保存在酒馆宿主全局正则库内，即使本插件被关闭或禁用，对应展示与清洗规则仍可持续生效；
 * 3. 职责分离与互防止界：思考展示 (`st_da_regex_thinking_display`) 仅作用于前端显示 (`markdownOnly: true`)，
 *    三项历史清理均仅在拼装 AI 上下文时生效 (`promptOnly: true, minDepth: 0`)，
 *    指令与档案正则共用起止边界集合，互不越界截断。
 */

import type { ThinkingDisplayMode } from '@types';
import {
    DEFAULT_PROMPT_END_TAG,
    DEFAULT_PROMPT_START_TAG,
    buildHostPairedTagBranch,
    buildHostThinkingRegexPattern,
    resolvePromptTagPair,
} from '../domain';
import {
    settingsStore,
    type DrawAssistantSettings,
    type SettingsStore,
} from '../store/settings-store';
import { resolveActiveMaterialExtractionConfig } from './material-definitions';
import { logger } from '../util/logger';
import { getHostContext, reloadHostCurrentChat, saveHostSettingsDebounced } from '../host';

/** 插件写入宿主的全局正则固定 ID 前缀 */
export const HOST_REGEX_ID_PREFIX = 'st_da_regex_';

/** 插件写入宿主的全局正则固定脚本名前缀 */
export const HOST_REGEX_NAME_PREFIX = 'ST-DrawAssistant · ';

/** 思考标签显示控制正则 ID */
export const THINKING_DISPLAY_REGEX_ID = `${HOST_REGEX_ID_PREFIX}thinking_display`;

/** 清理历史思考标签正则 ID */
export const HISTORY_CLEAN_THINKING_REGEX_ID = `${HOST_REGEX_ID_PREFIX}history_clean_thinking`;

/** 清理历史绘画指令正则 ID */
export const HISTORY_CLEAN_MARKUP_REGEX_ID = `${HOST_REGEX_ID_PREFIX}history_clean_markup`;

/** 清理历史档案标签正则 ID */
export const HISTORY_CLEAN_ARCHIVE_REGEX_ID = `${HOST_REGEX_ID_PREFIX}history_clean_archive`;

/** 酒馆原生 Regex 扩展的作用目标枚举：2 = AI_OUTPUT */
const REGEX_PLACEMENT_AI_OUTPUT = 2;

/** 影响宿主正则生成结果的配置键清单（用于事件总线精确过滤） */
export const HOST_REGEX_DEPENDENT_SETTINGS_KEYS: ReadonlySet<string> = new Set([
    'thinkingDisplayMode',
    'cleanHistoryThinking',
    'cleanHistoryMarkup',
    'cleanHistoryArchive',
    'promptStartTag',
    'promptEndTag',
    'materialConfig',
    'presets',
]);

/** SillyTavern 原生 RegexScriptData 数据结构 */
export interface HostRegexScriptData {
    id: string;
    scriptName: string;
    findRegex: string;
    replaceString: string;
    trimStrings: string[];
    placement: number[];
    disabled: boolean;
    markdownOnly: boolean;
    promptOnly: boolean;
    runOnEdit: boolean;
    substituteRegex: number;
    minDepth: number | null;
    maxDepth: number | null;
}

/** 可扩展宿主正则规则定义 */
export interface HostRegexRuleSpec {
    readonly id: string;
    readonly affectsDisplay?: boolean;
    readonly build: (settings: DrawAssistantSettings) => HostRegexScriptData | null;
}

/**
 * 按固定前缀判定正则条目是否由本插件托管。
 *
 * @remarks
 * 同时匹配 `st_da_regex_` 固定 ID 前缀与 `ST-DrawAssistant · ` 固定脚本名前缀，
 * 以便统一清洗历史版本残留、已更名或重复写入的旧规则，不影响用户自身自定义条目。
 */
export function isManagedHostRegexScript(item: unknown): item is Partial<HostRegexScriptData> {
    if (!item || typeof item !== 'object') {
        return false;
    }
    const rec = item as { id?: unknown; scriptName?: unknown };
    if (typeof rec.id === 'string' && rec.id.startsWith(HOST_REGEX_ID_PREFIX)) {
        return true;
    }
    if (typeof rec.scriptName === 'string' && rec.scriptName.startsWith(HOST_REGEX_NAME_PREFIX)) {
        return true;
    }
    return false;
}

/**
 * 判断 `settings:updated` 事件是否会影响宿主正则内容，避免无关设置更新触发冗余计算。
 */
export function shouldSyncHostRegexOnSettingsUpdate(event?: {
    readonly key?: string;
    readonly keys?: readonly string[];
    readonly isReset?: boolean;
}): boolean {
    if (!event || event.isReset) {
        return true;
    }

    const matchesKey = (candidate: string): boolean => {
        if (candidate === 'presets.material_extractions') {
            return true;
        }
        if (candidate.startsWith('presets.')) {
            return false;
        }
        for (const depKey of HOST_REGEX_DEPENDENT_SETTINGS_KEYS) {
            if (candidate === depKey || candidate.startsWith(`${depKey}.`)) {
                return true;
            }
        }
        return false;
    };

    if (typeof event.key === 'string' && matchesKey(event.key)) {
        return true;
    }
    if (Array.isArray(event.keys)) {
        for (const key of event.keys) {
            if (matchesKey(key)) {
                return true;
            }
        }
    }
    return event.key === undefined && (!event.keys || event.keys.length === 0);
}

/** 构造仅作用于 AI 输出的宿主正则公共骨架 */
function createAiPromptCleanRegexScript(options: {
    readonly id: string;
    readonly label: string;
    readonly findRegex: string;
}): HostRegexScriptData {
    return {
        id: options.id,
        scriptName: `${HOST_REGEX_NAME_PREFIX}${options.label}`,
        findRegex: options.findRegex,
        replaceString: '',
        trimStrings: [],
        placement: [REGEX_PLACEMENT_AI_OUTPUT],
        disabled: false,
        markdownOnly: false,
        promptOnly: true,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: 0,
        maxDepth: null,
    };
}

/**
 * 统一收集绘画指令与档案标签的起始标记，作为彼此未闭合内容防跨块截断的公共边界集合。
 */
function collectMarkupStopBoundaryTokens(
    settings: Pick<
        DrawAssistantSettings,
        'promptStartTag' | 'promptEndTag' | 'presets' | 'materialConfig'
    >
): string[] {
    const { startTag: customPromptStart } = resolvePromptTagPair(settings);
    const extraction = resolveActiveMaterialExtractionConfig(
        settings as DrawAssistantSettings
    );

    const stopSet = new Set<string>([DEFAULT_PROMPT_START_TAG, '<character>', '<outfit>']);
    if (customPromptStart) {
        stopSet.add(customPromptStart);
    }
    const charStart = extraction?.charStartTag?.trim();
    if (charStart) {
        stopSet.add(charStart);
    }
    const outfitStart = extraction?.outfitStartTag?.trim();
    if (outfitStart) {
        stopSet.add(outfitStart);
    }
    return Array.from(stopSet);
}

/**
 * 构建「思考标签显示控制」酒馆原生正则脚本对象。
 * 当 `mode === 'show'` 或未开启有效模式时返回 `null`。
 */
export function buildThinkingDisplayRegexScript(
    mode: ThinkingDisplayMode | undefined
): HostRegexScriptData | null {
    if (mode !== 'collapse' && mode !== 'hide') {
        return null;
    }

    const findRegex = buildHostThinkingRegexPattern();
    const replaceString =
        mode === 'collapse'
            ? '<details><summary>绘画思考</summary>\n$2\n</details>'
            : '';

    return {
        id: THINKING_DISPLAY_REGEX_ID,
        scriptName: `${HOST_REGEX_NAME_PREFIX}思考标签显示控制`,
        findRegex,
        replaceString,
        trimStrings: [],
        placement: [REGEX_PLACEMENT_AI_OUTPUT],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: 0,
        minDepth: null,
        maxDepth: null,
    };
}

/**
 * 构建「清理历史思考标签」酒馆原生正则脚本对象。
 * 当 `cleanHistoryThinking !== true` 时返回 `null`。
 */
export function buildHistoryCleanThinkingRegexScript(
    cleanHistoryThinking: boolean | undefined
): HostRegexScriptData | null {
    if (!cleanHistoryThinking) {
        return null;
    }

    return createAiPromptCleanRegexScript({
        id: HISTORY_CLEAN_THINKING_REGEX_ID,
        label: '清理历史思考标签',
        findRegex: buildHostThinkingRegexPattern(),
    });
}

/**
 * 构建「清理历史绘画指令」酒馆原生正则脚本对象。
 * 仅清理默认与自定义生图起止标记指令块；当 `cleanHistoryMarkup !== true` 时返回 `null`。
 */
export function buildHistoryCleanMarkupRegexScript(
    settings: Pick<
        DrawAssistantSettings,
        'cleanHistoryMarkup' | 'promptStartTag' | 'promptEndTag' | 'presets' | 'materialConfig'
    >
): HostRegexScriptData | null {
    if (!settings.cleanHistoryMarkup) {
        return null;
    }

    const { startTag: customPromptStart, endTag: customPromptEnd } = resolvePromptTagPair(settings);
    const extraStopTags = collectMarkupStopBoundaryTokens(settings);
    const branches: string[] = [];

    const defaultDrawingBranch = buildHostPairedTagBranch(
        DEFAULT_PROMPT_START_TAG,
        DEFAULT_PROMPT_END_TAG,
        extraStopTags
    );
    if (defaultDrawingBranch) {
        branches.push(defaultDrawingBranch);
    }

    if (
        customPromptStart !== DEFAULT_PROMPT_START_TAG ||
        customPromptEnd !== DEFAULT_PROMPT_END_TAG
    ) {
        const customDrawingBranch = buildHostPairedTagBranch(
            customPromptStart,
            customPromptEnd,
            extraStopTags
        );
        if (customDrawingBranch) {
            branches.push(customDrawingBranch);
        }
    }

    if (branches.length === 0) {
        return null;
    }

    return createAiPromptCleanRegexScript({
        id: HISTORY_CLEAN_MARKUP_REGEX_ID,
        label: '清理历史绘画指令',
        findRegex: `/(?:${branches.join('|')})/gi`,
    });
}

/**
 * 构建「清理历史档案标签」酒馆原生正则脚本对象。
 * 独立清理默认 `<character>` / `<outfit>` 及自定义档案提取起止标签；当 `cleanHistoryArchive !== true` 时返回 `null`。
 */
export function buildHistoryCleanArchiveRegexScript(
    settings: Pick<
        DrawAssistantSettings,
        'cleanHistoryArchive' | 'promptStartTag' | 'promptEndTag' | 'presets' | 'materialConfig'
    >
): HostRegexScriptData | null {
    if (!settings.cleanHistoryArchive) {
        return null;
    }

    const extraction = resolveActiveMaterialExtractionConfig(
        settings as DrawAssistantSettings
    );
    const extraStopTags = collectMarkupStopBoundaryTokens(settings);
    const branches: string[] = [];

    const defaultCharBranch = buildHostPairedTagBranch('<character>', '</character>', extraStopTags);
    if (defaultCharBranch) branches.push(defaultCharBranch);
    const defaultOutfitBranch = buildHostPairedTagBranch('<outfit>', '</outfit>', extraStopTags);
    if (defaultOutfitBranch) branches.push(defaultOutfitBranch);

    if (extraction) {
        const charStart = (extraction.charStartTag || '').trim();
        const charEnd = (extraction.charEndTag || '').trim();
        if (
            charStart &&
            charEnd &&
            (charStart.toLowerCase() !== '<character>' ||
                charEnd.toLowerCase() !== '</character>')
        ) {
            const customCharBranch = buildHostPairedTagBranch(charStart, charEnd, extraStopTags);
            if (customCharBranch) {
                branches.push(customCharBranch);
            }
        }

        const outfitStart = (extraction.outfitStartTag || '').trim();
        const outfitEnd = (extraction.outfitEndTag || '').trim();
        if (
            outfitStart &&
            outfitEnd &&
            (outfitStart.toLowerCase() !== '<outfit>' ||
                outfitEnd.toLowerCase() !== '</outfit>')
        ) {
            const customOutfitBranch = buildHostPairedTagBranch(outfitStart, outfitEnd, extraStopTags);
            if (customOutfitBranch) {
                branches.push(customOutfitBranch);
            }
        }
    }

    if (branches.length === 0) {
        return null;
    }

    return createAiPromptCleanRegexScript({
        id: HISTORY_CLEAN_ARCHIVE_REGEX_ID,
        label: '清理历史档案标签',
        findRegex: `/(?:${branches.join('|')})/gi`,
    });
}

/** 默认内置宿主正则规则表 */
export const DEFAULT_HOST_REGEX_RULES: readonly HostRegexRuleSpec[] = [
    {
        id: THINKING_DISPLAY_REGEX_ID,
        affectsDisplay: true,
        build: (settings) => buildThinkingDisplayRegexScript(settings.thinkingDisplayMode),
    },
    {
        id: HISTORY_CLEAN_THINKING_REGEX_ID,
        build: (settings) => buildHistoryCleanThinkingRegexScript(settings.cleanHistoryThinking),
    },
    {
        id: HISTORY_CLEAN_MARKUP_REGEX_ID,
        build: (settings) => buildHistoryCleanMarkupRegexScript(settings),
    },
    {
        id: HISTORY_CLEAN_ARCHIVE_REGEX_ID,
        build: (settings) => buildHistoryCleanArchiveRegexScript(settings),
    },
];

/**
 * 比较两条宿主正则脚本关键配置是否完全一致，避免无变更时重复触发宿主保存。
 */
function isRegexScriptEqual(a: unknown, b: HostRegexScriptData): boolean {
    if (!a || typeof a !== 'object') {
        return false;
    }
    const rec = a as Record<string, unknown>;
    if (
        rec.id !== b.id ||
        rec.scriptName !== b.scriptName ||
        rec.findRegex !== b.findRegex ||
        rec.replaceString !== b.replaceString ||
        rec.disabled !== b.disabled ||
        rec.markdownOnly !== b.markdownOnly ||
        rec.promptOnly !== b.promptOnly ||
        rec.runOnEdit !== b.runOnEdit ||
        rec.substituteRegex !== b.substituteRegex ||
        rec.minDepth !== b.minDepth ||
        rec.maxDepth !== b.maxDepth
    ) {
        return false;
    }
    if (!Array.isArray(rec.trimStrings) || rec.trimStrings.length !== b.trimStrings.length) {
        return false;
    }
    for (let i = 0; i < b.trimStrings.length; i++) {
        if (rec.trimStrings[i] !== b.trimStrings[i]) {
            return false;
        }
    }
    if (!Array.isArray(rec.placement) || rec.placement.length !== b.placement.length) {
        return false;
    }
    for (let i = 0; i < b.placement.length; i++) {
        if (rec.placement[i] !== b.placement[i]) {
            return false;
        }
    }
    return true;
}

function didDisplayScriptsChange(
    existingManaged: readonly unknown[],
    desiredScripts: readonly HostRegexScriptData[],
    displayRuleIds: ReadonlySet<string>
): boolean {
    const prevDisplay = existingManaged.filter(
        (item) =>
            Boolean(item && typeof item === 'object') &&
            displayRuleIds.has(String((item as { id?: unknown }).id ?? ''))
    );
    const nextDisplay = desiredScripts.filter((item) => displayRuleIds.has(item.id));
    if (prevDisplay.length !== nextDisplay.length) {
        return true;
    }
    const nextById = new Map(nextDisplay.map((item) => [item.id, item]));
    const matchedIds = new Set<string>();
    for (const prevItem of prevDisplay) {
        const id = String((prevItem as { id?: unknown }).id ?? '');
        const expected = nextById.get(id);
        if (!expected || matchedIds.has(id) || !isRegexScriptEqual(prevItem, expected)) {
            return true;
        }
        matchedIds.add(id);
    }
    return false;
}

function areRegexListsEquivalent(
    existingList: readonly unknown[] | null,
    mergedList: readonly unknown[]
): boolean {
    if (!existingList) {
        return mergedList.length === 0;
    }
    if (existingList.length !== mergedList.length) {
        return false;
    }
    for (let i = 0; i < existingList.length; i++) {
        const prevItem = existingList[i];
        const nextItem = mergedList[i];
        if (prevItem === nextItem) {
            continue;
        }
        if (
            !isManagedHostRegexScript(prevItem) ||
            !isManagedHostRegexScript(nextItem) ||
            !isRegexScriptEqual(prevItem, nextItem as HostRegexScriptData)
        ) {
            return false;
        }
    }
    return true;
}

/**
 * 酒馆原生全局正则同步服务。
 */
export class HostRegexService {
    private readonly _store: SettingsStore;
    private readonly _rules: HostRegexRuleSpec[];

    public constructor(
        storeInstance?: SettingsStore,
        options?: { readonly rules?: readonly HostRegexRuleSpec[] }
    ) {
        this._store = storeInstance ?? settingsStore;
        this._rules = [...(options?.rules ?? DEFAULT_HOST_REGEX_RULES)];
    }

    /** 注册或替换宿主正则规则，便于扩展新的显示/清理规则 */
    public registerRule(rule: HostRegexRuleSpec): void {
        const idx = this._rules.findIndex((item) => item.id === rule.id);
        if (idx >= 0) {
            this._rules[idx] = rule;
        } else {
            this._rules.push(rule);
        }
    }

    /** 获取当前已注册规则 ID 列表 */
    public getRegisteredRuleIds(): string[] {
        return this._rules.map((item) => item.id);
    }

    /**
     * 按固定前缀在现有宿主位置更新本插件规则并保留用户自有规则顺序，
     * 合并前后无实质差异时不改写 `extensionSettings.regex` 且不触发宿主保存。
     *
     * @param options.reloadChatOnDisplayChange 当显示控制正则发生实质变化时是否调用宿主 `reloadCurrentChat()`
     * @param options.forceRebuild 强制全量扫描与差值比对；合并前后无变化时仍保持幂等跳过写入
     * @returns `{ changed, displayChanged }` 是否发生正则列表实质变更及显示规则变更
     */
    public syncToHost(options?: {
        readonly reloadChatOnDisplayChange?: boolean;
        readonly forceRebuild?: boolean;
    }): { changed: boolean; displayChanged: boolean } {
        const hostContext = getHostContext();
        const extSettings = hostContext?.extensionSettings;
        if (!hostContext || !extSettings || typeof extSettings !== 'object') {
            return { changed: false, displayChanged: false };
        }

        const settings = this._store.getSettings();
        const desiredScripts: HostRegexScriptData[] = [];
        const displayRuleIds = new Set<string>();

        for (const rule of this._rules) {
            if (rule.affectsDisplay) {
                displayRuleIds.add(rule.id);
            }
            const built = rule.build(settings);
            if (built) {
                desiredScripts.push(built);
            }
        }

        const existingList = Array.isArray(extSettings.regex) ? extSettings.regex : null;
        if (!existingList && desiredScripts.length === 0) {
            return { changed: false, displayChanged: false };
        }

        const desiredById = new Map<string, HostRegexScriptData>();
        for (const script of desiredScripts) {
            desiredById.set(script.id, script);
        }

        const prevManagedScripts: unknown[] = [];
        const mergedList: unknown[] = [];
        const placedIds = new Set<string>();

        for (const item of existingList ?? []) {
            if (!isManagedHostRegexScript(item)) {
                mergedList.push(item);
                continue;
            }
            prevManagedScripts.push(item);
            const rawId =
                item && typeof item === 'object' ? String((item as { id?: unknown }).id ?? '') : '';
            const replacement = rawId ? desiredById.get(rawId) : undefined;
            if (replacement && !placedIds.has(rawId)) {
                mergedList.push(replacement);
                placedIds.add(rawId);
            }
        }

        for (const desired of desiredScripts) {
            if (!placedIds.has(desired.id)) {
                mergedList.push(desired);
                placedIds.add(desired.id);
            }
        }

        const hasDiff = !areRegexListsEquivalent(existingList, mergedList);
        const displayChanged = didDisplayScriptsChange(
            prevManagedScripts,
            desiredScripts,
            displayRuleIds
        );

        if (!hasDiff) {
            return { changed: false, displayChanged: false };
        }

        extSettings.regex = mergedList;

        const activeLabels =
            desiredScripts.length > 0
                ? desiredScripts.map((s) => s.scriptName.replace(HOST_REGEX_NAME_PREFIX, '')).join(', ')
                : '全部停用';
        logger.debug(`[HostRegexService] 已同步酒馆全局正则 (${activeLabels})`);

        saveHostSettingsDebounced();

        if (displayChanged && options?.reloadChatOnDisplayChange) {
            reloadHostCurrentChat();
        }

        return { changed: true, displayChanged };
    }
}

/** 全局宿主正则同步服务单例 */
export const hostRegexService = new HostRegexService();
