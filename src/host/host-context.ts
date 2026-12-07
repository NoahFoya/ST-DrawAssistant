/**
 * SillyTavern 宿主上下文访问适配器 (`host-context.ts`)。
 *
 * @remarks
 * 作为插件内访问 `window.SillyTavern` 的唯一适配入口，
 * 屏蔽不同版本或外部运行环境差异，同时向 `@util/http-client` 注册宿主环境提供方。
 */

import type { ChatMessage, SillyTavernContext } from '@types';
import { logger } from '../util/logger';
import { registerHostEnvironmentProvider } from '../util/http-client';
import { isPlainObject } from '../util/object-safety';

/** 获取 SillyTavern 当前宿主上下文对象；非宿主环境返回 `undefined` */
export function getHostContext(): SillyTavernContext | undefined {
    if (typeof window === 'undefined') {
        return undefined;
    }
    try {
        return window.SillyTavern?.getContext?.();
    } catch (err) {
        logger.warn('[HostContext] 获取 SillyTavern 上下文异常:', err);
        return undefined;
    }
}

/** 当前是否处于可用 SillyTavern 宿主上下文中 */
export function isHostContextAvailable(): boolean {
    return Boolean(getHostContext());
}

/** 获取 SillyTavern 宿主请求的 CSRF 与认证请求头 */
export function getHostRequestHeaders(): Record<string, string> {
    const ctx = getHostContext();
    if (typeof ctx?.getRequestHeaders !== 'function') {
        return {};
    }
    try {
        return ctx.getRequestHeaders() ?? {};
    } catch (err) {
        logger.warn('[HostContext] 获取宿主请求头异常:', err);
        return {};
    }
}

/** 获取当前活动会话标识 */
export function getHostActiveChatId(): string | undefined {
    const ctx = getHostContext();
    if (typeof ctx?.getCurrentChatId === 'function') {
        return ctx.getCurrentChatId() ?? ctx.chatId;
    }
    return ctx?.chatId;
}

export interface HostChatMessageSliceItem {
    readonly index: number;
    readonly message: ChatMessage;
}

/** 按下标半开区间 `[fromIndex, toIndexExclusive)` 安全截取宿主聊天消息 */
export function getHostChatMessages(
    fromIndex: number,
    toIndexExclusive?: number
): HostChatMessageSliceItem[] {
    const chat = getHostContext()?.chat;
    if (!Array.isArray(chat) || chat.length === 0) {
        return [];
    }
    const start = Math.max(0, Math.floor(fromIndex));
    const end =
        toIndexExclusive === undefined
            ? chat.length
            : Math.min(chat.length, Math.floor(toIndexExclusive));
    if (start >= end) {
        return [];
    }
    const items: HostChatMessageSliceItem[] = [];
    for (let i = start; i < end; i += 1) {
        const msg = chat[i];
        if (msg) {
            items.push({ index: i, message: msg });
        }
    }
    return items;
}

export interface HostCharacterCardSummary {
    readonly name: string;
    readonly description: string;
    readonly personality: string;
    readonly scenario: string;
    readonly userName?: string;
}

/** 只读读取当前活动角色卡基础设定摘要（不修改宿主对象） */
export function getHostActiveCharacterCardInfo(): HostCharacterCardSummary | null {
    const ctx = getHostContext();
    if (!ctx) {
        return null;
    }
    const chars = Array.isArray(ctx.characters) ? ctx.characters : [];
    let activeCard: Record<string, unknown> | undefined;
    if (ctx.characterId !== undefined && ctx.characterId !== null && ctx.characterId !== '') {
        const numIdx = Number(ctx.characterId);
        if (Number.isInteger(numIdx) && numIdx >= 0 && numIdx < chars.length) {
            const candidate = chars[numIdx];
            if (isPlainObject(candidate)) {
                activeCard = candidate;
            }
        }
    }

    const pickString = (obj: Record<string, unknown> | undefined, key: string): string => {
        const val = obj?.[key];
        return typeof val === 'string' ? val.trim() : '';
    };

    const name = pickString(activeCard, 'name') || (typeof ctx.name2 === 'string' ? ctx.name2.trim() : '');
    const description = pickString(activeCard, 'description');
    const personality = pickString(activeCard, 'personality');
    const scenario = pickString(activeCard, 'scenario');
    const userName = typeof ctx.name1 === 'string' && ctx.name1.trim() ? ctx.name1.trim() : undefined;

    if (!name && !description && !personality && !scenario) {
        return null;
    }

    return {
        name,
        description,
        personality,
        scenario,
        ...(userName ? { userName } : {}),
    };
}

/** 按消息下标获取宿主聊天消息对象 */
export function getHostChatMessage(messageId: number): ChatMessage | undefined {
    const chat = getHostContext()?.chat;
    if (!Array.isArray(chat) || messageId < 0 || messageId >= chat.length) {
        return undefined;
    }
    return chat[messageId];
}

/** 获取当前活动会话元数据字典（仅当宿主存在真实已打开聊天与元数据对象时返回引用） */
export function getHostChatMetadata(): Record<string, unknown> | undefined {
    const ctx = getHostContext();
    if (!ctx || !isPlainObject(ctx.chatMetadata)) {
        return undefined;
    }
    // 酒馆欢迎页未打开角色/群聊时也会初始化临时 `{}` chatMetadata，需结合 chatId 确认当前确有活跃会话
    const activeChatId = getHostActiveChatId();
    if (typeof activeChatId !== 'string' || !activeChatId.trim()) {
        return undefined;
    }
    return ctx.chatMetadata;
}

/** 触发宿主防抖保存当前会话元数据 (`saveMetadataDebounced`) */
export function saveHostChatMetadata(): void {
    const ctx = getHostContext();
    if (!ctx || typeof ctx.saveMetadataDebounced !== 'function') {
        return;
    }
    try {
        ctx.saveMetadataDebounced();
    } catch (err) {
        logger.warn('[HostContext] 保存宿主会话元数据异常:', err);
    }
}

/** 触发宿主防抖保存全局扩展配置 (`saveSettingsDebounced`) */
export function saveHostSettingsDebounced(): void {
    const ctx = getHostContext();
    if (!ctx || typeof ctx.saveSettingsDebounced !== 'function') {
        return;
    }
    try {
        ctx.saveSettingsDebounced();
    } catch (err) {
        logger.warn('[HostContext] 调用宿主 saveSettingsDebounced 异常:', err);
    }
}

/** 触发宿主重载当前会话 (`reloadCurrentChat`) */
export function reloadHostCurrentChat(): void {
    const ctx = getHostContext();
    if (!ctx || typeof ctx.reloadCurrentChat !== 'function') {
        return;
    }
    try {
        void ctx.reloadCurrentChat();
    } catch (err) {
        logger.warn('[HostContext] 调用宿主 reloadCurrentChat 异常:', err);
    }
}

// 注册至底层 http-client 端口，避免 util 层反向依赖 host 层
registerHostEnvironmentProvider({
    hasHostContext: isHostContextAvailable,
    getRequestHeaders: getHostRequestHeaders,
});
