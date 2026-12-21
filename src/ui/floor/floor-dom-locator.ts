/**
 * 楼层 DOM 定位、容器挂载与 MutationObserver 恢复控制器 (`floor-dom-locator.ts`)。
 */

import { matchesFloorSlotScope } from '../../pipeline/floor-coordinator';
import { logger } from '../../util/logger';

const OBSERVER_RECOVERY_WINDOW_MS = 1000;
const OBSERVER_RECOVERY_MAX_RETRIES = 5;

export interface ObservedFloorState {
    chatId: string;
    messageId: number;
    swipeId: number;
    mesElement: HTMLElement;
    mesText: HTMLElement;
    expectedNodes: Set<HTMLElement>;
}

/** 正文中始终排除扫描与替换的通用非文本容器标签（不含 `<pre>`，供档案提取差异化配置） */
const IGNORED_COMMON_FLOOR_TAGS = new Set([
    'DETAILS',
    'STYLE',
    'SCRIPT',
    'NOSCRIPT',
    'TEMPLATE',
]);

/** 不可拆分的非纯文本媒体/交互标签 */
export const NON_TEXT_VISIBLE_TAGS = new Set([
    'IMG',
    'SVG',
    'VIDEO',
    'AUDIO',
    'CANVAS',
    'IFRAME',
    'OBJECT',
    'EMBED',
    'BUTTON',
    'INPUT',
    'TEXTAREA',
]);

/** 不纳入正文文本拼接的插件自身及外部扩展渲染容器类名 */
const IGNORED_FLOOR_CONTAINER_CLASSES = [
    'da-floor-slot',
    'da-floor-archive-badges',
    'TH-render',
    'TH-collapse-code-block-button',
] as const;

/** 判断单个元素节点是否属于非正文排除容器（共享于指令定位与档案胶囊渲染） */
export function isIgnoredFloorContentElement(
    el: Element,
    options?: { readonly ignorePre?: boolean }
): boolean {
    if (options?.ignorePre !== false && el.tagName === 'PRE') {
        return true;
    }
    if (IGNORED_COMMON_FLOOR_TAGS.has(el.tagName) || NON_TEXT_VISIBLE_TAGS.has(el.tagName)) {
        return true;
    }
    for (const cls of IGNORED_FLOOR_CONTAINER_CLASSES) {
        if (el.classList.contains(cls)) {
            return true;
        }
    }
    return false;
}

/** 判断指定 DOM 节点是否位于插件容器、外部沙箱容器或排除标签内部 */
export function isInsideIgnoredFloorContent(
    node: Node,
    root: HTMLElement,
    options?: { readonly ignorePre?: boolean; readonly ignoreCode?: boolean }
): boolean {
    const ignorePre = options?.ignorePre !== false;
    const ignoreCode = options?.ignoreCode !== false;
    let cur: Node | null = node.parentNode;
    while (cur && cur !== root) {
        if (cur instanceof Element) {
            if (
                isIgnoredFloorContentElement(cur, { ignorePre }) ||
                (ignoreCode && cur.tagName === 'CODE')
            ) {
                return true;
            }
        }
        cur = cur.parentNode;
    }
    return false;
}

/** 构造楼层插件 DOM 节点清理 CSS 选择器 */
export function buildFloorCleanupSelector(
    scopePrefix: string,
    preserveFloorSlots?: boolean
): string {
    const prefix = scopePrefix ? `${scopePrefix} ` : '';
    const slotSelector = preserveFloorSlots
        ? '.da-floor-slot.da-floor-slot--appended'
        : '.da-floor-slot';
    return [
        '.da-floor-action-wrapper',
        '.da-floor-image-container',
        '.da-floor-image-skeleton',
        '.da-floor-archive-badges',
        slotSelector,
    ]
        .map((sel) => `${prefix}${sel}`)
        .join(', ');
}

