/**
 * 素材列表与宏规则纯行模板常量及无副作用渲染器 (`material-format-renderer.ts`)。
 *
 * @remarks
 * 保持纯领域实现（零 `config` / `store` / `pipeline` / `host` / DOM 依赖），
 * 供 `PromptInjector` 宿主上下文组装与 `FormatPanel` 设置预览共同复用。
 */

import type {
    CharacterPresetData,
    MaterialFormatConfig,
    MaterialMacroRule,
    OutfitPresetData,
} from '@types';
import { CHARACTER_PART_DEFS, OUTFIT_PART_DEFS } from './material-normalizer';

/** 默认单层角色、服装与宏单项渲染模板 */
export const DEFAULT_FORMAT_TEMPLATES: MaterialFormatConfig = {
    characterTemplate:
        '{{name}}:\n  - 别名: {{aliases}}\n  - 描述: {{description}}\n  - 专属服装:\n{{outfits}}',
    outfitTemplate:
        '[{{name}}]\n  - 别名: {{aliases}}\n  - 描述: {{description}}',
    macroTemplate:
        '- {{macro}}: {{description}}',
};

/**
 * 渲染单条宏规则行模板。
 */
export function renderMacroRowTemplate(
    template: string,
    rule: MaterialMacroRule
): string {
    const macroName = (rule.name || '').trim();
    const desc = (rule.description || '').trim();
    const parts = Array.isArray(rule.targetParts) ? rule.targetParts.join(', ') : '';
    const tokenMap: Record<string, string> = {
        macro: macroName,
        key: macroName,
        description: desc,
        parts,
    };

    return template.replace(
        /\{\{\s*(macro|key|description|parts)\s*\}\}/g,
        (match, key: string) => (key in tokenMap ? tokenMap[key] : match)
    );
}

/**
 * 将角色绑定的服装预设 ID 列表解析为服装预设数据数组（不存在或失效的 ID 自动忽略）。
 */
function resolveBoundOutfitPresets(
    boundOutfitIds: readonly string[],
    allOutfitPresets: ReadonlyArray<{ id: string; name: string; data: OutfitPresetData }>
): OutfitPresetData[] {
    if (!Array.isArray(boundOutfitIds) || boundOutfitIds.length === 0) {
        return [];
    }

    const resolved: OutfitPresetData[] = [];
    const seen = new Set<string>();
    for (const rawId of boundOutfitIds) {
        const id = (rawId || '').trim();
        if (!id || seen.has(id)) continue;
        const hit = allOutfitPresets.find((o) => o.id === id);
        if (hit) {
            seen.add(id);
            resolved.push(hit.data);
        }
    }
    return resolved;
}

/**
 * 渲染单条角色或服装行模板，支持名称、别名、描述、专属服装与各部位变量展开。
 *
 * @remarks
 * 角色的专属服装与会话服装启用列表无互斥关系；只要角色条目包含 `boundOutfitIds`，
 * 无论服装启用列表是否开启对应服装，均通过 `{{outfits}}` 一并展开渲染。
 */
export function renderArchiveRowTemplate(
    template: string,
    data: CharacterPresetData | OutfitPresetData,
    allOutfitPresets: ReadonlyArray<{ id: string; name: string; data: OutfitPresetData }>,
    outfitTemplate?: string
): string {
    const parts: Record<string, string> = data.parts || {};
    const isChar = 'boundOutfitIds' in data;
    const tokenMap: Record<string, string> = {
        name: (data.name || '').trim(),
        aliases: (data.aliases || '').trim() || '无',
        description: (data.description || '').trim() || '无',
        trigger: (data.trigger || '').trim(),
    };

    let renderedOutfits = '';
    if (isChar) {
        const charData = data as CharacterPresetData;
        for (const def of CHARACTER_PART_DEFS) {
            tokenMap[def.key] = (parts[def.key] || '').trim();
        }

        const boundOutfits = Array.isArray(charData.boundOutfitIds)
            ? resolveBoundOutfitPresets(charData.boundOutfitIds, allOutfitPresets)
            : [];

        if (boundOutfits.length > 0) {
            const rowTpl = outfitTemplate || DEFAULT_FORMAT_TEMPLATES.outfitTemplate;
            renderedOutfits = boundOutfits
                .map((bo) => {
                    const single = renderArchiveRowTemplate(rowTpl, bo, allOutfitPresets);
                    return single
                        .split('\n')
                        .map((line) => (line.trim() ? `    ${line}` : ''))
                        .join('\n');
                })
                .join('\n');
        }
    } else {
        for (const def of OUTFIT_PART_DEFS) {
            tokenMap[def.key] = (parts[def.key] || '').trim();
        }
    }

    // 单遍查表替换 `{{outfits}}`（含前导标题与 4 格相对缩进语义）与标量占位符，避免字段内容中的 `$` 序列或 `{{...}}` 被二次解析
    const singlePassRe =
        /(\r?\n)([ \t]*(?:-\s*)?[^:\r\n|]+:)\s*(?:\r?\n[ \t]*)?\{\{\s*outfits\s*\}\}|([^:\r\n|]+:)\s*\{\{\s*outfits\s*\}\}|(\r?\n)[ \t]*\{\{\s*outfits\s*\}\}|\{\{\s*outfits\s*\}\}|\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

    return template.replace(
        singlePassRe,
        (
            match,
            nl1?: string,
            headerWithNl?: string,
            headerInline?: string,
            nlOnly?: string,
            scalarKey?: string
        ) => {
            if (scalarKey !== undefined) {
                return Object.prototype.hasOwnProperty.call(tokenMap, scalarKey)
                    ? tokenMap[scalarKey]
                    : match;
            }
            if (!isChar) {
                return '';
            }
            if (nl1 !== undefined && headerWithNl !== undefined) {
                return renderedOutfits
                    ? `${nl1}${headerWithNl}\n${renderedOutfits}`
                    : `${nl1}${headerWithNl} 无`;
            }
            if (headerInline !== undefined) {
                return renderedOutfits
                    ? `${headerInline}\n${renderedOutfits}`
                    : `${headerInline} 无`;
            }
            if (nlOnly !== undefined) {
                return renderedOutfits ? `\n${renderedOutfits}` : '';
            }
            return renderedOutfits ? `\n${renderedOutfits}` : '无';
        }
    );
}
