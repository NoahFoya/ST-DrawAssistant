/**
 * 内置默认预设：近期楼层角色特征动态追踪 (`dna_track_recent_floors`)。
 */

import type { AiPromptPreset } from '../../../domain';

export const BUILTIN_DNA_TRACK_RECENT_FLOORS_PRESET: AiPromptPreset = {
    id: 'preset_dna_track_recent_floors',
    name: '近期楼层角色追踪',
    description: '阅读近期对话楼层正文与当前会话档案状态，输出标签级增量调整与换装记录。',
    params: {
        temperature: 0.2,
        maxTokens: 2048,
        reasoningEffort: 'default',
    },
    entries: [
        {
            id: 'dna_sys_role',
            kind: 'prompt',
            name: '系统角色定位',
            role: 'system',
            enabled: true,
            content: [
                '你是剧情视觉状态同步助手，负责分析近期故事楼层中明确发生的角色外观变化、状态变动与服装穿脱换装。',
                '请以客观文本依据为准，避免猜测未明说的外形细节，输出严格合法的 JSON 增量操作指令。',
            ].join('\n'),
        },
        {
            id: 'dna_rules_core',
            kind: 'prompt',
            name: '增量操作安全约束',
            role: 'system',
            enabled: true,
            content: [
                '1. 仅输出白名单内的操作类型与合法部位键；绝不允许修改角色或服装的 name、trigger 或 avatarId。',
                '2. 优先使用 add_tags / remove_tags 精准增删变化标签，不要无故整段清空无关原有标签。',
                '3. 若剧情明确换穿了另一套已有服装请使用 unbind_outfit 解绑旧服装并用 bind_outfit 绑定新服装；若穿着了全新款式服装且任务允许新建服装，可使用 create_outfit 并绑定。',
                '4. 执行 create_character 或 create_outfit 时，必须填写清晰具体、细节丰富的纯自然语言中文 description，充分还原外貌特征、各部位细节或服饰版型材质配色，不混入下划线标签码；对已有档案，仅当发生永久外貌变动（如永久剪发、不可逆伤疤、永久纹身）或原 description 为空缺失时，才用 update_meta 更新 description，临时穿脱、湿透、凌乱等短期变化只修改 parts 对应状态层。',
                '5. 每条操作都必须提供简短清晰的中文 reason 字段说明依据。',
            ].join('\n'),
        },
        {
            id: 'dna_focus_clothing',
            kind: 'prompt',
            name: '关注换装与破损凌乱状态',
            role: 'system',
            enabled: true,
            content: '留意衣物的穿戴、脱卸、湿透、撕裂与 disheveled 凌乱细节，及时反映到服装或身体暴露层级。',
        },
        {
            id: 'dna_focus_appearance',
            kind: 'prompt',
            name: '关注伤痕、配饰与发型变化',
            role: 'system',
            enabled: true,
            content: '留意新出现的伤痕、纹身、配饰戴卸、汗水泪痕、披发扎发等角色外貌临时变动。',
        },
        {
            id: 'dna_schema',
            kind: 'marker',
            marker: 'schema_spec',
            role: 'system',
            enabled: true,
        },
        {
            id: 'dna_card_info',
            kind: 'marker',
            marker: 'card_info',
            role: 'system',
            enabled: true,
            wrapper: '<character_card>\n{{marker_content}}\n</character_card>',
        },
        {
            id: 'dna_session_materials',
            kind: 'marker',
            marker: 'session_materials',
            role: 'user',
            enabled: true,
            wrapper: '<session_materials>\n{{marker_content}}\n</session_materials>',
        },
        {
            id: 'dna_recent_changes',
            kind: 'marker',
            marker: 'recent_changes',
            role: 'user',
            enabled: true,
            wrapper: '<recent_changes>\n{{marker_content}}\n</recent_changes>',
        },
        {
            id: 'dna_recent_floors',
            kind: 'marker',
            marker: 'recent_floors',
            role: 'user',
            enabled: true,
            wrapper: '<recent_floors>\n{{marker_content}}\n</recent_floors>',
        },
        {
            id: 'dna_task_instruction',
            kind: 'marker',
            marker: 'task_instruction',
            role: 'user',
            enabled: true,
        },
    ],
};