/** 获取指定楼层对应的 `.mes` 外壳及其正文挂载容器（`.mes_text` 或回退 `.mes`） */
export function getMessageTextContainer(
    messageId: number
): { messageDom: HTMLElement; mesText: HTMLElement } | null {
    if (typeof document === 'undefined') {
        return null;
    }
    const messageDom = document.querySelector(
        `#chat .mes[mesid="${messageId}"]`
    ) as HTMLElement | null;
    if (!messageDom) {
        return null;
    }
    const mesText = (messageDom.querySelector('.mes_text') || messageDom) as HTMLElement;
    return { messageDom, mesText };
}

/** 动态解析指定楼层与指令序号当前在 DOM 中的 `.da-floor-slot` 插槽元素 */
export function resolveSlotElement(
    messageId: number,
    instructionIndex: number
): HTMLElement | null {
    const containerInfo = getMessageTextContainer(messageId);
    if (!containerInfo) {
        return null;
    }
    return containerInfo.messageDom.querySelector(
        `.da-floor-slot[data-instruction-index="${instructionIndex}"]`
    ) as HTMLElement | null;
}

/** 查找或补偿挂载当前生图指令对应的 `.da-floor-slot` 容器节点 */
export function ensureCommandSlotElement(
    targetContainer: HTMLElement,
    slotsMap: Map<number, HTMLElement>,
    instructionIndex: number,
    suppressObserver: (fn: () => void) => void
): HTMLElement {
    const directSlot = slotsMap.get(instructionIndex);
    if (directSlot && directSlot.isConnected && targetContainer.contains(directSlot)) {
        return directSlot;
    }

    let resolved!: HTMLElement;
    // 结构补偿挂载：若正文被外部脚本改写导致指令文本不在正文节点中，则在末尾追加独立容器
    suppressObserver(() => {
        const existing = targetContainer.querySelector(
            `.da-floor-slot[data-instruction-index="${instructionIndex}"]`
        ) as HTMLElement | null;
        if (existing) {
            resolved = existing;
        } else {
            const appended = document.createElement('div');
            appended.className = 'da-floor-slot da-floor-slot--appended st-da-root';
            appended.setAttribute('data-instruction-index', String(instructionIndex));
            targetContainer.appendChild(appended);
            resolved = appended;
        }
        slotsMap.set(instructionIndex, resolved);
    });
    return resolved;
}

/** 将视觉内容（图片/骨架屏）或交互按钮按展示在前、按钮在后的顺序挂入目标容器 */
export function mountToSlot(
    mountTarget: HTMLElement,
    element: HTMLElement,
    role: 'visual' | 'button'
): void {
    const isStructuredSlot = mountTarget.classList.contains('da-floor-slot');
    if (role === 'visual') {
        if (isStructuredSlot) {
            if (
                !element.isConnected ||
                element.parentElement !== mountTarget ||
                mountTarget.firstElementChild !== element
            ) {
                mountTarget.insertBefore(element, mountTarget.firstChild);
            }
        } else if (!element.isConnected || element.parentElement !== mountTarget) {
            const firstBtn = mountTarget.querySelector(':scope > .da-floor-action-wrapper');
            if (firstBtn) {
                mountTarget.insertBefore(element, firstBtn);
            } else {
                mountTarget.appendChild(element);
            }
        }
        return;
    }

    const hasTrailingVisual = Boolean(
        element.parentElement === mountTarget &&
            element.nextElementSibling &&
            (element.nextElementSibling.classList.contains('da-floor-image-container') ||
                element.nextElementSibling.classList.contains('da-floor-image-skeleton'))
    );
    if (!element.isConnected || element.parentElement !== mountTarget || hasTrailingVisual) {
        mountTarget.appendChild(element);
    }
}

/** 清扫指定楼层 DOM 中可能残留的插件节点 */
export function purgeMessageFloorDom(
    messageId: number,
    suppressObserver: (fn: () => void) => void,
    options?: { preserveFloorSlots?: boolean }
): void {
    if (typeof document === 'undefined') {
        return;
    }
    const messageDom = document.querySelector(`#chat .mes[mesid="${messageId}"]`);
    if (!messageDom) {
        return;
    }
    const selector = buildFloorCleanupSelector('', options?.preserveFloorSlots);
    suppressObserver(() => {
        for (const node of messageDom.querySelectorAll(selector)) {
            node.remove();
        }
    });
}

