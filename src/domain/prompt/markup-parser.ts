/**
 * 文本标记解析、过滤与宿主正则构造纯工具模块 (`markup-parser.ts`)。
 *
 * @remarks
 * 统一规范插件内所有标记匹配与过滤规则，无 DOM、宿主或存储依赖：
 * 1. 过滤顺序与边界统一：支持隔离注释块（HTML / 酒馆模板注释）、代码块（围栏与 `<pre>`/`<code>`）及思考块（主思考链与绘画思考标签）；
 * 2. 严格不跨标签捕获：成对标记捕获时禁止跨越同级起始符与已知区块起始符；
 * 3. 遇提前闭合的 XML 标签即止界：捕获过程中若遇到未在当前块内配对打开的闭合 XML 标签（如外层提前结束的 `</think>`、`</scene>`、`</content>`），立即暂停并中止本次捕获，防止吞噬后续正文。
 */

import { escapeRegExpLiteral } from './keyword-matcher';

/** 通用大模型主思考链标签名 */
export const MAIN_THINKING_TAG_NAMES = [
    'think',
    'thinking',
    'thought',
    'draft',
    'reasoning',
    'scratchpad',
] as const;

/** 插件专用的绘画思考标签名 */
export const DRAW_THINKING_TAG_NAMES = ['imagethink', 'designthink'] as const;

/** 全量思考链标签名 */
export const ALL_THINKING_TAG_NAMES = [
    ...MAIN_THINKING_TAG_NAMES,
    ...DRAW_THINKING_TAG_NAMES,
] as const;

/** 内置档案标签名 */
export const BUILTIN_ARCHIVE_TAG_NAMES = ['character', 'outfit'] as const;

/** 默认生图指令起止标记 */
export const DEFAULT_PROMPT_START_TAG = 'image###';
export const DEFAULT_PROMPT_END_TAG = '###';

/** 默认每次故事回复的出图数量及允许范围 */
export const DEFAULT_STORY_IMAGE_COUNT = 2;
export const MIN_STORY_IMAGE_COUNT = 1;
export const MAX_STORY_IMAGE_COUNT = 10;

/** 规范解析当前生效的生图指令起止标记（空白或未配置时回退默认标记） */
export function resolvePromptTagPair(settings?: {
    readonly promptStartTag?: string;
    readonly promptEndTag?: string;
}): { startTag: string; endTag: string } {
    return {
        startTag: (settings?.promptStartTag || DEFAULT_PROMPT_START_TAG).trim() || DEFAULT_PROMPT_START_TAG,
        endTag: (settings?.promptEndTag || DEFAULT_PROMPT_END_TAG).trim() || DEFAULT_PROMPT_END_TAG,
    };
}

/** 规范解析当前生效的每次故事回复出图数量（限定 1 至 10 整数，默认 2） */
export function resolveStoryImageCount(settings?: {
    readonly storyImageCount?: number;
}): number {
    const raw = settings?.storyImageCount;
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return DEFAULT_STORY_IMAGE_COUNT;
    }
    return Math.min(MAX_STORY_IMAGE_COUNT, Math.max(MIN_STORY_IMAGE_COUNT, Math.round(raw)));
}

/** HTML 空元素标签（无需闭合，不纳入 XML 嵌套栈） */
const VOID_HTML_TAGS = new Set([
    'area',
    'base',
    'br',
    'col',
    'embed',
    'hr',
    'img',
    'input',
    'link',
    'meta',
    'param',
    'source',
    'track',
    'wbr',
]);

/** 任意 XML 闭合标签匹配正则源码 */
export const XML_CLOSE_TAG_PATTERN = '<\\/[a-zA-Z_][\\w:-]*\\s*>';

/** 带可选斜杠转义函数类型（供构造 `/pattern/flags` 字符串时额外转义 `/`） */
export type RegexEscapeFn = (raw: string) => string;

