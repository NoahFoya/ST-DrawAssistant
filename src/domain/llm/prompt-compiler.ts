/**
 * AI 助手模块化提示词编译器 (`prompt-compiler.ts`)。
 *
 * @remarks
 * 纯领域函数，负责将模块化预设与运行时上下文编译为标准 `LlmMessage[]` 与预览明细：
 * 1. 按序扫描全部已启用条目，先剥离 `{{// ... }}` 注释，再顺序求值 `{{setvar::k::v}}` 并清理指令；
 * 2. 展开 `{{getvar::k}}`、`{{task.*}}` 及额外变量；
 * 3. 展开 8 类动态占位标记（7 类文本标记与 `reference_image` 多模态图片分片）；
 * 4. 过滤空文本与缺少上下文的占位条目，计算字符数与 Token 估算预算。
 */

import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    LlmContentPart,
    LlmMessage,
} from './types';

export interface ReferenceImageInput {
    readonly mimeType: string;
    readonly base64: string;
    readonly dataUrl: string;
}

export interface PromptRuntimeContext {
    readonly schemaSpec?: string;
    readonly existingArchive?: string;
    readonly sessionMaterials?: string;
    readonly recentFloors?: string;
    readonly recentChanges?: string;
    readonly cardInfo?: string;
    readonly taskInstruction?: string;
    readonly referenceImage?: ReferenceImageInput;
    /** 自定义变量或 `task.*` 变量补充映射（如 `task.note`、`user`、`char`） */
    readonly extraVars?: Readonly<Record<string, string>>;
}

export interface CompiledMessagePreview {
    readonly entryId: string;
    readonly entryName: string;
    readonly role: AiMessageRole;
    readonly marker?: AiPromptMarkerType;
    readonly textPreview: string;
    readonly hasImage: boolean;
    readonly estimatedTokens: number;
}

export interface CompilePromptResult {
    readonly messages: readonly LlmMessage[];
    readonly previews: readonly CompiledMessagePreview[];
    readonly resolvedVariables: Readonly<Record<string, string>>;
    readonly totalChars: number;
    readonly estimatedTokens: number;
    readonly imageCount: number;
    readonly omittedEmptyEntryIds: readonly string[];
}

const IMAGE_ESTIMATED_TOKENS = 258;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

/** 快速估算文本与图片分片的总 Token 预算（启发式本地估算，无需外部词表） */
export function estimatePromptTokens(text: string, imageCount = 0): number {
    const cleaned = text || '';
    let cjkCount = 0;
    if (cleaned) {
        const matches = cleaned.match(CJK_CHAR_RE);
        cjkCount = matches ? matches.length : 0;
    }
    const otherCount = Math.max(0, cleaned.length - cjkCount);
    const textTokens = cleaned ? Math.max(1, Math.ceil(cjkCount * 1.2 + otherCount / 4)) : 0;
    return textTokens + Math.max(0, imageCount) * IMAGE_ESTIMATED_TOKENS;
}

/** 剥离所有 `{{// ... }}` 多行或行内注释，支持注释内嵌套 `{{...}}` 花括号 */
export function stripMacroComments(input: string): string {
    if (!input || !input.includes('{{//')) {
        return input;
    }

    let result = '';
    let idx = 0;
    while (idx < input.length) {
        const start = input.indexOf('{{//', idx);
        if (start === -1) {
            result += input.slice(idx);
            break;
        }
        result += input.slice(idx, start);

        let depth = 1;
        let cursor = start + 4;
        while (cursor < input.length && depth > 0) {
            if (input[cursor] === '{' && input[cursor + 1] === '{') {
                depth += 1;
                cursor += 2;
            } else if (input[cursor] === '}' && input[cursor + 1] === '}') {
                depth -= 1;
                cursor += 2;
            } else {
                cursor += 1;
            }
        }
        idx = cursor;
    }

    return result;
}