/** 判断 DOM 节点是否属于插件自身的 `.da-floor-*` 元素 */
function isPluginFloorDomNode(node: Node): boolean {
    if (!(node instanceof Element)) {
        return false;
    }
    for (const cls of node.classList) {
        if (cls.startsWith('da-floor-')) {
            return true;
        }
    }
    return false;
}

/** 判断 MutationRecord 是否全部由插件自身楼层节点引发 */
function isPluginOnlyMutation(mutation: MutationRecord): boolean {
    if (mutation.target instanceof Element && isPluginFloorDomNode(mutation.target)) {
        return true;
    }
    if (mutation.type === 'childList') {
        const changed = [
            ...Array.from(mutation.addedNodes),
            ...Array.from(mutation.removedNodes),
        ];
        return changed.length > 0 && changed.every((n) => isPluginFloorDomNode(n));
    }
    return false;
}

/** 收集重建楼层期间需要临时锁定高度的内联图片插槽 */
export function lockPreviouslyDecoratedSlots(): {
    previouslyDecoratedEls: Set<Element>;
    unlockHeights: () => void;
} {
    const previouslyDecoratedEls = new Set<Element>();
    const lockedSlots: Array<{ slot: HTMLElement; prevMinHeight: string }> = [];

    if (typeof document !== 'undefined') {
        for (const mesEl of document.querySelectorAll('#chat .mes[mesid]')) {
            if (
                mesEl.querySelector(
                    '.da-floor-slot, .da-floor-action-wrapper, .da-floor-image-container, .da-floor-image-skeleton, .da-floor-archive-badges'
                )
            ) {
                previouslyDecoratedEls.add(mesEl);
                for (const slot of mesEl.querySelectorAll<HTMLElement>(
                    '.da-floor-slot:not(.da-floor-slot--appended)'
                )) {
                    if (!slot.querySelector('.da-floor-image-container')) {
                        continue;
                    }
                    const currentHeight = slot.offsetHeight;
                    if (currentHeight > 0) {
                        lockedSlots.push({ slot, prevMinHeight: slot.style.minHeight });
                        slot.setAttribute('data-da-resync-lock', '1');
                        slot.style.minHeight = `${currentHeight}px`;
                    }
                }
            }
        }
    }

    return {
        previouslyDecoratedEls,
        unlockHeights: () => {
            for (const { slot, prevMinHeight } of lockedSlots) {
                slot.removeAttribute('data-da-resync-lock');
                slot.style.minHeight = prevMinHeight;
            }
        },
    };
}

function parseMessageIdFromElement(el: Element | null): number | undefined {
    if (!el) return undefined;
    const raw = el.getAttribute('mesid');
    if (raw === null) return undefined;
    const parsed = parseInt(raw, 10);
    return Number.isNaN(parsed) ? undefined : parsed;
}

function getMutationMessageId(mutation: MutationRecord, chatRoot: HTMLElement): number | undefined {
    const target = mutation.target;
    if (target === chatRoot) {
        return undefined;
    }
    const el = target instanceof Element ? target : target.parentElement;
    return parseMessageIdFromElement(el?.closest('.mes[mesid]') ?? null);
}

/**
 * 封装基于 `#chat` 原生 DOM 监听的楼层脱离恢复与正文稳定性等待控制器。
 *
 * @remarks
 * 以单一 `#chat` MutationObserver 同时覆盖：
 * 1. 宿主静默调用 `redisplayChat` 直接替换 `.mes` 容器节点；
 * 2. 任意已装修楼层中的 `.da-floor-slot` / `.da-floor-archive-badges` 被外部脚本覆写脱离；
 * 3. 在自身 DOM 操作期间按楼层屏蔽回调并过滤非本楼层的异步变更，避免自我触发循环或漏记他楼层记录。
 */
