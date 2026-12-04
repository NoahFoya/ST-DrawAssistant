/**
 * 内置默认预设：参考图识图建档 (`archive_from_image`)。
 */

import type { AiPromptPreset } from '../../../domain';

export const BUILTIN_ARCHIVE_FROM_IMAGE_PRESET: AiPromptPreset = {
    id: 'builtin_archive_from_image',
    name: '内置默认 · 参考图识图建档',
    taskId: 'archive_from_image',
    builtin: true,
    description: '分析单张角色或立绘参考图，提取结构化角色特征、分层身体部位与服装 Danbooru 标签。',
    sampling: {
        temperature: 0.2,
        maxTokens: 2048,
        reasoningEffort: 'default',
    },
    entries: [
        {
            id: 'afi_sys_role',
            name: '系统角色定位',
            role: 'system',
            enabled: true,
            content: [
                '你是面向 AI 绘画提示词整理的视觉特征解析助手。',
                '请仔细观察用户提供的参考图，客观提取角色的外观体型、五官发色、常见特征与服装分层描述。',
            ].join('\n'),
        },
        {
            id: 'afi_fmt_strict_json',
            name: '[输出格式] 严格 JSON 对象 [单选]',
            role: 'system',
            enabled: true,
            content: [
                '仅输出一个合法的 JSON 对象，不要包含 Markdown 代码块之外的多余寒暄。',
                '所有标签使用简洁、标准的英文 Danbooru 标签，以英文半角逗号加空格 `, ` 分隔，禁止编造图中不可见的细节。',
            ].join('\n'),
        },
        {
            id: 'afi_fmt_concise_tags',
            name: '[输出格式] 精简标签（去冗余装饰词） [单选]',
            role: 'system',
            enabled: false,
            content:
                '仅输出一个合法 JSON 对象。每个部位仅保留 2-5 个最具辨识度的核心英文 Danbooru 标签，避免泛化画质词。',
        },
        {
            id: 'afi_style_weighted',
            name: '[标签细节] 保留重点局部权重 [多选]',
            role: 'system',
            enabled: false,
            content: '对于极具辨识度的发色、瞳色或特殊标志物，可使用 `(tag:1.1)` 语法适度强调。',
        },
        {
            id: 'afi_schema',
            name: '动态占位 · 输出字段结构说明',
            role: 'system',
            enabled: true,
            marker: 'schema_spec',
            content: '',
        },
        {
            id: 'afi_task_instruction',
            name: '动态占位 · 识别范围与用户补充要求',
            role: 'user',
            enabled: true,
            marker: 'task_instruction',
            content: '',
        },
        {
            id: 'afi_ref_image',
            name: '动态占位 · 参考图片输入',
            role: 'user',
            enabled: true,
            marker: 'reference_image',
            content: '请根据这张参考图完成结构化建档提取。',
        },
    ],
};