/** 扫描并执行 `{{setvar::k::v}}`（先求值内部 `getvar`），并移除指令本身 */
function applySetVarMacros(text: string, varMap: Map<string, string>): string {
    if (!text || !text.includes('{{setvar::')) {
        return text;
    }

    let result = '';
    let idx = 0;
    while (idx < text.length) {
        const start = text.indexOf('{{setvar::', idx);
        if (start === -1) {
            result += text.slice(idx);
            break;
        }
        result += text.slice(idx, start);

        let depth = 1;
        let cursor = start + 2;
        while (cursor < text.length && depth > 0) {
            if (text[cursor] === '{' && text[cursor + 1] === '{') {
                depth += 1;
                cursor += 2;
            } else if (text[cursor] === '}' && text[cursor + 1] === '}') {
                depth -= 1;
                cursor += 2;
            } else {
                cursor += 1;
            }
        }

        if (depth === 0) {
            const inner = text.slice(start + 2, cursor - 2);
            const firstSep = inner.indexOf('::');
            const secondSep = firstSep === -1 ? -1 : inner.indexOf('::', firstSep + 2);
            if (secondSep !== -1) {
                const key = inner.slice(firstSep + 2, secondSep).trim();
                const rawVal = inner.slice(secondSep + 2);
                const resolvedVal = rawVal.replace(/\{\{getvar::([^}]+)\}\}/g, (_m, gKey) => {
                    return varMap.get(String(gKey).trim()) ?? '';
                });
                if (key) {
                    varMap.set(key, resolvedVal);
                }
            }
            idx = cursor;
        } else {
            // 未闭合宏按原样保留，避免截断后文
            result += text.slice(start);
            break;
        }
    }

    return result;
}

function buildTaskVariableTable(context: PromptRuntimeContext): Record<string, string> {
    const table: Record<string, string> = {};
    if (context.schemaSpec) table['task.schema_spec'] = context.schemaSpec;
    if (context.existingArchive) table['task.existing_archive'] = context.existingArchive;
    if (context.sessionMaterials) table['task.session_materials'] = context.sessionMaterials;
    if (context.recentFloors) table['task.recent_floors'] = context.recentFloors;
    if (context.recentChanges) table['task.recent_changes'] = context.recentChanges;
    if (context.cardInfo) table['task.card_info'] = context.cardInfo;
    if (context.taskInstruction) table['task.instruction'] = context.taskInstruction;

    if (context.extraVars) {
        for (const [k, v] of Object.entries(context.extraVars)) {
            if (typeof v !== 'string') continue;
            table[k] = v;
            if (!k.startsWith('task.')) {
                table[`task.${k}`] = v;
            }
        }
    }
    return table;
}

/** 替换 `{{getvar::k}}`、`{{task.xxx}}` 与已登记额外变量，并规范空行 */
function substituteEntryMacros(
    text: string,
    varMap: Map<string, string>,
    taskVars: Record<string, string>
): string {
    const step1 = applySetVarMacros(text, varMap);
    const step2 = step1.replace(/\{\{getvar::([^}]+)\}\}/g, (_m, key) => {
        return varMap.get(String(key).trim()) ?? '';
    });
    const step3 = step2.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, key: string) => {
        const trimmed = key.trim();
        if (trimmed === 'marker_content') {
            return match;
        }
        if (trimmed in taskVars) {
            return taskVars[trimmed];
        }
        return match;
    });

    return step3.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function resolveTextMarkerValue(
    marker: Exclude<AiPromptMarkerType, 'reference_image'>,
    context: PromptRuntimeContext
): string {
    switch (marker) {
        case 'schema_spec':
            return (context.schemaSpec ?? '').trim();
        case 'existing_archive':
            return (context.existingArchive ?? '').trim();
        case 'session_materials':
            return (context.sessionMaterials ?? '').trim();
        case 'recent_floors':
            return (context.recentFloors ?? '').trim();
        case 'recent_changes':
            return (context.recentChanges ?? '').trim();
        case 'card_info':
            return (context.cardInfo ?? '').trim();
        case 'task_instruction':
            return (context.taskInstruction ?? '').trim();
    }
}