/** 供 SillyTavern `/pattern/flags` 格式使用的斜杠安全转义 */
export function escapeRegexWithSlash(raw: string): string {
    return raw.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/** 若标记为独立 XML 起始标签（如 `<character>`、`<draw>`），提取其标签名；否则返回 `null` */
export function parseXmlOpenTagName(tag: string): string | null {
    const trimmed = (tag || '').trim();
    const match = trimmed.match(/^<([a-zA-Z_][\w:-]*)(?:\s[^>]*)?>$/);
    if (!match || trimmed.endsWith('/>')) {
        return null;
    }
    if (/^(?:lora|wlr)$/i.test(match[1])) {
        return null;
    }
    return match[1];
}

/** 若标记为独立 XML 闭合标签（如 `</character>`、`</draw>`），提取其标签名；否则返回 `null` */
export function parseXmlCloseTagName(tag: string): string | null {
    const trimmed = (tag || '').trim();
    const match = trimmed.match(/^<\/([a-zA-Z_][\w:-]*)\s*>$/);
    return match ? match[1] : null;
}

/**
 * 为指定起始标记生成正则源码片段（XML 标签兼容空白与属性并排除自闭合，非 XML 标签按字面转义）。
 */
export function buildOpenTagPattern(
    tag: string,
    escapeFn: RegexEscapeFn = escapeRegExpLiteral
): string {
    const clean = (tag || '').trim();
    const xmlName = parseXmlOpenTagName(clean);
    if (xmlName) {
        return `<${escapeFn(xmlName)}(?=[\\s>])(?![^>]*\\/>)[^>]*>`;
    }
    return escapeFn(clean);
}

/**
 * 为指定结束标记生成正则源码片段（XML 闭合标签允许尾随空白，纯 `#` 或 `#` 边界标记防与 `####` 粘连）。
 */
export function buildCloseTagPattern(
    tag: string,
    escapeFn: RegexEscapeFn = escapeRegExpLiteral
): string {
    const clean = (tag || '').trim();
    const xmlName = parseXmlCloseTagName(clean);
    if (xmlName) {
        return `<\\/${escapeFn(xmlName)}\\s*>`;
    }
    const escaped = escapeFn(clean);
    const prefix = clean.startsWith('#') ? '(?<!#)' : '';
    const suffix = clean.endsWith('#') ? '(?!#)' : '';
    return `${prefix}${escaped}${suffix}`;
}

/**
 * 构造「未配对闭合 XML 标签」止界正则片段，允许放行指定自身的闭合标签名。
 */
export function buildEarlyCloseXmlStopPattern(
    allowedCloseTagNames: readonly string[] = [],
    escapeFn: RegexEscapeFn = escapeRegExpLiteral
): string {
    const cleaned = Array.from(
        new Set(allowedCloseTagNames.map((n) => n.trim()).filter(Boolean))
    );
    if (cleaned.length === 0) {
        return XML_CLOSE_TAG_PATTERN;
    }
    const allowedUnion = cleaned.map((n) => escapeFn(n)).join('|');
    return `<\\/(?!(?:${allowedUnion})\\s*>)[a-zA-Z_][\\w:-]*\\s*>`;
}

/**
 * 构造仅匹配单个起始标记的非跨块安全止界列表。
 */
function buildBlockBoundaryStopPatterns(options: {
    readonly selfStartTag?: string;
    readonly selfCloseXmlNames?: readonly string[];
    readonly extraStopTags?: readonly string[];
    readonly thinkingTags?: readonly string[];
    readonly archiveTags?: readonly string[];
    readonly escapeFn?: RegexEscapeFn;
}): string[] {
    const escapeFn = options.escapeFn ?? escapeRegExpLiteral;
    const patterns: string[] = [];

    if (options.selfStartTag) {
        patterns.push(buildOpenTagPattern(options.selfStartTag, escapeFn));
    }

    const thinkingList = options.thinkingTags ?? ALL_THINKING_TAG_NAMES;
    if (thinkingList.length > 0) {
        patterns.push(
            `<\\/?(?:${thinkingList.map((t) => escapeFn(t)).join('|')})(?=[\\s>])`
        );
    }

    const archiveList = options.archiveTags ?? BUILTIN_ARCHIVE_TAG_NAMES;
    if (archiveList.length > 0) {
        patterns.push(
            `<\\/?(?:${archiveList.map((t) => escapeFn(t)).join('|')})(?=[\\s>])`
        );
    }

    if (Array.isArray(options.extraStopTags)) {
        for (const rawTag of options.extraStopTags) {
            const tag = (rawTag || '').trim();
            if (!tag) continue;
            patterns.push(buildOpenTagPattern(tag, escapeFn));
        }
    }

    patterns.push(buildEarlyCloseXmlStopPattern(options.selfCloseXmlNames ?? [], escapeFn));
    return Array.from(new Set(patterns));
}

/**
 * 为宿主全局正则（单条 JS RegExp）生成成对标记匹配分支（共用于生图指令与档案标记）。
 */
export function buildHostPairedTagBranch(
    startTag: string,
    endTag: string,
    extraStopTags: readonly string[] = []
): string | null {
    const cleanStart = (startTag || '').trim();
    const cleanEnd = (endTag || '').trim();
    if (!cleanStart || !cleanEnd || cleanStart.toLowerCase() === cleanEnd.toLowerCase()) {
        return null;
    }

    const openPattern = buildOpenTagPattern(cleanStart, escapeRegexWithSlash);
    const closePattern = buildCloseTagPattern(cleanEnd, escapeRegexWithSlash);
    const closeXmlName = parseXmlCloseTagName(cleanEnd);

    const stopPatterns = buildBlockBoundaryStopPatterns({
        selfStartTag: cleanStart,
        selfCloseXmlNames: closeXmlName ? [closeXmlName] : [],
        extraStopTags,
        escapeFn: escapeRegexWithSlash,
    });

    return `(?<!\`)${openPattern}(?:(?!(?:${stopPatterns.join('|')}))[\\s\\S])*?${closePattern}(?!\`)`;
}

/**
 * 为宿主全局正则生成 `<imagethink>` / `<designthink>` 思考块匹配表达式（`/pattern/flags`）。
 * 保持第 1 捕获组为标签名、第 2 捕获组为正文内容以兼容 `$2` 折叠替换模板。
 */
export function buildHostThinkingRegexPattern(
    tagNames: readonly string[] = DRAW_THINKING_TAG_NAMES
): string {
    const tagUnion = tagNames.map((t) => escapeRegexWithSlash(t)).join('|');
    const stopUnion = [
        `(?<!\`)<(?:${tagUnion})(?=[\\s>])`,
        `(?<!\`)<\\/?(?:${MAIN_THINKING_TAG_NAMES.join('|')})(?=[\\s>])`,
        `(?<!\`)<\\/?(?:${BUILTIN_ARCHIVE_TAG_NAMES.join('|')})(?=[\\s>])`,
        `(?<!\`)<\\/(?!\\1\\s*>)[a-zA-Z_][\\w:-]*\\s*>`,
    ].join('|');
    return `/(?<!\`)<(${tagUnion})(?=[\\s>])(?![^>]*\\/>)[^>]*>((?:(?!(?:${stopUnion}))[\\s\\S])*?)<\\/\\1\\s*>(?!\`)/gi`;
}

/**
 * 在文本指定起始索引处扫描匹配 Markdown 行内反引号代码片段 (`...` / ``...``)。
 * 不跨越多空行分段，未闭合时返回 `-1`。
 */
export function findInlineCodeSpanEnd(text: string, startIdx: number): number {
    if (text[startIdx] !== '`') {
        return -1;
    }
    if (startIdx > 0 && text[startIdx - 1] === '\\') {
        return -1;
    }
    let tickCount = 0;
    while (startIdx + tickCount < text.length && text[startIdx + tickCount] === '`') {
        tickCount++;
    }
    if (tickCount === 0) {
        return -1;
    }

    let i = startIdx + tickCount;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '\n') {
            // 行内代码允许单次换行，但遇到空白行即终止匹配
            let j = i + 1;
            while (j < text.length && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) {
                j++;
            }
            if (j < text.length && text[j] === '\n') {
                return -1;
            }
            i++;
            continue;
        }
        if (ch === '`') {
            let runLen = 0;
            while (i + runLen < text.length && text[i + runLen] === '`') {
                runLen++;
            }
            if (runLen === tickCount) {
                return i + runLen;
            }
            i += runLen;
            continue;
        }
        i++;
    }
    return -1;
}

