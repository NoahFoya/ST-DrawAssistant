/**
 * NovelAI 服务商常量与模型标识规范。
 */

import type { NovelAIUcPreset, NovelAIV5Effort } from '@types';

export type { NovelAIV5Effort };

/** NovelAI 官方图像服务地址 */
export const NOVELAI_IMAGE_HOST = 'https://image.novelai.net';

/** NovelAI 官方服务商标识 */
export const NOVELAI_OFFICIAL_SERVICE_ID = 'novelai-official';

/** NovelAI 官方反代服务商标识 */
export const NOVELAI_PROXY_SERVICE_ID = 'novelai-proxy';

/** 第三方中转服务商标识 */
export const NOVELAI_CUSTOM_SERVICE_ID = 'custom';

/**
 * NovelAI 官方图像模型标识。
 *
 * NovelAI 官方及常规兼容反代均不提供模型枚举接口，此表为界面下拉的静态模型目录，
 * 非标准模型由预设中的 customModel 字段覆盖。
 */
export const OFFICIAL_NOVELAI_MODELS: readonly string[] = [
    'nai-diffusion-5-full',
    'nai-diffusion-5-curated',
    'nai-diffusion-4-5-full',
    'nai-diffusion-4-5-curated',
    'nai-diffusion-4-full',
    'nai-diffusion-4-curated-preview',
    'nai-diffusion-3',
    'nai-diffusion-furry-3',
];

/** NovelAI 账号与订阅查询官方根地址 */
export const NOVELAI_ACCOUNT_HOST = 'https://api.novelai.net';

/** NovelAI V5 推理档位选项 */
export const NOVELAI_V5_EFFORT_OPTIONS: ReadonlyArray<{ value: NovelAIV5Effort; label: string }> = [
    { label: '高 (High / 标准高质量)', value: 'high' },
    { label: '中 (Medium / 14 步快速)', value: 'medium' },
];

/** NovelAI 常用采样算法选项 */
export const NOVELAI_SAMPLER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { label: 'k_euler_ancestral', value: 'k_euler_ancestral' },
    { label: 'k_euler', value: 'k_euler' },
    { label: 'k_dpmpp_2s_ancestral', value: 'k_dpmpp_2s_ancestral' },
    { label: 'k_dpmpp_2m', value: 'k_dpmpp_2m' },
    { label: 'k_dpmpp_2m_sde', value: 'k_dpmpp_2m_sde' },
    { label: 'k_dpmpp_sde', value: 'k_dpmpp_sde' },
    { label: 'ddim_v3 (仅 V3)', value: 'ddim_v3' },
];

/** NovelAI V3 / V4 常用调度器选项 */
export const NOVELAI_SCHEDULER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { label: 'karras (推荐)', value: 'karras' },
    { label: 'native', value: 'native' },
    { label: 'exponential', value: 'exponential' },
    { label: 'polyexponential', value: 'polyexponential' },
];

/** NovelAI V5 调度器选项（默认不指定 noise_schedule） */
const NOVELAI_V5_SCHEDULER_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { label: '不指定 (默认)', value: 'none' },
    { label: 'karras', value: 'karras' },
    { label: 'native', value: 'native' },
    { label: 'exponential', value: 'exponential' },
    { label: 'polyexponential', value: 'polyexponential' },
];

/** NovelAI V3 SMEA 采样增强模式选项 */
export const NOVELAI_SMEA_MODE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    { label: 'SMEA + DYN (动态增强)', value: 'smea_dyn' },
    { label: 'SMEA (采样增强)', value: 'smea' },
    { label: '关闭', value: 'none' },
];

const NOVELAI_UC_PRESET_LABELS: Readonly<Record<NovelAIUcPreset, string>> = {
    heavy: 'Heavy (强力通用)',
    light: 'Light (轻量保护)',
    furry: 'Furry Focus (兽人优化)',
    human: 'Human Focus (人像防畸变)',
    none: '关闭 (None)',
};

