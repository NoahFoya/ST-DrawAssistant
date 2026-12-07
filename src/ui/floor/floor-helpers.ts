/**
 * 楼层装饰纯辅助函数集合 (FloorHelpers)。
 *
 * @remarks
 * 从 MessageDecorator 中抽离无实例状态依赖的纯计算、资产预校验与 DOM 指令节点替换逻辑，
 * 以便独立进行单元测试并保持主控制器聚焦于事件调度与交互生命周期。
 */

import { parseXmlCloseTagName, parseXmlOpenTagName, resolvePromptTagPair } from '../../domain';
import type { promptPipeline } from '../../pipeline/prompt-pipeline';
import { settingsStore } from '../../store/settings-store';
import {
    isIgnoredFloorContentElement,
    isInsideIgnoredFloorContent,
    NON_TEXT_VISIBLE_TAGS,
} from './floor-dom-locator';

type ExtractedFloorCommand = ReturnType<typeof promptPipeline.extractCommands>[number];

function createFloorSlotElement(instructionIndex: number): HTMLElement {
    const slotElement = document.createElement('div');
    slotElement.className = 'da-floor-slot st-da-root';
    slotElement.setAttribute('data-instruction-index', String(instructionIndex));
    return slotElement;
}

function resolveCommandTagPair(cmd: ExtractedFloorCommand): { startTag: string; endTag: string } {
    if (cmd.startTag && cmd.endTag) {
        return { startTag: cmd.startTag, endTag: cmd.endTag };
    }
    return resolvePromptTagPair({
        promptStartTag: settingsStore.get('promptStartTag'),
        promptEndTag: settingsStore.get('promptEndTag'),
    });
}

interface FloorDomSpan {
    readonly kind:
        | 'text'
        | 'virtual-end'
        | 'virtual-end-prefix'
        | 'virtual-setext-end'
        | 'virtual-xml-open'
        | 'virtual-xml-close';
    readonly node: Node;
    readonly element?: Element;
    readonly start: number;
    readonly end: number;
    readonly text: string;
    readonly allowTagBoundary: boolean;
}