/** 判断 lineStartIdx 是否为 Markdown 围栏代码块起始行，若是则返回 { fenceChar, fenceLen, afterHeaderPos }，否则返回 null */
function matchFencedCodeOpener(
    text: string,
    lineStartIdx: number
): { fenceChar: string; fenceLen: number; afterHeaderPos: number } | null {
    if (lineStartIdx > 0 && text[lineStartIdx - 1] !== '\n') {
        return null;
    }
    const openRe = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/my;
    openRe.lastIndex = lineStartIdx;
    const openMatch = openRe.exec(text);
    if (!openMatch) {
        return null;
    }
    const fence = openMatch[1];
    const fenceChar = fence[0];
    const infoString = openMatch[2] || '';
    // CommonMark：反引号围栏的 info 字符串内不能包含反引号（否则属于同行行内代码）
    if (fenceChar === '`' && infoString.includes('`')) {
        return null;
    }
    let afterHeaderPos = openRe.lastIndex;
    if (afterHeaderPos < text.length && text[afterHeaderPos] === '\r') afterHeaderPos++;
    if (afterHeaderPos < text.length && text[afterHeaderPos] === '\n') afterHeaderPos++;
    return {
        fenceChar,
        fenceLen: fence.length,
        afterHeaderPos,
    };
}

/**
 * 在行首位置匹配 Markdown 围栏代码块（```` ``` ```` 或 `~~~`），返回块结束下标；非围栏行首返回 `-1`。
 */