const NOVELAI_UC_PRESET_V4_ORDER: readonly NovelAIUcPreset[] = ['heavy', 'light', 'furry', 'human', 'none'];
const NOVELAI_UC_PRESET_V3_ORDER: readonly NovelAIUcPreset[] = ['heavy', 'light', 'human', 'none'];

const NOVELAI_UC_PRESET_V4_OPTIONS: ReadonlyArray<{ value: NovelAIUcPreset; label: string }> =
    NOVELAI_UC_PRESET_V4_ORDER.map((value) => ({ value, label: NOVELAI_UC_PRESET_LABELS[value] }));

const NOVELAI_UC_PRESET_V3_OPTIONS: ReadonlyArray<{ value: NovelAIUcPreset; label: string }> =
    NOVELAI_UC_PRESET_V3_ORDER.map((value) => ({ value, label: NOVELAI_UC_PRESET_LABELS[value] }));

/** 判断值是否为合法的 NovelAI 语义负向预设档位 */
export function isNovelAIUcPreset(value: unknown): value is NovelAIUcPreset {
    return (
        value === 'heavy' ||
        value === 'light' ||
        value === 'human' ||
        value === 'furry' ||
        value === 'none'
    );
}

/** 格式化 NovelAI 语义负向预设档位的展示标签 */
export function formatNovelAIUcPresetLabel(value: string): string {
    return isNovelAIUcPreset(value) ? NOVELAI_UC_PRESET_LABELS[value] : value;
}

const NOVELAI_MODEL_LABELS: Readonly<Record<string, string>> = {
    'nai-diffusion-5-full': 'NAI Diffusion V5 (Full)',
    'nai-diffusion-5-curated': 'NAI Diffusion V5 (Curated)',
    'nai-diffusion-4-5-full': 'NAI Diffusion V4.5 (Full)',
    'nai-diffusion-4-5-curated': 'NAI Diffusion V4.5 (Curated)',
    'nai-diffusion-4-full': 'NAI Diffusion V4 (Full)',
    'nai-diffusion-4-curated-preview': 'NAI Diffusion V4 (Curated)',
    'nai-diffusion-3': 'NAI Diffusion V3',
    'nai-diffusion-furry-3': 'NAI Diffusion Furry V3',
};

/**
 * 获取已知官方模型的友好显示名称，其余模型（如第三方接口自定义标识）原样返回。
 */
export function formatNovelAIModelLabel(modelId: string): string {
    return NOVELAI_MODEL_LABELS[modelId] ?? modelId;
}

/** NovelAI 默认回退模型标识 */
const DEFAULT_NOVELAI_MODEL = 'nai-diffusion-4-5-full';

/** NovelAI 模型架构族：V3 使用扁平参数，V4 / V5 使用结构化 v4_prompt */
export type NovelAIModelFamily = 'v3' | 'v4' | 'v5';

/**
 * 统一解析 NovelAI 实际生效的模型标识。
 *
 * @remarks
 * 按以下优先级解析最终模型：
 * `params.customModel` > `params.baseModel` > 未显式传入 `params.customModel` 字符串时的 `preset.customModel` > `preset.baseModel` > {@link DEFAULT_NOVELAI_MODEL}。
 * 若请求显式传入 `params.baseModel` 或将 `params.customModel` 置为空串（如复现原参数重绘），
 * 不会再回退读取 `preset.customModel`，防止当前预设覆盖原图模型。
 */
export function resolveNovelAIModelName(
    params?: Record<string, unknown>,
    preset?: { customModel?: unknown; baseModel?: unknown }
): string {
    const readTrimmed = (value: unknown): string =>
        typeof value === 'string' ? value.trim() : '';

    const hasExplicitCustomModel = Boolean(params && 'customModel' in params && typeof params.customModel === 'string');
    const explicitBase = readTrimmed(params?.baseModel);

    return (
        readTrimmed(params?.customModel) ||
        explicitBase ||
        (hasExplicitCustomModel ? '' : readTrimmed(preset?.customModel)) ||
        readTrimmed(preset?.baseModel) ||
        DEFAULT_NOVELAI_MODEL
    );
}

