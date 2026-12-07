/**
 * SillyTavern 宿主上下文类型定义。
 *
 * @remarks
 * 声明 `SillyTavern.getContext()` 返回的只读宿主上下文成员。
 * 宿主上下文对象在运行时受 `Object.freeze()` 保护，所有属性均为只读引用。
 * 包含插件与宿主交互所需的事件总线、消息列表、设置及渲染工具方法。
 */

import type { ChatMessage, ChatMetadata } from './chat';
import type { SillyTavernEventSource, SillyTavernEventTypes } from './events';

/** 宿主原始角色卡摘要成员 */
export interface HostRawCharacterEntry {
    readonly name?: string;
    readonly description?: string;
    readonly personality?: string;
    readonly scenario?: string;
}

/** 宿主扩展设置字典（含内置正则脚本文档列表） */
export interface HostExtensionSettings {
    regex?: unknown[];
    [extensionKey: string]: unknown;
}

export interface SillyTavernContext {
    // 1. 事件系统与核心状态 (只读引用)

    /** 宿主全局事件总线 */
    readonly eventSource: SillyTavernEventSource;
    /** 宿主官方事件名常量字典 */
    readonly eventTypes: SillyTavernEventTypes;
    /** 当前会话消息列表 (内存数组引用) */
    readonly chat: ChatMessage[];
    /** 当前加载的角色列表 */
    readonly characters: HostRawCharacterEntry[];
    /** 当前选中的角色索引或 ID */
    readonly characterId?: number | string;
    /** 当前会话的唯一标识 */
    readonly chatId?: string;
    /** 当前会话元数据对象 */
    readonly chatMetadata?: ChatMetadata;
    /** 用户名 (User Name) */
    readonly name1?: string;
    /** 角色名 (Character Name) */
    readonly name2?: string;
    /** 扩展配置根字典，各扩展按唯一模块名注册独立子项 */
    readonly extensionSettings: HostExtensionSettings;
    /** 是否为移动端运行环境 */
    readonly isMobile?: boolean;

    // 2. 数据持久化与网络安全方法

    /**
     * 保存当前会话聊天记录到宿主存储。
     *
     * @remarks
     * 宿主内部映射为 `saveChatConditional`，高频更新时建议由扩展内部防抖后调用。
     */
    saveChat(): Promise<void>;

    /**
     * 防抖保存扩展配置字典。
     *
     * @remarks
     * 修改 `extensionSettings` 中的对应配置项后调用此方法保存。
     */
    saveSettingsDebounced(): void;

    /** 保存当前会话元数据 (`chatMetadata`) */
    saveMetadata?(): Promise<void>;

    /** 防抖保存当前会话元数据 (`chatMetadata`) */
    saveMetadataDebounced?(): void;

    /**
     * 获取附带 CSRF 校验凭证的请求头字典。
     *
     * @remarks
     * 调用宿主内部 `/api` 接口时需包含此请求头以通过安全校验。
     */
    getRequestHeaders(): Record<string, string>;

    /** 获取当前活动会话 ID */
    getCurrentChatId?(): string | undefined;

    /** 重新渲染并载入当前聊天会话视图 */
    reloadCurrentChat?(): Promise<void> | void;

    // 3. UI 模板与正文渲染工具

    /**
     * 异步加载并渲染扩展 HTML 模板
     * @param extensionName 扩展目录名称
     * @param templateName 模板文件名称 (无需 .html 后缀)
     */
    renderExtensionTemplateAsync?(extensionName: string, templateName: string): Promise<string>;

    /**
     * 宿主官方消息正文格式化函数 (Markdown 转 HTML)
     * @param mes 原始文本内容
     * @param ch_name 角色名称
     * @param isSystem 是否为系统消息
     * @param isUser 是否为用户消息
     * @param messageId 消息在会话中的索引
     */
    messageFormatting?(
        mes: string,
        ch_name?: string,
        isSystem?: boolean,
        isUser?: boolean,
        messageId?: number,
        sanitizerOverrides?: Record<string, unknown>,
        sanitize?: boolean
    ): string;

    /** 宿主宏参数替换函数 */
    substituteParams?(text: string): string;
    substituteParamsExtended?(text: string): string;

    /** 发送系统提示消息 */
    sendSystemMessage?(type: string, message: string): void;

    /**
     * 注入或更新扩展提示词。
     * @param key 扩展提示词唯一标识键名
     * @param value 注入的提示词文本（传空字符串时清除该键注入）
     * @param position 注入位置（0 = IN_PROMPT, 1 = IN_CHAT, 2 = BEFORE_PROMPT）
     * @param depth 当 position 为 IN_CHAT 时距离会话末尾的插入深度
     * @param scan 是否参与世界书关键词扫描
     * @param role 消息角色（0 = SYSTEM, 1 = USER, 2 = ASSISTANT）
     */
    setExtensionPrompt?(
        key: string,
        value: string,
        position?: number,
        depth?: number,
        scan?: boolean,
        role?: number
    ): void;

    /** 宿主当前已注入的扩展提示词字典 */
    readonly extensionPrompts?: Readonly<Record<string, unknown>>;
}
