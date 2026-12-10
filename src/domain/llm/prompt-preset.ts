/**
 * AI 助手模块化提示词预设结构规范、参数清洗与集合序列化工具。
 *
 * @remarks
 * 纯领域模块（无 DOM / 存储 / 网络依赖）：
 * - 解析 `[分组] 名称 [单选]` / `[多选]` 命名约定与不可变切换/重排；
 * - 规范化 `AiPromptRequestParams`、`AiPromptPreset` 及 `AiAssistantSettings`，自然剔除遗留旧字段；
 * - 校验并解析单个及批量 AI 助手提示词预设 JSON 导入文本。
 */

import type {
    AiAssistantSettings,
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    AiPromptRequestParams,
    LlmCapability,
    LlmChannelConfig,
    LlmProtocol,
    LlmReasoningEffort,
} from './types';

export const AI_MESSAGE_ROLES: readonly AiMessageRole[] = Object.freeze([
    'system',
    'user',
    'assistant',
]);

/** 核心编译器内置支持的基础占位标记类型（调用方可在注册任务时声明更多自定义标记） */
export const AI_CORE_PROMPT_MARKERS: readonly AiPromptMarkerType[] = Object.freeze([
    'schema_spec',
    'reference_image',
    'task_instruction',
]);

/** 提示词预设默认请求参数 */
export const DEFAULT_AI_PROMPT_PARAMS: AiPromptRequestParams = Object.freeze({
    temperature: 0.2,
    maxTokens: 2048,
    reasoningEffort: 'default',
});

const AI_MESSAGE_ROLE_SET = new Set<string>(AI_MESSAGE_ROLES);
const LLM_PROTOCOL_SET = new Set<string>(['openai_compatible', 'gemini_native']);
const REASONING_EFFORT_SET = new Set<string>(['default', 'none', 'low', 'medium', 'high', 'max']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface AiPresetNormalizeOptions {
    readonly allowedMarkers?: ReadonlySet<string>;
}

export type EntrySelectMode = 'radio' | 'multi' | 'none';

export interface ParsedEntryGroupMeta {
    readonly group: string | null;
    readonly displayName: string;
    readonly selectMode: EntrySelectMode;
}

/** 解析 `[分组] 名称 [单选]` / `[多选]` 约定 */
export function parseEntryGroupMeta(rawName: string): ParsedEntryGroupMeta {
    const trimmed = typeof rawName === 'string' ? rawName.trim() : '';
    if (!trimmed) {
        return {
            group: null,
            displayName: '',
            selectMode: 'none',
        };
    }

    let selectMode: EntrySelectMode = 'none';
    let body = trimmed;
    const modeMatch = /^(.*?)\s*\[(单选|多选)\]\s*$/.exec(trimmed);
    if (modeMatch) {
        selectMode = modeMatch[2] === '单选' ? 'radio' : 'multi';
        body = modeMatch[1].trim();
    }

    const groupMatch = /^\[([^\]\r\n]+)\]\s*(.*)$/.exec(body);
    if (groupMatch) {
        const group = groupMatch[1].trim() || null;
        const remainder = groupMatch[2].trim();
        return {
            group,
            displayName: remainder || group || body,
            selectMode,
        };
    }

    return {
        group: null,
        displayName: body || trimmed,
        selectMode,
    };
}

/** 切换单条提示词条目开关，命中同 `[分组]` 内 `[单选]` 时自动关闭同组其余 `[单选]` 项 */
export function toggleEntryEnabled(
    entries: readonly AiPromptEntry[],
    entryId: string,
    nextEnabled?: boolean
): AiPromptEntry[] {
    const target = entries.find((item) => item.id === entryId);
    if (!target) {
        return entries.map((item) => ({ ...item }));
    }

    const resolvedEnabled = nextEnabled ?? !target.enabled;
    const targetMeta = parseEntryGroupMeta(target.name);
    const shouldExclusiveRadio =
        resolvedEnabled && targetMeta.group !== null && targetMeta.selectMode === 'radio';

    return entries.map((item) => {
        if (item.id === entryId) {
            return { ...item, enabled: resolvedEnabled };
        }
        if (shouldExclusiveRadio) {
            const otherMeta = parseEntryGroupMeta(item.name);
            if (otherMeta.group === targetMeta.group && otherMeta.selectMode === 'radio') {
                return item.enabled ? { ...item, enabled: false } : { ...item };
            }
        }
        return { ...item };
    });
}

/** 不可变重排提示词条目位置 */
export function movePromptEntry(
    entries: readonly AiPromptEntry[],
    fromIndex: number,
    toIndex: number
): AiPromptEntry[] {
    if (
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= entries.length ||
        toIndex >= entries.length ||
        fromIndex === toIndex
    ) {
        return entries.map((item) => ({ ...item }));
    }
    const copy = entries.map((item) => ({ ...item }));
    const [moved] = copy.splice(fromIndex, 1);
    copy.splice(toIndex, 0, moved);
    return copy;
}