export function findFencedCodeBlockEnd(text: string, lineStartIdx: number): number {
    const opener = matchFencedCodeOpener(text, lineStartIdx);
    if (!opener) {
        return -1;
    }

    let pos = opener.afterHeaderPos;
    const closeLineRe = new RegExp(
        `^[ \\t]*${escapeRegExpLiteral(opener.fenceChar)}{${opener.fenceLen},}[ \\t]*(?=\\r?\\n|$)`,
        'my'
    );
    const earlyCloseRe = new RegExp(XML_CLOSE_TAG_PATTERN, 'y');

    while (pos < text.length) {
        closeLineRe.lastIndex = pos;
        const closeMatch = closeLineRe.exec(text);
        if (closeMatch) {
            let endPos = closeMatch.index + closeMatch[0].length;
            if (endPos < text.length && text[endPos] === '\r') endPos++;
            if (endPos < text.length && text[endPos] === '\n') endPos++;
            return endPos;
        }

        // 若代码围栏未闭合且外层 XML 标签提前闭合，暂停继续向后吞噬
        if (text[pos] === '<') {
            earlyCloseRe.lastIndex = pos;
            if (earlyCloseRe.exec(text)) {
                return pos;
            }
        }

        const nextNl = text.indexOf('\n', pos);
        if (nextNl === -1) {
            return text.length;
        }
        pos = nextNl + 1;
    }

    return text.length;
}

/** 判断位置处是否存在 HTML `<pre>...</pre>` 或 `<code>...</code>` 块，返回闭合标签之后下标 */
function findHtmlCodeTagEnd(text: string, idx: number): number {
    if (text[idx] !== '<') return -1;
    const openRe = /<(pre|code)(?=[\s>])(?![^>]*\/>)[^>]*>/iy;
    openRe.lastIndex = idx;
    const openMatch = openRe.exec(text);
    if (!openMatch) {
        return -1;
    }
    const tagName = openMatch[1].toLowerCase();
    const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'gi');
    closeRe.lastIndex = openRe.lastIndex;
    const closeMatch = closeRe.exec(text);
    if (!closeMatch) {
        return -1;
    }
    return closeMatch.index + closeMatch[0].length;
}

/** 扫描 XML 标签内部，直到命中自身闭合标签、同级/异类 XML 区块标签或未配对提前闭合 XML 标签 */
function findThinkingBlockEnd(
    text: string,
    bodyStart: number,
    openTagName: string,
    isMainThinking: boolean
): { matchedClose: boolean; endPos: number } {
    const targetClose = openTagName.toLowerCase();
    const xmlStack: string[] = [];
    let pos = bodyStart;

    const xmlOpenRe = /<([a-zA-Z_][\w:-]*)(?:\s[^>]*)?>/y;
    const xmlCloseRe = /<\/([a-zA-Z_][\w:-]*)\s*>/y;
    const htmlCommentRe = /<!--[\s\S]*?-->/y;
    const drawSiblingStopRe = new RegExp(
        `<\\/?(?:${ALL_THINKING_TAG_NAMES.join('|')})(?=[\\s>])`,
        'iy'
    );

    while (pos < text.length) {
        const ch = text[pos];
        if (ch === '`') {
            const inlineEnd = findInlineCodeSpanEnd(text, pos);
            if (inlineEnd !== -1) {
                pos = inlineEnd;
                continue;
            }
        }
        if (ch === '<') {
            htmlCommentRe.lastIndex = pos;
            const commentMatch = htmlCommentRe.exec(text);
            if (commentMatch) {
                pos = commentMatch.index + commentMatch[0].length;
                continue;
            }

            xmlCloseRe.lastIndex = pos;
            const closeMatch = xmlCloseRe.exec(text);
            if (closeMatch) {
                const closeName = closeMatch[1].toLowerCase();
                const stackIdx = xmlStack.lastIndexOf(closeName);
                if (stackIdx !== -1) {
                    xmlStack.length = stackIdx;
                    pos = closeMatch.index + closeMatch[0].length;
                    continue;
                }
                if (closeName === targetClose) {
                    return {
                        matchedClose: true,
                        endPos: closeMatch.index + closeMatch[0].length,
                    };
                }
                // 遇到提前闭合的外层 XML 标签：中断闭合搜寻
                return { matchedClose: false, endPos: pos };
            }

            // 绘图思考块内若出现主思维链、同级绘图思考块或档案块，禁止跨块向后捕获
            if (!isMainThinking) {
                drawSiblingStopRe.lastIndex = pos;
                if (drawSiblingStopRe.exec(text)) {
                    return { matchedClose: false, endPos: pos };
                }
            } else {
                // 主思维链禁止直接跨越同级同名起始符（如未闭合 <think> 吞掉下一段 <think>）
                xmlOpenRe.lastIndex = pos;
                const sameCheck = xmlOpenRe.exec(text);
                if (sameCheck && sameCheck[1].toLowerCase() === targetClose) {
                    return { matchedClose: false, endPos: pos };
                }
            }

            xmlOpenRe.lastIndex = pos;
            const openMatch = xmlOpenRe.exec(text);
            if (openMatch && !openMatch[0].endsWith('/>')) {
                const innerName = openMatch[1].toLowerCase();
                if (
                    !VOID_HTML_TAGS.has(innerName) &&
                    innerName !== 'lora' &&
                    innerName !== 'wlr'
                ) {
                    xmlStack.push(innerName);
                }
                pos = openMatch.index + openMatch[0].length;
                continue;
            }
        }
        pos++;
    }

    return { matchedClose: false, endPos: text.length };
}