export class FloorObserverController {
    private chatObserver: MutationObserver | null = null;
    private observedChatRoot: HTMLElement | null = null;
    private readonly observedFloors = new Map<number, ObservedFloorState>();
    private recoveryHandlers: {
        onCheckNeedsRecovery: (observed: ObservedFloorState) => boolean;
        onRecover: (observed: ObservedFloorState) => void;
    } | null = null;
    private readonly selfMutatingDepths = new Map<number, number>();
    private readonly recoveryAttempts = new Map<number, { windowStart: number; count: number; paused: boolean }>();
    public readonly stabilityWaitMessages = new Set<number>();

    /** 在自身 DOM 修改期间屏蔽同楼层的 MutationObserver 回调，防止自我触发循环 */
    public runSuppressed(messageId: number, fn: () => void): void {
        const prev = this.selfMutatingDepths.get(messageId) ?? 0;
        this.selfMutatingDepths.set(messageId, prev + 1);
        try {
            fn();
        } finally {
            const next = (this.selfMutatingDepths.get(messageId) ?? 1) - 1;
            if (next <= 0) {
                const pending = this.chatObserver?.takeRecords() ?? [];
                this.selfMutatingDepths.delete(messageId);
                if (pending.length > 0 && this.observedChatRoot) {
                    const chatRoot = this.observedChatRoot;
                    const nonSuppressed = pending.filter((m) => {
                        const mutMesId = getMutationMessageId(m, chatRoot);
                        return mutMesId === undefined || (this.selfMutatingDepths.get(mutMesId) ?? 0) === 0;
                    });
                    if (nonSuppressed.length > 0) {
                        this.handleMutations(nonSuppressed);
                    }
                }
            } else {
                this.selfMutatingDepths.set(messageId, next);
            }
        }
    }

    public getObservedFloor(messageId?: number): ObservedFloorState | null {
        if (typeof messageId === 'number') {
            return this.observedFloors.get(messageId) ?? null;
        }
        const first = this.observedFloors.values().next();
        return first.done ? null : first.value;
    }

    public hasObservedFloor(messageId: number): boolean {
        return this.observedFloors.has(messageId);
    }

    public unregisterFloor(messageId: number): void {
        this.observedFloors.delete(messageId);
        this.recoveryAttempts.delete(messageId);
        if (this.observedFloors.size === 0) {
            this.disconnectChatObserver();
        }
    }

    private disconnectChatObserver(): void {
        if (this.chatObserver) {
            this.chatObserver.disconnect();
            this.chatObserver = null;
        }
        this.observedChatRoot = null;
    }

    public disconnect(): void {
        this.disconnectChatObserver();
        this.observedFloors.clear();
        this.recoveryHandlers = null;
    }

    public clearAllState(): void {
        this.disconnect();
        this.stabilityWaitMessages.clear();
        this.selfMutatingDepths.clear();
        this.recoveryAttempts.clear();
    }

    public collectExpectedNodes(
        mesText: HTMLElement,
        chatId: string,
        messageId: number,
        swipeId: number,
        elementGroups: Array<Map<string, HTMLElement>>
    ): Set<HTMLElement> {
        const nodes = new Set<HTMLElement>();
        for (const el of mesText.querySelectorAll('.da-floor-slot, .da-floor-archive-badges')) {
            nodes.add(el as HTMLElement);
        }
        for (const map of elementGroups) {
            for (const [key, el] of map.entries()) {
                if (matchesFloorSlotScope(key, chatId, messageId, swipeId) && mesText.contains(el)) {
                    nodes.add(el);
                }
            }
        }
        return nodes;
    }

    public syncExpectedNodesIfTarget(
        messageId: number,
        getElementGroups: () => Array<Map<string, HTMLElement>>
    ): void {
        const observed = this.observedFloors.get(messageId);
        if (!observed) {
            return;
        }
        observed.expectedNodes = this.collectExpectedNodes(
            observed.mesText,
            observed.chatId,
            observed.messageId,
            observed.swipeId,
            getElementGroups()
        );
    }

