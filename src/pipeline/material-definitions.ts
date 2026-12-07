/**
 * 素材提取与格式化默认预设解析及 Token 统计协调入口 (`material-definitions.ts`)。
 *
 * @remarks
 * 纯词法拆解、部位规范、数据结构归一化与校验规则已下沉至 `@domain/material`；
 * 本文件仅保留依赖静态 JSON 预设与全局设置快照的协调函数，并重导出纯领域符号保持兼容。
 */

import type {
    CharacterExtractionConfig,
    CharacterPresetData,
    MaterialFormatPresetData,
    OutfitPresetData,
} from '@types';
import type { DrawAssistantSettings } from '../store/settings-store';
import {
    computeCharacterTokenStatsWithMacros,
    computeOutfitTokenStatsWithMacros,
    type MaterialTokenSummary,
} from '../domain/material';
import defaultMaterialExtractionsJson from '../../config/presets/material-extractions.json';
import defaultMaterialFormatsJson from '../../config/presets/material-formats.json';

export * from '../domain/material';

/** 默认楼层档案解析提取配置 */
export const DEFAULT_MATERIAL_EXTRACTION_CONFIG: CharacterExtractionConfig = structuredClone(
    (defaultMaterialExtractionsJson as Array<{ data: CharacterExtractionConfig }>)[0].data
);

/** 默认素材文本格式化与宏规则配置 */
export const DEFAULT_MATERIAL_FORMAT_DATA: MaterialFormatPresetData = structuredClone(
    (defaultMaterialFormatsJson as Array<{ data: MaterialFormatPresetData }>)[0].data
);

/**
 * 解析当前生效的楼层档案解析与提取配置（从预设库按 activeExtractionPresetId 读取）。
 */
export function resolveActiveMaterialExtractionConfig(
    settings?: Partial<DrawAssistantSettings> | null
): CharacterExtractionConfig {
    const list = settings?.presets?.material_extractions || [];
    const activeId = settings?.materialConfig?.activeExtractionPresetId;
    const matched = (activeId ? list.find((p) => p.id === activeId) : undefined) || list[0];
    return {
        ...DEFAULT_MATERIAL_EXTRACTION_CONFIG,
        ...(matched?.data || {}),
    };
}

/**
 * 解析当前生效的素材格式化模板与宏规则配置（从预设库按 activeFormatPresetId 读取）。
 */
export function resolveActiveMaterialFormatConfig(
    settings?: Partial<DrawAssistantSettings> | null
): Required<MaterialFormatPresetData> {
    const list = settings?.presets?.material_formats || [];
    const activeId = settings?.materialConfig?.activeFormatPresetId;
    const matched = (activeId ? list.find((p) => p.id === activeId) : undefined) || list[0];
    const data = matched?.data;
    return {
        characterTemplate: data?.characterTemplate ?? DEFAULT_MATERIAL_FORMAT_DATA.characterTemplate,
        outfitTemplate: data?.outfitTemplate ?? DEFAULT_MATERIAL_FORMAT_DATA.outfitTemplate,
        macroTemplate:
            data?.macroTemplate ??
            DEFAULT_MATERIAL_FORMAT_DATA.macroTemplate ??
            '- {{macro}}: {{description}}',
        characterMacros: Array.isArray(data?.characterMacros)
            ? data.characterMacros
            : DEFAULT_MATERIAL_FORMAT_DATA.characterMacros ?? [],
        outfitMacros: Array.isArray(data?.outfitMacros)
            ? data.outfitMacros
            : DEFAULT_MATERIAL_FORMAT_DATA.outfitMacros ?? [],
    };
}

/** 计算角色在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeCharacterTokenStats(
    raw: Partial<CharacterPresetData>
): MaterialTokenSummary {
    return computeCharacterTokenStatsWithMacros(raw, DEFAULT_MATERIAL_FORMAT_DATA.characterMacros);
}

/** 计算服装在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeOutfitTokenStats(
    raw: Partial<OutfitPresetData>
): MaterialTokenSummary {
    return computeOutfitTokenStatsWithMacros(raw, DEFAULT_MATERIAL_FORMAT_DATA.outfitMacros);
}
