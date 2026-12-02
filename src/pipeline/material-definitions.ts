/**
 * 角色与服装素材预置部位定义、Token 统计工具及内置宏规则。
 *
 * @remarks
 * 作为宏解析器、素材库表单、词库自动补全与楼层档案提取器的共享配置来源：
 * 1. 部位键采用简洁英文单词，UI 展示中文社区常用标签；
 * 2. 结构清晰的人物身体部位与穿戴层级规范；
 * 3. 宏规则与素材条目独立存储，提供可增删改查的宏规则映射器；
 * 4. 参照 Danbooru 与 Stable Diffusion 常用词条规范。
 */

import type {
    CharacterExtractionConfig,
    CharacterPartKey,
    CharacterParts,
    CharacterPartState,
    CharacterPresetData,
    MaterialFormatPresetData,
    OutfitPartKey,
    OutfitParts,
    OutfitPartState,
    OutfitPresetData,
    MaterialMacroRule,
} from '@types';
import type { DrawAssistantSettings } from '../store/settings-store';
import {
    collectKeywordRegexErrors,
    findSingleLinePairedAngleIndices,
    hasValidUniqueRegexFlags,
    parseKeywordRegexLiteral,
    splitCommaKeywordTokens,
    splitKeywordTokens,
    validateKeywordRegexToken,
    type KeywordTokenSplitOptions,
} from '../domain';
import defaultMaterialExtractionsJson from '../../config/presets/material-extractions.json';
import defaultMaterialFormatsJson from '../../config/presets/material-formats.json';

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
    settings?: DrawAssistantSettings | null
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

/** 部位字段定义项 */
export interface MaterialPartDef<K extends string> {
    /** 宏后缀调用英文键名 */
    readonly key: K;
    /** 界面展示中文标签 */
    readonly label: string;
    /** 填写范围说明 */
    readonly hint: string;
    /** 输入框占位示例 */
    readonly placeholder: string;
    /** 楼层档案提取支持的键别名（如英文大写或中文） */
    readonly extractAliases: readonly string[];
}

/** Token 用量统计汇总结构 */
export interface MaterialTokenSummary {
    /** 仅专属触发词（trigger） */
    readonly trigger: number;
    /** 半身构图宏（upper）估算 Token */
    readonly upper: number;
    /** 全身构图宏（full）估算 Token */
    readonly full: number;
    /** 全量预设标签 Token 合计 */
    readonly total: number;
}

/** 部位分组定义项 */
export interface MaterialPartGroup<K extends string> {
    readonly id: string;
    readonly label: string;
    readonly keys: readonly K[];
    readonly defaultExpanded: boolean;
}

/** 角色部位固定状态后缀集合 */
export const CHARACTER_PART_STATES: readonly CharacterPartState[] = ['covered', 'exposed', 'nude'];

/** 服装部位固定状态后缀集合 */
export const OUTFIT_PART_STATES: readonly OutfitPartState[] = ['intact', 'disheveled'];

/** 角色状态后缀展示说明 */
export const CHARACTER_PART_STATE_LABELS: Readonly<Record<CharacterPartState, string>> = {
    covered: '遮蔽状态（不含服装，隐私部位不展开）',
    exposed: '局部露出（半裸或局部露肤）',
    nude: '无遮挡全裸',
};

/** 服装状态后缀展示说明 */
export const OUTFIT_PART_STATE_LABELS: Readonly<Record<OutfitPartState, string>> = {
    intact: '穿戴完整规整状态',
    disheveled: '凌乱/敞开/半褪状态',
};

/** 角色部位 3 组自然划分 */
export const CHAR_PART_GROUPS: ReadonlyArray<MaterialPartGroup<CharacterPartKey>> = [
    {
        id: 'head_appearance',
        label: '头部/外貌',
        keys: ['appearance', 'hair', 'face', 'features', 'accessories'],
        defaultExpanded: true,
    },
    {
        id: 'upper_body',
        label: '上身躯干',
        keys: ['neck_shoulders', 'breasts', 'upper_back', 'abdomen', 'arms', 'hands'],
        defaultExpanded: false,
    },
    {
        id: 'lower_body',
        label: '下身/私密部位',
        keys: ['hips', 'genitals', 'anus', 'legs', 'feet'],
        defaultExpanded: false,
    },
];

/** 服装部位 2 组自然划分 */
export const OUTFIT_PART_GROUPS: ReadonlyArray<MaterialPartGroup<OutfitPartKey>> = [
    {
        id: 'main_clothing',
        label: '主要服装',
        keys: ['style', 'headwear', 'outerwear', 'top', 'bottom'],
        defaultExpanded: true,
    },
    {
        id: 'inner_footwear_acc',
        label: '内衣/鞋袜/配饰',
        keys: ['bra', 'panties', 'legwear', 'shoes', 'accessories'],
        defaultExpanded: false,
    },
];

