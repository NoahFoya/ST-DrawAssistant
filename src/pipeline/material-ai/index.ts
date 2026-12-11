/**
 * 素材业务 AI 能力模块统一导出 (`src/pipeline/material-ai`)。
 *
 * @remarks
 * 包含参考图 AI 识图生成、近期楼层角色特征追踪、自动追踪调度与任务定义注册。
 * 该模块作为外部功能使用方，仅经 `src/pipeline/llm` 对外 API 接口调用 AI 助手能力。
 */

export * from './archive-vision-task';
export * from './dna-track-task';
export * from './floor-tracker-controller';
export * from './register-material-tasks';
