/**
 * 事件发布订阅总线 (EventBus)。
 *
 * @remarks
 * 提供强类型事件订阅与广播：
 * 1. 强类型约束：基于 AppEventMap 约束事件名与数据格式；
 * 2. 异常隔离：独立捕获单个监听器的执行异常，避免阻断后续监听器；
 * 3. 资源清理：on 与 once 返回解除监听函数。
 */

import type {
    DrawingTask,
    DrawingTaskStatus,
    ProviderHealthResult,
    ProviderType,
    SlotMountTarget,
    TaskDestination,
    UpdateState,
} from '@types';
import { logger } from './logger';

/** 通知提示条可选内嵌交互动作 */
export interface ToastAction {
    readonly label: string;
    readonly onClick: () => void | Promise<void>;
}

/** 任务状态变更事件数据 */
export interface TaskStatusEventData {
    /** 任务全局唯一标识符 UUID */
    readonly taskId: string;
    /** 变更后的新状态 */
    readonly status: DrawingTaskStatus;
    /** 关联的任务对象快照 */
    readonly task?: DrawingTask;
    /** 错误描述文本，失败时存在 */
    readonly error?: string;
    /** 生成成功关联的图像资产标识符，完成时存在 */
    readonly imageId?: string;
    /** 任务取消原因描述，取消时存在 */
    readonly cancelReason?: string;
    /** 为 true 时抑制底层单任务取消提示弹窗（如批量取消旧分支任务后由上层统一提示） */
    readonly silentToast?: boolean;
}

/** 插件默认事件类型映射 */
export type AppEventMap = {
    /** 生图任务状态流转变更（统一承载 pending、generating、completed、failed、cancelled） */
    'task:status': TaskStatusEventData;
    /** 图像资产就绪通知（本地 IndexedDB 持久化存储完成，通知楼层展示图片或图库实时刷新） */
    'image:ready': {
        imageId: string;
        destination?: TaskDestination;
        target?: SlotMountTarget;
        sourceImageId?: string;
    };
    /** 图像标星收藏状态变更通知 */
    'image:favorite-changed': { imageId: string; favorited: boolean };
    /** 图像资产从存储中永久删除通知 */
    'image:deleted': { imageId: string };
    /** 本地图库全部图像资产批量清空通知 */
    'images:cleared': { count: number; imageIds: string[] };
    /** 插件设置项更新 */
    'settings:updated': {
        key?: string;
        keys?: string[];
        value?: unknown;
        patch?: Record<string, unknown>;
        isReset?: boolean;
    };
    /** 在线版本与更新状态流转变更 */
    'update:status-changed': UpdateState;
    /** 生图服务连通性检测结果变更（null 表示配置变更后回到待检测状态） */
    'provider:health-updated': {
        providerType: ProviderType;
        result: ProviderHealthResult | null;
    };
    /** 常驻悬浮球位置复位交互动作 */
    'ui:reset-fab-position': void;
    /** 跨弹窗打开或跳转至主设置页签（可选附带子页签） */
    'ui:open-settings-tab': { tabId: string; subTab?: string };
    /** 打开角色与服装提取确认弹窗（用于解除跨浮层静态导入循环） */
    'ui:open-archive-confirm': {
        items: unknown[];
        deferredAvatarBlob?: Blob;
        defaultAlsoExportGlobal?: boolean;
        onConfirmed?: (
            savedCount: number,
            meta?: { readonly savedToGlobal: boolean; readonly savedToSession: boolean }
        ) => void;
    };
    /** 界面反馈提示条显示 */
    'toast:show': {
        type: 'info' | 'success' | 'warn' | 'error';
        message: string;
        duration?: number;
        action?: ToastAction;
    };
    /** 请求打开 AI 角色追踪变更审阅确认弹窗 */
    'ui:open-ai-change-review': {
        summary: string;
        floorRange: { readonly from: number; readonly to: number };
        previews: readonly unknown[];
        floorFingerprints?: readonly unknown[];
        chatId?: string;
    };
    /** 本地词库（导入词汇文件或自定义词汇）变更通知 */
    'lexicon:local-updated': {
        reason:
            | 'file-imported'
            | 'file-toggled'
            | 'file-deleted'
            | 'files-cleared'
            | 'custom-updated'
            | 'all-cleared';
    };
    /** 当前聊天会话级素材启用规则或会话演进档案变更通知 */
    'session-materials:updated': {
        chatId?: string;
        reason:
            | 'rule-updated'
            | 'config-updated'
            | 'material-synced'
            | 'session-changed'
            | 'reset'
            | 'ai-tracked'
            | 'ai-reverted';
    };
    /** AI 助手角色追踪历史变更日志更新通知 */
    'ai-change-log:updated': {
        chatId?: string;
        reason: AiChangeLogUpdatedReason;
    };
};

