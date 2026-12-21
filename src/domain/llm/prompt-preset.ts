/**
 * AI 助手模块化提示词预设数据规范、参数清洗与校验工具。
 *
 * @remarks
 * 纯领域模块（无 DOM / 存储 / 网络依赖）：
 * - 提供提示词条目启停切换与不可变重排；
 * - 规范化 `AiPromptRequestParams`、`AiPromptPresetData` 及 `AiAssistantSettings`；
 * - 提供面向 `PresetCatalogRegistry` 的数据校验器 (`validateAiPromptPresetPayload`)。
 */

import { AppValidationError } from '../errors';
import type {
    AiAssistantSettings,
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerEntry,
    AiPromptMarkerType,
    AiPromptPresetData,
    AiPromptRequestParams,
    AiPromptTextEntry,
    LlmCapability,
    LlmChannelConfig,
    LlmProtocol,
    LlmReasoningEffort,
} from './types';

/** 判断条目是否为动态上下文占位槽 */
export function isAiPromptMarkerEntry(entry: AiPromptEntry): entry is AiPromptMarkerEntry {
    return entry.kind === 'marker';
}

/** 判断条目是否为普通静态提示词块 */
export function isAiPromptTextEntry(entry: AiPromptEntry): entry is AiPromptTextEntry {
    return entry.kind === 'prompt';
}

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
    maxTokens: 8192,
    reasoningEffort: 'high',
});

/** 默认 `schema_spec` 动态占位外层包装模板 */
export const DEFAULT_SCHEMA_SPEC_WRAPPER = '<schema_spec>\n{{marker_content}}\n</schema_spec>';

