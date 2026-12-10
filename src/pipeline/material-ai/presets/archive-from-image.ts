/**
 * 内置默认预设：图像识别建档与完善 (`archive_from_image`)。
 */

import type { AiPromptPreset } from '../../../domain';

export const BUILTIN_ARCHIVE_FROM_IMAGE_PRESET: AiPromptPreset = {
    id: 'preset_archive_from_image',
    name: '图像识别建档与完善',
    description:
        '根据参考图识别提取角色特征、分层身体部位与服装标签；若同时传入已有档案草稿，则结合图像对照补全并修正偏差。',
    params: {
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
                '你是面向 AI 绘画提示词整理的角色与服装视觉档案解析助手。',
                '请仔细观察用户提供的参考图，客观提取或对照校对角色外貌体型、五官发色、体表特征与服装分层标签；若提供了已有档案草稿，请在保留未冲突及图中遮挡设定的前提下重点补全缺漏并纠正明显偏差。',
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
            id: 'afi_existing',
            name: '动态占位 · 当前已有档案草稿（补全时自动注入）',
            role: 'user',
            enabled: true,
            marker: 'existing_archive',
            content: '<existing_archive>\n{{marker_content}}\n</existing_archive>',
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
            content: '请根据这张参考图（如附带已有档案草稿请结合对照）输出结构化建档 JSON。',
        },
    ],
};