/** 生成不冲突的提示词条目唯一 ID */
export function generatePromptEntryId(prefix = 'entry'): string {
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** 生成不冲突的通用提示词预设唯一 ID */
export function generatePromptPresetId(prefix = 'ai_preset'): string {
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

/** 规范化并补全提示词预设持有的请求参数 */
export function sanitizePromptRequestParams(raw: unknown): AiPromptRequestParams {
    const obj =
        raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};

    const temperature =
        typeof obj.temperature === 'number' && Number.isFinite(obj.temperature)
            ? Math.min(2, Math.max(0, Number(obj.temperature.toFixed(2))))
            : DEFAULT_AI_PROMPT_PARAMS.temperature;

    const maxTokens =
        typeof obj.maxTokens === 'number' && Number.isFinite(obj.maxTokens)
            ? Math.min(65536, Math.max(128, Math.round(obj.maxTokens)))
            : DEFAULT_AI_PROMPT_PARAMS.maxTokens;

    const reasoningEffort: LlmReasoningEffort =
        typeof obj.reasoningEffort === 'string' && REASONING_EFFORT_SET.has(obj.reasoningEffort)
            ? (obj.reasoningEffort as LlmReasoningEffort)
            : DEFAULT_AI_PROMPT_PARAMS.reasoningEffort;

    return {
        temperature,
        maxTokens,
        reasoningEffort,
    };
}

function isValidAiMessageRole(value: unknown): value is AiMessageRole {
    return typeof value === 'string' && AI_MESSAGE_ROLE_SET.has(value);
}

function isValidAiPromptMarker(
    value: unknown,
    allowedMarkers?: ReadonlySet<string>
): value is AiPromptMarkerType {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'none' || FORBIDDEN_KEYS.has(trimmed)) return false;
    return allowedMarkers ? allowedMarkers.has(trimmed) : true;
}

/** 规范化并清洗单条提示词条目 */
function normalizePromptEntry(
    raw: unknown,
    fallbackIndex = 0,
    options?: Pick<AiPresetNormalizeOptions, 'allowedMarkers'>
): AiPromptEntry | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const id =
        rawId && !FORBIDDEN_KEYS.has(rawId)
            ? rawId
            : `entry_${fallbackIndex + 1}_${Math.random().toString(36).slice(2, 6)}`;
    const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
    const role: AiMessageRole = isValidAiMessageRole(obj.role) ? obj.role : 'system';
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;
    const content = typeof obj.content === 'string' ? obj.content : '';
    const rawMarker = typeof obj.marker === 'string' ? obj.marker.trim() : '';
    const marker = isValidAiPromptMarker(rawMarker, options?.allowedMarkers)
        ? rawMarker
        : undefined;

    return marker
        ? { id, name, role, enabled, marker, content }
        : { id, name, role, enabled, content };
}

/** 规范化并清洗完整 AI 助手提示词预设对象（自然过滤遗留的 taskId / builtin 等废弃字段） */
export function normalizeAiPromptPreset(
    raw: unknown,
    options?: AiPresetNormalizeOptions
): AiPromptPreset | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    if (!Array.isArray(obj.entries)) {
        return null;
    }

    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const id = rawId && !FORBIDDEN_KEYS.has(rawId) ? rawId : generatePromptPresetId();
    const name =
        typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '未命名预设';
    const seenEntryIds = new Set<string>();
    const entries: AiPromptEntry[] = [];

    for (let i = 0; i < obj.entries.length; i += 1) {
        const normalized = normalizePromptEntry(obj.entries[i], i, options);
        if (!normalized) continue;
        let finalId = normalized.id;
        if (seenEntryIds.has(finalId)) {
            finalId = `${finalId}_${i + 1}`;
        }
        seenEntryIds.add(finalId);
        entries.push(finalId === normalized.id ? normalized : { ...normalized, id: finalId });
    }

    const params = sanitizePromptRequestParams(obj.params);
    const description =
        typeof obj.description === 'string' && obj.description.trim()
            ? obj.description.trim()
            : undefined;

    return {
        id,
        name,
        ...(description ? { description } : {}),
        params,
        entries,
    };
}

/** 按现行 Schema 规范化单能力模型连接配置，自然剔除代理及采样等遗留字段 */
function normalizeLlmChannelConfig(
    raw: unknown,
    fallback: LlmChannelConfig
): LlmChannelConfig {
    const obj =
        raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};

    const protocol: LlmProtocol =
        typeof obj.protocol === 'string' && LLM_PROTOCOL_SET.has(obj.protocol)
            ? (obj.protocol as LlmProtocol)
            : fallback.protocol;

    const cachedModels = Array.isArray(obj.cachedModels)
        ? obj.cachedModels
              .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
              .map((item) => item.trim())
        : [...fallback.cachedModels];

    const timeoutMs =
        typeof obj.timeoutMs === 'number' && Number.isFinite(obj.timeoutMs) && obj.timeoutMs > 0
            ? Math.min(600_000, Math.max(1000, Math.round(obj.timeoutMs)))
            : fallback.timeoutMs;

    return {
        enabled: typeof obj.enabled === 'boolean' ? obj.enabled : fallback.enabled,
        protocol,
        baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl : fallback.baseUrl,
        apiKey: typeof obj.apiKey === 'string' ? obj.apiKey : fallback.apiKey,
        model: typeof obj.model === 'string' ? obj.model : fallback.model,
        cachedModels,
        timeoutMs,
    };
}