/** 角色全部 16 个标准部位定义（支持 通用tags|[covered]tags|[exposed]tags|[nude]tags 分层） */
export const CHARACTER_PART_DEFS: readonly MaterialPartDef<CharacterPartKey>[] = [
    {
        key: 'appearance',
        label: '外貌/体型',
        hint: '整体体型、身高比例、肤色与种族（如 fair_skin, slender, elf）',
        placeholder: '例如: fair_skin, slender, petite',
        extractAliases: ['APPEARANCE', 'PHYSIQUE', 'GENERAL', 'OVERALL', '外貌/体型', '外貌与身材', '外貌与体型', '外貌', '身材'],
    },
    {
        key: 'hair',
        label: '发型/发色',
        hint: '发色、发长、发型、刘海与呆毛（如 blonde_hair, long_hair, twintails）',
        placeholder: '例如: blonde_hair, long_hair, twintails, bangs',
        extractAliases: ['HAIR', 'HAIRSTYLE', '发型/发色', '发型与发色', '发型', '发色'],
    },
    {
        key: 'face',
        label: '面部五官',
        hint: '瞳色、眼型、眉唇与泪痣、面部疤痕等固有特征（如 blue_eyes, tareme, mole_under_eye）',
        placeholder: '例如: blue_eyes, tareme, long_eyelashes, mole_under_eye',
        extractAliases: ['FACE', 'EYES', 'HEAD', '面部五官', '面容', '五官', '瞳色'],
    },
    {
        key: 'features',
        label: '特殊特征',
        hint: '兽耳、尾巴、翅膀、角、光环或永久体表纹身（如 cat_ears, cat_tail, angel_wings）',
        placeholder: '例如: cat_ears, cat_tail, wings|[exposed]body_tattoo',
        extractAliases: ['FEATURES', 'APPENDAGES', 'TRAITS', '特殊特征', '兽耳', '尾巴', '翅膀'],
    },
    {
        key: 'accessories',
        label: '常驻配饰',
        hint: '不随换装取下的随身物品（如 glasses, choker, earrings）',
        placeholder: '例如: glasses, earrings, gold_pendant',
        extractAliases: ['ACCESSORIES', 'ACC', '常驻配饰', '配饰', '常驻饰品'],
    },
    {
        key: 'neck_shoulders',
        label: '颈肩/锁骨',
        hint: '脖颈、锁骨与肩部线条特征（如 collarbone, bare_shoulders）',
        placeholder: '例如: |[covered]collarbone|[nude]bare_shoulders, collarbone',
        extractAliases: ['NECK_SHOULDERS', 'NECK', 'SHOULDERS', 'COLLARBONE', '颈肩/锁骨', '颈肩与锁骨', '颈肩', '锁骨', '肩膀'],
    },
    {
        key: 'breasts',
        label: '胸部/乳房',
        hint: '胸围尺寸、胸型与胸部细节特征（如 medium_breasts, cleavage）',
        placeholder: '例如: medium_breasts|[exposed]cleavage, nipples|[nude]nipples, puffy_nipples, areolae',
        extractAliases: ['BREASTS', 'CHEST', 'BUST', 'NIPPLES', '胸部/乳房', '胸部', '乳房', '胸围', '胸型'],
    },
    {
        key: 'upper_back',
        label: '背部',
        hint: '肩胛、脊背线条、背部纹身或伤疤（如 bare_back, back_tattoo）',
        placeholder: '例如: |[exposed]bare_back|[nude]bare_back, spine',
        extractAliases: ['UPPER_BACK', 'BACK', 'SPINE', '背部', '后背', '脊背'],
    },
    {
        key: 'abdomen',
        label: '腰腹/肚脐',
        hint: '腰线、小腹、马甲线与肚脐特征（如 narrow_waist, flat_stomach, navel）',
        placeholder: '例如: |[exposed]midriff, navel|[nude]narrow_waist, flat_stomach, navel',
        extractAliases: ['ABDOMEN', 'WAIST', 'STOMACH', 'BELLY', 'NAVEL', 'MIDRIFF', '腰腹/肚脐', '腰腹与肚脐', '腰腹', '腹部', '腰身', '肚脐'],
    },
    {
        key: 'arms',
        label: '手臂',
        hint: '大臂、小臂线条与上肢轮廓（如 slender_arms, bare_arms）',
        placeholder: '例如: slender_arms|[nude]bare_arms',
        extractAliases: ['ARMS', 'UPPER_ARMS', 'FOREARMS', '手臂', '胳膊'],
    },
    {
        key: 'hands',
        label: '手部',
        hint: '手型比例、手指与固定美甲（如 slender_fingers, pink_nails）',
        placeholder: '例如: slender_fingers, pink_nails',
        extractAliases: ['HANDS', 'FINGERS', 'NAILS', '手部', '手指'],
    },
    {
        key: 'hips',
        label: '臀部',
        hint: '臀胯比例与曲线特征（如 wide_hips, round_ass）',
        placeholder: '例如: |[exposed]wide_hips|[nude]wide_hips, round_ass',
        extractAliases: ['HIPS', 'BUTT', 'ASS', 'PELVIS', '臀部', '臀胯'],
    },
    {
        key: 'genitals',
        label: '生殖器',
        hint: '静态生殖构造与阴毛形态（通常配置于 [exposed] 或 [nude] 状态层）',
        placeholder: '例如: |[nude]pussy, trimmed_pubic_hair（或 |[nude]penis, testicles）',
        extractAliases: ['GENITALS', 'PUSSY', 'PENIS', 'REPRODUCTIVE', '生殖器', '阴部'],
    },
    {
        key: 'anus',
        label: '肛门/后庭',
        hint: '后庭与肛周静态特征（通常配置于 [exposed] 或 [nude] 状态层）',
        placeholder: '例如: |[nude]anus',
        extractAliases: ['ANUS', 'ANAL', '肛门/后庭', '肛门', '后庭'],
    },
    {
        key: 'legs',
        label: '腿部',
        hint: '大腿、小腿线条与肌理（如 slender_legs, thick_thighs）',
        placeholder: '例如: slender_legs|[nude]bare_legs, slender_thighs',
        extractAliases: ['LEGS', 'THIGHS', '腿部', '大腿', '小腿'],
    },
    {
        key: 'feet',
        label: '足部',
        hint: '脚踝、足弓与脚趾形态（如 barefoot, slender_ankles, toes）',
        placeholder: '例如: |[exposed]barefoot, slender_ankles, toes|[nude]barefoot, slender_ankles, toes',
        extractAliases: ['FEET', 'FOOT', 'BARE_FEET', 'SOLES', '足部', '赤足', '脚掌'],
    },
];