/** 扫描未闭合思考块的止界位置 */
function findUnclosedThinkingEnd(
    text: string,
    bodyStart: number,
    unclosedStopRe: RegExp
): number {
    let pos = bodyStart;
    const earlyCloseRe = new RegExp(XML_CLOSE_TAG_PATTERN, 'y');

    while (pos < text.length) {
        const ch = text[pos];
        if ((pos === 0 || text[pos - 1] === '\n') && (ch === '`' || ch === '~' || ch === ' ' || ch === '\t')) {
            const fenceEnd = findFencedCodeBlockEnd(text, pos);
            if (fenceEnd !== -1) {
                pos = fenceEnd;
                continue;
            }
        }
        if (ch === '`') {
            const inlineEnd = findInlineCodeSpanEnd(text, pos);
            if (inlineEnd !== -1) {
                pos = inlineEnd;
                continue;
            }
        }
        if (ch === '<') {
            earlyCloseRe.lastIndex = pos;
            if (earlyCloseRe.exec(text)) {
                return pos;
            }
        }
        unclosedStopRe.lastIndex = pos;
        if (unclosedStopRe.exec(text)) {
            return pos;
        }
        pos++;
    }
    return text.length;
}

export interface StripThinkingOptions {
    /** 当前生图指令起始标签（默认 `image###`） */
    readonly promptStartTag?: string;
    /** 当前素材档案起始标签列表（默认含 `<character>` / `<outfit>`） */
    readonly archiveStartTags?: readonly string[];
    /** 是否同时剥离围栏代码块与 `<pre>`/`<code>` 代码标签（默认 `false`，供生图提取管线设为 `true`） */
    readonly stripCodeBlocks?: boolean;
}

/**
 * 剥离酒馆模板注释块 `{{// ... }}`，基于平衡花括号 `{}` 追踪识别内部嵌套 `{...}` 与 `{{...}}` 结构。
 * 若遇未闭合的 `{{//`，保留原文尾部不作截断，以免误删后续有效提示词。
 */
export function stripTemplateComments(text: string): string {
    if (!text || !text.includes('{{//')) {
        return text || '';
    }

    let result = '';
    let idx = 0;
    while (idx < text.length) {
        const start = text.indexOf('{{//', idx);
        if (start === -1) {
            result += text.slice(idx);
            break;
        }
        result += text.slice(idx, start);

        // `{{//` 起手包含 2 层 `{`；逐字符配对可同时兼容 `{{macro}}` 与单层 `{json}` 嵌套
        let braceDepth = 2;
        let cursor = start + 4;
        while (cursor < text.length && braceDepth > 0) {
            const ch = text[cursor];
            if (ch === '{') {
                braceDepth += 1;
            } else if (ch === '}') {
                braceDepth -= 1;
            }
            cursor += 1;
        }

        if (braceDepth > 0) {
            result += text.slice(start);
            break;
        }
        idx = cursor;
    }

    return result;
}

/**
 * 统一净化消息文本：剥离注释块、按需剥离代码块，以及已闭合/未闭合思考块（含反引号隔离、跨标签止界与提前闭合 XML 标签止界）。
 */
