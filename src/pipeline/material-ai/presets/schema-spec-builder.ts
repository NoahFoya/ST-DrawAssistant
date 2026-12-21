/**
 * 动态任务数据结构说明生成器 (`schema-spec-builder.ts`)。
 *
 * @remarks
 * 从 `domain/material` 读取唯一权威部位列表，
 * 生成供 `schema_spec` 占位标记注入的精确字段与 JSON 结构说明。
 */

import {
    CHARACTER_PART_DEFS,
    CHARACTER_PART_STATES,
    OUTFIT_PART_DEFS,
    OUTFIT_PART_STATES,
} from '../../../domain';

function formatPartList(
    defs: ReadonlyArray<{ readonly key: string; readonly label: string }>
): string {
    return defs.map((d) => `${d.key} (${d.label})`).join('、');
}

function buildArchiveSchemaSpec(): string {
    const charParts = formatPartList(CHARACTER_PART_DEFS);
    const outfitParts = formatPartList(OUTFIT_PART_DEFS);
    const charStates = CHARACTER_PART_STATES.join(' / ');
    const outfitStates = OUTFIT_PART_STATES.join(' / ');

    return [
        '<schema_spec>',
        '### 输出 JSON 结构（必须严格遵守字段名与分层格式）',
        '```json',
        '{',
        '  "character": {',
        '    "name": "角色中文名称（若已有档案已提供非空 name 则原样保留，严禁擅改）",',
        '    "aliases": "可选触发别名，多项用 | 分隔（如 alice|爱丽丝）",',
        '    "trigger": "可选英文核心触发词（例如角色专有标签，无则留空字符串）",',
        '    "description": "使用清晰具体、细节丰富的纯自然语言中文详述角色档案（完整描述体型肤色、发色发型、五官气质、固有身体特征、常驻配饰及各部位 parts 对应的视觉细节，禁止混入下划线标签码）",',
        '    "parts": {',
        '      "<characterPartKey>": {',
        '        "common": "全穿戴状态通用的固有外观与身体基线标签（如发色发型、瞳色、体型、常驻特征）",',
        '        "covered": "仅穿衣常规遮蔽状态下需补充的身体局部特征（可选）",',
        '        "exposed": "仅半裸或局部露肤状态下需补充的细节（可选）",',
        '        "nude": "仅全裸无遮挡状态下需补充的细节（可选）"',
        '      }',
        '    }',
        '  },',
        '  "outfit": {',
        '    "name": "服装中文名称（若已有档案已提供非空 name 则原样保留，严禁擅改）",',
        '    "aliases": "可选服装别名，多项用 | 分隔",',
        '    "trigger": "可选服装英文触发词（无则留空字符串）",',
        '    "description": "使用清晰具体、细节丰富的纯自然语言中文详述服装档案（完整描述整体风格、版型剪裁、面料质感、配色细节与内外穿戴及配套配饰等各部位 parts 内容，禁止混入下划线标签码）",',
        '    "parts": {',
        '      "<outfitPartKey>": {',
        '        "common": "该服装日常基础外观标签",',
        '        "intact": "仅完整整洁穿戴状态才补充的细节（可选）",',
        '        "disheveled": "仅凌乱、半褪或敞开状态下补充的细节（可选）"',
        '      }',
        '    }',
        '  },',
        '  "note": "可选的识图补全备注或图像遮挡不确定项说明"',
        '}',
        '```',
        `- 合法角色部位键 (${CHARACTER_PART_DEFS.length} 项)：${charParts}`,
        `  - 每个角色部位优先将通用固有外观填入 \`common\`（基础层）；仅在穿脱状态存在差异补充时再填入对应状态层 (${charStates})，\`covered\` 表示穿衣遮挡后的纯身体部位，切勿把衣服词条混入角色部位。`,
        `- 合法服装部位键 (${OUTFIT_PART_DEFS.length} 项)：${outfitParts}`,
        `  - 每个服装部位优先将常规款式填入 \`common\`（基础层）；完整穿戴额外特征填 \`intact\`，凌乱/敞开/半褪细节填 \`disheveled\` (${outfitStates})。`,
        '- 所有 `parts`、`trigger` 字段值均使用简洁、标准的英文 Danbooru 标签，以英文半角逗号加空格 `, ` 分隔；`description` 必须使用清晰具体、细节丰富的纯自然语言中文详述各部位视觉信息，禁止混入带下划线的英文标签码或属性键值对前缀。',
        '- **已有名称严禁改写**：若传入 `<existing_archive>` 且其中已含有非空 `name`，输出 JSON 中的 `name` 必须原样保留该名称，严禁重新起名或润色改名；同时尽量保留图中未冲突或被遮挡的原有设定并重点补全缺失项。',
        '- 若仅识别角色或仅识别服装，省略不需要的一侧对象即可；严禁虚构不存在的部位键名。',
        '</schema_spec>',
    ].join('\n');
}

