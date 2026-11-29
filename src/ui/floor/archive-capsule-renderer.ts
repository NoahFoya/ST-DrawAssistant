/**
 * 楼层角色与服装档案块折叠及胶囊徽标渲染器 (`archive-capsule-renderer.ts`)。
 */

import type { CharacterExtractionConfig } from '@types';
import { parseXmlCloseTagName, parseXmlOpenTagName, splitKeywordTokens } from '../../domain';
import type { ExtractedArchiveItem } from '../../pipeline/archive-extractor';

function isNodeInsidePluginUi(node: Node, root: HTMLElement): boolean {
    let cur: Node | null = node.parentNode;
    while (cur && cur !== root) {
        if (
            cur instanceof Element &&
            (cur.classList.contains('da-floor-slot') ||
                cur.classList.contains('da-floor-archive-badges') ||
                cur.tagName === 'DETAILS')
        ) {
            return true;
        }
        cur = cur.parentNode;
    }
    return false;
}

function collectArchiveTextNodes(container: HTMLElement): Text[] {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);
    while (true) {
        const node = walker.nextNode() as Text | null;
        if (!node) break;
        if (!isNodeInsidePluginUi(node, container) && node.nodeValue) {
            nodes.push(node);
        }
    }
    return nodes;
}

function removeEmptyArchiveAncestors(nodes: readonly Node[], root: HTMLElement): void {
    const visited = new Set<Element>();
    const toCheck: Element[] = [];
    for (const n of nodes) {
        let cur = n.parentNode;
        while (cur && cur !== root) {
            if (cur instanceof Element && !visited.has(cur)) {
                visited.add(cur);
                toCheck.push(cur);
            }
            cur = cur.parentNode;
        }
    }
    for (const el of toCheck) {
        if (!root.contains(el)) continue;
        if (
            el.classList.contains('da-floor-slot') ||
            el.classList.contains('da-floor-archive-badges')
        ) {
            continue;
        }
        const hasVisibleElement = Boolean(
            el.querySelector('img, svg, video, audio, canvas, button, input, textarea, .da-floor-slot')
        );
        if (!hasVisibleElement && !(el.textContent || '').trim()) {
            el.remove();
        }
    }
}

