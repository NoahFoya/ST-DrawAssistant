/**
 * AI 助手内置任务注册表与上下文示例数据 (`ai-task-registry.ts`)。
 */

import type {
    AiAssistantSettings,
    AiPromptMarkerType,
    AiPromptPreset,
    AiTaskId,
    LlmCapability,
    PromptRuntimeContext,
} from '../../domain';
import { BUILTIN_ARCHIVE_FROM_IMAGE_PRESET } from './default-presets/archive-from-image';
import { BUILTIN_ARCHIVE_REFINE_FROM_IMAGE_PRESET } from './default-presets/archive-refine-from-image';
import { BUILTIN_DNA_TRACK_RECENT_FLOORS_PRESET } from './default-presets/dna-track-recent-floors';
import { buildTaskSchemaSpec } from './default-presets/schema-spec-builder';

export interface AiTaskDefinition {
    readonly taskId: AiTaskId;
    readonly capability: LlmCapability;
    readonly label: string;
    readonly shortLabel: string;
    readonly description: string;
    readonly defaultPreset: AiPromptPreset;
    readonly supportedMarkers: readonly AiPromptMarkerType[];
}

const SAMPLE_REFERENCE_IMAGE = {
    mimeType: 'image/jpeg',
    base64: 'AAA=',
    dataUrl: 'data:image/jpeg;base64,AAA=',
};

export const AI_TASK_DEFINITIONS: Readonly<Record<AiTaskId, AiTaskDefinition>> = {
    archive_from_image: {
        taskId: 'archive_from_image',
        capability: 'vision',
        label: '参考图识图建档',
        shortLabel: '参考图建档',
        description: '解析参考图片并提取结构化角色特征或服装档案。',
        defaultPreset: BUILTIN_ARCHIVE_FROM_IMAGE_PRESET,
        supportedMarkers: ['schema_spec', 'task_instruction', 'reference_image'],
    },
    archive_refine_from_image: {
        taskId: 'archive_refine_from_image',
        capability: 'vision',
        label: '参考图对照修正',
        shortLabel: '参考图修正',
        description: '结合当前编辑中的角色/服装档案与参考图，补全或修正画面特征。',
        defaultPreset: BUILTIN_ARCHIVE_REFINE_FROM_IMAGE_PRESET,
        supportedMarkers: ['schema_spec', 'existing_archive', 'task_instruction', 'reference_image'],
    },
    dna_track_recent_floors: {
        taskId: 'dna_track_recent_floors',
        capability: 'text',
        label: '近期楼层角色追踪',
        shortLabel: '楼层追踪',
        description: '分析近期剧情楼层变化，以标签级增量操作动态同步角色与服装档案。',
        defaultPreset: BUILTIN_DNA_TRACK_RECENT_FLOORS_PRESET,
        supportedMarkers: [
            'schema_spec',
            'card_info',
            'session_materials',
            'recent_changes',
            'recent_floors',
            'task_instruction',
        ],
    },
};

export const AI_TASK_LIST: readonly AiTaskDefinition[] = [
    AI_TASK_DEFINITIONS.archive_from_image,
    AI_TASK_DEFINITIONS.archive_refine_from_image,
    AI_TASK_DEFINITIONS.dna_track_recent_floors,
];

/** 获取指定任务的元信息定义 */
export function getAiTaskDefinition(taskId: AiTaskId): AiTaskDefinition {
    return AI_TASK_DEFINITIONS[taskId];
}

/** 获取指定任务内置默认提示词预设的深拷贝 */
export function getBuiltinPresetForTask(taskId: AiTaskId): AiPromptPreset {
    return structuredClone(AI_TASK_DEFINITIONS[taskId].defaultPreset);
}

/** 构造预览用的默认运行时上下文示例 */
export function buildSampleRuntimeContext(taskId: AiTaskId): PromptRuntimeContext {
    const schemaSpec = buildTaskSchemaSpec(taskId);
    if (taskId === 'archive_from_image') {
        return {
            schemaSpec,
            taskInstruction: '本次识别范围：角色 + 配套服装；补充说明：保留发尾挑染特征。',
            referenceImage: SAMPLE_REFERENCE_IMAGE,
            extraVars: { 'task.scope': 'both', 'task.note': '保留发尾挑染特征' },
        };
    }
    if (taskId === 'archive_refine_from_image') {
        return {
            schemaSpec,
            existingArchive: JSON.stringify(
                {
                    character: {
                        name: '示例角色',
                        hairAndEye: 'silver hair, blue eyes',
                        parts: { hair: { covered: 'long hair, twin braids' } },
                    },
                },
                null,
                2
            ),
            taskInstruction: '本次对照范围：仅角色档案；修正要求：补全颈部与配饰标签。',
            referenceImage: SAMPLE_REFERENCE_IMAGE,
            extraVars: { 'task.scope': 'character', 'task.note': '补全颈部与配饰标签' },
        };
    }
    return {
        schemaSpec,
        cardInfo: '角色名：艾琳｜基础设定：银发蓝瞳骑士，日常佩戴银色徽章。',
        sessionMaterials: JSON.stringify(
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
        recentChanges: '最近一次同步 (#12-#14)：艾琳解下披风并绑定了室内便装。',
        recentFloors: '#15 [assistant]: 艾琳抖落肩上的雨水，解开银色发绳任由长发散落，右腕缠上了洁白绷带。',
        taskInstruction: '允许新建服装：是；仅追踪已匹配且活跃角色。',
        extraVars: { 'task.allow_new_outfits': 'true' },
    };
}

/** 汇总指定任务当前可用的全部提示词预设（内置基线 + 用户自定义/覆盖版本） */
export function listPresetsForTask(
    taskId: AiTaskId,
    aiSettings: AiAssistantSettings
): AiPromptPreset[] {
    const builtin = getBuiltinPresetForTask(taskId);
    const customOrOverride = aiSettings.promptPresets || {};
    const storedBuiltin = customOrOverride[builtin.id];
    const resolvedBuiltin =
        storedBuiltin && storedBuiltin.taskId === taskId
            ? structuredClone(storedBuiltin)
            : builtin;

    const customs: AiPromptPreset[] = [];
    for (const preset of Object.values(customOrOverride)) {
        if (!preset || preset.taskId !== taskId || preset.id === builtin.id) {
            continue;
        }
        customs.push(structuredClone(preset));
    }

    return [resolvedBuiltin, ...customs];
}

/** 解析指定任务当前激活的提示词预设（自动回退到内置默认预设） */
export function resolveActivePresetForTask(
    taskId: AiTaskId,
    aiSettings: AiAssistantSettings
): AiPromptPreset {
    const list = listPresetsForTask(taskId, aiSettings);
    const activeId = aiSettings.activePromptPresetIds?.[taskId];
    if (activeId) {
        const matched = list.find((p) => p.id === activeId);
        if (matched) {
            return matched;
        }
    }
    return list[0] ?? getBuiltinPresetForTask(taskId);
}
