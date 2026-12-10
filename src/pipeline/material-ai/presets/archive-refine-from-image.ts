/**
 * 内置默认预设：参考图对照修正档案 (`archive_refine_from_image`)。
 */

import type { AiPromptPreset } from '../../../domain';

export const BUILTIN_ARCHIVE_REFINE_FROM_IMAGE_PRESET: AiPromptPreset = {
    id: 'builtin_archive_refine_from_image',
    name: '内置默认 · 参考图对照修正',
    taskId: 'archive_refine_from_image',
    builtin: true,
    description: '结合当前编辑中的档案草稿与参考图片，修补遗漏特征、纠正错漏部位并保留未提及字段。',
    sampling: {
        temperature: 0.2,
        maxTokens: 2048,
        reasoningEffort: 'default',
    },
    entries: [
        {
            id: 'arfi_sys_role',
            name: '系统角色定位',
            role: 'system',
            enabled: true,
            content: [
                '你是面向 AI 绘画角色与服装档案的对照校对助手。',
                '你的目标是将参考图中肉眼可见的特征与已有档案草稿对照，补充缺失细节并修正与画面明显冲突的标签。',
            ].join('\n'),
        },
        {
            id: 'arfi_merge_policy_preserve',
            name: '[修正策略] 保守补全（保留未冲突设定） [单选]',
            role: 'system',
            enabled: true,
            content: [
                '仅输出需要补充或修正的字段；对于图中遮挡不可见、或无明显冲突的已有设定，请予以保留或原样参考，不要轻易抹除。',
                '输出合法的 JSON 对象，英文标签逗号分隔。',
            ].join('\n'),
        },
        {
            id: 'arfi_merge_policy_strict_image',
            name: '[修正策略] 严格以图片为准重写可见部位 [单选]',
            role: 'system',
            enabled: false,
            content: '凡图片中清晰可见的部位，均严格按照图片视觉特征重新归纳标签；不可见部位可省略。',
        },
        {
            id: 'arfi_schema',
            name: '动态占位 · 输出字段结构说明',
            role: 'system',
            enabled: true,
            marker: 'schema_spec',
            content: '',
        },
        {
            id: 'arfi_existing',
            name: '动态占位 · 当前已有档案草稿',
            role: 'user',
            enabled: true,
            marker: 'existing_archive',
            content: '<existing_archive>\n{{marker_content}}\n</existing_archive>',
        },
        {
            id: 'arfi_task_instruction',
            name: '动态占位 · 修正范围与重点提示',
            role: 'user',
            enabled: true,
            marker: 'task_instruction',
            content: '',
        },
        {
            id: 'arfi_ref_image',
            name: '动态占位 · 对照参考图片',
            role: 'user',
            enabled: true,
            marker: 'reference_image',
            content: '请结合已有档案与这张参考图，输出修正后的结构化 JSON。',
        },
    ],
};
