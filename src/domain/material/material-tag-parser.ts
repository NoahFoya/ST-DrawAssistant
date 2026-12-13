/**
 * 素材标签纯词法解析、状态分层拆解、校验与 Token 估算领域工具 (`material-tag-parser.ts`)。
 *
 * @remarks
 * 保持纯领域逻辑（零 `config` / `store` / `pipeline` / DOM 依赖）：
 * 1. 支持 `()` / `[]` / `{}` / 成对 `<>` 及 NovelAI `w::...::` 定界符的顶层逗号与 `|` 分隔拆解；
 * 2. 提供部位分层标签的解析、按状态展开、无损编辑读取/重组与全字典语法校验；
 * 3. 提供中英混排 Danbooru 标签的 Token 估算能力。
 */

import type { CharacterPartState, OutfitPartState } from '@types';
import { findSingleLinePairedAngleIndices } from '../prompt/markup-parser';
import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    isCharacterPartKey,
    isOutfitPartKey,
} from './part-specs';

/** 按顶层逗号切分标签段，完整保留 `()` / `[]` / `{}` / `<>`、数字千分位 `,` 及 NovelAI `w::...::` 内部逗号 */
export function splitTopLevelTags(line: string, normalizeChinesePunctuation = true): string[] {
    const pairedAngles = findSingleLinePairedAngleIndices(line);
    const parts: string[] = [];
    let current = '';
    let paren = 0;
    let square = 0;
    let curly = 0;
    let angle = 0;
    let inWeightColon = false;
    let escaped = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }

        if (ch === ':' && line[i + 1] === ':') {
            if (inWeightColon) {
                // 已处于 w::...:: 权重量块内部时，优先将下一个 `::` 视为闭合边界，避免块末数字误判为新开权重块
                inWeightColon = false;
            } else {
                const isWeightOpener =
                    /(?:^|[,\s，、(\[{}\]]|::)[-+]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(current);
                if (isWeightOpener && line.indexOf('::', i + 2) !== -1) {
                    inWeightColon = true;
                }
            }
            current += '::';
            i++;
            continue;
        }

        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === '<' && pairedAngles.has(i)) angle++;
        else if (ch === '>' && pairedAngles.has(i)) angle = Math.max(0, angle - 1);

        const isThousandSeparator =
            ch === ',' && /\d/.test(line[i - 1] || '') && /\d/.test(line[i + 1] || '');
        const isDelimiter =
            !isThousandSeparator &&
            (normalizeChinesePunctuation ? ch === ',' || ch === '，' || ch === '、' : ch === ',');

        if (
            isDelimiter &&
            paren === 0 &&
            square === 0 &&
            curly === 0 &&
            angle === 0 &&
            !inWeightColon
        ) {
            const trimmed = current.trim();
            if (trimmed) parts.push(trimmed);
            current = '';
            continue;
        }

        current += ch;
    }

    const tail = current.trim();
    if (tail) parts.push(tail);
    return parts;
}

/**
 * 规范化标签文本：拆分换行与顶层逗号分隔词条，支持保序去重（保留 `<...>` 语法标签并对 LoRA 路径统一斜杠大小写比较）。
 */
function cleanTagSegments(
    rawText: string,
    options?: { readonly deduplicate?: boolean; readonly normalizeChinesePunctuation?: boolean }
): string {
    if (!rawText || typeof rawText !== 'string') {
        return '';
    }

    const deduplicate = Boolean(options?.deduplicate);
    const normalizeChinesePunctuation = options?.normalizeChinesePunctuation ?? true;
    const segments = rawText
        .split(/[\r\n]+/)
        .map((seg) => seg.trim())
        .filter(Boolean);

    const tags: string[] = [];
    const seenTags = new Set<string>();

    for (const seg of segments) {
        for (const trimmed of splitTopLevelTags(seg, normalizeChinesePunctuation)) {
            if (!trimmed) continue;

            if (deduplicate) {
                const isLoraTag = /^<(?:lora|wlr):/i.test(trimmed) && trimmed.endsWith('>');
                const isSpecialTag = trimmed.startsWith('<') && trimmed.endsWith('>');
                const lookupKey = isLoraTag
                    ? trimmed.replace(/\\/g, '/').toLowerCase()
                    : isSpecialTag
                      ? trimmed
                      : trimmed.toLowerCase();
                if (seenTags.has(lookupKey)) {
                    continue;
                }
                seenTags.add(lookupKey);
            }

            tags.push(trimmed);
        }
    }

    return tags.join(', ');
}