function buildDnaTrackSchemaSpec(): string {
    const charParts = formatPartList(CHARACTER_PART_DEFS);
    const outfitParts = formatPartList(OUTFIT_PART_DEFS);
    const charStates = ['common', ...CHARACTER_PART_STATES].join(' | ');
    const outfitStates = ['common', ...OUTFIT_PART_STATES].join(' | ');

    return [
        '<schema_spec>',
        '### 输出 JSON 结构（楼层角色与服装标签级增量操作）',
        '```json',
        '{',
        '  "summary": "对本轮剧情中角色外观/服装变化的简短中文总结",',
        '  "ops": [',
        '    {',
        '      "op": "add_tags | remove_tags | set_layer_tags | update_meta | create_character | create_outfit | bind_outfit | unbind_outfit",',
        '      "reason": "必须用简短中文说明触发依据与改动原因",',
        '      "...其他参数按下方操作类型填写": "..."',
        '    }',
        '  ]',
        '}',
        '```',
        '#### 各操作类型所需字段：',
        '1. `add_tags` / `remove_tags` / `set_layer_tags`：',
        '   - `targetType`: `"character" | "outfit"`；`targetId`: 已有预设 ID 或本批次新建名称',
        '   - `partKey`: 合法部位键；`layer`: 角色为 `' +
            charStates +
            '`（`common` 为固有基线或常驻特征），服装为 `' +
            outfitStates +
            '`（`common` 为服装常规固有样式）',
        '   - `tags`: 字符串或字符串数组（英文 Danbooru 标签）',
        '2. `update_meta`：',
        '   - 角色与服装仅允许更新 `aliases | description` 辅助说明字段；若需更新服装整体画风标签请使用 `partKey: "style"`',
        '   - 必填字段：`targetType`、`targetId`、`field`、`value`（严禁修改 `name` / `trigger` / `avatarId`）',
        '   - 当 `field` 为 `"description"` 时，仅在剧情发生永久外貌变动或原 `description` 为空缺失时更新（使用清晰具体、细节丰富的纯自然语言中文，不混入下划线标签码）；临时穿脱、湿透、凌乱仅更新 `parts` 状态层',
        '3. `create_character`：',
        '   - 仅在角色未建档且符合建立条件时使用；含 `name`（必填）、`description`（必填：用清晰具体、细节丰富的纯自然语言中文详述角色外貌气质与各部位特征，不混入下划线标签码）、可选 `aliases` 与 `parts`',
        '4. `create_outfit`：',
        '   - 当剧情出现明确新服装且允许新建服装时使用；含 `name`（必填）、`description`（必填：用清晰具体、细节丰富的纯自然语言中文详述服装款式、面料、配色与穿戴细节，不混入下划线标签码）、可选 `aliases`、`bindToCharacterId` 与 `parts`',
        '5. `bind_outfit` / `unbind_outfit`：',
        '   - `characterId`: 角色 ID（或新建名），`outfitId`: 服装 ID（或新建名）；换穿其他已有服装时依次输出 `unbind_outfit` 与 `bind_outfit`',
        '',
        `- 合法角色部位键 (${CHARACTER_PART_DEFS.length} 项)：${charParts}`,
        `- 合法服装部位键 (${OUTFIT_PART_DEFS.length} 项)：${outfitParts}`,
        '- 若近期楼层没有任何角色外观、状态或穿戴变化，请直接返回 `{ "summary": "近期剧情无外观或服装变化", "ops": [] }`。',
        '</schema_spec>',
    ].join('\n');
}

export { buildArchiveSchemaSpec, buildDnaTrackSchemaSpec };
