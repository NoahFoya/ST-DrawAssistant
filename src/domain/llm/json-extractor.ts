/**
 * 大模型文本响应 JSON 提取器 (`json-extractor.ts`)。
 *
 * @remarks
 * 在解析结构化输出前优先剥离思考标签与模板/HTML 注释，随后依次尝试：
 * 1. 容器 XML 标签（如 `<archive_ops>...</archive_ops>`、`<archive_result>...</archive_result>`）；
 * 2. Markdown 代码围栏（```` ```json ... ``` ```` 或 ```` ``` ... ``` ````）；
 * 3. 全文扫描首个可合法解析的完整平衡 JSON 对象 `{...}` 或数组 `[...]`。
 */

import { stripThinkingAndComments } from '../prompt/markup-parser';

/** JSON 提取结果 */
export type JsonExtractResult<T = unknown> =
    | {
          readonly ok: true;
          readonly data: T;
          readonly rawJson: string;
          readonly source: 'container' | 'fence' | 'scan';
      }
    | {
          readonly ok: false;
          readonly error: string;
      };

export interface ExtractJsonOptions {
    /** 优先匹配的 XML 容器标签名列表，默认 `['archive_ops', 'archive_result']` */
    readonly containerTags?: readonly string[];
}

const DEFAULT_CONTAINER_TAGS = ['archive_ops', 'archive_result'] as const;

/**
 * 在字符串中从左至右寻找首个闭合且可通过 `JSON.parse` 解析的平衡 JSON 对象/数组。
 */
function findBalancedJsonInText<T>(text: string): { data: T; rawJson: string } | null {
    const len = text.length;
    for (let start = 0; start < len; start++) {
        const opener = text[start];
        if (opener !== '{' && opener !== '[') {
            continue;
        }

        const stack: string[] = [opener === '{' ? '}' : ']'];
        let inString = false;
        let escaped = false;

        for (let i = start + 1; i < len; i++) {
            const ch = text[i];

            if (escaped) {
                escaped = false;
                continue;
            }
            if (inString) {
                if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }

            if (ch === '"') {
                inString = true;
                continue;
            }
            if (ch === '{') {
                stack.push('}');
                continue;
            }
            if (ch === '[') {
                stack.push(']');
                continue;
            }
            if (ch === '}' || ch === ']') {
                const expected = stack[stack.length - 1];
                if (ch !== expected) {
                    // 括号不匹配说明此处起始点不是合法 JSON，跳出内部循环继续向后扫描
                    break;
                }
                stack.pop();
                if (stack.length === 0) {
                    const candidate = text.slice(start, i + 1);
                    try {
                        const parsed = JSON.parse(candidate) as T;
                        return { data: parsed, rawJson: candidate };
                    } catch {
                        // 当前平衡切片不是合法 JSON（如模板或自然语言花括号），继续寻找下一个起点
                        break;
                    }
                }
            }
        }
    }
    return null;
}

function tryParseJsonCandidate<T>(rawCandidate: string): { data: T; rawJson: string } | null {
    const trimmed = rawCandidate.trim();
    if (!trimmed) {
        return null;
    }
    try {
        const data = JSON.parse(trimmed) as T;
        return { data, rawJson: trimmed };
    } catch {
        return findBalancedJsonInText<T>(trimmed);
    }
}

function extractFenceBlocks(text: string): string[] {
    const blocks: string[] = [];
    const fenceRe = /```(?:json|json5|jsonc)?[ \t]*\r?\n([\s\S]*?)```/gi;
    let match: RegExpExecArray | null;
    while ((match = fenceRe.exec(text)) !== null) {
        if (match[1] && match[1].trim()) {
            blocks.push(match[1]);
        }
    }
    return blocks;
}

/**
 * 从大模型原始响应文本中提取结构化 JSON 数据。
 */
export function extractJsonFromLlmOutput<T = unknown>(
    rawText: string,
    options?: ExtractJsonOptions
): JsonExtractResult<T> {
    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
        return { ok: false, error: '模型返回内容为空，无法提取 JSON 数据' };
    }

    const cleaned = stripThinkingAndComments(rawText, { stripCodeBlocks: false }).trim();
    if (!cleaned) {
        return { ok: false, error: '剥离思考块与注释后未发现有效响应内容' };
    }

    const containerTags =
        options?.containerTags && options.containerTags.length > 0
            ? options.containerTags
            : DEFAULT_CONTAINER_TAGS;

    // 1. 优先匹配显式声明的结构化 XML 容器标签
    for (const rawTag of containerTags) {
        const cleanTag = rawTag.replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanTag) continue;
        const tagRe = new RegExp(
            `<${cleanTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${cleanTag}\\s*>`,
            'gi'
        );
        let match: RegExpExecArray | null;
        while ((match = tagRe.exec(cleaned)) !== null) {
            const inner = match[1] || '';
            const fencesInside = extractFenceBlocks(inner);
            for (const block of fencesInside) {
                const parsedFence = tryParseJsonCandidate<T>(block);
                if (parsedFence) {
                    return { ok: true, ...parsedFence, source: 'container' };
                }
            }
            const parsedDirect = tryParseJsonCandidate<T>(inner);
            if (parsedDirect) {
                return { ok: true, ...parsedDirect, source: 'container' };
            }
        }
    }

    // 2. 次选 Markdown 代码围栏块
    for (const block of extractFenceBlocks(cleaned)) {
        const parsed = tryParseJsonCandidate<T>(block);
        if (parsed) {
            return { ok: true, ...parsed, source: 'fence' };
        }
    }

    // 3. 回退在全文中扫描首个合法平衡 JSON 对象/数组
    const scanned = findBalancedJsonInText<T>(cleaned);
    if (scanned) {
        return { ok: true, ...scanned, source: 'scan' };
    }

    return { ok: false, error: '未能在模型响应中解析出有效 JSON 对象或数组' };
}