export function stripThinkingAndComments(
    text: string,
    options?: StripThinkingOptions
): string {
    if (!text || typeof text !== 'string') {
        return '';
    }

    const stopPatterns: string[] = [
        `<\\/?(?:${ALL_THINKING_TAG_NAMES.join('|')})(?=[\\s>])`,
        buildOpenTagPattern('image###'),
        `<(?:${BUILTIN_ARCHIVE_TAG_NAMES.join('|')})(?=[\\s>])`,
    ];

    const customPromptStart = options?.promptStartTag?.trim();
    if (customPromptStart && customPromptStart.toLowerCase() !== 'image###') {
        stopPatterns.push(buildOpenTagPattern(customPromptStart));
    }
    if (Array.isArray(options?.archiveStartTags)) {
        for (const rawTag of options.archiveStartTags) {
            const tag = (rawTag || '').trim();
            const lower = tag.toLowerCase();
            if (tag && lower !== '<character>' && lower !== '<outfit>') {
                stopPatterns.push(buildOpenTagPattern(tag));
            }
        }
    }

    const unclosedStopRe = new RegExp(`(?:${Array.from(new Set(stopPatterns)).join('|')})`, 'iy');
    const thinkingOpenRe = new RegExp(
        `<(${ALL_THINKING_TAG_NAMES.join('|')})(?=[\\s>])(?![^>]*\\/>)[^>]*>`,
        'iy'
    );
    const htmlCommentRe = /<!--[\s\S]*?-->/y;
    const stripCodeBlocks = Boolean(options?.stripCodeBlocks);

    const out: string[] = [];
    let pos = 0;

    while (pos < text.length) {
        const ch = text[pos];

        // 1. 行首 Markdown 围栏代码块（``` 或 ~~~）
        if ((pos === 0 || text[pos - 1] === '\n') && (ch === '`' || ch === '~' || ch === ' ' || ch === '\t')) {
            const fenceEnd = findFencedCodeBlockEnd(text, pos);
            if (fenceEnd !== -1) {
                if (!stripCodeBlocks) {
                    out.push(text.slice(pos, fenceEnd));
                }
                pos = fenceEnd;
                continue;
            }
        }

        // 2. 反引号代码片段（1~2 个反引号视为行内代码保留原文；3 个及以上反引号且开启 stripCodeBlocks 时视为块级代码剥离）
        if (ch === '`') {
            const inlineEnd = findInlineCodeSpanEnd(text, pos);
            if (inlineEnd !== -1) {
                let tickLen = 0;
                while (pos + tickLen < inlineEnd && text[pos + tickLen] === '`') {
                    tickLen++;
                }
                if (!(stripCodeBlocks && tickLen >= 3)) {
                    out.push(text.slice(pos, inlineEnd));
                }
                pos = inlineEnd;
                continue;
            }
        }

        // 3. HTML 注释与 <pre>/<code> 块
        if (ch === '<') {
            htmlCommentRe.lastIndex = pos;
            const commentMatch = htmlCommentRe.exec(text);
            if (commentMatch) {
                out.push(' ');
                pos = commentMatch.index + commentMatch[0].length;
                continue;
            }

            if (stripCodeBlocks) {
                const htmlCodeEnd = findHtmlCodeTagEnd(text, pos);
                if (htmlCodeEnd !== -1) {
                    pos = htmlCodeEnd;
                    continue;
                }
            }

            // 4. 思考链标签（优先按闭合块匹配；未闭合时按止界符与提前闭合 XML 标签安全截断）
            thinkingOpenRe.lastIndex = pos;
            const thinkMatch = thinkingOpenRe.exec(text);
            if (thinkMatch && !(pos > 0 && text[pos - 1] === '`')) {
                const tagName = thinkMatch[1].toLowerCase();
                const isMain = (MAIN_THINKING_TAG_NAMES as readonly string[]).includes(tagName);
                const closedRes = findThinkingBlockEnd(
                    text,
                    thinkingOpenRe.lastIndex,
                    tagName,
                    isMain
                );
                if (closedRes.matchedClose) {
                    out.push(' ');
                    pos = closedRes.endPos;
                    continue;
                }
                const unclosedEnd = findUnclosedThinkingEnd(
                    text,
                    thinkingOpenRe.lastIndex,
                    unclosedStopRe
                );
                out.push(' ');
                pos = unclosedEnd;
                continue;
            }
        }

        out.push(ch);
        pos++;
    }

    return out.join('');
}

/**
 * 生图管线专用净化：在 `stripThinkingAndComments` 基础上同时剥离围栏代码块与 `<pre>`/`<code>` 代码标签，
 * 并完整保留正文与指令内合法行内反引号文本。
 */
export function sanitizeDrawingText(
    text: string,
    options?: Omit<StripThinkingOptions, 'stripCodeBlocks'>
): string {
    return stripThinkingAndComments(text, {
        ...options,
        stripCodeBlocks: true,
    }).trim();
}

/** 单个配对标记提取结果 */
export interface PairedTagBlockMatch {
    readonly rawMatch: string;
    readonly body: string;
    readonly startIndex: number;
    readonly endIndex: number;
}

