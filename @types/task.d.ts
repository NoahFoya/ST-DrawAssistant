/**
 * 生图任务上下文与运行状态类型定义。
 *
 * @remarks
 * 任务模型采用扁平结构，以容器挂载坐标管理生成生命周期。
 * 任务取消与超时由 AbortSignal 统一管理。
 */

import type { ImageGenerationMetadata } from './st/chat';
import type { PromptSegments, ProviderType, ResolvedLoraSpec } from './provider';

/** 生图任务投递通道：楼层内联挂载或独立图库入库 */
export type TaskDestination = 'floor' | 'gallery';

/** 绘图容器挂载目标定位坐标 */
export interface SlotMountTarget {
    /** 宿主会话标识符 */
    readonly chatId: string;
    /** 宿主消息序号，当前会话中的消息索引 */
    readonly messageId: number;
    /** 候选分支序号，缺省为 0 */
    readonly swipeId: number;
    /** 当前消息内的指令序号，从 0 开始递增 */
    readonly instructionIndex: number;
}

/** 生图任务运行状态 */
export type DrawingTaskStatus = 'pending' | 'generating' | 'completed' | 'failed' | 'cancelled';

/** 生图任务数据模型 */
export interface DrawingTask {
    /** 任务全局唯一标识符 */
    readonly taskId: string;
    /** 任务投递通道，缺省视为 'floor' */
    readonly destination?: TaskDestination;
    /** 容器挂载目标定位坐标（楼层任务必填，图库独立任务可省略） */
    target?: SlotMountTarget;
    /** 触发本次重新生成/重绘的来源图像资产 ID（可选溯源标记） */
    readonly sourceImageId?: string;
    /** 独立图库任务的原始会话 ID 溯源（仅用于图库归档与筛选，不触发楼层挂载） */
    readonly sourceChatId?: string;
    /** 楼层任务创建时对应原始指令正文（trim 后）的 FNV-1a 指纹 */
    readonly slotCommandHash?: string;
    /** 正向提示词文本 */
    readonly prompt: string;
    /** 负向提示词文本 */
    readonly negativePrompt?: string;
    /** 预设拼接与标点整理前的原始正向提示词 */
    readonly rawPrompt?: string;
    /** 预设合并与标点整理前的原始负向提示词 */
    readonly rawNegativePrompt?: string;
    /** 分段预处理结果（供支持独立角色区块的提供方使用） */
    readonly promptSegments?: PromptSegments;
    /** 选用的生图提供者标识符 */
    readonly providerType: ProviderType;
    /** 任务入队时解析命中的结构化 LoRA 列表快照 */
    readonly loras?: readonly ResolvedLoraSpec[];
    /** 任务入队时的生成参数快照 */
    readonly parametersSnapshot?: Record<string, unknown>;
    /** 实际解析命中的提示词预设 ID（含轮询抽取结果） */
    readonly resolvedPromptPresetId?: string;
    /** 实际解析命中的提示词预设名称 */
    readonly resolvedPromptPresetName?: string;
    /** 实际解析命中的生图参数预设 ID */
    readonly resolvedDrawingPresetId?: string;
    /** 实际解析命中的生图参数预设名称 */
    readonly resolvedDrawingPresetName?: string;
    /** 源图像参考输入（图生图 / 局部重绘） */
    sourceImage?: Blob | string;
    /** 蒙版图像输入（局部重绘） */
    maskImage?: Blob | string;
    /** 任务创建时间戳，单位毫秒 */
    readonly createdAt: number;
    /** 任务当前运行状态 */
    status: DrawingTaskStatus;
    /** 错误信息，任务失败时存在 */
    error?: string;
    /** 关联的图像资产唯一标识符（任务入队时预分配） */
    imageId?: string;
    /** 生成完成的技术参数快照 */
    generationMetadata?: ImageGenerationMetadata;
}