/**
 * 提取单条绘画标签去除外层权重包壳后的标准化比对键（用于去重与精准移除）。
 *
 * @remarks
 * 支持 `(tag:1.2)`、`((tag))`、`[tag]`、`{tag}` 与 NovelAI `1.2::tag::` / `1.2::tag` 语法，
 * 同时保留 `hatsune miku (vocaloid)` 等词尾补充括号，不误伤标签语义。
 */
export function normalizeTagKey(rawTag: string): string {
    let text = (rawTag || '').trim();
    if (!text) {
        return '';
    }

    let changed = true;
    while (changed && text.length >= 2) {
        changed = false;
        text = text.trim();

        const colonStripped = text
            .replace(/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)::\s*/, '')
            .replace(/\s*::$/, '')
            .trim();
        if (colonStripped !== text) {
            text = colonStripped;
            changed = true;
            continue;
        }

        const first = text[0];
        const last = text[text.length - 1];
        const pairMatch =
            (first === '(' && last === ')') ||
            (first === '[' && last === ']') ||
            (first === '{' && last === '}');
        if (pairMatch) {
            let depth = 0;
            let closesAtEnd = true;
            for (let i = 0; i < text.length; i += 1) {
                const ch = text[i];
                if (ch === '\\') {
                    i += 1;
                    continue;
                }
                if (ch === first) depth += 1;
                else if (ch === last) {
                    depth -= 1;
                    if (depth === 0 && i < text.length - 1) {
                        closesAtEnd = false;
                        break;
                    }
                }
            }
            if (closesAtEnd && depth === 0) {
                let inner = text.slice(1, -1).trim();
                if (first === '(') {
                    inner = inner.replace(/:[-+]?\d+(?:\.\d+)?$/, '').trim();
                }
                text = inner;
                changed = true;
            }
        }
    }

    return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 合并多段逗号分隔的标签字符串，按首次出现顺序不区分大小写去重。
 */
export function dedupeCommaTags(segments: readonly string[]): string {
    const joined = segments
        .filter((seg): seg is string => typeof seg === 'string' && Boolean(seg.trim()))
        .join(',');
    return cleanTagSegments(joined, { deduplicate: true });
}

/** 部位字段状态分层解析结果 */
export interface LayeredPartTags {
    /** 全状态共享的前导通用 Tags */
    readonly commonTags: string;
    /** 各显式状态对应的独立 Tags 字典 */
    readonly stateTags: Readonly<Record<string, string>>;
}

const KNOWN_LAYER_STATE_SET = new Set<string>([
    ...CHARACTER_PART_STATES,
    ...OUTFIT_PART_STATES,
]);

