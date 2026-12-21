/**
 * 近期楼层角色特征动态追踪聚合入口 (`dna-track-task.ts`)。
 *
 * @remarks
 * 维持既有公开导出接口，具体实现按职责拆分为：
 * - `dna-track-types.ts`：错误类型、接口定义与单聊天并发互斥锁；
 * - `dna-track-planner.ts`：追踪操作模拟预览与互斥持久化；
 * - `dna-track-executor.ts`：楼层采集净化、角色过滤与追踪推理执行；
 * - `dna-track-revert.ts`：按批次与逐条的三级安全回退引擎。
 */

export {
    type CharacterPartKey,
    type DnaTrackDeps,
    type OutfitPartKey,
    type PlannedDnaOpPreview,
    type RevertOpOutcome,
    type RunDnaTrackOptions,
    type RunDnaTrackResult,
} from './dna-track-types';
export { applyValidatedDnaOps } from './dna-track-planner';
export {
    computeFloorTextFingerprint,
    hasStaleFloorFingerprints,
    runDnaTrackRecentFloorsTask,
} from './dna-track-executor';
export { revertChangeLogEntry, revertChangeLogOp } from './dna-track-revert';
