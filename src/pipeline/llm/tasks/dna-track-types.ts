/**
 * 近期楼层角色特征动态追踪类型定义与聊天维度并发互斥锁 (`dna-track-types.ts`)。
 *
 * @remarks
 * 作为 `dna-track-*` 系列模块的无内部依赖根模块：
 * 1. 定义追踪选项、结果、预览摘要、回退结果与依赖注入接口；
 * 2. 提供按 `chatId` 串行化异步操作的互斥锁，供规划写入引擎与回退引擎共用。
 */

import type {
    CharacterPartKey,
    OutfitPartKey,
} from '@types';
import type { ValidatedDnaTrackingOp } from '../../../domain';
import type { HostChatMessageSliceItem } from '../../../host/host-context';
import type {
    AiChangeFloorFingerprint,
    AiChangeLogEntry,
    AiChangeLogStore,
    AiChangeSource,
    SessionMaterialStore,
    SettingsStore,
} from '../../../store';
import type { AiAssistantService } from '../ai-assistant-service';

/** `text` 通道未启用或缺少关键配置时抛出的可识别错误 */
export class TextChannelNotConfiguredError extends Error {
    public readonly code = 'TEXT_CHANNEL_NOT_CONFIGURED';

    public constructor(
        message = '尚未启用或完整配置「纯文本推理」模型通道，请前往「AI 助手 → 模型与接口」完成配置'
    ) {
        super(message);
        this.name = 'TextChannelNotConfiguredError';
    }
}

export interface DnaTrackDeps {
    readonly aiService?: Pick<
        AiAssistantService,
        'getChannelConfig' | 'getAiSettings' | 'executeTaskPreset'
    >;
    readonly settings?: Pick<SettingsStore, 'get'>;
    readonly sessionMaterials?: Pick<
        SessionMaterialStore,
        'getResolvedMaterials' | 'upsertSessionMaterial' | 'deleteSessionMaterial'
    >;
    readonly changeLog?: Pick<
        AiChangeLogStore,
        'listEntries' | 'getEntry' | 'appendEntry' | 'updateOpStatus'
    > &
        Partial<Pick<AiChangeLogStore, 'updateOpStatuses'>>;
    readonly getChatMessages?: (from: number, to?: number) => HostChatMessageSliceItem[];
    readonly getChatId?: () => string;
    readonly schedulePromptSync?: () => void;
}

export interface PlannedDnaOpPreview {
    readonly op: ValidatedDnaTrackingOp;
    readonly targetName: string;
    readonly targetId: string;
    readonly fieldLabel: string;
    readonly beforeSummary: string;
    readonly afterSummary: string;
}

export interface RunDnaTrackOptions extends DnaTrackDeps {
    readonly source?: AiChangeSource;
    /** 可选显式楼层切片（默认按 windowFloors 从当前聊天尾部截取有效楼层） */
    readonly explicitMessages?: readonly HostChatMessageSliceItem[];
    /** 仅预解析而不写入会话素材与变更日志（供 confirm 审阅弹窗使用） */
    readonly dryRun?: boolean;
    readonly signal?: AbortSignal;
}

export interface RunDnaTrackResult {
    readonly status: 'applied' | 'preview' | 'skipped' | 'noop';
    readonly skipReason?: 'empty_floors' | 'no_matched_characters';
    readonly summary: string;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly floorFingerprints: readonly AiChangeFloorFingerprint[];
    readonly entry?: AiChangeLogEntry;
    readonly plannedPreviews?: readonly PlannedDnaOpPreview[];
    readonly ops: readonly ValidatedDnaTrackingOp[];
    readonly rejectedCount: number;
}

export interface RevertOpOutcome {
    readonly opId: string;
    readonly status: 'reverted' | 'conflict' | 'skipped';
    readonly detail?: string;
}

/** 分层标签操作快照（供规划引擎与回退引擎共享结构约束） */
export interface LayerSnapshotValue {
    readonly partRaw: string;
    readonly layerRaw: string;
}

export type { CharacterPartKey, OutfitPartKey };

// 单聊天互斥队列，避免追踪应用与用户/AI 回退并发读写引发竞态覆盖
const chatMutexQueues = new Map<string, Promise<void>>();

/** 按 `chatId` 串行化异步变更与回退操作 */
export async function withChatTrackingMutex<T>(
    chatId: string,
    task: () => Promise<T>
): Promise<T> {
    const key = (chatId || '__memory__').trim() || '__memory__';
    const prev = chatMutexQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const chained = prev.then(() => nextGate);
    chatMutexQueues.set(key, chained);

    await prev;
    try {
        return await task();
    } finally {
        release();
        if (chatMutexQueues.get(key) === chained) {
            chatMutexQueues.delete(key);
        }
    }
}