/** 服装全部 10 个标准穿戴部位定义（支持 通用tags|[intact]tags|[disheveled]tags 分层） */
export const OUTFIT_PART_DEFS: readonly MaterialPartDef<OutfitPartKey>[] = [
    {
        key: 'style',
        label: '整体风格',
        hint: '高权重套装主题标签与主配色（如 school_uniform, serafuku；无固定套装风格可留空）',
        placeholder: '例如: school_uniform, serafuku',
        extractAliases: ['STYLE', 'THEME', 'OVERALL', '整体风格', '风格', '套装主题'],
    },
    {
        key: 'headwear',
        label: '头饰',
        hint: '帽子、发箍、发带、头纱与配套耳饰（如 white_headband, beret）',
        placeholder: '例如: white_headband|[disheveled]askew_headwear',
        extractAliases: ['HEADWEAR', 'HAT', 'HEADDRESS', '头饰', '帽子', '发饰'],
    },
    {
        key: 'outerwear',
        label: '外套',
        hint: '大衣、夹克、开衫、披肩等外搭服饰（如 black_cardigan, blazer）',
        placeholder: '例如: black_cardigan|[intact]buttoned|[disheveled]open_cardigan, off_shoulder',
        extractAliases: ['OUTERWEAR', 'JACKET', 'COAT', 'CARDIGAN', '外套', '外衣', '大衣'],
    },
    {
        key: 'top',
        label: '上衣/连体衣',
        hint: '衬衫、T恤或连衣裙、连体泳衣、连体衣主件（穿连体服时下装留空）',
        placeholder: '例如: white_shirt, sailor_collar|[intact]shirt_tucked_in|[disheveled]open_shirt, shirt_lift',
        extractAliases: ['TOP', 'SHIRT', 'DRESS', 'UPPER_WEAR', '上衣/连体衣', '上衣与连体衣', '上装', '上衣', '连衣裙', '连体衣'],
    },
    {
        key: 'bottom',
        label: '下装',
        hint: '半身裙、短裙、长裤、热裤（连衣裙或连体服时留空）',
        placeholder: '例如: blue_skirt, pleated_skirt|[disheveled]skirt_lift',
        extractAliases: ['BOTTOM', 'SKIRT', 'PANTS', 'SHORTS', '下装', '裙子', '裤装'],
    },
    {
        key: 'bra',
        label: '文胸/抹胸',
        hint: '文胸、抹胸、吊带内衬与乳贴（如 white_bra, lace_bra）',
        placeholder: '例如: white_bra|[disheveled]bra_pulled_down',
        extractAliases: ['BRA', 'BRASSIERE', 'PASTIES', '文胸/抹胸', '文胸/内衣上装', '文胸', '胸罩', '抹胸'],
    },
    {
        key: 'panties',
        label: '内裤/底裤',
        hint: '内裤、丁字裤、安全裤与吊袜带（如 white_panties, striped_panties）',
        placeholder: '例如: white_panties|[disheveled]panties_aside',
        extractAliases: ['PANTIES', 'BRIEFS', 'THONG', 'UNDERPANTS', '内裤/底裤', '内裤', '底裤'],
    },
    {
        key: 'legwear',
        label: '袜子',
        hint: '短袜、过膝袜、连裤袜、丝袜与腿环（如 white_socks, black_thighhighs）',
        placeholder: '例如: white_socks|[disheveled]socks_pulled_down',
        extractAliases: ['LEGWEAR', 'STOCKINGS', 'PANTYHOSE', '袜子', '袜类', '丝袜', '过膝袜'],
    },
    {
        key: 'shoes',
        label: '鞋子',
        hint: '皮鞋、运动鞋、高跟鞋、靴子与凉鞋（如 brown_loafers, high_heels）',
        placeholder: '例如: brown_loafers|[disheveled]one_shoe_off',
        extractAliases: ['SHOES', 'FOOTWEAR', 'BOOTS', '鞋子', '鞋'],
    },
    {
        key: 'accessories',
        label: '配饰',
        hint: '手套、袖套、腕饰、领结、腰带、胸针与包袋（如 red_neckerchief, white_gloves）',
        placeholder: '例如: red_neckerchief, wrist_cuffs|[disheveled]loose_necktie',
        extractAliases: ['ACCESSORIES', 'GLOVES', 'CUFFS', 'ACC', 'OUTFIT_ACC', '配饰', '手套', '腕饰', '配件'],
    },
];

/**
 * 校验宏规则调用 Key 的合法性。
 *
 * @remarks
 * 1. 必须符合 ^[a-z0-9_]+$ 格式；
 * 2. 不可与同分类下其他宏规则重名；
 * 3. 不可与原生部位名或固定状态保留字冲突。
 */
export function validateMacroKey(
    key: string,
    currentRuleId: string,
    allRules: MaterialMacroRule[],
    isCharacter: boolean
): { valid: boolean; error?: string } {
    const trimmed = (key || '').trim();
    if (!trimmed) {
        return { valid: false, error: '宏调用名不能为空' };
    }
    if (!/^[a-z0-9_]+$/.test(trimmed)) {
        return { valid: false, error: '仅允许小写英文、数字与下划线 (a-z0-9_)' };
    }
    const duplicate = allRules.find(
        (r) => r.id !== currentRuleId && r.name?.trim().toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) {
        return { valid: false, error: `已存在同名宏指令: ${trimmed}` };
    }
    const reservedParts: ReadonlySet<string> = isCharacter
        ? new Set<string>(CHARACTER_PART_DEFS.map((d) => d.key))
        : new Set<string>(OUTFIT_PART_DEFS.map((d) => d.key));
    if (reservedParts.has(trimmed)) {
        return { valid: false, error: `不能与原生部位名冲突: ${trimmed}` };
    }
    const reservedStates: ReadonlySet<string> = isCharacter
        ? new Set<string>(CHARACTER_PART_STATES)
        : new Set<string>(OUTFIT_PART_STATES);
    if (reservedStates.has(trimmed)) {
        return { valid: false, error: `不能与固定状态后缀冲突: ${trimmed}` };
    }
    return { valid: true };
}

/** 创建空的角色部位对象 */
export function createEmptyCharacterParts(): CharacterParts {
    return {
        appearance: '',
        hair: '',
        face: '',
        features: '',
        accessories: '',
        neck_shoulders: '',
        breasts: '',
        upper_back: '',
        abdomen: '',
        arms: '',
        hands: '',
        hips: '',
        genitals: '',
        anus: '',
        legs: '',
        feet: '',
    };
}

/** 创建空的服装部位对象 */
function createEmptyOutfitParts(): OutfitParts {
    return {
        style: '',
        headwear: '',
        outerwear: '',
        top: '',
        bottom: '',
        bra: '',
        panties: '',
        legwear: '',
        shoes: '',
        accessories: '',
    };
}

/** 创建默认角色预设数据模板 */
export function createEmptyCharacterData(name = '新角色'): CharacterPresetData {
    const parts = createEmptyCharacterParts();
    return {
        name,
        aliases: '',
        description: '',
        avatarId: '',
        boundOutfitIds: [],
        trigger: '',
        parts,
    };
}

/** 创建默认服装预设数据模板 */
export function createEmptyOutfitData(name = '新服装'): OutfitPresetData {
    const parts = createEmptyOutfitParts();
    return {
        name,
        aliases: '',
        description: '',
        trigger: '',
        avatarId: '',
        parts,
    };
}

