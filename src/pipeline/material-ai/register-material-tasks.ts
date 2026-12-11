/**
 * 素材业务模块的 AI 任务注册与示例上下文提供器。
 *
 * @remarks
 * 由调用侧显式向 AI 助手注册「图像识别建档与完善」与「近期楼层角色追踪」两项功能任务，
 * AI 助手核心模块本身不内置、不感知这些业务定义。
 */

import { aiAssistantApi, type AiAssistantPluginApi, type AiTaskDefinition } from '../llm';
import { BUILTIN_ARCHIVE_FROM_IMAGE_PRESET } from './presets/archive-from-image';
import { BUILTIN_DNA_TRACK_RECENT_FLOORS_PRESET } from './presets/dna-track-recent-floors';
import { buildArchiveSchemaSpec, buildDnaTrackSchemaSpec } from './presets/schema-spec-builder';

const SAMPLE_REFERENCE_IMAGE = {
    mimeType: 'image/jpeg',
    base64: 'AAA=',
    dataUrl: 'data:image/jpeg;base64,AAA=',
};

export const MATERIAL_AI_TASK_DEFINITIONS: readonly AiTaskDefinition[] = [
    {
        taskId: 'archive_from_image',
        capability: 'vision',
        label: '图像识别建档与完善',
        shortLabel: 'AI 识图生成',
        description: '分析参考图片生成角色与服装分层档案；存在既有草稿时保持名称不变并补全完善。',
        defaultPreset: BUILTIN_ARCHIVE_FROM_IMAGE_PRESET,
        supportedMarkers: [
            { type: 'schema_spec', label: '数据结构规范 (@schema_spec)' },
            { type: 'existing_archive', label: '已有档案草稿 (@existing_archive)' },
            { type: 'task_instruction', label: '任务指令与备注 (@task_instruction)' },
            { type: 'reference_image', label: '参考图片 (多模态 @reference_image)' },
        ],
        getSchemaSpec: () => buildArchiveSchemaSpec(),
        buildSampleContext: () => ({
            schemaSpec: buildArchiveSchemaSpec(),
            taskInstruction: '本次识别范围：角色 + 配套服装（全部）；补充说明：保留发尾挑染特征。',
            markers: {
                existing_archive: JSON.stringify(
                    {
                        character: {
                            name: '示例角色',
                            description: '银发蓝眼的学院风少女',
                            parts: {
                                hair: 'silver hair, long hair',
                                face: 'blue eyes',
                            },
                        },
                    },
                    null,
                    2
                ),
            },
            referenceImage: SAMPLE_REFERENCE_IMAGE,
            extraVars: { 'task.scope': 'both', 'task.note': '保留发尾挑染特征' },
        }),
    },
    {
        taskId: 'dna_track_recent_floors',
        capability: 'text',
        label: '近期楼层角色追踪',
        shortLabel: '楼层追踪',
        description: '分析近期剧情楼层变化，以标签级增量操作动态同步角色与服装档案。',
        defaultPreset: BUILTIN_DNA_TRACK_RECENT_FLOORS_PRESET,
        supportedMarkers: [
            { type: 'schema_spec', label: '数据结构规范 (@schema_spec)' },
            { type: 'card_info', label: '当前角色卡基础信息 (@card_info)' },
            { type: 'session_materials', label: '当前会话角色/服装列表 (@session_materials)' },
            { type: 'recent_changes', label: '近期已同步变更摘要 (@recent_changes)' },
            { type: 'recent_floors', label: '近期干净故事楼层 (@recent_floors)' },
            { type: 'task_instruction', label: '任务指令与备注 (@task_instruction)' },
        ],
        getSchemaSpec: () => buildDnaTrackSchemaSpec(),
        buildSampleContext: () => ({
            schemaSpec: buildDnaTrackSchemaSpec(),
            taskInstruction: '允许新建服装：是；仅追踪已匹配且活跃角色。',
            markers: {
                card_info: '角色名：艾琳｜基础设定：银发蓝瞳骑士，日常佩戴银色徽章。',
                session_materials: JSON.stringify(
                    {
                        characters: [
                            {
                                id: 'char_erin',
                                name: '艾琳',
                                trigger: 'erin',
                                boundOutfitIds: ['outfit_travel'],
                            },
                        ],
                        outfits: [{ id: 'outfit_travel', name: '旅行披风装' }],
                    },
                    null,
                    2
                ),
                recent_changes: '最近一次同步 (#12-#14)：艾琳解下披风并绑定了室内便装。',
                recent_floors: '#15 [assistant]: 艾琳抖落肩上的雨水，解开银色发绳任由长发散落，右腕缠上了洁白绷带。',
            },
            extraVars: { 'task.allow_new_outfits': 'true' },
        }),
    },
];

/** 确保目标 AI 助手 API 实例已注册全部素材业务任务（幂等，支持测试隔离实例） */
export function ensureMaterialTasksOnApi(
    api: Pick<AiAssistantPluginApi, 'getTask' | 'registerTask'> &
        Partial<Pick<AiAssistantPluginApi, 'registerTasks' | 'seedRegisteredTaskDefaults'>> = aiAssistantApi
): void {
    const missing = MATERIAL_AI_TASK_DEFINITIONS.filter((def) => !api.getTask(def.taskId));
    if (missing.length === 0) {
        api.seedRegisteredTaskDefaults?.();
        return;
    }
    if (typeof api.registerTasks === 'function') {
        api.registerTasks(missing);
        return;
    }
    for (const def of missing) {
        api.registerTask(def);
    }
    api.seedRegisteredTaskDefaults?.();
}

/** 幂等向全局 AI 助手注册素材业务的两项内置任务 */
export function ensureMaterialAiTasksRegistered(force = false): void {
    if (force) {
        if (typeof aiAssistantApi.registerTasks === 'function') {
            aiAssistantApi.registerTasks(MATERIAL_AI_TASK_DEFINITIONS);
        } else {
            for (const def of MATERIAL_AI_TASK_DEFINITIONS) {
                aiAssistantApi.registerTask(def);
            }
        }
        return;
    }
    ensureMaterialTasksOnApi(aiAssistantApi);
}
