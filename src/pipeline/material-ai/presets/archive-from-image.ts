/**
 * 内置默认预设：图像识别建档与完善 (`archive_from_image`)。
 */

import type { AiPromptPreset } from '../../../domain';

export const BUILTIN_ARCHIVE_FROM_IMAGE_PRESET: AiPromptPreset = {
    id: 'preset_archive_from_image',
    name: '图像识别建档与完善',
    description:
        '根据参考图识别并生成角色与服装分层档案；若附带已有档案草稿，则保留既有名称与未冲突设定并按图补全完善。',
    params: {
        temperature: 0.2,
        maxTokens: 2048,
        reasoningEffort: 'default',
    },
    entries: [
        {
            id: 'afi_sys_role',
            kind: 'prompt',
            name: '系统角色定位',
            role: 'system',
            enabled: true,
            content: [
                '你是面向 AI 绘画提示词整理的角色与服装视觉档案解析助手。',
                '请仔细观察参考图中的人物外貌、身体特征与服饰结构，按照基础层 (`common`) 与状态层分工整理精准的英文 Danbooru 标签，并用清晰具体、细节丰富的纯自然语言中文详细描述角色与服装档案（将图中可见以及各部位 `parts` `tags` 所表达的外貌体态、五官发色、固有特征、常驻配饰或服饰版型、面料、配色与穿戴层次写实写透，不混入下划线标签码）；若提供了已有档案草稿，必须原样保留其既有档案名称 (`name`) 与未冲突设定，在此基础上对照图像补全缺漏或修正可见偏差。',
            ].join('\n'),
        },
        {
            id: 'afi_fmt_strict_json',
            kind: 'prompt',
            name: '严格 JSON 输出',
            role: 'system',
            enabled: true,
            content: [
                '仅输出一个合法的 JSON 对象，不要包含 Markdown 代码块之外的多余寒暄。',
                '所有 `parts` 与 `trigger` 均使用简洁、标准的英文 Danbooru 标签，以 `, ` 分隔；`description` 必须使用清晰具体、细节丰富的纯自然语言中文详述，全面覆盖各部位 `parts` 标签所承载的视觉特征与结构细节，禁止堆砌或混入带下划线的英文标签码；严禁编造图中不可见的细节。',
            ].join('\n'),
        },
        {
            id: 'afi_fmt_concise_tags',
            kind: 'prompt',
            name: '精简核心标签（可选）',
            role: 'system',
            enabled: false,
            content:
                '仅输出一个合法 JSON 对象。每个部位仅保留 2-5 个最具辨识度的核心英文 Danbooru 标签，避免泛化画质词。',
        },
        {
            id: 'afi_style_weighted',
            kind: 'prompt',
            name: '局部权重强调（可选）',
            role: 'system',
            enabled: false,
            content: '对于极具辨识度的发色、瞳色或特殊标志物，可使用 `(tag:1.1)` 语法适度强调。',
        },
        {
            id: 'afi_schema',
            kind: 'marker',
            marker: 'schema_spec',
            role: 'system',
            enabled: true,
        },
        {
            id: 'afi_existing',
            kind: 'marker',
            marker: 'existing_archive',
            role: 'user',
            enabled: true,
            wrapper: '<existing_archive>\n{{marker_content}}\n</existing_archive>',
        },
        {
            id: 'afi_task_instruction',
            kind: 'marker',
            marker: 'task_instruction',
            role: 'user',
            enabled: true,
        },
        {
            id: 'afi_ref_image',
            kind: 'marker',
            marker: 'reference_image',
            role: 'user',
            enabled: true,
            wrapper:
                '请根据这张参考图（若已附带已有档案草稿，请保持原有名称不变并在其基础上对照完善）输出结构化档案 JSON。',
        },
    ],
};