/** 规范化角色预设数据，补齐缺省字段并确保各部位键始终为字符串 */
export function normalizeCharacterData(
    raw?:
        | (Partial<Omit<CharacterPresetData, 'parts'>> & {
              parts?: Record<string, unknown>;
          })
        | Record<string, unknown>
): CharacterPresetData {
    const empty = createEmptyCharacterData('');
    if (!raw || typeof raw !== 'object') {
        return empty;
    }
    const r = raw as Record<string, unknown>;
    const rawParts =
        r.parts && typeof r.parts === 'object' && !Array.isArray(r.parts)
            ? (r.parts as Record<string, unknown>)
            : {};
    const parts = createEmptyCharacterParts();
    for (const def of CHARACTER_PART_DEFS) {
        const val = rawParts[def.key];
        parts[def.key] = typeof val === 'string' ? val : '';
    }

    const resolvedName = typeof r.name === 'string' ? r.name.trim() : '';
    const resolvedAliases = typeof r.aliases === 'string' ? r.aliases.trim() : '';
    const resolvedTrigger = typeof r.trigger === 'string' ? r.trigger.trim() : '';

    return {
        name: resolvedName,
        aliases: resolvedAliases,
        description: typeof r.description === 'string' ? r.description : '',
        avatarId: typeof r.avatarId === 'string' ? r.avatarId : '',
        boundOutfitIds: Array.isArray(r.boundOutfitIds)
            ? r.boundOutfitIds.map((v) => String(v ?? '').trim()).filter(Boolean)
            : [],
        trigger: resolvedTrigger,
        parts,
    };
}

/** 规范化服装预设数据，补齐缺省字段并确保各部位键始终为字符串 */
export function normalizeOutfitData(
    raw?:
        | (Partial<Omit<OutfitPresetData, 'parts'>> & {
              parts?: Record<string, unknown>;
          })
        | Record<string, unknown>
): OutfitPresetData {
    const empty = createEmptyOutfitData('');
    if (!raw || typeof raw !== 'object') {
        return empty;
    }
    const r = raw as Record<string, unknown>;
    const rawParts =
        r.parts && typeof r.parts === 'object' && !Array.isArray(r.parts)
            ? (r.parts as Record<string, unknown>)
            : {};
    const parts = createEmptyOutfitParts();
    for (const def of OUTFIT_PART_DEFS) {
        const val = rawParts[def.key];
        parts[def.key] = typeof val === 'string' ? val : '';
    }

    const resolvedName = typeof r.name === 'string' ? r.name.trim() : '';
    const resolvedAliases = typeof r.aliases === 'string' ? r.aliases.trim() : '';
    const resolvedTrigger = typeof r.trigger === 'string' ? r.trigger.trim() : '';

    return {
        name: resolvedName,
        aliases: resolvedAliases,
        description: typeof r.description === 'string' ? r.description : '',
        trigger: resolvedTrigger,
        avatarId: typeof r.avatarId === 'string' ? r.avatarId : '',
        parts,
    };
}

export {
    hasValidUniqueRegexFlags,
    parseKeywordRegexLiteral,
    validateKeywordRegexToken,
    type KeywordTokenSplitOptions,
    collectKeywordRegexErrors,
    splitKeywordTokens,
    splitCommaKeywordTokens,
};

/**
 * 严格按预设 ID 判断服装是否被角色 boundOutfitIds 绑定。
 */
export function matchesOutfitId(
    boundIds: readonly string[] | undefined,
    outfitId: string
): boolean {
    const cleanTarget = (outfitId || '').trim();
    if (!cleanTarget || !Array.isArray(boundIds) || boundIds.length === 0) {
        return false;
    }
    return boundIds.some((id) => (id || '').trim() === cleanTarget);
}

/**
 * 在档案导入/提取保存阶段，将服装引用（预设 id、服装名称或别名）解析映射为标准服装预设 id。
 * 两趟优先级匹配：第一趟严格按预设 id 或主名称精确匹配，未命中时第二趟才回退匹配别名。
 * 未匹配到既有服装时保留原修剪后引用值，确保数据不丢失。
 */
export function resolveOutfitIdsFromRefs(
    refs: readonly string[] | undefined,
    allOutfits: ReadonlyArray<{
        id: string;
        name?: string;
        data?: { name?: string; aliases?: string };
    }>
): string[] {
    if (!Array.isArray(refs) || refs.length === 0) {
        return [];
    }

    const out: string[] = [];
    const seen = new Set<string>();

    for (const rawRef of refs) {
        const clean = (rawRef || '').trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();

        const matched =
            allOutfits.find((o) => {
                if (o.id === clean) return true;
                const oName = (o.data?.name || o.name || '').trim().toLowerCase();
                return Boolean(oName && oName === lower);
            }) ||
            allOutfits.find((o) =>
                splitKeywordTokens(o.data?.aliases).some(
                    (alias) => alias.trim().toLowerCase() === lower
                )
            );

        const resolvedId = matched ? matched.id : clean;
        if (!seen.has(resolvedId)) {
            seen.add(resolvedId);
            out.push(resolvedId);
        }
    }

    return out;
}

/** 按顶层逗号切分标签段，完整保留 `()` / `[]` / `{}` / `<>`、数字千分位 `,` 及 NovelAI `w::...::` 内部逗号 */
export function splitTopLevelTags(line: string, normalizeChinesePunctuation = true): string[] {
    const pairedAngles = findSingleLinePairedAngleIndices(line);
    const parts: string[] = [];
    let current = '';
    let paren = 0;
    let square = 0;
    let curly = 0;
    let angle = 0;
    let inWeightColon = false;
    let escaped = false;

    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }

        // 检测 NovelAI 数值权重定界符 `1.2::tag1, tag2::`（同时兼容 `1.4::a::1.2::b::`、`}}1.4::a::` 与连续重设 `0.3::a, -2::b::`）
        if (ch === ':' && line[i + 1] === ':') {
            const isWeightOpener = /(?:^|[,\s}\])]|::)[-+]?\d+(?:\.\d+)?$/.test(current);
            if (isWeightOpener) {
                inWeightColon = true;
            } else if (inWeightColon) {
                inWeightColon = false;
            }
            current += '::';
            i++;
            continue;
        }

        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === '<' && pairedAngles.has(i)) angle++;
        else if (ch === '>' && pairedAngles.has(i)) angle = Math.max(0, angle - 1);

        const isThousandSeparator =
            ch === ',' && /\d/.test(line[i - 1] || '') && /\d/.test(line[i + 1] || '');
        const isDelimiter = !isThousandSeparator && (normalizeChinesePunctuation
            ? ch === ',' || ch === '，' || ch === '、'
            : ch === ',');

        if (
            isDelimiter &&
            paren === 0 &&
            square === 0 &&
            curly === 0 &&
            angle === 0 &&
            !inWeightColon
        ) {
            const trimmed = current.trim();
            if (trimmed) parts.push(trimmed);
            current = '';
            continue;
        }

        current += ch;
    }

    const tail = current.trim();
    if (tail) parts.push(tail);
    return parts;
}