/**
 * 依据模型标识判定架构族（按 V4/V4.5 -> V3/V3.5 -> V5/V5.5 顺序判定）。
 */
export function resolveNovelAIModelFamily(modelId: string): NovelAIModelFamily {
    const id = (modelId || '').toLowerCase();
    // 先匹配 4.5 / 4 与 3.5 / 3，避免 `-4-5` 或 `-3-5` 中的 `-5` 误命中 V5
    if (/4[-._]5/.test(id) || /(?:^|[-_ v])4(?:[._]0)?(?:$|[-_ ])/.test(id)) return 'v4';
    if (/(?:^|[-_ v])3(?:[._](?:0|5))?(?:$|[-_ ])/.test(id)) return 'v3';
    if (/(?:^|[-_ v])5(?:[._](?:0|5))?(?:$|[-_ ])/.test(id)) return 'v5';
    return 'v4';
}

const NOVELAI_UC_INDEX_V3: Readonly<Record<NovelAIUcPreset, number>> = {
    heavy: 0,
    light: 1,
    human: 2,
    furry: 0,
    none: 3,
};

const NOVELAI_UC_INDEX_V4_PLUS: Readonly<Record<NovelAIUcPreset, number>> = {
    heavy: 0,
    light: 1,
    furry: 2,
    human: 3,
    none: 4,
};

/**
 * 规整 NovelAI 负向预设档位（缺省或不支持当前模型代际时回退 `'heavy'`）。
 */
export function normalizeNovelAIUcPreset(
    value: unknown,
    modelFamily: NovelAIModelFamily
): NovelAIUcPreset {
    if (!isNovelAIUcPreset(value)) {
        return 'heavy';
    }
    if (modelFamily === 'v3' && value === 'furry') {
        return 'heavy';
    }
    return value;
}

/**
 * 将跨代语义负向预设档位映射为 NovelAI API 所需的整型 `ucPreset` 枚举值。
 *
 * @remarks
 * - V3: `0 Heavy / 1 Light / 2 Human Focus / 3 None`
 * - V4 / V4.5 / V5: `0 Heavy / 1 Light / 2 Furry Focus / 3 Human Focus / 4 None`
 */
export function resolveNovelAIUcPresetIndex(
    preset: NovelAIUcPreset | undefined,
    modelFamily: NovelAIModelFamily
): number {
    const normalized = normalizeNovelAIUcPreset(preset, modelFamily);
    return modelFamily === 'v3' ? NOVELAI_UC_INDEX_V3[normalized] : NOVELAI_UC_INDEX_V4_PLUS[normalized];
}

export function getNovelAIUcPresetsForModel(
    modelId: string
): ReadonlyArray<{ value: NovelAIUcPreset; label: string }> {
    return resolveNovelAIModelFamily(modelId) === 'v3'
        ? NOVELAI_UC_PRESET_V3_OPTIONS
        : NOVELAI_UC_PRESET_V4_OPTIONS;
}

/** 根据当前模型与 V5 档位返回采样器、调度器及版本特有能力描述 */
export interface NovelAIModelCapabilities {
    readonly family: NovelAIModelFamily;
    readonly isV45: boolean;
    readonly samplers: ReadonlyArray<{ value: string; label: string }>;
    readonly schedulers: ReadonlyArray<{ value: string; label: string }>;
    readonly ucPresets: ReadonlyArray<{ value: NovelAIUcPreset; label: string }>;
    readonly defaultSampler: string;
    readonly defaultScheduler: string;
    readonly supportsSmea: boolean;
    readonly supportsDecrisper: boolean;
    readonly supportsVariety: boolean;
    readonly supportsV5Effort: boolean;
    readonly supportsStraightAlpha: boolean;
    readonly supportsMultiCharacter: boolean;
    readonly supportsCfgRescale: boolean;
    readonly locksStepsTo?: number;
    readonly locksSamplerTo?: string;
}