export interface ExtractPairedTagBlocksOptions {
    /** 扫描区块外部时是否跳过行内反引号片段（默认 `true`） */
    readonly skipInlineCode?: boolean;
    /** 扫描区块外部时是否跳过 Markdown 围栏代码块（默认 `true`） */
    readonly skipFencedCode?: boolean;
    /** 额外的同级或异类止界起始标记列表（如档案起始符或自定义生图起始符） */
    readonly extraStopTags?: readonly string[];
}

/**
 * 统一从文本中提取成对标记块 (`startTag ... endTag`)：
 * - 外部跳过行内代码与围栏代码（可配置）；
 * - 内部保留多行换行、空行及行内正文字面反引号；
 * - 严格不跨越同级起始符、已知区块标签，遇到提前闭合 XML 标签时立即暂停并放弃本次未闭合捕获。
 */
export function extractPairedTagBlocks(
    text: string,
    startTag: string,
    endTag: string,
    options?: ExtractPairedTagBlocksOptions
): PairedTagBlockMatch[] {
    if (!text || typeof text !== 'string') {
        return [];
    }
    const cleanStart = (startTag || '').trim();
    const cleanEnd = (endTag || '').trim();
    if (!cleanStart || !cleanEnd || cleanStart.toLowerCase() === cleanEnd.toLowerCase()) {
        return [];
    }

    const skipInlineCode = options?.skipInlineCode !== false;
    const skipFencedCode = options?.skipFencedCode !== false;

    const openRe = new RegExp(buildOpenTagPattern(cleanStart), 'iy');
    const closeRe = new RegExp(buildCloseTagPattern(cleanEnd), 'iy');
    const closeXmlName = parseXmlCloseTagName(cleanEnd);

    const siblingStopPatterns: string[] = [
        `<\\/?(?:${ALL_THINKING_TAG_NAMES.join('|')})(?=[\\s>])`,
        `<\\/?(?:${BUILTIN_ARCHIVE_TAG_NAMES.join('|')})(?=[\\s>])`,
    ];
    if (Array.isArray(options?.extraStopTags)) {
        for (const t of options.extraStopTags) {
            const cleanExtra = (t || '').trim();
            if (cleanExtra) {
                siblingStopPatterns.push(buildOpenTagPattern(cleanExtra));
            }
        }
    }
    const siblingStopRe = new RegExp(`(?:${Array.from(new Set(siblingStopPatterns)).join('|')})`, 'iy');
    const xmlOpenRe = /<([a-zA-Z_][\w:-]*)(?:\s[^>]*)?>/y;
    const xmlCloseRe = /<\/([a-zA-Z_][\w:-]*)\s*>/y;
    const htmlCommentRe = /<!--[\s\S]*?-->/y;

    const results: PairedTagBlockMatch[] = [];
    let pos = 0;

    while (pos < text.length) {
        const ch = text[pos];

        if ((pos === 0 || text[pos - 1] === '\n') && (ch === '`' || ch === '~' || ch === ' ' || ch === '\t')) {
            if (skipFencedCode) {
                const fenceEnd = findFencedCodeBlockEnd(text, pos);
                if (fenceEnd !== -1) {
                    pos = fenceEnd;
                    continue;
                }
            } else {
                const opener = matchFencedCodeOpener(text, pos);
                if (opener) {
                    pos = opener.afterHeaderPos;
                    continue;
                }
            }
        }

        if (skipInlineCode && ch === '`') {
            const inlineEnd = findInlineCodeSpanEnd(text, pos);
            if (inlineEnd !== -1) {
                pos = inlineEnd;
                continue;
            }
        }

        openRe.lastIndex = pos;
        const startMatch = openRe.exec(text);
        if (!startMatch || (pos > 0 && text[pos - 1] === '`')) {
            pos++;
            continue;
        }

        const matchStart = pos;
        const bodyStart = openRe.lastIndex;
        let scan = bodyStart;
        const xmlStack: string[] = [];
        let matched = false;

        while (scan < text.length) {
            // 1. 优先判定自身结束标记（且不紧邻反引号后）
            closeRe.lastIndex = scan;
            const endMatch = closeRe.exec(text);
            if (endMatch) {
                const matchEnd = closeRe.lastIndex;
                const afterChar = text[matchEnd];
                if (afterChar !== '`') {
                    results.push({
                        rawMatch: text.slice(matchStart, matchEnd),
                        body: text.slice(bodyStart, scan),
                        startIndex: matchStart,
                        endIndex: matchEnd,
                    });
                    pos = matchEnd;
                    matched = true;
                    break;
                }
            }

            // 2. 遇到同级嵌套起始符：放弃前一个未闭合起始符，从新起始符位置重新扫描
            openRe.lastIndex = scan;
            if (openRe.exec(text) && !(scan > 0 && text[scan - 1] === '`')) {
                pos = scan;
                matched = true;
                break;
            }

            const scanCh = text[scan];
            if (skipInlineCode && scanCh === '`') {
                const innerInlineEnd = findInlineCodeSpanEnd(text, scan);
                if (innerInlineEnd !== -1) {
                    scan = innerInlineEnd;
                    continue;
                }
            }
            if (scanCh === '<') {
                htmlCommentRe.lastIndex = scan;
                const cm = htmlCommentRe.exec(text);
                if (cm) {
                    scan = cm.index + cm[0].length;
                    continue;
                }

                // 3. 遇到提前闭合 XML 标签（非自身闭合标签且未在块内配对打开）时立即止界
                xmlCloseRe.lastIndex = scan;
                const xmClose = xmlCloseRe.exec(text);
                if (xmClose) {
                    const closeName = xmClose[1].toLowerCase();
                    if (closeXmlName && closeName === closeXmlName.toLowerCase()) {
                        // 若未由上面的 closeRe 处理（例如带紧邻反引号），此处也不跨过
                        pos = xmClose.index + xmClose[0].length;
                        matched = true;
                        break;
                    }
                    const stackIdx = xmlStack.lastIndexOf(closeName);
                    if (stackIdx !== -1) {
                        xmlStack.length = stackIdx;
                        scan = xmClose.index + xmClose[0].length;
                        continue;
                    }
                    // 提前闭合的外层 XML 标签：暂停并放弃本次未闭合捕获
                    pos = xmClose.index + xmClose[0].length;
                    matched = true;
                    break;
                }

                // 4. 禁止跨过思考块/档案块等异类边界标签
                siblingStopRe.lastIndex = scan;
                const sib = siblingStopRe.exec(text);
                if (sib) {
                    pos = scan;
                    matched = true;
                    break;
                }

                xmlOpenRe.lastIndex = scan;
                const xmOpen = xmlOpenRe.exec(text);
                if (xmOpen && !xmOpen[0].endsWith('/>')) {
                    const innerName = xmOpen[1].toLowerCase();
                    if (
                        !VOID_HTML_TAGS.has(innerName) &&
                        innerName !== 'lora' &&
                        innerName !== 'wlr'
                    ) {
                        xmlStack.push(innerName);
                    }
                    scan = xmOpen.index + xmOpen[0].length;
                    continue;
                }
            }

            // 5. 检查非 `<` 起头的额外止界标记
            siblingStopRe.lastIndex = scan;
            if (siblingStopRe.exec(text)) {
                pos = scan;
                matched = true;
                break;
            }

            scan++;
        }

        if (!matched) {
            // 未闭合到文本末尾，安全结束扫描
            break;
        }
    }

    return results;
}