/**
 * 规范化标签文本：拆分换行与顶层逗号分隔词条，支持保序去重（保留 `<...>` 语法标签并对 LoRA 路径统一斜杠大小写比较）。
 */
function cleanTagSegments(
    rawText: string,
    options?: { readonly deduplicate?: boolean; readonly normalizeChinesePunctuation?: boolean }
): string {
    if (!rawText || typeof rawText !== 'string') {
        return '';
    }

    const deduplicate = Boolean(options?.deduplicate);
    const normalizeChinesePunctuation = options?.normalizeChinesePunctuation ?? true;
    const segments = rawText
        .split(/[\r\n]+/)
        .map((seg) => seg.trim())
        .filter(Boolean);

    const tags: string[] = [];
    const seenTags = new Set<string>();

    for (const seg of segments) {
        for (const trimmed of splitTopLevelTags(seg, normalizeChinesePunctuation)) {
            if (!trimmed) continue;

            if (deduplicate) {
                const isLoraTag = /^<(?:lora|wlr):/i.test(trimmed) && trimmed.endsWith('>');
                const isSpecialTag = trimmed.startsWith('<') && trimmed.endsWith('>');
                const lookupKey = isLoraTag
                    ? trimmed.replace(/\\/g, '/').toLowerCase()
                    : isSpecialTag
                      ? trimmed
                      : trimmed.toLowerCase();
                if (seenTags.has(lookupKey)) {
                    continue;
                }
                seenTags.add(lookupKey);
            }

            tags.push(trimmed);
        }
    }

    return tags.join(', ');
}

/**
 * 合并多段逗号分隔的标签字符串，按首次出现顺序不区分大小写去重。
 */
export function dedupeCommaTags(segments: readonly string[]): string {
    const joined = segments
        .filter((seg): seg is string => typeof seg === 'string' && Boolean(seg.trim()))
        .join(',');
    return cleanTagSegments(joined, { deduplicate: true });
}

/** 部位字段状态分层解析结果 */
export interface LayeredPartTags {
    /** 全状态共享的前导通用 Tags */
    readonly commonTags: string;
    /** 各显式状态对应的独立 Tags 字典 */
    readonly stateTags: Readonly<Record<string, string>>;
}

const KNOWN_LAYER_STATE_SET = new Set<string>([
    ...CHARACTER_PART_STATES,
    ...OUTFIT_PART_STATES,
]);

