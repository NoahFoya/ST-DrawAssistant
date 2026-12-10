/**
 * SillyTavern (酒馆) Chat Completion 预设导入转换器 (`st-preset-importer.ts`)。
 *
 * @remarks
 * 将酒馆导出的对话预设 JSON 映射为 AI 助手的模块化 `AiPromptPreset`：
 * - 从 `prompt_order` 优先读取 `100001`（其次 `100000`）中的排列顺序与 `orderItem.enabled` 开关状态；
 * - 映射 `chatHistory` 占位符为 `options.chatHistoryMarker`（默认 `chat_history`，调用方亦可指定自定义标记名），对其余不支持的酒馆原生占位符自动停用并记录告警；
 * - 仅对 `injection_position === 1`（绝对深度）输出按序编排警告，`0` 视为正常顺序条；
 * - 转换 `temperature`、`openai_max_tokens` 与 `reasoning_effort`（`auto->default`、`min->low`）。
 */

import {
    generatePromptPresetId,
    isValidAiMessageRole,
    sanitizeSamplingOverride,
} from './prompt-preset';
import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptPreset,
    AiPromptSamplingOverride,
    AiTaskId,
    LlmReasoningEffort,
} from './types';

export interface StRawPromptItem {
    readonly identifier?: string;
    readonly name?: string;
    readonly role?: string;
    readonly content?: string;
    readonly enabled?: boolean;
    readonly marker?: boolean;
    readonly injection_position?: number;
    readonly injection_depth?: number;
}

export interface StRawOrderItem {
    readonly identifier?: string;
    readonly enabled?: boolean;
}

export interface StRawPromptOrderGroup {
    readonly character_id?: number | string;
    readonly order?: readonly StRawOrderItem[];
}

export interface StRawPresetDocument {
    readonly name?: string;
    readonly preset_name?: string;
    readonly temperature?: number;
    readonly openai_max_tokens?: number;
    readonly max_tokens?: number;
    readonly reasoning_effort?: string;
    readonly prompts?: readonly StRawPromptItem[];
    readonly prompt_order?: readonly StRawPromptOrderGroup[];
}

export interface StPresetImportStats {
    readonly totalEntries: number;
    readonly enabledEntries: number;
    readonly mappedMarkers: number;
    readonly disabledUnsupportedMarkers: number;
    readonly depthPositionWarnings: number;
}

export interface StPresetImportResult {
    readonly preset: AiPromptPreset;
    readonly warnings: readonly string[];
    readonly stats: StPresetImportStats;
}

const VALID_EFFORTS = new Set<string>(['default', 'none', 'low', 'medium', 'high', 'max']);

function mapStReasoningEffort(
    rawEffort: unknown,
    warnings: string[]
): LlmReasoningEffort | undefined {
    if (typeof rawEffort !== 'string' || !rawEffort.trim()) {
        return undefined;
    }
    const lower = rawEffort.trim().toLowerCase();
    if (lower === 'auto') {
        return 'default';
    }
    if (lower === 'min') {
        return 'low';
    }
    if (VALID_EFFORTS.has(lower)) {
        return lower as LlmReasoningEffort;
    }
    warnings.push(`未识别的酒馆推理强度 "${rawEffort}"，已映射为「默认」`);
    return 'default';
}

function selectPromptOrder(
    groups: readonly StRawPromptOrderGroup[] | undefined
): readonly StRawOrderItem[] | null {
    if (!Array.isArray(groups) || groups.length === 0) {
        return null;
    }
    const findByCharId = (targetId: string) =>
        groups.find((g) => g && String(g.character_id) === targetId && Array.isArray(g.order));

    const prefer100001 = findByCharId('100001');
    if (prefer100001?.order) return prefer100001.order;

    const fallback100000 = findByCharId('100000');
    if (fallback100000?.order) return fallback100000.order;

    for (let i = groups.length - 1; i >= 0; i -= 1) {
        const g = groups[i];
        if (g && Array.isArray(g.order) && g.order.length > 0) {
            return g.order;
        }
    }
    return null;
}

function convertStPromptItem(
    raw: StRawPromptItem,
    effectiveEnabled: boolean,
    index: number,
    usedIds: Set<string>,
    warnings: string[],
    counters: {
        mappedMarkers: number;
        disabledUnsupportedMarkers: number;
        depthPositionWarnings: number;
    },
    chatHistoryMarker: string
): AiPromptEntry {
    const rawId = typeof raw.identifier === 'string' && raw.identifier.trim()
        ? raw.identifier.trim()
        : `st_entry_${index + 1}`;

    let id = rawId;
    if (usedIds.has(id)) {
        id = `${rawId}_${index + 1}`;
    }
    usedIds.add(id);

    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : rawId;
    const role: AiMessageRole = isValidAiMessageRole(raw.role) ? raw.role : 'system';
    const content = typeof raw.content === 'string' ? raw.content : '';

    if (raw.injection_position === 1) {
        counters.depthPositionWarnings += 1;
        const depthDesc =
            typeof raw.injection_depth === 'number' ? ` (@D${raw.injection_depth})` : '';
        warnings.push(
            `条目「${name}」在酒馆预设中设为绝对深度插入${depthDesc}，导入后已改为按消息顺序编排`
        );
    }

    if (raw.marker === true) {
        if (rawId === 'chatHistory') {
            counters.mappedMarkers += 1;
            return {
                id,
                name,
                role,
                enabled: effectiveEnabled,
                marker: chatHistoryMarker,
                content,
            };
        }
        counters.disabledUnsupportedMarkers += 1;
        warnings.push(`暂不支持的酒馆原生占位标记 "${rawId}"（「${name}」），已自动停用`);
        return {
            id,
            name,
            role,
            enabled: false,
            content,
        };
    }

    return {
        id,
        name,
        role,
        enabled: effectiveEnabled,
        content,
    };
}

