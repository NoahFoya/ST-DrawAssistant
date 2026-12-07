/**
 * AI 助手近期楼层角色特征变更日志持久化存储 (`AiChangeLogStore`)。
 *
 * @remarks
 * 持久化于 SillyTavern 宿主当前聊天的 `chatMetadata['st_da_ai_change_log']`，
 * 默认保留最近 50 条变更批次记录；支持单批次批量状态更新、冲突通知、楼层改动 `stale` 标记与单测注入内存存储端口。
 */

import type { ValidatedDnaTrackingOp } from '../domain';
import {
    getHostActiveChatId,
    getHostChatMetadata,
    saveHostChatMetadata,
} from '../host/host-context';
import { eventBus, type AiChangeLogUpdatedReason } from '../util/event-bus';
import { isPlainObject } from '../util/object-safety';

export const CHAT_META_AI_CHANGE_LOG_KEY = 'st_da_ai_change_log';
export const MAX_AI_CHANGE_LOG_ENTRIES = 50;

export type AiChangeOpStatus = 'active' | 'reverted' | 'stale' | 'conflict';
export type AiChangeSource = 'manual' | 'confirm' | 'auto';

export interface AiChangeOpRecord {
    readonly opId: string;
    readonly op: ValidatedDnaTrackingOp['op'];
    readonly targetType: 'character' | 'outfit';
    readonly targetId: string;
    readonly targetName: string;
    readonly partKey?: string;
    readonly layer?: string;
    readonly field?: string;
    readonly reason: string;
    readonly before: unknown;
    readonly after: unknown;
    readonly status: AiChangeOpStatus;
    readonly conflictDetail?: string;
}

export interface AiChangeOpStatusUpdate {
    readonly opId: string;
    readonly status: AiChangeOpStatus;
    readonly conflictDetail?: string;
}

export interface AiChangeFloorFingerprint {
    readonly index: number;
    readonly fingerprint: string;
}

export interface AiChangeLogEntry {
    readonly id: string;
    readonly chatId: string;
    readonly timestamp: number;
    readonly source: AiChangeSource;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly floorFingerprints?: readonly AiChangeFloorFingerprint[];
    readonly summary: string;
    readonly ops: readonly AiChangeOpRecord[];
}

export interface AiChangeLogStoragePort {
    getChatId(): string;
    readRaw(): unknown;
    writeRaw(value: unknown): void;
}

function createHostChangeLogStorage(): AiChangeLogStoragePort {
    const memoryByChat = new Map<string, unknown>();

    return {
        getChatId: () => getHostActiveChatId() || '__memory__',
        readRaw: () => {
            const meta = getHostChatMetadata();
            if (meta) {
                return meta[CHAT_META_AI_CHANGE_LOG_KEY];
            }
            return memoryByChat.get(getHostActiveChatId() || '__memory__');
        },
        writeRaw: (value: unknown) => {
            const meta = getHostChatMetadata();
            if (meta) {
                meta[CHAT_META_AI_CHANGE_LOG_KEY] = value;
                saveHostChatMetadata();
                return;
            }
            memoryByChat.set(getHostActiveChatId() || '__memory__', value);
        },
    };
}

function sanitizeEntries(raw: unknown): AiChangeLogEntry[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const valid: AiChangeLogEntry[] = [];
    for (const item of raw) {
        if (!isPlainObject(item)) continue;
        if (typeof item.id !== 'string' || !item.id.trim()) continue;
        if (!Array.isArray(item.ops)) continue;
        valid.push(structuredClone(item) as unknown as AiChangeLogEntry);
    }
    return valid.slice(-MAX_AI_CHANGE_LOG_ENTRIES);
}

export class AiChangeLogStore {
    private readonly port: AiChangeLogStoragePort;
    private readonly maxEntries: number;

    public constructor(
        port?: AiChangeLogStoragePort,
        maxEntries = MAX_AI_CHANGE_LOG_ENTRIES
    ) {
        this.port = port ?? createHostChangeLogStorage();
        this.maxEntries = Math.max(1, maxEntries);
    }

    /** 读取当前聊天全部变更记录（按写入顺序从旧到新；界面展示时可反转） */
    public listEntries(): AiChangeLogEntry[] {
        return sanitizeEntries(this.port.readRaw());
    }

