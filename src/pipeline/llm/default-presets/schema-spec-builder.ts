/**
 * 动态任务数据结构说明生成器 (`schema-spec-builder.ts`)。
 *
 * @remarks
 * 从 `domain/material/part-specs` 与 `pipeline/material-definitions` 读取唯一权威部位列表，
 * 生成供 `schema_spec` 占位标记注入的精确字段与 JSON 结构说明。
 */

import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    type AiTaskId,
} from '../../../domain';
import { CHARACTER_PART_DEFS, OUTFIT_PART_DEFS } from '../../material-definitions';

function formatPartList(
    defs: ReadonlyArray<{ readonly key: string; readonly label: string }>
): string {
    return defs.map((d) => `${d.key} (${d.label})`).join('、');
}

function buildArchiveSchemaSpec(isRefine: boolean): string {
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
        '    "name": "角色中文名称或代号",',
        '    "trigger": "英文触发词（可选）",',
        '    "gender": "如 female / male（可选）",',
        '    "identity": "身份/种族简述（可选）",',
        '    "hairAndEye": "发色发型、瞳色标签（英文逗号分隔）",',
        '    "appearanceStyle": "画风、体型、肤色标签（英文逗号分隔）",',
        '    "parts": {',
        '      "<characterPartKey>": { "covered": "...", "exposed": "...", "nude": "..." }',
        '    }',
        '  },',
        '  "outfit": {',
        '    "name": "服装名称",',
        '    "trigger": "服装触发词（可选）",',
        '    "stylePrompt": "整体风格标签（可选）",',
        '    "matchCharacter": "对应角色名（可选）",',
        '    "parts": {',
        '      "<outfitPartKey>": { "intact": "...", "disheveled": "..." }',
        '    }',
        '  },',
        isRefine
            ? '  "note": "本次对照修正改动说明（中文简述）"'
            : '  "note": "识别备注或不确定项说明（可选）"',
        '}',
        '```',
        `- 合法角色部位键 (${CHARACTER_PART_DEFS.length} 项)：${charParts}`,
        `  - 每个角色部位按可见状态分为三层 (${charStates})，值为英文逗号分隔的 Danbooru 视觉标签；未知或无特征的层省略即可。`,
        `- 合法服装部位键 (${OUTFIT_PART_DEFS.length} 项)：${outfitParts}`,
        `  - 每个服装部位分为两层 (${outfitStates})，图片中保持完整穿戴填 intact，凌乱/半褪/走光细节填 disheveled。`,
        isRefine
            ? '- 修正任务请仅输出 character 和/或 outfit（按需包含），未从图片中观察到的原有信息不要随意清空。'
            : '- 若仅识别角色或仅识别服装，省略不需要的一侧字段即可；严禁虚构不存在的部位键名。',
        '</schema_spec>',
    ].join('\n');
}

function buildDnaTrackSchemaSpec(): string {
    const charParts = formatPartList(CHARACTER_PART_DEFS);
    const outfitParts = formatPartList(OUTFIT_PART_DEFS);
    const charStates = CHARACTER_PART_STATES.join(' | ');
    const outfitStates = OUTFIT_PART_STATES.join(' | ');

    return [
        '<schema_spec>',
        '### 输出 JSON 结构（楼层角色与服装标签级增量操作）',
        '```json',
        '{',
        '  "summary": "对本轮剧情中角色外观/服装变化的简短中文总结",',
        '  "ops": [',
        '    {',
        '      "op": "add_tags | remove_tags | set_layer_tags | update_meta | create_character | create_outfit | bind_outfit | unbind_outfit | switch_outfit",',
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
            '`，服装为 `' +
            outfitStates +
            '`',
        '   - `tags`: 字符串或字符串数组（英文 Danbooru 标签）',
        '2. `update_meta`：',
        '   - 角色仅可改 `gender | identity | hairAndEye | appearanceStyle`；服装仅可改 `stylePrompt | matchCharacter`',
        '   - `targetType`, `targetId`, `field`, `value`（严禁修改 `name` / `trigger` / `avatarId`）',
        '3. `create_character`：',
        '   - 仅在角色未建档且符合建立条件时使用；含 `name`（必填）、可选基础字段与 `parts`',
        '4. `create_outfit`：',
        '   - 当剧情出现明确新服装且允许新建服装时使用；含 `name`（必填）、可选 `bindToCharacterId` 与 `parts`',
        '5. `bind_outfit` / `unbind_outfit`：',
        '   - `characterId`: 角色 ID（或新建名），`outfitId`: 服装 ID（或新建名）',
        '6. `switch_outfit`：',
        '   - `characterId`、`fromOutfitId`（可选）、`toOutfitId`',
        '',
        `- 合法角色部位键 (${CHARACTER_PART_DEFS.length} 项)：${charParts}`,
        `- 合法服装部位键 (${OUTFIT_PART_DEFS.length} 项)：${outfitParts}`,
        '- 若近期楼层没有任何角色外观、状态或穿戴变化，请直接返回 `{ "summary": "近期剧情无外观或服装变化", "ops": [] }`。',
        '</schema_spec>',
    ].join('\n');
}

/** 按任务 ID 生成动态数据结构说明文本 */
export function buildTaskSchemaSpec(taskId: AiTaskId): string {
    switch (taskId) {
        case 'archive_from_image':
            return buildArchiveSchemaSpec(false);
        case 'archive_refine_from_image':
            return buildArchiveSchemaSpec(true);
        case 'dna_track_recent_floors':
            return buildDnaTrackSchemaSpec();
        default: {
            const _exhaustive: never = taskId;
            return _exhaustive;
        }
    }
}