/** 解析 SillyTavern 对话预设 JSON 并转换为 AI 助手预设结构 */
export function importSillyTavernPreset(
    rawInput: unknown,
    options: {
        readonly taskId: AiTaskId;
        readonly presetName?: string;
        readonly chatHistoryMarker?: string;
    }
): StPresetImportResult {
    let parsed: unknown = rawInput;
    if (typeof rawInput === 'string') {
        try {
            parsed = JSON.parse(rawInput);
        } catch {
            throw new Error('酒馆预设文件不是合法的 JSON 格式');
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('酒馆预设格式无效：根节点必须是 JSON 对象');
    }

    const doc = parsed as StRawPresetDocument;
    if (!Array.isArray(doc.prompts) || doc.prompts.length === 0) {
        throw new Error('未在文件中找到酒馆提示词列表 (prompts)');
    }

    const warnings: string[] = [];
    const counters = {
        mappedMarkers: 0,
        disabledUnsupportedMarkers: 0,
        depthPositionWarnings: 0,
    };

    const promptMap = new Map<string, StRawPromptItem>();
    const unkeyedPrompts: StRawPromptItem[] = [];
    for (const item of doc.prompts) {
        if (!item || typeof item !== 'object') continue;
        const id = typeof item.identifier === 'string' ? item.identifier.trim() : '';
        if (id && !promptMap.has(id)) {
            promptMap.set(id, item);
        } else {
            unkeyedPrompts.push(item);
        }
    }

    const selectedOrder = selectPromptOrder(doc.prompt_order);
    const orderedPairs: Array<{ item: StRawPromptItem; enabled: boolean }> = [];
    const consumedIdentifiers = new Set<string>();

    if (selectedOrder) {
        for (const orderItem of selectedOrder) {
            if (!orderItem || typeof orderItem.identifier !== 'string') continue;
            const id = orderItem.identifier.trim();
            const rawPrompt = promptMap.get(id);
            if (!rawPrompt) continue;
            consumedIdentifiers.add(id);
            const effectiveEnabled =
                typeof orderItem.enabled === 'boolean'
                    ? orderItem.enabled
                    : rawPrompt.enabled !== false;
            orderedPairs.push({ item: rawPrompt, enabled: effectiveEnabled });
        }

        let extraDisabledCount = 0;
        for (const [id, rawPrompt] of promptMap.entries()) {
            if (!consumedIdentifiers.has(id)) {
                orderedPairs.push({ item: rawPrompt, enabled: false });
                extraDisabledCount += 1;
            }
        }
        for (const item of unkeyedPrompts) {
            orderedPairs.push({ item, enabled: false });
            extraDisabledCount += 1;
        }
        if (extraDisabledCount > 0) {
            warnings.push(`有 ${extraDisabledCount} 条未列入 prompt_order 的条目，已按停用状态追加到末尾`);
        }
    } else {
        for (const item of doc.prompts) {
            if (!item || typeof item !== 'object') continue;
            orderedPairs.push({ item, enabled: item.enabled !== false });
        }
    }

    const chatHistoryMarker = (options.chatHistoryMarker || '').trim() || 'chat_history';
    const usedIds = new Set<string>();
    const entries: AiPromptEntry[] = orderedPairs.map((pair, idx) =>
        convertStPromptItem(pair.item, pair.enabled, idx, usedIds, warnings, counters, chatHistoryMarker)
    );

    const reasoningEffort = mapStReasoningEffort(doc.reasoning_effort, warnings);
    const maxTokens =
        typeof doc.openai_max_tokens === 'number'
            ? doc.openai_max_tokens
            : typeof doc.max_tokens === 'number'
              ? doc.max_tokens
              : undefined;

    const sampling: AiPromptSamplingOverride | undefined = sanitizeSamplingOverride({
        temperature: doc.temperature,
        maxTokens,
        reasoningEffort,
    });

    const resolvedName =
        (options.presetName || '').trim() ||
        (typeof doc.name === 'string' && doc.name.trim()) ||
        (typeof doc.preset_name === 'string' && doc.preset_name.trim()) ||
        '导入的酒馆预设';

    const preset: AiPromptPreset = {
        id: generatePromptPresetId(options.taskId),
        name: resolvedName,
        taskId: options.taskId,
        builtin: false,
        ...(sampling ? { sampling } : {}),
        entries,
    };

    const enabledEntries = entries.filter((e) => e.enabled).length;

    return {
        preset,
        warnings,
        stats: {
            totalEntries: entries.length,
            enabledEntries,
            mappedMarkers: counters.mappedMarkers,
            disabledUnsupportedMarkers: counters.disabledUnsupportedMarkers,
            depthPositionWarnings: counters.depthPositionWarnings,
        },
    };
}