function collapseArchiveBlockInDom(
    container: HTMLElement,
    arch: ExtractedArchiveItem,
    extractionCfg: CharacterExtractionConfig
): void {
    const sTag =
        (arch.kind === 'character'
            ? extractionCfg?.charStartTag
            : extractionCfg?.outfitStartTag)?.trim() ||
        (arch.kind === 'character' ? '<character>' : '<outfit>');
    const eTag =
        (arch.kind === 'character'
            ? extractionCfg?.charEndTag
            : extractionCfg?.outfitEndTag)?.trim() ||
        (arch.kind === 'character' ? '</character>' : '</outfit>');

    const lowerRaw = arch.rawBlock.toLowerCase();
    const singleNodes = collectArchiveTextNodes(container);
    for (const node of singleNodes) {
        const val = node.nodeValue || '';
        const exactIdx = val.indexOf(arch.rawBlock);
        const idx = exactIdx !== -1 ? exactIdx : val.toLowerCase().indexOf(lowerRaw);
        if (idx !== -1) {
            const before = val.slice(0, idx);
            const after = val.slice(idx + arch.rawBlock.length);
            node.nodeValue = `${before}${after}`.trim();
            removeEmptyArchiveAncestors([node], container);
            return;
        }
    }

    // 若宿主将 <character>...</character> 解析为自定义 DOM 元素且包含该档案名称，直接移除该元素
    const xmlStart = parseXmlOpenTagName(sTag);
    const xmlEnd = parseXmlCloseTagName(eTag);
    if (xmlStart && xmlEnd && xmlStart.toLowerCase() === xmlEnd.toLowerCase()) {
        const lowerName = arch.name.trim().toLowerCase();
        for (const el of container.querySelectorAll(xmlStart.toLowerCase())) {
            if (isNodeInsidePluginUi(el, container)) continue;
            if (!lowerName || (el.textContent || '').toLowerCase().includes(lowerName)) {
                const parent = el.parentNode;
                el.remove();
                if (parent && parent instanceof Element && parent !== container) {
                    removeEmptyArchiveAncestors([parent], container);
                }
                return;
            }
        }
    }

    // 跨多节点（<p> / <br> / <pre><code>）大小写无关匹配并剔除空容器外壳
    const allTextNodes = collectArchiveTextNodes(container);
    if (allTextNodes.length === 0) return;

    const lowerStart = sTag.toLowerCase();
    const lowerEnd = eTag.toLowerCase();
    const lowerName = arch.name.trim().toLowerCase();

    const spans: Array<{ node: Text; start: number; end: number }> = [];
    const chunks: string[] = [];
    let offset = 0;
    for (const node of allTextNodes) {
        const v = node.nodeValue || '';
        spans.push({ node, start: offset, end: offset + v.length });
        chunks.push(v);
        offset += v.length;
    }
    const concat = chunks.join('');
    const lowerConcat = concat.toLowerCase();

    let cursor = 0;
    let chosenStart = -1;
    let chosenEnd = -1;
    while (cursor < lowerConcat.length) {
        const sPos = lowerConcat.indexOf(lowerStart, cursor);
        if (sPos === -1) break;
        const bodyStart = sPos + lowerStart.length;
        const ePos = lowerConcat.indexOf(lowerEnd, bodyStart);
        if (ePos === -1) break;
        const nestedStart = lowerConcat.indexOf(lowerStart, bodyStart);
        if (nestedStart !== -1 && nestedStart < ePos) {
            cursor = nestedStart;
            continue;
        }
        const bodyLower = lowerConcat.slice(bodyStart, ePos);
        if (!lowerName || bodyLower.includes(lowerName)) {
            chosenStart = sPos;
            chosenEnd = ePos + lowerEnd.length;
            break;
        }
        cursor = ePos + lowerEnd.length;
    }

    if (chosenStart === -1 || chosenEnd === -1) return;

    const startSpanIdx = spans.findIndex((s) => chosenStart >= s.start && chosenStart < s.end);
    const endSpanIdx = spans.findIndex((s) => chosenEnd - 1 >= s.start && chosenEnd - 1 < s.end);
    if (startSpanIdx === -1 || endSpanIdx === -1) return;

    const touched: Node[] = [];
    if (startSpanIdx === endSpanIdx) {
        const sp = spans[startSpanIdx];
        const v = sp.node.nodeValue || '';
        sp.node.nodeValue = v.slice(0, chosenStart - sp.start) + v.slice(chosenEnd - sp.start);
        touched.push(sp.node);
    } else {
        const startSp = spans[startSpanIdx];
        const endSp = spans[endSpanIdx];
        startSp.node.nodeValue = (startSp.node.nodeValue || '').slice(0, chosenStart - startSp.start);
        touched.push(startSp.node);
        for (let i = startSpanIdx + 1; i < endSpanIdx; i++) {
            spans[i].node.nodeValue = '';
            touched.push(spans[i].node);
        }
        endSp.node.nodeValue = (endSp.node.nodeValue || '').slice(chosenEnd - endSp.start);
        touched.push(endSp.node);
    }

    removeEmptyArchiveAncestors(touched, container);
}

/**
 * 折叠消息正文中的档案块原文（按需）并挂载轻量可点击 `.da-floor-archive-badges` 胶囊栏。
 */
export function renderArchiveCapsules(params: {
    container: HTMLElement;
    archives: ExtractedArchiveItem[];
    extractionCfg: CharacterExtractionConfig;
    onBadgeClick: (items: ExtractedArchiveItem[]) => void;
}): void {
    const { container, archives, extractionCfg, onBadgeClick } = params;

    const oldBadgeBar = container.querySelector('.da-floor-archive-badges');
    if (oldBadgeBar) {
        oldBadgeBar.remove();
    }

    if (archives.length === 0) {
        return;
    }

    const shouldCollapse = extractionCfg?.collapseInFloor !== false;
    if (shouldCollapse) {
        for (const arch of archives) {
            collapseArchiveBlockInDom(container, arch, extractionCfg);
        }
    }

    const badgeBar = document.createElement('div');
    badgeBar.className = 'da-floor-archive-badges';

    for (const arch of archives) {
        const firstAlias = splitKeywordTokens(arch.aliases)[0] || '';
        const labelSuffix =
            firstAlias && firstAlias.toLowerCase() !== arch.name.toLowerCase()
                ? ` (${firstAlias})`
                : '';
        const badge = document.createElement('button');
        badge.type = 'button';
        badge.className = 'da-btn da-btn--secondary da-btn--sm da-floor-archive-badge';
        badge.textContent =
            arch.kind === 'character'
                ? `角色档案: ${arch.name}${labelSuffix}`
                : `服装档案: ${arch.name}${labelSuffix}`;
        badge.title = '点击查看或导入该楼层提取的角色/服装档案';
        badge.addEventListener('click', (e) => {
            e.stopPropagation();
            onBadgeClick(archives);
        });
        badgeBar.appendChild(badge);
    }

    container.appendChild(badgeBar);
}