function compileSingleEntry(
    entry: AiPromptEntry,
    context: PromptRuntimeContext,
    varMap: Map<string, string>,
    taskVars: Record<string, string>
): { message: LlmMessage; preview: CompiledMessagePreview; charCount: number; hasImage: boolean } | null {
    const commentStripped = stripMacroComments(entry.content || '');
    const processedText = substituteEntryMacros(commentStripped, varMap, taskVars);

    if (entry.marker === 'reference_image') {
        const cleanCaption = processedText.replace(/\{\{marker_content\}\}/g, '').trim();
        const img = context.referenceImage;
        if (!img && !cleanCaption) {
            return null;
        }
        if (!img) {
            const tokens = estimatePromptTokens(cleanCaption, 0);
            return {
                message: { role: entry.role, content: cleanCaption },
                preview: {
                    entryId: entry.id,
                    entryName: entry.name,
                    role: entry.role,
                    marker: entry.marker,
                    textPreview: cleanCaption,
                    hasImage: false,
                    estimatedTokens: tokens,
                },
                charCount: cleanCaption.length,
                hasImage: false,
            };
        }

        const parts: LlmContentPart[] = [];
        if (cleanCaption) {
            parts.push({ type: 'text', text: cleanCaption });
        }
        parts.push({
            type: 'image',
            mimeType: img.mimeType,
            base64: img.base64,
            dataUrl: img.dataUrl,
        });
        const previewText = cleanCaption
            ? `${cleanCaption}\n[参考图: ${img.mimeType}]`
            : `[参考图: ${img.mimeType}]`;
        const tokens = estimatePromptTokens(cleanCaption, 1);

        return {
            message: { role: entry.role, content: parts },
            preview: {
                entryId: entry.id,
                entryName: entry.name,
                role: entry.role,
                marker: entry.marker,
                textPreview: previewText,
                hasImage: true,
                estimatedTokens: tokens,
            },
            charCount: cleanCaption.length,
            hasImage: true,
        };
    }

    if (entry.marker) {
        const markerVal = resolveTextMarkerValue(entry.marker, context);
        if (!markerVal) {
            // 动态占位上下文为空时整条省略，避免留下孤立包装标签
            return null;
        }
        let finalContent: string;
        if (processedText.includes('{{marker_content}}')) {
            finalContent = processedText.replace(/\{\{marker_content\}\}/g, markerVal).trim();
        } else if (processedText) {
            finalContent = `${processedText}\n${markerVal}`.trim();
        } else {
            finalContent = markerVal;
        }
        if (!finalContent) {
            return null;
        }
        const tokens = estimatePromptTokens(finalContent, 0);
        return {
            message: { role: entry.role, content: finalContent },
            preview: {
                entryId: entry.id,
                entryName: entry.name,
                role: entry.role,
                marker: entry.marker,
                textPreview: finalContent,
                hasImage: false,
                estimatedTokens: tokens,
            },
            charCount: finalContent.length,
            hasImage: false,
        };
    }

    const plainText = processedText.replace(/\{\{marker_content\}\}/g, '').trim();
    if (!plainText) {
        return null;
    }

    const tokens = estimatePromptTokens(plainText, 0);
    return {
        message: { role: entry.role, content: plainText },
        preview: {
            entryId: entry.id,
            entryName: entry.name,
            role: entry.role,
            textPreview: plainText,
            hasImage: false,
            estimatedTokens: tokens,
        },
        charCount: plainText.length,
        hasImage: false,
    };
}

/** 将模块化提示词预设编译为标准多轮消息序列与 Token 估算明细 */
export function compilePromptPreset(
    preset: AiPromptPreset,
    context: PromptRuntimeContext = {}
): CompilePromptResult {
    const varMap = new Map<string, string>();
    const taskVars = buildTaskVariableTable(context);

    const messages: LlmMessage[] = [];
    const previews: CompiledMessagePreview[] = [];
    const omittedEmptyEntryIds: string[] = [];
    let totalChars = 0;
    let estimatedTokens = 0;
    let imageCount = 0;

    for (const entry of preset.entries) {
        if (!entry.enabled) {
            continue;
        }
        const compiled = compileSingleEntry(entry, context, varMap, taskVars);
        if (!compiled) {
            omittedEmptyEntryIds.push(entry.id);
            continue;
        }
        messages.push(compiled.message);
        previews.push(compiled.preview);
        totalChars += compiled.charCount;
        estimatedTokens += compiled.preview.estimatedTokens;
        if (compiled.hasImage) {
            imageCount += 1;
        }
    }

    const resolvedVariables: Record<string, string> = {};
    for (const [k, v] of varMap.entries()) {
        resolvedVariables[k] = v;
    }

    return {
        messages,
        previews,
        resolvedVariables,
        totalChars,
        estimatedTokens,
        imageCount,
        omittedEmptyEntryIds,
    };
}