/** AI 角色追踪变更日志更新通知原因 */
export type AiChangeLogUpdatedReason =
    | 'appended'
    | 'reverted'
    | 'conflict'
    | 'marked-stale'
    | 'cleared'
    | 'session-changed';

/** 事件解绑函数类型 */
export type UnsubscribeFn = () => void;

/**
 * 事件发布订阅类。
 */
export class EventBus<Events extends Record<string, unknown> = AppEventMap> {
    private readonly _listeners = new Map<keyof Events, Set<(data: any) => void>>();

    /**
     * 注册指定事件的监听器
     * @param event 事件名称
     * @param listener 监听回调函数
     * @returns 解除当前监听器的注销函数
     */
    public on<K extends keyof Events>(event: K, listener: (data: Events[K]) => void): UnsubscribeFn {
        let set = this._listeners.get(event);
        if (!set) {
            set = new Set();
            this._listeners.set(event, set);
        }
        set.add(listener);

        return () => {
            this.off(event, listener);
        };
    }

    /**
     * 注册一次性监听器，触发一次后自动解除
     * @param event 事件名称
     * @param listener 监听回调函数
     * @returns 解除当前监听器的注销函数
     */
    public once<K extends keyof Events>(event: K, listener: (data: Events[K]) => void): UnsubscribeFn {
        const wrapper = (data: Events[K]) => {
            this.off(event, wrapper);
            listener(data);
        };
        return this.on(event, wrapper);
    }

    /**
     * 手动移除指定事件的监听器
     * @param event 事件名称
     * @param listener 待移除的监听回调函数
     */
    public off<K extends keyof Events>(event: K, listener: (data: Events[K]) => void): void {
        const set = this._listeners.get(event);
        if (!set) {
            return;
        }
        set.delete(listener);
        if (set.size === 0) {
            this._listeners.delete(event);
        }
    }

    /**
     * 触发指定事件并向所有已注册监听器分发数据
     * @param args 事件名称及携带的数据对象（若事件数据类型为 void 则数据参数可选）
     */
    public emit<K extends keyof Events>(
        ...args: Events[K] extends void
            ? [event: K, data?: Events[K]]
            : [event: K, data: Events[K]]
    ): void {
        const [event, data] = args;
        const set = this._listeners.get(event);
        if (!set || set.size === 0) {
            return;
        }

        for (const listener of Array.from(set)) {
            try {
                listener(data as Events[K]);
            } catch (err) {
                logger.error(`事件监听器执行异常 (${String(event)}):`, err);
            }
        }
    }

    /**
     * 获取指定事件当前活跃的监听器数量
     * @param event 事件名称
     */
    public listenerCount<K extends keyof Events>(event: K): number {
        return this._listeners.get(event)?.size ?? 0;
    }

    /**
     * 清空所有事件监听器
     */
    public clear(): void {
        this._listeners.clear();
    }
}

/** 全局默认单例事件总线 */
export const eventBus = new EventBus();