export function getNovelAISamplersForModel(modelId: string): ReadonlyArray<{ value: string; label: string }> {
    const family = resolveNovelAIModelFamily(modelId);
    return family === 'v3'
        ? NOVELAI_SAMPLER_OPTIONS
        : NOVELAI_SAMPLER_OPTIONS.filter(item => item.value !== 'ddim_v3');
}

export function getNovelAISchedulersForModel(modelId: string): ReadonlyArray<{ value: string; label: string }> {
    const family = resolveNovelAIModelFamily(modelId);
    if (family === 'v5') return NOVELAI_V5_SCHEDULER_OPTIONS;
    if (family === 'v3') return NOVELAI_SCHEDULER_OPTIONS;
    return NOVELAI_SCHEDULER_OPTIONS.filter(item => item.value !== 'native');
}

const NOVELAI_REFERENCE_PIXEL_COUNT = 1011712;
const NOVELAI_SKIP_CFG_SIGMA_STANDARD = 19;
const NOVELAI_SKIP_CFG_SIGMA_V45 = 58;

/**
 * 计算 NovelAI Variety+ 对应的 skip_cfg_above_sigma 阈值
 * 与官方参考公式一致：sqrt((width * height) / 1011712) * (V4.5 ? 58 : 19)
 */
export function calculateNovelAISkipCfgAboveSigma(width: number, height: number, modelId: string): number {
    const safeWidth = Number.isFinite(width) && width > 0 ? width : 832;
    const safeHeight = Number.isFinite(height) && height > 0 ? height : 1216;
    const isV45 = /4[-._]5/.test((modelId || '').toLowerCase());
    const multiplier = isV45 ? NOVELAI_SKIP_CFG_SIGMA_V45 : NOVELAI_SKIP_CFG_SIGMA_STANDARD;
    return Math.sqrt((safeWidth * safeHeight) / NOVELAI_REFERENCE_PIXEL_COUNT) * multiplier;
}

/** 根据模型 ID 与可选的 V5 档位解析当前可用参数与版本能力 */
export function resolveNovelAIModelCapabilities(
    modelId: string,
    v5Effort: NovelAIV5Effort = 'high',
): NovelAIModelCapabilities {
    const family = resolveNovelAIModelFamily(modelId);
    const normalizedId = (modelId || '').toLowerCase();
    const isV45 = family === 'v4' && /4[-._]5/.test(normalizedId);
    const supportsV5Effort = family === 'v5' && /^nai-diffusion-5-full(?:-medium)?$/.test(normalizedId);
    const isV5Medium = supportsV5Effort && (v5Effort === 'medium' || normalizedId.endsWith('-medium'));

    return {
        family,
        isV45,
        samplers: getNovelAISamplersForModel(modelId),
        schedulers: getNovelAISchedulersForModel(modelId),
        ucPresets: getNovelAIUcPresetsForModel(modelId),
        defaultSampler: 'k_euler_ancestral',
        defaultScheduler: family === 'v5' ? 'none' : 'karras',
        supportsSmea: family === 'v3',
        supportsDecrisper: family === 'v3',
        supportsVariety: family === 'v3' || family === 'v4',
        supportsV5Effort,
        supportsStraightAlpha: family === 'v5',
        supportsMultiCharacter: family === 'v4' || family === 'v5',
        supportsCfgRescale: !isV5Medium,
        locksStepsTo: isV5Medium ? 14 : undefined,
        locksSamplerTo: isV5Medium ? 'k_euler_ancestral' : undefined,
    };
}