/** 按顶层 `|` 切分字段，保留 `(...)` / `[...]` / `{...}` / 成对 `<...>` 内部嵌套语法；可选保留分段原始空格 */
function splitTopLevelPipes(rawText: string, preserveWhitespace = false): string[] {
    if (!rawText) return [];
    const pairedAngles = findSingleLinePairedAngleIndices(rawText);
    const segments: string[] = [];
    let current = '';
    let paren = 0;
    let square = 0;
    let curly = 0;
    let angle = 0;
    let escaped = false;

    for (let i = 0; i < rawText.length; i++) {
        const ch = rawText[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === '<' && pairedAngles.has(i)) angle++;
        else if (ch === '>' && pairedAngles.has(i)) angle = Math.max(0, angle - 1);

        if (ch === '|' && paren === 0 && square === 0 && curly === 0 && angle === 0) {
            segments.push(preserveWhitespace ? current : current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    segments.push(preserveWhitespace ? current : current.trim());
    return segments;
}

/**
 * 解析单部位 `通用tags|[状态1]tags|[状态2]tags` 分层写法。
 */
export function parseLayeredPartTags(rawValue: string): LayeredPartTags {
    const src = (rawValue || '').trim();
    if (!src) {
        return { commonTags: '', stateTags: {} };
    }

    const commonSegments: string[] = [];
    const stateBuckets = new Map<string, string[]>();

    for (const seg of splitTopLevelPipes(src)) {
        if (!seg) continue;
        const match = seg.match(/^\[([a-zA-Z0-9_-]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/);
        if (match) {
            const stateKey = match[1].toLowerCase();
            if (KNOWN_LAYER_STATE_SET.has(stateKey)) {
                const body = cleanTagSegments(match[2] || '', { deduplicate: true });
                if (body) {
                    const list = stateBuckets.get(stateKey) || [];
                    list.push(body);
                    stateBuckets.set(stateKey, list);
                }
                continue;
            }
        }
        const cleaned = cleanTagSegments(seg, { deduplicate: true });
        if (cleaned) {
            commonSegments.push(cleaned);
        }
    }

    const stateTags: Record<string, string> = {};
    for (const [k, list] of stateBuckets.entries()) {
        stateTags[k] = dedupeCommaTags(list);
    }

    return {
        commonTags: dedupeCommaTags(commonSegments),
        stateTags,
    };
}

/**
 * 按指定状态展开单部位标签：
 * - 指定 `'common'` 时：仅输出通用 Tags；
 * - 指定具体穿脱状态时：优先加载通用 Tags，随后附加目标状态 Tags 并去重；
 * - 未提供有效状态时返回空字符串，不做缺省降级。
 */
export function resolvePartTagsForState(rawValue: string, state: string): string {
    const normalizedState = (state || '').trim().toLowerCase();
    if (!normalizedState) {
        return '';
    }
    const parsed = parseLayeredPartTags(rawValue);
    if (normalizedState === 'common') {
        return parsed.commonTags;
    }
    const stateVal = parsed.stateTags[normalizedState] || '';
    return dedupeCommaTags([parsed.commonTags, stateVal]);
}

/**
 * 合并同一部位的两段分层标签文本，按通用层与各状态层分别去重重组。
 */
export function mergeLayeredPartTags(existingRaw: string, incomingRaw: string): string {
    const left = parseLayeredPartTags(existingRaw);
    const right = parseLayeredPartTags(incomingRaw);

    const commonMerged = dedupeCommaTags([left.commonTags, right.commonTags]);
    const allStates = new Set<string>([
        ...Object.keys(left.stateTags),
        ...Object.keys(right.stateTags),
    ]);

    const parts: string[] = [];
    if (commonMerged || allStates.size > 0) {
        parts.push(commonMerged);
    }
    for (const state of [...CHARACTER_PART_STATES, ...OUTFIT_PART_STATES]) {
        if (!allStates.has(state)) continue;
        const mergedState = dedupeCommaTags([
            left.stateTags[state] || '',
            right.stateTags[state] || '',
        ]);
        if (mergedState) {
            parts.push(`[${state}]${mergedState}`);
        }
    }

    return parts.join('|').replace(/^\|+$/, '');
}

/** 部位分层管理所属素材类型 */
export type MaterialLayerKind = 'character' | 'outfit';

/** 将角色或服装的各合法部位分层标签序列化为供 AI 任务读取的结构化摘要对象 */
export function serializeParts(
    kind: MaterialLayerKind,
    parts: Readonly<Record<string, string>> | undefined
): Record<string, Record<string, string>> {
    const out: Record<string, Record<string, string>> = {};
    if (!parts) return out;
    const isValidPart = kind === 'character' ? isCharacterPartKey : isOutfitPartKey;
    for (const [key, rawVal] of Object.entries(parts)) {
        if (!isValidPart(key) || !rawVal || !rawVal.trim()) continue;
        const parsed = parseLayeredPartTags(rawVal);
        const obj: Record<string, string> = {};
        if (parsed.commonTags.trim()) obj.common = parsed.commonTags.trim();
        for (const [st, tags] of Object.entries(parsed.stateTags)) {
            if (tags && tags.trim()) {
                obj[st] = tags.trim();
            }
        }
        if (Object.keys(obj).length > 0) {
            out[key] = obj;
        }
    }
    return out;
}

/** 部位标签编辑器视图模式（all 为原始完整分层文本，其余为单一层视图） */
export type MaterialPartLayerViewMode = 'all' | 'common' | CharacterPartState | OutfitPartState;

/** 单状态图层（非 all） */
export type MaterialPartSingleLayerKey = Exclude<MaterialPartLayerViewMode, 'all'>;

const MATERIAL_LAYER_DISPLAY_LABELS: Readonly<Record<string, string>> = {
    all: '全部',
    common: '基础',
    covered: '遮蔽',
    exposed: '暴露',
    nude: '全裸',
    intact: '完好',
    disheveled: '凌乱',
};

function getValidStatesForKind(kind: MaterialLayerKind): readonly string[] {
    return kind === 'character' ? CHARACTER_PART_STATES : OUTFIT_PART_STATES;
}

function getOtherStatesForKind(kind: MaterialLayerKind): readonly string[] {
    return kind === 'character' ? OUTFIT_PART_STATES : CHARACTER_PART_STATES;
}

/**
 * 校验单部位「全部（完整分层字符串）」输入是否存在语法错误。
 * 返回 null 表示合法；返回非空字符串表示具体错误原因。
 */
export function validateLayeredPartRawValue(
    kind: MaterialLayerKind,
    rawValue: string
): string | null {
    const src = rawValue || '';
    if (!src.trim()) {
        return null;
    }

    const validStates = new Set<string>(getValidStatesForKind(kind));
    const otherStates = new Set<string>(getOtherStatesForKind(kind));
    const validLabelHint =
        kind === 'character'
            ? '[covered] / [exposed] / [nude]'
            : '[intact] / [disheveled]';

    const segments = splitTopLevelPipes(src, false);
    const seenStates = new Set<string>();

    for (let idx = 0; idx < segments.length; idx++) {
        const trimmed = segments[idx];

        if (!trimmed) {
            if (idx === 0 && segments.length > 1) {
                continue;
            }
            return '存在多余或空的分层分隔符 |，请补充内容或删除多余分隔符';
        }

        if (idx > 0 && !trimmed.startsWith('[')) {
            return `分隔符 | 后缺少状态前缀，请使用 ${validLabelHint}`;
        }

        if (trimmed.startsWith('[')) {
            if (!trimmed.includes(']')) {
                return '存在未闭合的 [ 状态括号';
            }

            const stateMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/);
            if (stateMatch) {
                const rawKey = stateMatch[1].trim();
                const lowerKey = rawKey.toLowerCase();
                const body = (stateMatch[2] || '').trim();
                const bodyLooksCommaSeparated = /^[,，]/.test(body);

                if (otherStates.has(lowerKey)) {
                    return `状态 [${rawKey}] 不适用于当前${
                        kind === 'character' ? '角色' : '服装'
                    }，请改用 ${validLabelHint}`;
                }

                if (validStates.has(lowerKey)) {
                    if (seenStates.has(lowerKey)) {
                        return `状态 [${lowerKey}] 重复出现，请合并为单个区块`;
                    }
                    seenStates.add(lowerKey);
                    if (!body) {
                        return `状态 [${lowerKey}] 后方未填写标签内容`;
                    }
                    continue;
                }

                if (idx > 0 || (body && !bodyLooksCommaSeparated)) {
                    return `未知状态标记 [${rawKey}]，仅支持 ${validLabelHint}`;
                }
            }
        }
    }

    return null;
}

/**
 * 校验单个分层（基础或特定状态）下的输入框文本是否误写了语法分隔符或状态前缀。
 */
export function validateSingleLayerPartValue(
    _kind: MaterialLayerKind,
    layer: MaterialPartSingleLayerKey,
    rawValue: string
): string | null {
    const src = rawValue || '';
    if (!src.trim()) {
        return null;
    }

    if (splitTopLevelPipes(src, true).length > 1) {
        return '当前处于单状态编辑，请勿输入 | 分隔符（如需原始语法请切至「全部」）';
    }

    const trimmed = src.trim();
    if (trimmed.startsWith('[')) {
        if (!trimmed.includes(']')) {
            return '存在未闭合的 [ 括号';
        }
        const stateMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/);
        if (stateMatch) {
            const rawKey = stateMatch[1].trim();
            const lowerKey = rawKey.toLowerCase();
            const body = (stateMatch[2] || '').trim();
            const bodyLooksCommaSeparated = /^[,，]/.test(body);
            if (KNOWN_LAYER_STATE_SET.has(lowerKey) || (body && !bodyLooksCommaSeparated)) {
                const layerLabel = MATERIAL_LAYER_DISPLAY_LABELS[layer] || layer;
                return `当前已处于「${layerLabel}」分层，请勿手写 [${rawKey}] 前缀`;
            }
        }
    }

    return null;
}

/** 从完整多层文本中拆出未裁剪空格的各层原文（供单层受控输入无跳字编辑使用） */
function extractRawLayerSegments(
    kind: MaterialLayerKind,
    rawValue: string
): {
    common: string;
    states: Record<string, string>;
} {
    const validStates = new Set<string>(getValidStatesForKind(kind));
    const segments = splitTopLevelPipes(rawValue || '', true);
    const commonParts: string[] = [];
    const states: Record<string, string> = {};

    for (let idx = 0; idx < segments.length; idx++) {
        const seg = segments[idx];
        const trimmedStart = seg.replace(/^\s+/, '');
        const match = trimmedStart.match(/^\[([a-zA-Z0-9_-]+)\]([ \t]*[:：]?[ \t]*)?([\s\S]*)$/);
        if (match && validStates.has(match[1].toLowerCase())) {
            const stateKey = match[1].toLowerCase();
            const body = match[3] ?? '';
            states[stateKey] = states[stateKey] ? `${states[stateKey]}, ${body}` : body;
        } else if (seg || idx === 0) {
            if (seg.trim()) {
                commonParts.push(seg);
            }
        }
    }

    return {
        common: commonParts.join(', '),
        states,
    };
}

/** 读取指定分层的展示内容（保留输入过程中的尾随空格与逗号） */
export function readLayeredPartLayerRaw(
    kind: MaterialLayerKind,
    rawValue: string,
    layer: MaterialPartSingleLayerKey
): string {
    const extracted = extractRawLayerSegments(kind, rawValue);
    if (layer === 'common') {
        return extracted.common;
    }
    return extracted.states[layer] ?? '';
}

/** 更新指定分层的词条并按标准顺序无损重组回 `基础|[状态]词条` 字符串 */
export function setLayeredPartLayerRaw(
    kind: MaterialLayerKind,
    rawValue: string,
    layer: MaterialPartSingleLayerKey,
    nextLayerValue: string
): string {
    const extracted = extractRawLayerSegments(kind, rawValue);
    let common = layer === 'common' ? nextLayerValue : extracted.common.trim();
    const states: Record<string, string> = {};
    const orderedStates = getValidStatesForKind(kind);

    for (const st of orderedStates) {
        states[st] = st === layer ? nextLayerValue : (extracted.states[st] || '').trim();
    }

    const activeStateSegments: string[] = [];
    for (const st of orderedStates) {
        const val = states[st];
        if (val && (val.trim() || st === layer)) {
            activeStateSegments.push(`[${st}]${val}`);
        }
    }

    if (activeStateSegments.length === 0) {
        return common;
    }
    if (layer !== 'common') {
        common = common.trim();
    }
    return `${common}|${activeStateSegments.join('|')}`;
}

/** 批量校验整份部位字典的所有语法错误，返回 `{ partKey: errorMsg }` */
export function validateMaterialPartsMap(
    kind: MaterialLayerKind,
    parts: Readonly<Record<string, string>>
): Record<string, string> {
    const errors: Record<string, string> = {};
    for (const [key, value] of Object.entries(parts || {})) {
        const err = validateLayeredPartRawValue(kind, value || '');
        if (err) {
            errors[key] = err;
        }
    }
    return errors;
}

/**
 * 估算提示词标签文本的 Token 用量（兼容英文 Danbooru 标签、权重括号与中文字符）。
 */
export function estimateTagTokens(text: string): number {
    const trimmed = (text || '').trim();
    if (!trimmed) {
        return 0;
    }

    let cjkCount = 0;
    const nonCjkText = trimmed.replace(/[\u4e00-\u9fa5\u3040-\u30ff]/g, () => {
        cjkCount++;
        return ' ';
    });

    const asciiWords = nonCjkText
        .split(/[\s,，_():：[\]{}|/\\-]+/)
        .filter((w) => w.length > 0);
    const punctCount = (nonCjkText.match(/[,():[\]{}]/g) || []).length;

    let wordTokens = 0;
    for (const w of asciiWords) {
        wordTokens += Math.max(1, Math.ceil(w.length / 5));
    }

    return Math.ceil(cjkCount * 1.2) + wordTokens + Math.ceil(punctCount * 0.5);
}