/**
 * 扫描文本中单行内实际闭合的 `<...>` 尖括号索引集合（跳过转义 `\<` / `\>` 与跨行孤立 `<`）。
 */
export function findSingleLinePairedAngleIndices(text: string): Set<number> {
    const paired = new Set<number>();
    const openStack: number[] = [];
    let escaped = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            escaped = true;
            continue;
        }
        if (ch === '\r' || ch === '\n') {
            openStack.length = 0;
            continue;
        }
        if (ch === '<') {
            openStack.push(i);
        } else if (ch === '>' && openStack.length > 0) {
            const openIdx = openStack.pop()!;
            paired.add(openIdx);
            paired.add(i);
        }
    }
    return paired;
}

/**
 * 智能拼接两段提示词：
 * - 若前段末尾已含句读/分隔标点且后段为多行文本（如自然语言角色定义行接场景段落），按换行拼接；
 * - 若前段末尾已含标点（含紧邻右引号），仅补单空格；
 * - 否则默认视为标签片段拼接，自动补全英文逗号与空格。
 */
export function joinPromptSegment(head: string, tail: string): string {
    const a = head.trim();
    const b = tail.trim();
    if (!a) return b;
    if (!b) return a;
    // NovelAI 原生权重定界符 :: 不应误判为英文冒号分隔符，末尾为 :: 时仍按标签补逗号
    if (!a.endsWith('::')) {
        const endsWithTerminalPunct =
            /[.!?。！？…—]$/.test(a) || /(?<=[.!?。！？])['"”’]$/.test(a);
        if (endsWithTerminalPunct && b.includes('\n')) {
            return `${a}\n${b}`;
        }
        if (/[.,;:!?\n，。、；：！？…—]$/.test(a) || /(?<=[.,!?。！？])['"”’]$/.test(a)) {
            return `${a} ${b}`;
        }
    }
    return `${a}, ${b}`;
}