function classifyMarkdownHashHeading(
    node: Element,
    endTag: string
): { kind: 'empty-or-standalone' | 'prefixed-heading' } | null {
    const hashMatch = endTag.trim().match(/^(#{1,})$/);
    if (!hashMatch) {
        return null;
    }
    const count = hashMatch[1].length;
    const trimmedText = (node.textContent || '').trim();
    if (count > 6) {
        if (node.tagName === 'H6' && trimmedText === '#'.repeat(count - 6)) {
            return { kind: 'empty-or-standalone' };
        }
        return null;
    }
    const expectedTag = `H${count}`;
    const degradedTag = count >= 2 ? `H${count - 1}` : null;
    // Showdown 在未开启 requireSpaceBeforeHeadingText 时，会把独立行 ### 等解析为 <h{k-1}>#</h{k-1}>
    if (degradedTag && node.tagName === degradedTag && trimmedText === '#') {
        return { kind: 'empty-or-standalone' };
    }
    if (node.tagName === expectedTag) {
        if (!trimmedText || trimmedText === '#') {
            return { kind: 'empty-or-standalone' };
        }
        return { kind: 'prefixed-heading' };
    }
    return null;
}

function isMarkdownSetextHeadingMatch(tagName: string, endTag: string): boolean {
    const trimmed = endTag.trim();
    if (/^-{3,}$/.test(trimmed)) {
        return tagName === 'H2';
    }
    if (/^={3,}$/.test(trimmed)) {
        return tagName === 'H1';
    }
    return false;
}

function isMarkdownHrMatch(tagName: string, endTag: string): boolean {
    return tagName === 'HR' && /^(?:-{3,}|\*{3,}|_{3,})$/.test(endTag.trim());
}

/**
 * 收集消息正文 DOM 中的可见文本片段及被 Markdown 渲染消耗的结束标记节点（如空 `<h3>`、`<hr>` 或自定义 XML 标签）。
 * 跳过 `<pre>`、`<details>` 以及自身包含起始标记的行内 `<code>` 示例，但保留正文中合法的行内 `<code>` 文本以便随指令一并替换。
 */
function collectFloorDomSpans(
    container: HTMLElement,
    startTag: string,
    endTag: string
): { spans: FloorDomSpan[]; concat: string } {
    const spans: FloorDomSpan[] = [];
    const chunks: string[] = [];
    let offset = 0;

    const lowerStart = startTag.trim().toLowerCase();
    const xmlStartName = parseXmlOpenTagName(startTag);
    const xmlEndName = parseXmlCloseTagName(endTag);
    const hasPairedXmlElement = Boolean(
        xmlStartName && xmlEndName && xmlStartName.toLowerCase() === xmlEndName.toLowerCase()
    );

    const pushSpan = (span: Omit<FloorDomSpan, 'start' | 'end'>) => {
        if (!span.text) return;
        const start = offset;
        const end = offset + span.text.length;
        spans.push({ ...span, start, end });
        chunks.push(span.text);
        offset = end;
    };

    const walk = (node: Node, inInlineCode: boolean) => {
        if (node.nodeType === Node.TEXT_NODE) {
            const value = node.nodeValue || '';
            if (value) {
                pushSpan({
                    kind: 'text',
                    node,
                    text: value,
                    allowTagBoundary: !inInlineCode,
                });
            }
            return;
        }

        if (!(node instanceof Element)) {
            return;
        }

        if (isIgnoredFloorContentElement(node, { ignorePre: true })) {
            return;
        }

        if (node.tagName === 'CODE') {
            if (lowerStart && (node.textContent || '').toLowerCase().includes(lowerStart)) {
                return;
            }
            for (let i = 0; i < node.childNodes.length; i++) {
                walk(node.childNodes[i], true);
            }
            return;
        }

        const headingMatch = classifyMarkdownHashHeading(node, endTag);
        if (headingMatch) {
            if (headingMatch.kind === 'empty-or-standalone') {
                pushSpan({
                    kind: 'virtual-end',
                    node,
                    element: node,
                    text: `\n${endTag}`,
                    allowTagBoundary: true,
                });
                return;
            }
            pushSpan({
                kind: 'virtual-end-prefix',
                node,
                element: node,
                text: `\n${endTag} `,
                allowTagBoundary: true,
            });
            for (let i = 0; i < node.childNodes.length; i++) {
                walk(node.childNodes[i], inInlineCode);
            }
            return;
        }

        if (isMarkdownSetextHeadingMatch(node.tagName, endTag)) {
            for (let i = 0; i < node.childNodes.length; i++) {
                walk(node.childNodes[i], inInlineCode);
            }
            pushSpan({
                kind: 'virtual-setext-end',
                node,
                element: node,
                text: `\n${endTag}`,
                allowTagBoundary: true,
            });
            return;
        }

        if (isMarkdownHrMatch(node.tagName, endTag)) {
            pushSpan({
                kind: 'virtual-end',
                node,
                element: node,
                text: `\n${endTag}`,
                allowTagBoundary: true,
            });
            return;
        }

        if (hasPairedXmlElement && node.tagName.toLowerCase() === xmlStartName!.toLowerCase()) {
            pushSpan({
                kind: 'virtual-xml-open',
                node,
                element: node,
                text: startTag,
                allowTagBoundary: true,
            });
            for (let i = 0; i < node.childNodes.length; i++) {
                walk(node.childNodes[i], inInlineCode);
            }
            pushSpan({
                kind: 'virtual-xml-close',
                node,
                element: node,
                text: endTag,
                allowTagBoundary: true,
            });
            return;
        }

        for (let i = 0; i < node.childNodes.length; i++) {
            walk(node.childNodes[i], inInlineCode);
        }
    };

    for (let i = 0; i < container.childNodes.length; i++) {
        walk(container.childNodes[i], false);
    }

    return { spans, concat: chunks.join('') };
}

function normalizePromptCompareText(raw: string): string {
    return (raw || '')
        .replace(/<[a-zA-Z_][^>\r\n]*>/g, '')
        .replace(/^\s*[-*+>]\s+/gm, '')
        .replace(/^\s*\d+[.)、]\s+/gm, '')
        .replace(/^\s*#{1,6}\s+/gm, '')
        .replace(/[*_`~]/g, '')
        .replace(/\s+/g, '')
        .toLowerCase();
}

function containsNonSlotVisibleContent(node: Node, slotElement: HTMLElement): boolean {
    if (node === slotElement) {
        return false;
    }
    if (node.nodeType === Node.TEXT_NODE) {
        return Boolean((node.nodeValue || '').trim());
    }
    if (node instanceof Element) {
        if (
            NON_TEXT_VISIBLE_TAGS.has(node.tagName) ||
            node.classList.contains('da-floor-slot') ||
            node.classList.contains('da-floor-archive-badges')
        ) {
            return true;
        }
        for (let i = 0; i < node.childNodes.length; i++) {
            if (containsNonSlotVisibleContent(node.childNodes[i], slotElement)) {
                return true;
            }
        }
    }
    return false;
}

function collectTouchedAncestors(node: Node, root: HTMLElement): Element[] {
    const list: Element[] = [];
    let cur = node.parentNode;
    while (cur && cur !== root) {
        if (cur instanceof Element) {
            list.push(cur);
        }
        cur = cur.parentNode;
    }
    return list;
}

function trimAdjacentBreakNodes(parent: Node | null, anchor: Node, direction: 'after' | 'before'): void {
    if (!parent) return;
    let cursor = direction === 'after' ? anchor.nextSibling : anchor.previousSibling;
    while (cursor) {
        const next = direction === 'after' ? cursor.nextSibling : cursor.previousSibling;
        if (cursor.nodeType === Node.TEXT_NODE && !(cursor.nodeValue || '').trim()) {
            parent.removeChild(cursor);
            cursor = next;
            continue;
        }
        if (cursor instanceof Element && cursor.tagName === 'BR') {
            parent.removeChild(cursor);
            cursor = next;
            continue;
        }
        break;
    }
}

function findSpanIndexAtOffset(spans: readonly FloorDomSpan[], pos: number): number {
    return spans.findIndex((s) => pos >= s.start && pos < s.end);
}

function isValidHashDelimiterBoundary(concat: string, pos: number, tag: string): boolean {
    if (tag.startsWith('#') && pos > 0 && concat[pos - 1] === '#') {
        return false;
    }
    if (tag.endsWith('#') && pos + tag.length < concat.length && concat[pos + tag.length] === '#') {
        return false;
    }
    return true;
}

function unwrapHeadingElementToParagraph(heading: Element): void {
    const parent = heading.parentNode;
    if (!parent) return;
    const p = document.createElement('p');
    while (heading.firstChild) {
        p.appendChild(heading.firstChild);
    }
    parent.replaceChild(p, heading);
}

function finalizeHeadingAfterSlotExtraction(heading: Element, slotElement: HTMLElement): void {
    if (!heading.parentNode) return;
    if (!containsNonSlotVisibleContent(heading, slotElement)) {
        if (heading.contains(slotElement)) {
            heading.parentNode.insertBefore(slotElement, heading);
        }
        heading.remove();
        return;
    }
    unwrapHeadingElementToParagraph(heading);
}

function tryReplaceAcrossDomNodes(
    container: HTMLElement,
    cmd: ExtractedFloorCommand
): HTMLElement | null {
    const { startTag, endTag } = resolveCommandTagPair(cmd);
    if (startTag.toLowerCase() === endTag.toLowerCase()) {
        return null;
    }

    const { spans, concat } = collectFloorDomSpans(container, startTag, endTag);
    if (spans.length === 0 || !concat) {
        return null;
    }

    const lowerConcat = concat.toLowerCase();
    const lowerStart = startTag.toLowerCase();
    const lowerEnd = endTag.toLowerCase();

    const candidates: Array<{ sPos: number; eEnd: number; body: string }> = [];
    let cursor = 0;
    while (cursor < lowerConcat.length) {
        const sPos = lowerConcat.indexOf(lowerStart, cursor);
        if (sPos === -1) break;
        const sSpanIdx = findSpanIndexAtOffset(spans, sPos);
        if (sSpanIdx === -1 || !spans[sSpanIdx].allowTagBoundary || (sPos > 0 && concat[sPos - 1] === '`')) {
            cursor = sPos + 1;
            continue;
        }

        const bodyStart = sPos + lowerStart.length;
        let searchFrom = bodyStart;
        let matchedEndPos = -1;
        while (searchFrom < lowerConcat.length) {
            const ePos = lowerConcat.indexOf(lowerEnd, searchFrom);
            if (ePos === -1) break;
            const eSpanIdx = findSpanIndexAtOffset(spans, ePos);
            if (
                eSpanIdx !== -1 &&
                spans[eSpanIdx].allowTagBoundary &&
                isValidHashDelimiterBoundary(concat, ePos, endTag) &&
                concat[ePos + lowerEnd.length] !== '`'
            ) {
                matchedEndPos = ePos;
                break;
            }
            searchFrom = ePos + 1;
        }
        if (matchedEndPos === -1) break;

        const nestedStart = lowerConcat.indexOf(lowerStart, bodyStart);
        if (nestedStart !== -1 && nestedStart < matchedEndPos) {
            const nestedSpanIdx = findSpanIndexAtOffset(spans, nestedStart);
            if (nestedSpanIdx !== -1 && spans[nestedSpanIdx].allowTagBoundary) {
                cursor = nestedStart;
                continue;
            }
        }

        candidates.push({
            sPos,
            eEnd: matchedEndPos + lowerEnd.length,
            body: concat.slice(bodyStart, matchedEndPos),
        });
        cursor = matchedEndPos + lowerEnd.length;
    }

    const targetPromptText =
        typeof cmd.promptText === 'string'
            ? cmd.promptText
            : ((cmd as { rawPrompt?: string }).rawPrompt ?? '');
    const normalizedTarget = normalizePromptCompareText(targetPromptText);

    // 若自定义起止标记为 XML 标签且被宿主 DOMPurify 剥离，尝试按规范化正文连续节点回退定位
    if (candidates.length === 0 && parseXmlOpenTagName(startTag) && normalizedTarget) {
        for (let i = 0; i < spans.length; i++) {
            if (!spans[i].allowTagBoundary || spans[i].kind !== 'text') continue;
            let acc = '';
            for (let j = i; j < spans.length; j++) {
                acc += spans[j].text;
                const normAcc = normalizePromptCompareText(acc);
                if (normAcc === normalizedTarget) {
                    candidates.push({
                        sPos: spans[i].start,
                        eEnd: spans[j].end,
                        body: acc,
                    });
                    break;
                }
                if (normAcc.length > normalizedTarget.length) {
                    break;
                }
            }
            if (candidates.length > 0) break;
        }
    }

    if (candidates.length === 0) {
        return null;
    }

    const chosen = !normalizedTarget
        ? candidates[0]
        : candidates.find((c) => normalizePromptCompareText(c.body) === normalizedTarget) ??
          (normalizedTarget.length >= 24
              ? candidates.find((c) =>
                    normalizePromptCompareText(c.body).startsWith(normalizedTarget.slice(0, 24))
                )
              : undefined);
    if (!chosen) {
        return null;
    }

    const startSpanIdx = findSpanIndexAtOffset(spans, chosen.sPos);
    const endSpanIdx = findSpanIndexAtOffset(spans, chosen.eEnd - 1);
    if (startSpanIdx === -1 || endSpanIdx === -1) {
        return null;
    }

    const startSpan = spans[startSpanIdx];
    const endSpan = spans[endSpanIdx];
    const slotElement = createFloorSlotElement(cmd.instructionIndex);

    // 整段文本或整段自包含自定义 XML 元素可直接原地替换
    if (
        startSpanIdx === endSpanIdx &&
        startSpan.kind === 'text' &&
        startSpan.node.nodeType === Node.TEXT_NODE
    ) {
        const node = startSpan.node as Text;
        const startLocal = chosen.sPos - startSpan.start;
        const endLocal = chosen.eEnd - startSpan.start;
        const val = node.nodeValue || '';
        const fragment = document.createDocumentFragment();
        const beforeText = val.slice(0, startLocal);
        const afterText = val.slice(endLocal);
        if (beforeText) fragment.appendChild(document.createTextNode(beforeText));
        fragment.appendChild(slotElement);
        if (afterText) fragment.appendChild(document.createTextNode(afterText));
        node.parentNode?.replaceChild(fragment, node);
        return slotElement;
    }

    if (
        startSpan.kind === 'virtual-xml-open' &&
        endSpan.kind === 'virtual-xml-close' &&
        startSpan.element &&
        startSpan.element === endSpan.element
    ) {
        startSpan.element.parentNode?.replaceChild(slotElement, startSpan.element);
        return slotElement;
    }

    // 跨多个 DOM 节点（如 Markdown 拆出的 <p> / <br> / <ul><li> / <h3>）：先收集受影响祖先再清文本并剪除空壳
    const touchedSet = new Set<Element>();
    const touchedOrdered: Element[] = [];
    for (let i = startSpanIdx; i <= endSpanIdx; i++) {
        for (const anc of collectTouchedAncestors(spans[i].node, container)) {
            if (!touchedSet.has(anc)) {
                touchedSet.add(anc);
                touchedOrdered.push(anc);
            }
        }
    }

    const startLocal = chosen.sPos - startSpan.start;
    let beforeStartText = '';
    if (startSpan.kind === 'text' && startSpan.node.nodeType === Node.TEXT_NODE) {
        const startNode = startSpan.node as Text;
        beforeStartText = (startNode.nodeValue || '').slice(0, startLocal);
        startNode.nodeValue = beforeStartText;
        startNode.parentNode?.insertBefore(slotElement, startNode.nextSibling);
    } else if (startSpan.element) {
        startSpan.element.parentNode?.insertBefore(slotElement, startSpan.element);
    }

    for (let i = startSpanIdx + 1; i < endSpanIdx; i++) {
        const sp = spans[i];
        if (sp.kind === 'text' && sp.node.nodeType === Node.TEXT_NODE) {
            (sp.node as Text).nodeValue = '';
        } else if (sp.kind === 'virtual-end' && sp.element) {
            sp.element.remove();
        } else if (
            (sp.kind === 'virtual-end-prefix' || sp.kind === 'virtual-setext-end') &&
            sp.element
        ) {
            finalizeHeadingAfterSlotExtraction(sp.element, slotElement);
        }
    }

    if (endSpanIdx !== startSpanIdx) {
        if (endSpan.kind === 'text' && endSpan.node.nodeType === Node.TEXT_NODE) {
            const endNode = endSpan.node as Text;
            const endLocal = chosen.eEnd - endSpan.start;
            endNode.nodeValue = (endNode.nodeValue || '').slice(endLocal);
            trimAdjacentBreakNodes(endNode.parentNode, endNode, 'before');
        } else if (endSpan.kind === 'virtual-end' && endSpan.element) {
            endSpan.element.remove();
        } else if (
            (endSpan.kind === 'virtual-end-prefix' || endSpan.kind === 'virtual-setext-end') &&
            endSpan.element
        ) {
            finalizeHeadingAfterSlotExtraction(endSpan.element, slotElement);
        } else if (endSpan.kind === 'virtual-xml-close' && endSpan.element) {
            endSpan.element.remove();
        }
    }

    trimAdjacentBreakNodes(slotElement.parentNode, slotElement, 'after');
    if (!beforeStartText.trim()) {
        trimAdjacentBreakNodes(slotElement.parentNode, slotElement, 'before');
    }

    for (const ancestor of touchedOrdered) {
        if (!container.contains(ancestor)) continue;
        if (!containsNonSlotVisibleContent(ancestor, slotElement)) {
            if (ancestor.contains(slotElement)) {
                ancestor.parentNode?.insertBefore(slotElement, ancestor);
            }
            ancestor.remove();
        }
    }

    return slotElement;
}

/**
 * 将消息文本节点中的生图指令标记替换为 `.da-floor-slot` 挂载容器节点。
 *
 * @param container 消息文本宿主 DOM 容器 (.mes_text)
 * @param commands 已提取的生图指令列表
 * @returns instructionIndex 到容器 DOM 节点的映射
 */
export function replaceCommandsWithFloorSlots(
    container: HTMLElement,
    commands: ExtractedFloorCommand[]
): Map<number, HTMLElement> {
    const slotsMap = new Map<number, HTMLElement>();
    if (!container || commands.length === 0) {
        return slotsMap;
    }

    // 先检查是否已有现成容器
    for (const cmd of commands) {
        const existing = container.querySelector(
            `.da-floor-slot[data-instruction-index="${cmd.instructionIndex}"]`
        ) as HTMLElement | null;
        if (existing) {
            slotsMap.set(cmd.instructionIndex, existing);
        }
    }

    // 若全部容器已就绪，直接返回
    if (slotsMap.size === commands.length) {
        return slotsMap;
    }

    for (const cmd of commands) {
        if (slotsMap.has(cmd.instructionIndex)) {
            continue;
        }

        // 每次动态重新遍历纯文本节点，避免多指令切分导致脱落节点的 DOMException
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
        let targetTextNode: Text | null = null;
        let matchIndex = -1;
        let matchLength = cmd.rawMatch.length;

        while (true) {
            const node = walker.nextNode() as Text | null;
            if (!node) {
                break;
            }
            if (isInsideIgnoredFloorContent(node, container)) {
                continue;
            }
            const content = node.nodeValue || '';
            const idx = content.indexOf(cmd.rawMatch);
            if (idx !== -1) {
                targetTextNode = node;
                matchIndex = idx;
                matchLength = cmd.rawMatch.length;
                break;
            }
        }

        // 若完整 rawMatch 遇到换行或空格在 Markdown 渲染中被规范化，先尝试在单节点内用宽松空白正则匹配
        if (!targetTextNode) {
            const tokens = cmd.rawMatch.trim().split(/\s+/).filter(Boolean);
            if (tokens.length > 0) {
                const looseRegex = new RegExp(
                    tokens.map((t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+'),
                    'i'
                );
                const looseWalker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
                while (true) {
                    const node = looseWalker.nextNode() as Text | null;
                    if (!node) break;
                    if (isInsideIgnoredFloorContent(node, container)) {
                        continue;
                    }
                    const content = node.nodeValue || '';
                    const m = looseRegex.exec(content);
                    if (m && m.index !== undefined) {
                        targetTextNode = node;
                        matchIndex = m.index;
                        matchLength = m[0].length;
                        break;
                    }
                }
            }
        }

        if (targetTextNode && targetTextNode.parentNode && matchIndex !== -1) {
            const parentNode = targetTextNode.parentNode;
            const textContent = targetTextNode.nodeValue || '';
            const beforeText = textContent.substring(0, matchIndex);
            const afterText = textContent.substring(matchIndex + matchLength);
            const slotElement = createFloorSlotElement(cmd.instructionIndex);

            const fragment = document.createDocumentFragment();
            if (beforeText) {
                fragment.appendChild(document.createTextNode(beforeText));
            }
            fragment.appendChild(slotElement);
            if (afterText) {
                fragment.appendChild(document.createTextNode(afterText));
            }

            parentNode.replaceChild(fragment, targetTextNode);
            slotsMap.set(cmd.instructionIndex, slotElement);
            continue;
        }

        // 当指令内包含多行/空行或列表而被宿主 Markdown 拆分为多节点时，执行跨节点匹配与空容器回收
        const crossNodeSlot = tryReplaceAcrossDomNodes(container, cmd);
        if (crossNodeSlot) {
            slotsMap.set(cmd.instructionIndex, crossNodeSlot);
        }
    }

    return slotsMap;
}