const AI_MESSAGE_ROLE_SET = new Set<string>(AI_MESSAGE_ROLES);
const LLM_PROTOCOL_SET = new Set<string>(['openai_compatible', 'gemini_native']);
const REASONING_EFFORT_SET = new Set<string>(['default', 'none', 'low', 'medium', 'high', 'max']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface AiPresetNormalizeOptions {
    readonly allowedMarkers?: ReadonlySet<string>;
}

/** 切换单条提示词条目开关 */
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
    return entries.map((item) =>
        item.id === entryId ? { ...item, enabled: resolvedEnabled } : { ...item }
    );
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

/**
 * 按唯一性约束向预设条目列表末尾追加一个上下文占位槽。
 * 若预设中已存在相同 `marker` 的占位槽，则拒绝重复插入并返回 `duplicate: true`。
 */
export function insertUniquePromptMarker(
    entries: readonly AiPromptEntry[],
    input: {
        readonly id?: string;
        readonly marker: AiPromptMarkerType;
        readonly role?: AiMessageRole;
        readonly enabled?: boolean;
        readonly wrapper?: string;
    }
): {
    readonly entries: AiPromptEntry[];
    readonly inserted: AiPromptMarkerEntry | null;
    readonly duplicate: boolean;
} {
    const cleanMarker = (input.marker || '').trim();
    if (!cleanMarker || cleanMarker === 'none' || FORBIDDEN_KEYS.has(cleanMarker)) {
        return {
            entries: entries.map((item) => ({ ...item })),
            inserted: null,
            duplicate: false,
        };
    }

    const exists = entries.some(
        (item) => item.kind === 'marker' && item.marker === cleanMarker
    );
    if (exists) {
        return {
            entries: entries.map((item) => ({ ...item })),
            inserted: null,
            duplicate: true,
        };
    }

    const rawId = (input.id || '').trim();
    const id =
        rawId && !FORBIDDEN_KEYS.has(rawId) ? rawId : generatePromptEntryId('marker');
    const wrapper =
        typeof input.wrapper === 'string' && input.wrapper.length > 0
            ? input.wrapper
            : undefined;
    const inserted: AiPromptMarkerEntry = {
        id,
        kind: 'marker',
        marker: cleanMarker,
        role: input.role ?? 'user',
        enabled: input.enabled ?? true,
        ...(wrapper !== undefined ? { wrapper } : {}),
    };

    return {
        entries: [...entries.map((item) => ({ ...item })), inserted],
        inserted,
        duplicate: false,
    };
}

/** 不可变复制一条静态提示词块（拒绝复制占位槽以保持预设内占位符唯一性） */
export function duplicatePromptTextEntry(
    entries: readonly AiPromptEntry[],
    entryId: string
): {
    readonly entries: AiPromptEntry[];
    readonly copied: AiPromptTextEntry | null;
} {
    const idx = entries.findIndex((item) => item.id === entryId);
    if (idx === -1) {
        return { entries: entries.map((item) => ({ ...item })), copied: null };
    }
    const target = entries[idx];
    if (target.kind !== 'prompt') {
        return { entries: entries.map((item) => ({ ...item })), copied: null };
    }

    const copied: AiPromptTextEntry = {
        ...target,
        id: generatePromptEntryId('entry'),
        name: `${target.name} (副本)`,
    };
    const next = entries.map((item) => ({ ...item }));
    next.splice(idx + 1, 0, copied);
    return { entries: next, copied };
}

/** 构建与具体任务解耦的空白预设数据（仅含基础系统提示条目，不预设强制占位槽） */
export function createBlankAiPromptPresetData(options?: {
    readonly starterEntryName?: string;
}): AiPromptPresetData {
    return {
        params: { ...DEFAULT_AI_PROMPT_PARAMS },
        entries: [
            {
                id: generatePromptEntryId('entry'),
                kind: 'prompt',
                name: options?.starterEntryName?.trim() || '系统角色定位',
                role: 'system',
                enabled: true,
                content: '',
            },
        ],
    };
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

/** 规范化并清洗单条提示词条目（严格区分 prompt 与 marker 两类强类型结构） */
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
    const role: AiMessageRole = isValidAiMessageRole(obj.role) ? obj.role : 'system';
    const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : true;

    if (obj.kind === 'marker') {
        const rawMarker = typeof obj.marker === 'string' ? obj.marker.trim() : '';
        if (!isValidAiPromptMarker(rawMarker, options?.allowedMarkers)) {
            return null;
        }
        const rawWrapper = typeof obj.wrapper === 'string' ? obj.wrapper : '';
        return rawWrapper
            ? { id, kind: 'marker', marker: rawMarker, role, enabled, wrapper: rawWrapper }
            : { id, kind: 'marker', marker: rawMarker, role, enabled };
    }

    if (obj.kind === 'prompt') {
        const name = typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : id;
        const content = typeof obj.content === 'string' ? obj.content : '';
        return { id, kind: 'prompt', name, role, enabled, content };
    }

    return null;
}

/** 规范化并清洗 AI 助手提示词预设数据（按 `marker` 在预设内去重以保证唯一性） */
export function normalizeAiPromptPresetData(
    raw: unknown,
    options?: AiPresetNormalizeOptions
): AiPromptPresetData | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    if (!Array.isArray(obj.entries)) {
        return null;
    }

    const seenEntryIds = new Set<string>();
    const seenMarkers = new Set<string>();
    const entries: AiPromptEntry[] = [];

    for (let i = 0; i < obj.entries.length; i += 1) {
        const normalized = normalizePromptEntry(obj.entries[i], i, options);
        if (!normalized) continue;
        if (normalized.kind === 'marker') {
            if (seenMarkers.has(normalized.marker)) {
                continue;
            }
            seenMarkers.add(normalized.marker);
        }
        let finalId = normalized.id;
        if (seenEntryIds.has(finalId)) {
            finalId = `${finalId}_${i + 1}`;
        }
        seenEntryIds.add(finalId);
        entries.push(finalId === normalized.id ? normalized : { ...normalized, id: finalId });
    }

    const params = sanitizePromptRequestParams(obj.params);
    return {
        params,
        entries,
    };
}

/** 校验 `ai_prompts` 分类导入/保存数据结构（拒绝其他分类误导入及缺失 `entries` 的非法对象） */
export function validateAiPromptPresetPayload(
    data: Record<string, unknown>
): AppValidationError | null {
    if (
        'workflow' in data ||
        'parts' in data ||
        'positivePrefix' in data ||
        'positiveSuffix' in data ||
        'characterTemplate' in data ||
        'charStartTag' in data ||
        ('accent' in data && 'bgPrimary' in data) ||
        'samplerName' in data ||
        'baseModel' in data
    ) {
        return new AppValidationError('导入文件属于其他类别预设，与「AI 助手提示词」不兼容');
    }
    if (!Array.isArray(data.entries)) {
        return new AppValidationError('AI 助手提示词预设格式错误：缺少有效的 entries 条目数组');
    }
    const normalized = normalizeAiPromptPresetData(data);
    if (!normalized) {
        return new AppValidationError('AI 助手提示词预设格式错误：无法解析 entries 条目列表');
    }
    if (data.entries.length > 0 && normalized.entries.length === 0) {
        return new AppValidationError('AI 助手提示词预设格式错误：未包含任何合法的 prompt 或 marker 条目');
    }
    return null;
}

/** 按现行结构规范化单能力模型连接配置，仅保留现行字段 */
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

/** 严格按现行结构规范化 `settings.aiAssistant`，仅保留连接通道、任务绑定与任务开关 */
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
            if (cleanTaskId && cleanPresetId) {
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

    return {
        channels,
        activePromptPresetIds,
        taskEnabled,
    };
}
