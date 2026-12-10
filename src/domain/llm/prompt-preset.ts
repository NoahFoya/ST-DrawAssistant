/**
 * AI 助手模块化提示词预设结构规范、分组解析与集合序列化工具。
 *
 * @remarks
 * 纯领域模块（无 DOM / 存储 / 网络依赖）：
 * - 解析 `[分组] 名称 [单选]` / `[多选]` 命名约定；
 * - 提供不可变的条目 `[单选]` 同组互斥切换与排序纯函数；
 * - 校验并解析单个及批量 AI 助手提示词预设 JSON 导入文本。
 */

import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    AiPromptSamplingOverride,
    AiTaskId,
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

const AI_MESSAGE_ROLE_SET = new Set<string>(AI_MESSAGE_ROLES);
const REASONING_EFFORT_SET = new Set<string>(['default', 'none', 'low', 'medium', 'high', 'max']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface AiPresetNormalizeOptions {
    readonly allowedTaskIds?: ReadonlySet<string>;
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

/** 生成不冲突的提示词预设唯一 ID */
export function generatePromptPresetId(taskId: AiTaskId): string {
    const rand = Math.random().toString(36).slice(2, 7);
    return `${taskId}_custom_${Date.now().toString(36)}_${rand}`;
}

/** 规范化采样参数覆盖配置 */
export function sanitizeSamplingOverride(
    raw: unknown
): AiPromptSamplingOverride | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const next: {
        temperature?: number;
        maxTokens?: number;
        reasoningEffort?: LlmReasoningEffort;
    } = {};

    if (typeof obj.temperature === 'number' && Number.isFinite(obj.temperature)) {
        next.temperature = Math.min(2, Math.max(0, Number(obj.temperature.toFixed(2))));
    }
    if (typeof obj.maxTokens === 'number' && Number.isFinite(obj.maxTokens)) {
        next.maxTokens = Math.min(65536, Math.max(128, Math.round(obj.maxTokens)));
    }
    if (typeof obj.reasoningEffort === 'string' && REASONING_EFFORT_SET.has(obj.reasoningEffort)) {
        next.reasoningEffort = obj.reasoningEffort as LlmReasoningEffort;
    }

    return Object.keys(next).length > 0 ? next : undefined;
}

export function isValidAiTaskId(
    value: unknown,
    allowedTaskIds?: ReadonlySet<string>
): value is AiTaskId {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) return false;
    return allowedTaskIds ? allowedTaskIds.has(trimmed) : true;
}

export function isValidAiMessageRole(value: unknown): value is AiMessageRole {
    return typeof value === 'string' && AI_MESSAGE_ROLE_SET.has(value);
}

export function isValidAiPromptMarker(
    value: unknown,
    allowedMarkers?: ReadonlySet<string>
): value is AiPromptMarkerType {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'none' || FORBIDDEN_KEYS.has(trimmed)) return false;
    return allowedMarkers ? allowedMarkers.has(trimmed) : true;
}

/** 规范化并清洗单条提示词条目 */
export function normalizePromptEntry(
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

/** 规范化并清洗完整 AI 助手提示词预设对象 */
export function normalizeAiPromptPreset(
    raw: unknown,
    fallbackTaskId?: AiTaskId,
    options?: AiPresetNormalizeOptions
): AiPromptPreset | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const obj = raw as Record<string, unknown>;
    const taskId = isValidAiTaskId(obj.taskId, options?.allowedTaskIds)
        ? obj.taskId.trim()
        : fallbackTaskId;
    if (!taskId) {
        return null;
    }

    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const id =
        rawId && !FORBIDDEN_KEYS.has(rawId) ? rawId : generatePromptPresetId(taskId);
    const name =
        typeof obj.name === 'string' && obj.name.trim() ? obj.name.trim() : '未命名预设';
    const rawEntries = Array.isArray(obj.entries) ? obj.entries : [];
    const seenEntryIds = new Set<string>();
    const entries: AiPromptEntry[] = [];

    for (let i = 0; i < rawEntries.length; i += 1) {
        const normalized = normalizePromptEntry(rawEntries[i], i, options);
        if (!normalized) continue;
        let finalId = normalized.id;
        if (seenEntryIds.has(finalId)) {
            finalId = `${finalId}_${i + 1}`;
        }
        seenEntryIds.add(finalId);
        entries.push(finalId === normalized.id ? normalized : { ...normalized, id: finalId });
    }

    const sampling = sanitizeSamplingOverride(obj.sampling);
    const description =
        typeof obj.description === 'string' && obj.description.trim()
            ? obj.description.trim()
            : undefined;
    const builtin = obj.builtin === true ? true : undefined;

    return {
        id,
        name,
        taskId,
        ...(builtin ? { builtin: true } : {}),
        ...(description ? { description } : {}),
        ...(sampling ? { sampling } : {}),
        entries,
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
            entries: p.entries.map((e) => ({ ...e })),
        })),
    };
    return JSON.stringify(payload, null, 2);
}

/** 解析单个预设对象或合集 JSON 导入文本 */
export function parseAiPromptPresetJson(
    rawText: string,
    fallbackTaskId?: AiTaskId,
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
        const preset = normalizeAiPromptPreset(item, fallbackTaskId, options);
        if (preset) {
            results.push(preset);
        }
    }

    if (results.length === 0) {
        throw new Error('未在文件中识别到有效的 AI 助手提示词预设（请确认包含 entries 字段）');
    }
    return results;
}