/** 从生图预设草稿解析有效 NovelAI 模型标识（`customModel` 优先于 `baseModel`） */
export function resolveNovelAIModelFromDraft(draft: {
    readonly baseModel?: string;
    readonly customModel?: string;
}): string {
    return (draft.customModel && String(draft.customModel).trim()) || draft.baseModel || DEFAULT_NOVELAI_MODEL;
}

/** NovelAI 视图层推导状态（供完整设置页与快捷参数页复用） */
export interface NovelAIViewModelState {
    readonly effectiveModel: string;
    readonly v5Effort: NovelAIV5Effort;
    readonly capabilities: NovelAIModelCapabilities;
    readonly effectiveSampler: string;
    readonly effectiveScheduler: string;
    readonly isV3Ddim: boolean;
}

/** 基于当前预设草稿统一计算 NovelAI 模型能力、锁定后有效采样/调度与 V3 DDIM 状态 */
export function resolveNovelAIViewModelState(draft: {
    readonly baseModel?: string;
    readonly customModel?: string;
    readonly v5Effort?: string;
    readonly samplerName?: string;
    readonly scheduler?: string;
}): NovelAIViewModelState {
    const effectiveModel = resolveNovelAIModelFromDraft(draft);
    const initialEffort: NovelAIV5Effort = draft.v5Effort === 'medium' ? 'medium' : 'high';
    const capabilities = resolveNovelAIModelCapabilities(effectiveModel, initialEffort);
    const v5Effort: NovelAIV5Effort =
        capabilities.locksStepsTo !== undefined || initialEffort === 'medium' ? 'medium' : 'high';
    const effectiveSampler =
        capabilities.locksSamplerTo ??
        (draft.samplerName && capabilities.samplers.some((s) => s.value === draft.samplerName)
            ? draft.samplerName
            : capabilities.defaultSampler);
    const effectiveScheduler =
        draft.scheduler && capabilities.schedulers.some((s) => s.value === draft.scheduler)
            ? draft.scheduler
            : capabilities.defaultScheduler;
    const isV3Ddim = capabilities.family === 'v3' && effectiveSampler === 'ddim_v3';
    return {
        effectiveModel,
        v5Effort,
        capabilities,
        effectiveSampler,
        effectiveScheduler,
        isV3Ddim,
    };
}

/**
 * 切换 NovelAI 模型或 V5 档位后，统一校准采样器、调度器、负向预设与自定义 `-medium` 状态，避免跨代不兼容项残留。
 */
export function reconcileNovelAIDraftForModel(
    current: {
        readonly baseModel?: string;
        readonly customModel?: string;
        readonly v5Effort?: string;
        readonly samplerName?: string;
        readonly scheduler?: string;
        readonly ucPreset?: string;
    },
    patch: {
        readonly baseModel?: string;
        readonly customModel?: string;
        readonly v5Effort?: NovelAIV5Effort;
    }
): {
    baseModel?: string;
    customModel?: string;
    v5Effort?: NovelAIV5Effort;
    samplerName?: string;
    scheduler?: string;
    ucPreset?: NovelAIUcPreset;
} {
    const result: {
        baseModel?: string;
        customModel?: string;
        v5Effort?: NovelAIV5Effort;
        samplerName?: string;
        scheduler?: string;
        ucPreset?: NovelAIUcPreset;
    } = { ...patch };

    const mergedCustom = ('customModel' in patch ? patch.customModel : current.customModel) || '';
    const mergedBase = ('baseModel' in patch ? patch.baseModel : current.baseModel) || DEFAULT_NOVELAI_MODEL;
    let nextEffort: NovelAIV5Effort =
        ('v5Effort' in patch ? patch.v5Effort : current.v5Effort) === 'medium' ? 'medium' : 'high';

    const trimmedCustomLower = mergedCustom.trim().toLowerCase();
    if (patch.v5Effort === 'high' && trimmedCustomLower === 'nai-diffusion-5-full-medium') {
        result.customModel = 'nai-diffusion-5-full';
    } else if (
        patch.v5Effort === undefined &&
        trimmedCustomLower === 'nai-diffusion-5-full-medium'
    ) {
        nextEffort = 'medium';
        result.v5Effort = 'medium';
    }

    const effectiveModel =
        (result.customModel ?? mergedCustom).trim() || mergedBase.trim() || DEFAULT_NOVELAI_MODEL;
    const nextCaps = resolveNovelAIModelCapabilities(effectiveModel, nextEffort);

    const curSampler = current.samplerName;
    if (curSampler && !nextCaps.samplers.some((s) => s.value === curSampler)) {
        result.samplerName = nextCaps.defaultSampler;
    }

    const curScheduler = current.scheduler;
    if (!curScheduler || !nextCaps.schedulers.some((s) => s.value === curScheduler)) {
        result.scheduler = nextCaps.defaultScheduler;
    }

    const curUcPreset = current.ucPreset;
    if (curUcPreset !== undefined && !nextCaps.ucPresets.some((u) => u.value === curUcPreset)) {
        result.ucPreset = 'heavy';
    }

    return result;
}