/** 严格按现行 Schema 规范化 `settings.aiAssistant`，剔除所有历史废弃字段与悬空绑定 */
export function normalizeAiAssistantSettings(
    raw: unknown,
    defaults: AiAssistantSettings
): AiAssistantSettings {
    const obj =
        raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
    const rawChannels =
        obj.channels && typeof obj.channels === 'object' && !Array.isArray(obj.channels)
            ? (obj.channels as Record<string, unknown>)
            : {};

    const channels: Record<LlmCapability, LlmChannelConfig> = {
        text: normalizeLlmChannelConfig(rawChannels.text, defaults.channels.text),
        vision: normalizeLlmChannelConfig(rawChannels.vision, defaults.channels.vision),
    };

    const promptPresets: Record<string, AiPromptPreset> = {};
    if (obj.promptPresets && typeof obj.promptPresets === 'object' && !Array.isArray(obj.promptPresets)) {
        for (const [key, item] of Object.entries(obj.promptPresets)) {
            if (FORBIDDEN_KEYS.has(key) || !item || typeof item !== 'object') continue;
            const normalized = normalizeAiPromptPreset({
                ...(item as Record<string, unknown>),
                id: (item as Record<string, unknown>).id ?? key,
            });
            if (normalized) {
                promptPresets[normalized.id] = normalized;
            }
        }
    }

    const activePromptPresetIds: Record<string, string> = {};
    if (
        obj.activePromptPresetIds &&
        typeof obj.activePromptPresetIds === 'object' &&
        !Array.isArray(obj.activePromptPresetIds)
    ) {
        for (const [taskId, presetId] of Object.entries(obj.activePromptPresetIds)) {
            if (FORBIDDEN_KEYS.has(taskId) || typeof presetId !== 'string') continue;
            const cleanTaskId = taskId.trim();
            const cleanPresetId = presetId.trim();
            if (cleanTaskId && cleanPresetId && promptPresets[cleanPresetId]) {
                activePromptPresetIds[cleanTaskId] = cleanPresetId;
            }
        }
    }

    const taskEnabled: Record<string, boolean> = {};
    if (
        obj.taskEnabled &&
        typeof obj.taskEnabled === 'object' &&
        !Array.isArray(obj.taskEnabled)
    ) {
        for (const [taskId, flag] of Object.entries(obj.taskEnabled)) {
            if (FORBIDDEN_KEYS.has(taskId) || typeof flag !== 'boolean') continue;
            const cleanTaskId = taskId.trim();
            if (cleanTaskId) {
                taskEnabled[cleanTaskId] = flag;
            }
        }
    }

    const seededTaskIds: string[] = [];
    if (Array.isArray(obj.seededTaskIds)) {
        const seen = new Set<string>();
        for (const item of obj.seededTaskIds) {
            if (typeof item !== 'string') continue;
            const clean = item.trim();
            if (clean && !FORBIDDEN_KEYS.has(clean) && !seen.has(clean)) {
                seen.add(clean);
                seededTaskIds.push(clean);
            }
        }
    }

    return {
        channels,
        activePromptPresetIds,
        taskEnabled,
        promptPresets,
        seededTaskIds,
    };
}

export interface AiPresetCollectionPayload {
    readonly format: 'st-drawassistant-ai-presets';
    readonly version: 1;
    readonly exportedAt: string;
    readonly presets: readonly AiPromptPreset[];
}

/** 序列化单个或多个提示词预设为导出 JSON 文本 */
export function serializeAiPromptPresets(presets: readonly AiPromptPreset[]): string {
    const payload: AiPresetCollectionPayload = {
        format: 'st-drawassistant-ai-presets',
        version: 1,
        exportedAt: new Date().toISOString(),
        presets: presets.map((p) => ({
            ...p,
            params: { ...p.params },
            entries: p.entries.map((e) => ({ ...e })),
        })),
    };
    return JSON.stringify(payload, null, 2);
}

/** 解析单个预设对象或合集 JSON 导入文本 */
export function parseAiPromptPresetJson(
    rawText: string,
    options?: AiPresetNormalizeOptions
): AiPromptPreset[] {
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawText);
    } catch {
        throw new Error('提示词预设文件不是合法的 JSON 格式');
    }

    const candidates: unknown[] = [];
    if (Array.isArray(parsed)) {
        candidates.push(...parsed);
    } else if (parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.presets)) {
            candidates.push(...obj.presets);
        } else {
            candidates.push(obj);
        }
    }

    const results: AiPromptPreset[] = [];
    for (const item of candidates) {
        const preset = normalizeAiPromptPreset(item, options);
        if (preset) {
            results.push(preset);
        }
    }

    if (results.length === 0) {
        throw new Error('未在文件中识别到有效的 AI 助手提示词预设（请确认包含 entries 字段）');
    }
    return results;
}