    /** 读取单条指定变更批次 */
    public getEntry(entryId: string): AiChangeLogEntry | undefined {
        return this.listEntries().find((e) => e.id === entryId);
    }

    private saveAll(
        entries: readonly AiChangeLogEntry[],
        reason: AiChangeLogUpdatedReason
    ): void {
        const trimmed = entries.slice(-this.maxEntries);
        this.port.writeRaw(structuredClone(trimmed));
        eventBus.emit('ai-change-log:updated', {
            chatId: this.port.getChatId(),
            reason,
        });
    }

    /** 追加一条新的追踪变更日志，超出上限 50 条时丢弃最早记录 */
    public appendEntry(entry: AiChangeLogEntry): AiChangeLogEntry[] {
        const list = this.listEntries();
        list.push(structuredClone(entry));
        const trimmed = list.slice(-this.maxEntries);
        this.saveAll(trimmed, 'appended');
        return trimmed;
    }

    /** 批量更新指定批次下多条操作的状态与冲突说明（单次写库与事件通知） */
    public updateOpStatuses(
        entryId: string,
        updates: readonly AiChangeOpStatusUpdate[]
    ): number {
        if (updates.length === 0) return 0;
        const updateMap = new Map<string, AiChangeOpStatusUpdate>();
        for (const item of updates) {
            updateMap.set(item.opId, item);
        }

        const list = this.listEntries();
        let updatedCount = 0;
        let hasReverted = false;
        let hasConflict = false;

        const nextList = list.map((entry) => {
            if (entry.id !== entryId) return entry;
            return {
                ...entry,
                ops: entry.ops.map((op) => {
                    const patch = updateMap.get(op.opId);
                    if (!patch) return op;
                    updatedCount += 1;
                    if (patch.status === 'reverted') hasReverted = true;
                    if (patch.status === 'conflict') hasConflict = true;
                    if (patch.conflictDetail) {
                        return {
                            ...op,
                            status: patch.status,
                            conflictDetail: patch.conflictDetail,
                        };
                    }
                    const { conflictDetail: _omitConflictDetail, ...rest } = op;
                    return {
                        ...rest,
                        status: patch.status,
                    };
                }),
            };
        });

        if (updatedCount === 0) return 0;
        const reason: AiChangeLogUpdatedReason = hasReverted
            ? 'reverted'
            : hasConflict
              ? 'conflict'
              : 'appended';
        this.saveAll(nextList, reason);
        return updatedCount;
    }

    /** 更新某批次中单条操作的状态与冲突说明 */
    public updateOpStatus(
        entryId: string,
        opId: string,
        status: AiChangeOpStatus,
        conflictDetail?: string
    ): boolean {
        return this.updateOpStatuses(entryId, [{ opId, status, conflictDetail }]) > 0;
    }

    /** 当指定起始楼层之后发生编辑/Swipe/删楼时，将涉及这些楼层的活跃操作标记为 `stale` */
    public markEntriesStaleFromFloor(fromFloorIndex: number): number {
        const list = this.listEntries();
        let changedCount = 0;
        const nextList = list.map((entry) => {
            if (entry.floorRange.to < fromFloorIndex) {
                return entry;
            }
            let entryTouched = false;
            const nextOps = entry.ops.map((op) => {
                if (op.status === 'active') {
                    entryTouched = true;
                    changedCount += 1;
                    return { ...op, status: 'stale' as const };
                }
                return op;
            });
            return entryTouched ? { ...entry, ops: nextOps } : entry;
        });

        if (changedCount > 0) {
            this.saveAll(nextList, 'marked-stale');
        }
        return changedCount;
    }

    /** 通知当前会话发生切换，促使订阅面板刷新对应聊天的变更历史 */
    public notifyChatChanged(): void {
        eventBus.emit('ai-change-log:updated', {
            chatId: this.port.getChatId(),
            reason: 'session-changed',
        });
    }

    /** 清空当前聊天会话下的全部 AI 追踪变更记录 */
    public clearAll(): void {
        this.saveAll([], 'cleared');
    }
}

/** 全局默认 AI 角色追踪变更日志存储实例 */
export const aiChangeLogStore = new AiChangeLogStore();