/** 解析 NovelAI V4+ `[Base]` / `[Char]` 多角色分块后的结构化结果 */
export interface NovelAISlotBlocks {
    /** 是否在正文文本中检测到 `[Base]` 或 `[Char]` 区块标记 */
    readonly hasMarkers: boolean;
    /** 全局场景与人数等主画面文本（无标记时等于完整 trim 后正文） */
    readonly baseCaption: string;
    /** 按声明顺序提取的各独立角色提示词列表（跳过空块） */
    readonly charCaptions: readonly string[];
}

const NOVELAI_BLOCK_HEADER_RE = /^\[(base|char)\]\s*:?\s*(.*)$/i;

/**
 * 解析文本中的 `[Base]` / `[Char]` 区块声明。
 *
 * @remarks
 * - 未出现任何 `[Base]` 或 `[Char]` 行头时返回 `hasMarkers: false`，由上层沿用单串扁平提交通道；
 * - 同一区块内的多行非空内容按逗号拼接（清理行尾多余逗号），每个 `[Char]` 独立成项，保持各自人物隔离。
 */
export function parseNovelAISlotBlocks(text: string): NovelAISlotBlocks {
    const normalized = (text || '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) {
        return { hasMarkers: false, baseCaption: '', charCaptions: [] };
    }

    const lines = normalized.split('\n');
    let hasMarkers = false;
    let currentTarget: 'base' | 'char' = 'base';
    const baseLines: string[] = [];
    const charGroups: string[][] = [];
    let currentCharLines: string[] | null = null;

    const pushLine = (lineContent: string): void => {
        const cleaned = lineContent.trim().replace(/^,+\s*/, '').replace(/\s*,+$/, '');
        if (!cleaned) return;
        if (currentTarget === 'char' && currentCharLines) {
            currentCharLines.push(cleaned);
        } else {
            baseLines.push(cleaned);
        }
    };

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        const headerMatch = NOVELAI_BLOCK_HEADER_RE.exec(trimmed);
        if (headerMatch) {
            hasMarkers = true;
            const kind = headerMatch[1].toLowerCase();
            if (kind === 'base') {
                currentTarget = 'base';
                currentCharLines = null;
            } else {
                currentTarget = 'char';
                currentCharLines = [];
                charGroups.push(currentCharLines);
            }
            if (headerMatch[2]) {
                pushLine(headerMatch[2]);
            }
            continue;
        }
        pushLine(trimmed);
    }

    if (!hasMarkers) {
        return { hasMarkers: false, baseCaption: normalized, charCaptions: [] };
    }

    const baseCaption = baseLines.join(', ').trim();
    const charCaptions = charGroups
        .map((group) => group.join(', ').trim())
        .filter((caption) => caption.length > 0);

    return {
        hasMarkers: true,
        baseCaption,
        charCaptions,
    };
}
