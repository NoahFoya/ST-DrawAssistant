/**
 * 角色与服装部位规范定义、数据结构归一化、宏键校验与绑定服装引用解析 (`material-normalizer.ts`)。
 *
 * @remarks
 * 作为零上层依赖的纯领域核心模块，同时服务于 `store/` 存储边界标准化与 `pipeline/` / `ui/` 视图展示。
 */

import type {
    CharacterPartKey,
    CharacterParts,
    CharacterPartState,
    CharacterPresetData,
    MaterialMacroRule,
    OutfitPartKey,
    OutfitParts,
    OutfitPartState,
    OutfitPresetData,
} from '@types';
import { splitKeywordTokens } from '../prompt/keyword-matcher';
import {
    CHARACTER_PART_STATES,
    OUTFIT_PART_STATES,
    isCharacterPartKey,
    isOutfitPartKey,
} from './part-specs';
import {
    dedupeCommaTags,
    estimateTagTokens,
    resolvePartTagsForState,
    setLayeredPartLayerRaw,
    type MaterialLayerKind,
    type MaterialPartSingleLayerKey,
} from './material-tag-parser';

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
        extractAliases: ['APPEARANCE', '外貌/体型', '外貌与身材', '外貌与体型', '外貌', '身材'],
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
        extractAliases: ['STYLE', '整体风格', '风格', '套装主题'],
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
 * 1. 必须符合 `^[a-z0-9_]+$` 格式；
 * 2. 不可与同分类下其他宏规则重名；
 * 3. 不可与原生部位名或固定状态保留字冲突。
 */
export function validateMacroKey(
    key: string,
    currentRuleId: string,
    allRules: readonly MaterialMacroRule[],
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

/** 严格按白名单部位键与层级键清洗模型输出的 `parts` 对象，剔除一切非法部位键 */
export function normalizeVisionPartsMap(
    kind: MaterialLayerKind,
    rawParts: unknown
): Record<string, string> {
    if (!rawParts || typeof rawParts !== 'object' || Array.isArray(rawParts)) {
        return {};
    }

    const cleanTagField = (raw: unknown): string => {
        if (Array.isArray(raw)) {
            return raw
                .map((item) => (typeof item === 'string' ? item.trim() : ''))
                .filter(Boolean)
                .join(', ');
        }
        return typeof raw === 'string' ? raw.trim() : '';
    };

    const validStates: readonly string[] =
        kind === 'character' ? CHARACTER_PART_STATES : OUTFIT_PART_STATES;
    const isValidPart = kind === 'character' ? isCharacterPartKey : isOutfitPartKey;
    const result: Record<string, string> = {};

    for (const [partKey, rawVal] of Object.entries(rawParts as Record<string, unknown>)) {
        if (!isValidPart(partKey)) {
            continue;
        }

        if (typeof rawVal === 'string' || Array.isArray(rawVal)) {
            const flat = cleanTagField(rawVal);
            if (flat) {
                result[partKey] = setLayeredPartLayerRaw(kind, '', 'common', flat);
            }
            continue;
        }

        if (rawVal && typeof rawVal === 'object') {
            const layerObj = rawVal as Record<string, unknown>;
            let encoded = '';
            const allowedLayerKeys: MaterialPartSingleLayerKey[] = [
                'common',
                ...(validStates as MaterialPartSingleLayerKey[]),
            ];
            for (const layerKey of allowedLayerKeys) {
                const layerText = cleanTagField(layerObj[layerKey]);
                if (!layerText) continue;
                encoded = setLayeredPartLayerRaw(kind, encoded, layerKey, layerText);
            }
            if (encoded.trim()) {
                result[partKey] = encoded.trim();
            }
        }
    }

    return result;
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

function getMacroTargetPartsWithFallback<K extends string>(
    rules: readonly MaterialMacroRule[] | undefined,
    macroName: string,
    validKeys: ReadonlySet<K>,
    fallback: readonly K[]
): readonly K[] {
    const matched = rules?.find((r) => r.name?.trim().toLowerCase() === macroName);
    const filtered = (matched?.targetParts || []).filter((p): p is K => validKeys.has(p as K));
    return filtered.length > 0 ? filtered : fallback;
}

/** 按指定角色宏规则列表计算角色在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeCharacterTokenStatsWithMacros(
    raw: Partial<CharacterPresetData>,
    characterMacros?: readonly MaterialMacroRule[]
): MaterialTokenSummary {
    const data = normalizeCharacterData(raw);
    const baseSegs = data.trigger?.trim() ? [data.trigger.trim()] : [];

    const triggerText = dedupeCommaTags(baseSegs);
    const allParts = CHARACTER_PART_DEFS.map((d) => d.key);
    const validKeySet = new Set<CharacterPartKey>(allParts);
    const upperParts = getMacroTargetPartsWithFallback<CharacterPartKey>(
        characterMacros,
        'upper',
        validKeySet,
        [
            'appearance',
            'hair',
            'face',
            'features',
            'accessories',
            'neck_shoulders',
            'breasts',
            'abdomen',
            'arms',
            'hands',
        ]
    );
    const fullParts = getMacroTargetPartsWithFallback<CharacterPartKey>(
        characterMacros,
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

/** 按指定服装宏规则列表计算服装在触发词、半身、全身与全量下的预估 Token 统计 */
export function computeOutfitTokenStatsWithMacros(
    raw: Partial<OutfitPresetData>,
    outfitMacros?: readonly MaterialMacroRule[]
): MaterialTokenSummary {
    const data = normalizeOutfitData(raw);
    const baseSegs = data.trigger?.trim() ? [data.trigger.trim()] : [];

    const triggerText = dedupeCommaTags(baseSegs);
    const allParts = OUTFIT_PART_DEFS.map((d) => d.key);
    const validKeySet = new Set<OutfitPartKey>(allParts);
    const upperParts = getMacroTargetPartsWithFallback<OutfitPartKey>(
        outfitMacros,
        'upper',
        validKeySet,
        ['style', 'headwear', 'outerwear', 'top', 'accessories']
    );
    const fullParts = getMacroTargetPartsWithFallback<OutfitPartKey>(
        outfitMacros,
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