    private ensureChatObserver(): void {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return;
        }
        const chatRoot = document.getElementById('chat');
        if (!chatRoot) {
            return;
        }
        if (this.chatObserver && this.observedChatRoot === chatRoot) {
            return;
        }
        this.disconnectChatObserver();
        this.observedChatRoot = chatRoot;
        this.chatObserver = new MutationObserver((mutations) => {
            this.handleMutations(mutations);
        });
        this.chatObserver.observe(chatRoot, { childList: true, subtree: true });
    }

    private handleMutations(mutations: MutationRecord[]): void {
        const handlers = this.recoveryHandlers;
        const chatRoot = this.observedChatRoot;
        if (!handlers || !chatRoot || this.observedFloors.size === 0) {
            return;
        }

        const candidates = new Set<number>();
        let sawDirectChatChildChange = false;

        for (const mutation of mutations) {
            if (isPluginOnlyMutation(mutation)) {
                continue;
            }
            if (mutation.target === chatRoot) {
                sawDirectChatChildChange = true;
                for (const node of [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)]) {
                    if (node instanceof Element && node.classList.contains('mes')) {
                        const mesId = parseMessageIdFromElement(node);
                        if (mesId !== undefined && this.observedFloors.has(mesId)) {
                            candidates.add(mesId);
                        }
                    }
                }
                continue;
            }
            const mesId = getMutationMessageId(mutation, chatRoot);
            if (mesId !== undefined && this.observedFloors.has(mesId)) {
                candidates.add(mesId);
            }
        }

        if (sawDirectChatChildChange) {
            for (const [mesId, state] of this.observedFloors.entries()) {
                if (!state.mesElement.isConnected) {
                    candidates.add(mesId);
                }
            }
        }

        for (const mesId of candidates) {
            if ((this.selfMutatingDepths.get(mesId) ?? 0) > 0) {
                continue;
            }
            const observedState = this.observedFloors.get(mesId);
            if (!observedState) {
                continue;
            }
            if (handlers.onCheckNeedsRecovery(observedState)) {
                const now = Date.now();
                let record = this.recoveryAttempts.get(mesId);
                if (record?.paused) {
                    continue;
                }
                if (!record || now - record.windowStart > OBSERVER_RECOVERY_WINDOW_MS) {
                    record = { windowStart: now, count: 0, paused: false };
                    this.recoveryAttempts.set(mesId, record);
                }
                record.count += 1;
                if (record.count > OBSERVER_RECOVERY_MAX_RETRIES) {
                    record.paused = true;
                    logger.warn(
                        `[FloorObserver] 楼层 #${mesId} 在 ${OBSERVER_RECOVERY_WINDOW_MS}ms 内连续恢复超过 ${OBSERVER_RECOVERY_MAX_RETRIES} 次，已暂停自动恢复以防止循环刷新`
                    );
                    continue;
                }
                handlers.onRecover(observedState);
            }
        }
    }

    public registerObservedFloor(params: {
        chatId: string;
        messageId: number;
        swipeId: number;
        mesElement: HTMLElement;
        mesText: HTMLElement;
        shouldWatch: boolean;
        getElementGroups: () => Array<Map<string, HTMLElement>>;
        onCheckNeedsRecovery: (observed: ObservedFloorState) => boolean;
        onRecover: (observed: ObservedFloorState) => void;
    }): void {
        const {
            chatId,
            messageId,
            swipeId,
            mesElement,
            mesText,
            shouldWatch,
            getElementGroups,
            onCheckNeedsRecovery,
            onRecover,
        } = params;

        this.recoveryHandlers = { onCheckNeedsRecovery, onRecover };

        if (!shouldWatch || typeof MutationObserver === 'undefined') {
            this.unregisterFloor(messageId);
            return;
        }

        const expectedNodes = this.collectExpectedNodes(
            mesText,
            chatId,
            messageId,
            swipeId,
            getElementGroups()
        );
        if (expectedNodes.size === 0) {
            this.unregisterFloor(messageId);
            return;
        }

        this.observedFloors.set(messageId, {
            chatId,
            messageId,
            swipeId,
            mesElement,
            mesText,
            expectedNodes,
        });
        this.ensureChatObserver();
    }

    /** 等待宿主完成流式生成且目标楼层 DOM 在连续 quietMs 内不再发生外部改写 */
    public async waitForFloorDomStable(
        messageId: number,
        options?: {
            quietMs?: number;
            maxWaitMs?: number;
            signal?: AbortSignal;
            isDisposed?: boolean;
            isAborted?: () => boolean;
            isHostGenerating?: () => boolean;
            waitForGenerationEnd?: () => Promise<void>;
        }
    ): Promise<boolean> {
        const quietMs = options?.quietMs ?? 300;
        const maxWaitMs = options?.maxWaitMs ?? 3000;
        const isAborted = (): boolean =>
            Boolean(options?.isDisposed || options?.signal?.aborted || options?.isAborted?.());

        if (isAborted()) {
            return false;
        }

        const hasDom = typeof document !== 'undefined' && typeof MutationObserver !== 'undefined';
        const messageDom = hasDom
            ? (document.querySelector(`#chat .mes[mesid="${messageId}"]`) as HTMLElement | null)
            : null;
        const hostGenerating = Boolean(options?.isHostGenerating?.());

        if (!messageDom && !hostGenerating) {
            return !isAborted();
        }

        this.stabilityWaitMessages.add(messageId);
        try {
            return await new Promise<boolean>((resolve) => {
                let settled = false;
                let generationFinished = !hostGenerating;
                let quietTimer: ReturnType<typeof setTimeout> | null = null;
                let maxTimer: ReturnType<typeof setTimeout> | null = null;
                let observer: MutationObserver | null = null;

                const cleanup = () => {
                    if (quietTimer !== null) {
                        clearTimeout(quietTimer);
                        quietTimer = null;
                    }
                    if (maxTimer !== null) {
                        clearTimeout(maxTimer);
                        maxTimer = null;
                    }
                    observer?.disconnect();
                    observer = null;
                    options?.signal?.removeEventListener('abort', onAbort);
                };

                const finish = (ok: boolean) => {
                    if (settled) return;
                    settled = true;
                    cleanup();
                    resolve(ok && !isAborted());
                };

                const onAbort = () => finish(false);

                const armQuietTimer = () => {
                    if (settled || !generationFinished) {
                        return;
                    }
                    if (quietTimer !== null) {
                        clearTimeout(quietTimer);
                    }
                    if (!messageDom) {
                        finish(true);
                        return;
                    }
                    quietTimer = setTimeout(() => {
                        quietTimer = null;
                        finish(true);
                    }, quietMs);
                };

                options?.signal?.addEventListener('abort', onAbort, { once: true });

                maxTimer = setTimeout(() => {
                    maxTimer = null;
                    finish(true);
                }, maxWaitMs);

                if (messageDom) {
                    observer = new MutationObserver((mutations) => {
                        if (settled || (this.selfMutatingDepths.get(messageId) ?? 0) > 0) {
                            return;
                        }
                        const hasExternalMutation = mutations.some(
                            (m) => !isPluginOnlyMutation(m)
                        );
                        if (hasExternalMutation) {
                            armQuietTimer();
                        }
                    });
                    observer.observe(messageDom, {
                        childList: true,
                        subtree: true,
                        characterData: true,
                    });
                }

                if (!generationFinished && options?.waitForGenerationEnd) {
                    void options.waitForGenerationEnd().then(() => {
                        if (settled) return;
                        if (isAborted()) {
                            finish(false);
                            return;
                        }
                        generationFinished = true;
                        armQuietTimer();
                    });
                } else {
                    armQuietTimer();
                }
            });
        } finally {
            this.stabilityWaitMessages.delete(messageId);
        }
    }
}