/** 按顶层 `|` 切分字段，保留 `(...)` / `[...]` / `{...}` / 成对 `<...>` 内部嵌套语法；可选保留分段原始空格 */
function splitTopLevelPipes(rawText: string, preserveWhitespace = false): string[] {
    if (!rawText) return [];
    const pairedAngles = findSingleLinePairedAngleIndices(rawText);
    const segments: string[] = [];
    let current = '';
    let paren = 0;
    let square = 0;
    let curly = 0;
    let angle = 0;
    let escaped = false;

    for (let i = 0; i < rawText.length; i++) {
        const ch = rawText[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\') {
            current += ch;
            escaped = true;
            continue;
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') square++;
        else if (ch === ']') square = Math.max(0, square - 1);
        else if (ch === '{') curly++;
        else if (ch === '}') curly = Math.max(0, curly - 1);
        else if (ch === '<' && pairedAngles.has(i)) angle++;
        else if (ch === '>' && pairedAngles.has(i)) angle = Math.max(0, angle - 1);

        if (ch === '|' && paren === 0 && square === 0 && curly === 0 && angle === 0) {
            segments.push(preserveWhitespace ? current : current.trim());
            current = '';
            continue;
        }
        current += ch;
    }
    segments.push(preserveWhitespace ? current : current.trim());
    return segments;
}

/**
 * 解析单部位 `通用tags|[状态1]tags|[状态2]tags` 分层写法。
 */
export function parseLayeredPartTags(rawValue: string): LayeredPartTags {
    const src = (rawValue || '').trim();
    if (!src) {
        return { commonTags: '', stateTags: {} };
    }

    const commonSegments: string[] = [];
    const stateBuckets = new Map<string, string[]>();

    for (const seg of splitTopLevelPipes(src)) {
        if (!seg) continue;
        const match = seg.match(/^\[([a-zA-Z0-9_-]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/);
        if (match) {
            const stateKey = match[1].toLowerCase();
            if (KNOWN_LAYER_STATE_SET.has(stateKey)) {
                const body = cleanTagSegments(match[2] || '', { deduplicate: true });
                if (body) {
                    const list = stateBuckets.get(stateKey) || [];
                    list.push(body);
                    stateBuckets.set(stateKey, list);
                }
                continue;
            }
        }
        const cleaned = cleanTagSegments(seg, { deduplicate: true });
        if (cleaned) {
            commonSegments.push(cleaned);
        }
    }

    const stateTags: Record<string, string> = {};
    for (const [k, list] of stateBuckets.entries()) {
        stateTags[k] = dedupeCommaTags(list);
    }

    return {
        commonTags: dedupeCommaTags(commonSegments),
        stateTags,
    };
}

/**
 * 按指定状态展开单部位标签：
 * - 指定状态时：优先加载通用 Tags，随后附加目标状态 Tags 并去重；
 * - 未指定状态（降级回退）时：仅输出通用 Tags。
 */
export function resolvePartTagsForState(rawValue: string, state?: string): string {
    const parsed = parseLayeredPartTags(rawValue);
    if (!state) {
        return parsed.commonTags;
    }
    const normalizedState = state.trim().toLowerCase();
    const stateVal = parsed.stateTags[normalizedState] || '';
    return dedupeCommaTags([parsed.commonTags, stateVal]);
}

/**
 * 合并同一部位的两段分层标签文本，按通用层与各状态层分别去重重组。
 */
export function mergeLayeredPartTags(existingRaw: string, incomingRaw: string): string {
    const left = parseLayeredPartTags(existingRaw);
    const right = parseLayeredPartTags(incomingRaw);

    const commonMerged = dedupeCommaTags([left.commonTags, right.commonTags]);
    const allStates = new Set<string>([
        ...Object.keys(left.stateTags),
        ...Object.keys(right.stateTags),
    ]);

    const parts: string[] = [];
    if (commonMerged || allStates.size > 0) {
        parts.push(commonMerged);
    }
    for (const state of [...CHARACTER_PART_STATES, ...OUTFIT_PART_STATES]) {
        if (!allStates.has(state)) continue;
        const mergedState = dedupeCommaTags([
            left.stateTags[state] || '',
            right.stateTags[state] || '',
        ]);
        if (mergedState) {
            parts.push(`[${state}]${mergedState}`);
        }
    }

    return parts.join('|').replace(/^\|+$/, '');
}

/** 部位分层管理所属素材类型 */
export type MaterialLayerKind = 'character' | 'outfit';

/** 部位标签编辑器视图模式（all 为原始完整分层文本，其余为单一层视图） */
export type MaterialPartLayerViewMode = 'all' | 'common' | CharacterPartState | OutfitPartState;

/** 单状态图层（非 all） */
export type MaterialPartSingleLayerKey = Exclude<MaterialPartLayerViewMode, 'all'>;

/** 角色/服装「绘画标签」与「触发词」统一帮助说明（全编辑入口共享单一事实源） */
export const CHARACTER_PAINT_TAGS_TOOLTIP = [
    '如何理解与维护角色「绘画标签」：',
    '1. 组标题右侧状态栏：可在「全部｜基础｜遮蔽｜暴露｜全裸」之间按分组切换编辑，各自独立、互不丢失内容。',
    '2. 「全部」视图：显示底层完整语法「基础|[状态]补充词」（如 medium_breasts|[exposed]cleavage|[nude]areolae），用于整体检查、批量粘贴或核对导入文本。',
    '3. 「基础」分层：填写全状态通用的固有外貌与身体基线（如发色、瞳色、胸围尺寸），展开任何状态宏时都会先读取此处。',
    '4. 「遮蔽 / 暴露 / 全裸」状态层：只需补充该状态下新显露或变化的细节，不必重复抄写基础层；其中「遮蔽」表示穿衣遮挡后的纯身体部位（不含衣服词条）。在单状态分页直接输入英文逗号分隔标签，请勿手写 | 或 [状态] 前缀。',
    '5. 调用与改错说明：对话使用 $角色名-宏名-状态$ 时，系统自动合并「基础 + 目标状态」去重出图；若语法有误，文本框会红框提醒并拦截保存/导入，切回「全部」修正或补充对应内容即可。',
].join('\n');

export const OUTFIT_PAINT_TAGS_TOOLTIP = [
    '如何理解与维护服装「绘画标签」：',
    '1. 组标题右侧状态栏：可在「全部｜基础｜完好｜凌乱」之间按分组切换编辑，互不覆盖。',
    '2. 「全部」视图：显示底层完整语法「基础|[状态]补充词」（如 white_shirt|[intact]tucked_in|[disheveled]open_shirt），适合整体核对与粘贴编辑。',
    '3. 「基础」分层：填写服装固有款式、剪裁、主色调与材质（如 pleated_skirt, black_thighhighs），所有状态宏都会自动包含本层。',
    '4. 「完好 / 凌乱」状态层：只需填写穿戴形态差异——「完好」记录扣紧、塞进腰间等规整状态，「凌乱」记录敞开、滑肩、掀裙、褪下等变化标签。在单状态分页直接输入逗号分隔标签，请勿手写 | 或 [状态] 前缀。',
    '5. 调用与改错说明：对话使用 $服装名-宏名-状态$ 时按「基础 + 对应状态」自动展开；格式报错时会红框标出并阻断保存/导入，按提示修正后即可保存。',
].join('\n');

export const CHARACTER_TRIGGER_TOOLTIP =
    '若为动漫、游戏等知名角色，填写绘图模型认识的角色与作品标签（例如 hatsune_miku, vocaloid 或 hayase_yuuka, blue_archive）；原创角色没有模型原生触发词时留空即可，生图将以下方各部位外貌描写的标签为准。填写触发词后，对话中使用无后缀的 $角色名$ 也会直接展开此处触发词以节省 Token。';

export const OUTFIT_TRIGGER_TOOLTIP =
    '若有成套制服或特定套装的高权重专用标签（例如 school_uniform, serafuku, maid_dress），可填写在此处；日常混搭或自设服饰没有专属触发词时留空即可，生图将以下方各服装部位描写为准。';

/** 角色部位分页状态选项 */
export const CHARACTER_LAYER_VIEW_OPTIONS: ReadonlyArray<{
    readonly value: 'all' | 'common' | CharacterPartState;
    readonly label: string;
    readonly description: string;
}> = [
    { value: 'all', label: '全部', description: '原始多层语法视图（支持 |[状态]tags 分段）' },
    { value: 'common', label: '基础', description: '所有状态共用的基础外观词条' },
    { value: 'covered', label: '遮蔽', description: '[covered] 常规穿衣遮蔽状态词条' },
    { value: 'exposed', label: '暴露', description: '[exposed] 半裸/局部露肤状态词条' },
    { value: 'nude', label: '全裸', description: '[nude] 无遮挡全裸状态词条' },
];

/** 服装部位分页状态选项 */
export const OUTFIT_LAYER_VIEW_OPTIONS: ReadonlyArray<{
    readonly value: 'all' | 'common' | OutfitPartState;
    readonly label: string;
    readonly description: string;
}> = [
    { value: 'all', label: '全部', description: '原始多层语法视图（支持 |[状态]tags 分段）' },
    { value: 'common', label: '基础', description: '所有状态共用的基础服饰词条' },
    { value: 'intact', label: '完好', description: '[intact] 穿戴整洁完整状态词条' },
    { value: 'disheveled', label: '凌乱', description: '[disheveled] 凌乱/敞开/半褪状态词条' },
];

function getValidStatesForKind(kind: MaterialLayerKind): readonly string[] {
    return kind === 'character' ? CHARACTER_PART_STATES : OUTFIT_PART_STATES;
}

function getOtherStatesForKind(kind: MaterialLayerKind): readonly string[] {
    return kind === 'character' ? OUTFIT_PART_STATES : CHARACTER_PART_STATES;
}

/**
 * 校验单部位「全部（完整分层字符串）」输入是否存在语法错误。
 * 返回 null 表示合法；返回非空字符串表示具体错误原因（禁止静默降级忽略）。
 */
export function validateLayeredPartRawValue(
    kind: MaterialLayerKind,
    rawValue: string
): string | null {
    const src = rawValue || '';
    if (!src.trim()) {
        return null;
    }

    const validStates = new Set<string>(getValidStatesForKind(kind));
    const otherStates = new Set<string>(getOtherStatesForKind(kind));
    const validLabelHint =
        kind === 'character'
            ? '[covered] / [exposed] / [nude]'
            : '[intact] / [disheveled]';

    const segments = splitTopLevelPipes(src, false);
    const seenStates = new Set<string>();

    for (let idx = 0; idx < segments.length; idx++) {
        const trimmed = segments[idx];

        if (!trimmed) {
            if (idx === 0 && segments.length > 1) {
                continue;
            }
            return '存在多余或空的分层分隔符 |，请补充内容或删除多余分隔符';
        }

        if (idx > 0 && !trimmed.startsWith('[')) {
            return `分隔符 | 后缺少状态前缀，请使用 ${validLabelHint}`;
        }

        if (trimmed.startsWith('[')) {
            if (!trimmed.includes(']')) {
                return '存在未闭合的 [ 状态括号';
            }

            const stateMatch = trimmed.match(
                /^\[([^\]]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/
            );
            if (stateMatch) {
                const rawKey = stateMatch[1].trim();
                const lowerKey = rawKey.toLowerCase();
                const body = (stateMatch[2] || '').trim();
                const bodyLooksCommaSeparated = /^[,，]/.test(body);

                if (otherStates.has(lowerKey)) {
                    return `状态 [${rawKey}] 不适用于当前${
                        kind === 'character' ? '角色' : '服装'
                    }，请改用 ${validLabelHint}`;
                }

                if (validStates.has(lowerKey)) {
                    if (seenStates.has(lowerKey)) {
                        return `状态 [${lowerKey}] 重复出现，请合并为单个区块`;
                    }
                    seenStates.add(lowerKey);
                    if (!body) {
                        return `状态 [${lowerKey}] 后方未填写标签内容`;
                    }
                    continue;
                }

                // 在 | 之后出现未知 [前缀] 或在段首出现 `[未知]标签`（紧跟正文而非逗号）均视为错误状态前缀
                if (idx > 0 || (body && !bodyLooksCommaSeparated)) {
                    return `未知状态标记 [${rawKey}]，仅支持 ${validLabelHint}`;
                }
            }
        }
    }

    return null;
}

/**
 * 校验单个分层（基础或特定状态）下的输入框文本是否误写了语法分隔符或状态前缀。
 */
export function validateSingleLayerPartValue(
    kind: MaterialLayerKind,
    layer: MaterialPartSingleLayerKey,
    rawValue: string
): string | null {
    const src = rawValue || '';
    if (!src.trim()) {
        return null;
    }

    if (splitTopLevelPipes(src, true).length > 1) {
        return '当前处于单状态编辑，请勿输入 | 分隔符（如需原始语法请切至「全部」）';
    }

    const trimmed = src.trim();
    if (trimmed.startsWith('[')) {
        if (!trimmed.includes(']')) {
            return '存在未闭合的 [ 括号';
        }
        const stateMatch = trimmed.match(/^\[([^\]]+)\]\s*(?:[:：]\s*)?([\s\S]*)$/);
        if (stateMatch) {
            const rawKey = stateMatch[1].trim();
            const lowerKey = rawKey.toLowerCase();
            const body = (stateMatch[2] || '').trim();
            const bodyLooksCommaSeparated = /^[,，]/.test(body);
            if (KNOWN_LAYER_STATE_SET.has(lowerKey) || (body && !bodyLooksCommaSeparated)) {
                const layerLabel =
                    (kind === 'character'
                        ? CHARACTER_LAYER_VIEW_OPTIONS
                        : OUTFIT_LAYER_VIEW_OPTIONS
                    ).find((opt) => opt.value === layer)?.label || layer;
                return `当前已处于「${layerLabel}」分层，请勿手写 [${rawKey}] 前缀`;
            }
        }
    }

    return null;
}

/** 从完整多层文本中拆出未裁剪空格的各层原文（供单层受控输入无跳字编辑使用） */
function extractRawLayerSegments(
    kind: MaterialLayerKind,
    rawValue: string
): {
    common: string;
    states: Record<string, string>;
} {
    const validStates = new Set<string>(getValidStatesForKind(kind));
    const segments = splitTopLevelPipes(rawValue || '', true);
    const commonParts: string[] = [];
    const states: Record<string, string> = {};

    for (let idx = 0; idx < segments.length; idx++) {
        const seg = segments[idx];
        const trimmedStart = seg.replace(/^\s+/, '');
        const match = trimmedStart.match(/^\[([a-zA-Z0-9_-]+)\]([ \t]*[:：]?[ \t]*)?([\s\S]*)$/);
        if (match && validStates.has(match[1].toLowerCase())) {
            const stateKey = match[1].toLowerCase();
            const body = match[3] ?? '';
            states[stateKey] = states[stateKey] ? `${states[stateKey]}, ${body}` : body;
        } else if (seg || idx === 0) {
            if (seg.trim()) {
                commonParts.push(seg);
            }
        }
    }

    return {
        common: commonParts.join(', '),
        states,
    };
}

/** 读取指定分层的展示内容（保留输入过程中的尾随空格与逗号） */
export function readLayeredPartLayerRaw(
    kind: MaterialLayerKind,
    rawValue: string,
    layer: MaterialPartSingleLayerKey
): string {
    const extracted = extractRawLayerSegments(kind, rawValue);
    if (layer === 'common') {
        return extracted.common;
    }
    return extracted.states[layer] ?? '';
}

/** 更新指定分层的词条并按标准顺序无损重组回 `基础|[状态]词条` 字符串 */
export function setLayeredPartLayerRaw(
    kind: MaterialLayerKind,
    rawValue: string,
    layer: MaterialPartSingleLayerKey,
    nextLayerValue: string
): string {
    const extracted = extractRawLayerSegments(kind, rawValue);
    let common = layer === 'common' ? nextLayerValue : extracted.common.trim();
    const states: Record<string, string> = {};
    const orderedStates = getValidStatesForKind(kind);

    for (const st of orderedStates) {
        states[st] = st === layer ? nextLayerValue : (extracted.states[st] || '').trim();
    }

    const activeStateSegments: string[] = [];
    for (const st of orderedStates) {
        const val = states[st];
        if (val && (val.trim() || st === layer)) {
            activeStateSegments.push(`[${st}]${val}`);
        }
    }

    if (activeStateSegments.length === 0) {
        return common;
    }
    if (layer !== 'common') {
        common = common.trim();
    }
    return `${common}|${activeStateSegments.join('|')}`;
}

/** 批量校验整份部位字典的所有语法错误，返回 `{ partKey: errorMsg }` */
export function validateMaterialPartsMap(
    kind: MaterialLayerKind,
    parts: Record<string, string>
): Record<string, string> {
    const errors: Record<string, string> = {};
    for (const [key, value] of Object.entries(parts || {})) {
        const err = validateLayeredPartRawValue(kind, value || '');
        if (err) {
            errors[key] = err;
        }
    }
    return errors;
}

/** 统计整份部位字典在各分层模式下包含非空内容的部位数量 */
export function countPartLayersByState(
    kind: MaterialLayerKind,
    parts: Record<string, string>
): Record<string, number> {
    const validStates = getValidStatesForKind(kind);
    const counts: Record<string, number> = {
        all: 0,
        common: 0,
    };
    for (const st of validStates) {
        counts[st] = 0;
    }

    for (const val of Object.values(parts || {})) {
        const raw = val || '';
        if (!raw.trim()) continue;
        counts.all += 1;
        const parsed = parseLayeredPartTags(raw);
        if (parsed.commonTags.trim()) {
            counts.common += 1;
        }
        for (const st of validStates) {
            if ((parsed.stateTags[st] || '').trim()) {
                counts[st] += 1;
            }
        }
    }
    return counts;
}

/**
 * 估算提示词标签文本的 Token 用量（兼容英文 Danbooru 标签、权重括号与中文字符）。
 */
export function estimateTagTokens(text: string): number {
    const trimmed = (text || '').trim();
    if (!trimmed) {
        return 0;
    }

    let cjkCount = 0;
    const nonCjkText = trimmed.replace(/[\u4e00-\u9fa5\u3040-\u30ff]/g, () => {
        cjkCount++;
        return ' ';
    });

    const asciiWords = nonCjkText
        .split(/[\s,，_():：[\]{}|/\\-]+/)
        .filter((w) => w.length > 0);
    const punctCount = (nonCjkText.match(/[,():[\]{}]/g) || []).length;

    let wordTokens = 0;
    for (const w of asciiWords) {
        wordTokens += Math.max(1, Math.ceil(w.length / 5));
    }

    return Math.ceil(cjkCount * 1.2) + wordTokens + Math.ceil(punctCount * 0.5);
}

/** 构建角色专属触发词标签数组 */
function getCharacterTriggerSegments(data: CharacterPresetData): string[] {
    const segments: string[] = [];
    if (data.trigger?.trim()) {
        segments.push(data.trigger.trim());
    }
    return segments;
}

/** 从默认宏预设按宏名读取目标部位列表，供 Token 统计复用单一事实源 */
function getDefaultMacroTargetParts<K extends string>(
    rules: readonly MaterialMacroRule[] | undefined,
    macroName: string,
    validKeys: ReadonlySet<K>,
    fallback: readonly K[]
): readonly K[] {
    const matched = rules?.find((r) => r.name?.trim().toLowerCase() === macroName);
    const filtered = (matched?.targetParts || []).filter((p): p is K =>
        validKeys.has(p as K)
    );
    return filtered.length > 0 ? filtered : fallback;
}

/** 计算角色在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeCharacterTokenStats(raw: Partial<CharacterPresetData>): MaterialTokenSummary {
    const data = normalizeCharacterData(raw);
    const baseSegs = getCharacterTriggerSegments(data);

    const triggerText = dedupeCommaTags(baseSegs);
    const allParts = CHARACTER_PART_DEFS.map((d) => d.key);
    const validKeySet = new Set<CharacterPartKey>(allParts);
    const upperParts = getDefaultMacroTargetParts<CharacterPartKey>(
        DEFAULT_MATERIAL_FORMAT_DATA.characterMacros,
        'upper',
        validKeySet,
        ['appearance', 'hair', 'face', 'features', 'accessories', 'neck_shoulders', 'breasts', 'abdomen', 'arms', 'hands']
    );
    const fullParts = getDefaultMacroTargetParts<CharacterPartKey>(
        DEFAULT_MATERIAL_FORMAT_DATA.characterMacros,
        'full',
        validKeySet,
        allParts
    );

    const upperText = dedupeCommaTags([
        ...baseSegs,
        ...upperParts.map((k) => resolvePartTagsForState(data.parts[k], 'covered')),
    ]);
    const fullText = dedupeCommaTags([
        ...baseSegs,
        ...fullParts.map((k) => resolvePartTagsForState(data.parts[k], 'covered')),
    ]);
    const totalText = dedupeCommaTags([...baseSegs, ...allParts.map((k) => data.parts[k])]);

    return {
        trigger: estimateTagTokens(triggerText),
        upper: estimateTagTokens(upperText),
        full: estimateTagTokens(fullText),
        total: estimateTagTokens(totalText),
    };
}

/** 构建服装专属触发词标签数组 */
function getOutfitTriggerSegments(data: OutfitPresetData): string[] {
    const segments: string[] = [];
    if (data.trigger?.trim()) {
        segments.push(data.trigger.trim());
    }
    return segments;
}

/** 计算服装在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeOutfitTokenStats(raw: Partial<OutfitPresetData>): MaterialTokenSummary {
    const data = normalizeOutfitData(raw);
    const baseSegs = getOutfitTriggerSegments(data);

    const triggerText = dedupeCommaTags(baseSegs);
    const allParts = OUTFIT_PART_DEFS.map((d) => d.key);
    const validKeySet = new Set<OutfitPartKey>(allParts);
    const upperParts = getDefaultMacroTargetParts<OutfitPartKey>(
        DEFAULT_MATERIAL_FORMAT_DATA.outfitMacros,
        'upper',
        validKeySet,
        ['style', 'headwear', 'outerwear', 'top', 'accessories']
    );
    const fullParts = getDefaultMacroTargetParts<OutfitPartKey>(
        DEFAULT_MATERIAL_FORMAT_DATA.outfitMacros,
        'full',
        validKeySet,
        ['style', 'headwear', 'outerwear', 'top', 'bottom', 'legwear', 'shoes', 'accessories']
    );

    const upperText = dedupeCommaTags([
        ...baseSegs,
        ...upperParts.map((k) => resolvePartTagsForState(data.parts[k], 'intact')),
    ]);
    const fullText = dedupeCommaTags([
        ...baseSegs,
        ...fullParts.map((k) => resolvePartTagsForState(data.parts[k], 'intact')),
    ]);
    const totalText = dedupeCommaTags([...baseSegs, ...allParts.map((k) => data.parts[k])]);

    return {
        trigger: estimateTagTokens(triggerText),
        upper: estimateTagTokens(upperText),
        full: estimateTagTokens(fullText),
        total: estimateTagTokens(totalText),
    };
}
