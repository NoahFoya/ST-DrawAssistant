/**
 * 素材业务模块的 AI 任务注册与示例上下文提供器。
 *
 * @remarks
 * 由调用侧显式向 AI 助手注册「图像识别建档与完善」与「近期楼层角色追踪」两项功能任务，
 * AI 助手核心模块本身不内置、不感知这些业务定义。
 */

import { DEFAULT_SCHEMA_SPEC_WRAPPER } from '../../domain';
import { aiAssistantApi, type AiAssistantPluginApi, type AiTaskDefinition } from '../llm';
import { buildArchiveSchemaSpec, buildDnaTrackSchemaSpec } from './presets/schema-spec-builder';

export const ARCHIVE_FROM_IMAGE_TASK_ID = 'archive_from_image' as const;
export const DNA_TRACK_TASK_ID = 'dna_track_recent_floors' as const;

const SAMPLE_REFERENCE_IMAGE = {
    mimeType: 'image/jpeg',
    base64: 'AAA=',
    dataUrl: 'data:image/jpeg;base64,AAA=',
};

export const MATERIAL_AI_TASK_DEFINITIONS: readonly AiTaskDefinition[] = [
    {
        taskId: ARCHIVE_FROM_IMAGE_TASK_ID,
        capability: 'vision',
        label: '图像识别建档与完善',
        shortLabel: 'AI 识图生成',
        description: '分析参考图片生成角色与服装分层档案；存在既有草稿时保持名称不变并补全完善。',
        supportedMarkers: [
            {
                type: 'schema_spec',
                label: '数据结构规范',
                description: '自动注入角色与服装 JSON 字段 Schema 与生成约束。',
                defaultRole: 'system',
                defaultWrapper: DEFAULT_SCHEMA_SPEC_WRAPPER,
                recommended: true,
            },
            {
                type: 'existing_archive',
                label: '当前已有档案草稿',
                description: '编辑或完善已有档案时自动注入原草稿 JSON；新建空白识图时自动省略。',
                defaultRole: 'user',
                defaultWrapper: '<existing_archive>\n{{marker_content}}\n</existing_archive>',
                recommended: false,
            },
            {
                type: 'task_instruction',
                label: '任务指令与补充说明',
                description: '注入本次识别范围（角色/服装/全部）、禁止改名约束与补充提示语。',
                defaultRole: 'user',
                recommended: true,
            },
            {
                type: 'reference_image',
                label: '参考图片（多模态）',
                description: '附带发送待识别参考图片；无参考图任务运行期自动省略整条。',
                defaultRole: 'user',
                defaultWrapper: '请依据这张参考图输出结构化档案 JSON。',
                recommended: true,
            },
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
                            aliases: 'example',
                            trigger: '',
                            description: '银发蓝眼的学院风少女',
                            parts: {
                                hair: { common: 'silver hair, long hair' },
                                face: { common: 'blue eyes' },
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
        taskId: DNA_TRACK_TASK_ID,
        capability: 'text',
        label: '近期楼层角色追踪',
        shortLabel: '楼层追踪',
        description: '分析近期剧情楼层变化，以标签级增量操作动态同步当前会话已有角色与服装档案。',
        supportedMarkers: [
            {
                type: 'schema_spec',
                label: '数据结构规范',
                description: '自动注入追踪增量操作（add_tags/remove_tags/create_outfit/bind_outfit 等）JSON Schema 与部位键白名单。',
                defaultRole: 'system',
                defaultWrapper: DEFAULT_SCHEMA_SPEC_WRAPPER,
                recommended: true,
            },
            {
                type: 'card_info',
                label: '当前角色卡基础设定',
                description: '当开启“附带角色卡设定”时注入角色卡设定文本，未开启或为空时自动省略。',
                defaultRole: 'system',
                defaultWrapper: '<character_card>\n{{marker_content}}\n</character_card>',
                recommended: false,
            },
            {
                type: 'session_materials',
                label: '当前会话档案快照',
                description: '注入当前聊天已有的角色与关联服装档案快照 JSON。',
                defaultRole: 'user',
                defaultWrapper: '<session_materials>\n{{marker_content}}\n</session_materials>',
                recommended: true,
            },
            {
                type: 'recent_changes',
                label: '近期已同步变更摘要',
                description: '注入前几轮楼层追踪仍处于生效状态的历史变动摘要；无记录时自动省略。',
                defaultRole: 'user',
                defaultWrapper: '<recent_changes>\n{{marker_content}}\n</recent_changes>',
                recommended: false,
            },
            {
                type: 'recent_floors',
                label: '近期故事楼层正文',
                description: '注入已剥离思考/绘图/档案标签后的近期对话楼层剧情文本。',
                defaultRole: 'user',
                defaultWrapper: '<recent_floors>\n{{marker_content}}\n</recent_floors>',
                recommended: true,
            },
            {
                type: 'task_instruction',
                label: '任务指令与补充说明',
                description: '注入是否允许新建服装等当前追踪策略指示。',
                defaultRole: 'user',
                recommended: true,
            },
        ],
        getSchemaSpec: () => buildDnaTrackSchemaSpec(),
        buildSampleContext: () => ({
            schemaSpec: buildDnaTrackSchemaSpec(),
            taskInstruction: '允许新建服装档案：是；仅追踪当前会话已有角色档案（严禁新建角色）。',
            markers: {
                card_info: '角色名：艾琳｜基础设定：银发蓝瞳骑士，日常佩戴银色徽章。',
                session_materials: JSON.stringify(
                    {
                        characters: [
                            {
                                id: 'char_erin',
                                name: '艾琳',
                                aliases: 'erin',
                                description: '银发蓝瞳的女骑士，举止端庄冷静。',
                                boundOutfitIds: ['outfit_travel'],
                                parts: {
                                    hair: { common: 'silver hair, long hair' },
                                    face: { common: 'blue eyes' },
                                },
                            },
                        ],
                        outfits: [
                            {
                                id: 'outfit_travel',
                                name: '旅行披风装',
                                aliases: '披风装',
                                description: '深蓝色旅行披风搭配白色衬衫与皮质腰带。',
                                parts: {
                                    outerwear: { common: 'blue cloak' },
                                    top: { common: 'white shirt' },
                                },
                            },
                        ],
                    },
                    null,
                    2
                ),
                recent_changes: '- 批次 #12-#14 (艾琳换穿便装) [艾琳: 解下旅行披风并绑定室内便装]',
                recent_floors: '#15 [assistant]: 艾琳抖落肩上的雨水，解开银色发绳任由长发散落，右腕缠上了洁白绷带。',
            },
            extraVars: { 'task.allow_new_outfits': 'true' },
        }),
    },
];

/** 确保目标 AI 助手 API 实例已注册全部素材业务任务（幂等，支持测试隔离实例） */
export function ensureMaterialTasksOnApi(
    api: Pick<AiAssistantPluginApi, 'getTask' | 'registerTask'> &
        Partial<Pick<AiAssistantPluginApi, 'registerTasks'>> = aiAssistantApi
): void {
    const missing = MATERIAL_AI_TASK_DEFINITIONS.filter((def) => !api.getTask(def.taskId));
    if (missing.length === 0) {
        return;
    }
    if (typeof api.registerTasks === 'function') {
        api.registerTasks(missing);
        return;
    }
    for (const def of missing) {
        api.registerTask(def);
    }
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
