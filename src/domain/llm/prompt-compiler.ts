/**
 * AI 助手模块化提示词编译器 (`prompt-compiler.ts`)。
 *
 * @remarks
 * 纯领域函数，负责将模块化预设与运行时上下文编译为标准 `LlmMessage[]` 与预览明细：
 * 1. 按序扫描全部已启用条目，清理注释与 `{{task.*}}` 额外变量；
 * 2. 展开基础上下文占位标记（`schema_spec` / `task_instruction` / `reference_image`）与任务注册的扩展占位标记；
 * 3. 自动省略空文本与缺失上下文的占位条目，计算字符数与 Token 估算。
 */

import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    LlmContentPart,
    LlmMessage,
} from './types';
import { stripTemplateComments } from '../prompt/markup-parser';

export interface ReferenceImageInput {
    readonly mimeType: string;
    readonly base64: string;
    readonly dataUrl: string;
}

export interface PromptRuntimeContext {
    readonly schemaSpec?: string;
    readonly taskInstruction?: string;
    readonly referenceImage?: ReferenceImageInput;
    /** 调用方按注册占位标记名提供的运行时文本内容（如 `existing_archive` / `recent_floors`） */
    readonly markers?: Readonly<Record<string, string>>;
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
    readonly totalChars: number;
    readonly estimatedTokens: number;
    readonly imageCount: number;
    readonly omittedEmptyEntryIds: readonly string[];
}

const IMAGE_ESTIMATED_TOKENS = 258;
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

/** 快速估算文本与图片分片的总 Token 预算（启发式本地估算，无需外部词表） */
function estimatePromptTokens(text: string, imageCount = 0): number {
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

function buildTaskVariableTable(context: PromptRuntimeContext): Record<string, string> {
    const table: Record<string, string> = {};
    if (context.markers) {
        for (const [markerKey, markerVal] of Object.entries(context.markers)) {
            if (typeof markerVal === 'string' && markerVal) {
                table[`task.${markerKey}`] = markerVal;
            }
        }
    }
    const schemaVal = context.schemaSpec ?? context.markers?.schema_spec;
    if (schemaVal) table['task.schema_spec'] = schemaVal;
    const instructionVal = context.taskInstruction ?? context.markers?.task_instruction;
    if (instructionVal) table['task.instruction'] = instructionVal;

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

/** 替换 `{{task.xxx}}` 与已登记额外变量，并规范空行 */
function substituteTaskMacros(
    text: string,
    taskVars: Record<string, string>
): string {
    const replaced = text.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (match, key: string) => {
        const trimmed = key.trim();
        if (trimmed === 'marker_content') {
            return match;
        }
        if (trimmed in taskVars) {
            return taskVars[trimmed];
        }
        return match;
    });

    return replaced.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function resolveTextMarkerValue(
    marker: AiPromptMarkerType,
    context: PromptRuntimeContext
): string {
    if (marker === 'schema_spec') {
        return (context.schemaSpec ?? context.markers?.schema_spec ?? '').trim();
    }
    if (marker === 'task_instruction') {
        return (context.taskInstruction ?? context.markers?.task_instruction ?? '').trim();
    }
    const fromMarkers = context.markers?.[marker];
    return typeof fromMarkers === 'string' ? fromMarkers.trim() : '';
}

function compileSingleEntry(
    entry: AiPromptEntry,
    context: PromptRuntimeContext,
    taskVars: Record<string, string>
): { message: LlmMessage; preview: CompiledMessagePreview; charCount: number; hasImage: boolean } | null {
    const commentStripped = stripTemplateComments(entry.content || '');
    const processedText = substituteTaskMacros(commentStripped, taskVars);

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
        const compiled = compileSingleEntry(entry, context, taskVars);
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

    return {
        messages,
        previews,
        totalChars,
        estimatedTokens,
        imageCount,
        omittedEmptyEntryIds,
    };
}
