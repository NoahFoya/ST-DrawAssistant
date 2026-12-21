/**
 * NovelAI 请求协议构造与响应识别纯逻辑模块 (payload-builder.ts)。
 *
 * @remarks
 * 仅依赖 `@domain`、`@types` 与 `@util`（`image-metadata` / `http-client`），无配置存储或宿主上下文依赖。
 */

import type { NovelAIUcPreset } from '@types';
import { detectImageMimeFromBytes } from '../../util/image-metadata';
import { extractBriefErrorDetail, HttpError } from '../../util/http-client';
import {
    NOVELAI_ACCOUNT_HOST,
    NOVELAI_IMAGE_HOST,
    type NovelAIV5Effort,
    type NovelAIModelFamily,
    calculateNovelAISkipCfgAboveSigma,
    normalizeNovelAIUcPreset,
    resolveNovelAIModelCapabilities,
    resolveNovelAIModelFamily,
    resolveNovelAIUcPresetIndex,
} from '../../domain';

/** NovelAI 图像生成 API 接口路径 */
export const NOVELAI_GENERATE_ENDPOINT = '/ai/generate-image';

/** NovelAI 订阅额度接口路径 */
const NOVELAI_SUBSCRIPTION_ENDPOINT = '/user/subscription';

/**
 * 解析并构建最终的生图请求地址。
 *
 * @remarks
 * 基于 URL 语义分析：
 * 1. 若配置的 URL 含非根子路径（如 /novelai、/api/generate），视为用户填写的完整生图路由，原样使用；
 * 2. 仅包含根域名时，追加官方标准生成路径 (/ai/generate-image)。
 */
export function resolveNovelAIEndpoint(serverUrl: string): string {
    const trimmed = (serverUrl || NOVELAI_IMAGE_HOST).trim().replace(/\/+$/, '');
    try {
        const parsed = new URL(trimmed);
        const pathname = parsed.pathname.replace(/\/+$/, '');
        if (pathname && pathname !== '') {
            return trimmed;
        }
    } catch {
        // 非标准 URL 容错保护
    }
    return `${trimmed}${NOVELAI_GENERATE_ENDPOINT}`;
}

/**
 * 解析 NovelAI 账户与订阅额度查询地址。
 * 官方固定使用 `https://api.novelai.net/user/subscription`；反代移除末尾生图路径后拼接 `/user/subscription`。
 */
export function resolveNovelAISubscriptionEndpoint(serverUrl: string, isOfficial: boolean): string {
    if (isOfficial) {
        return `${NOVELAI_ACCOUNT_HOST}${NOVELAI_SUBSCRIPTION_ENDPOINT}`;
    }
    const trimmed = (serverUrl || '').trim().replace(/\/+$/, '');
    const base = trimmed.replace(/(?:\/ai\/generate-image|\/generate-image)$/i, '');
    return `${base}${NOVELAI_SUBSCRIPTION_ENDPOINT}`;
}

/** NovelAI `/user/subscription` 订阅额度与账号状态查询结果 */
export interface NovelAISubscriptionInfo {
    readonly supported: boolean;
    readonly ok: boolean;
    readonly isAuthError?: boolean;
    readonly corsBlocked?: boolean;
    readonly unavailable?: boolean;
    readonly tier?: number;
    readonly tierLabel?: string;
    readonly active?: boolean;
    readonly anlasFixed?: number;
    readonly anlasPurchased?: number;
    readonly anlasTotal?: number;
    readonly usagePercent?: number;
    readonly summary: string;
}

/** `buildNovelAIRequestPayload` 输入结构 */
export interface NovelAIRequestPayloadInput {
    readonly resolvedModel: string;
    readonly effectiveBasePrompt: string;
    readonly resolvedNegative: string;
    readonly resolvedCharCaptions: readonly string[];
    readonly width: number;
    readonly height: number;
    readonly steps: number;
    readonly cfgScale: number;
    readonly sampler: string;
    readonly scheduler: string;
    readonly seed: number;
    readonly qualityToggle?: boolean;
    readonly ucPreset?: NovelAIUcPreset;
    readonly cfgRescale?: number;
    readonly smeaMode?: string;
    readonly decrisper?: boolean;
    readonly variety?: boolean;
    readonly v5Effort?: NovelAIV5Effort;
    readonly straightAlpha?: boolean;
    readonly thirdPartyToken?: string;
}

/** `buildNovelAIRequestPayload` 输出结构（请求体与实际生效参数快照） */
export interface BuiltNovelAIRequestPayload {
    readonly requestBody: Record<string, unknown>;
    readonly modelFamily: NovelAIModelFamily;
    readonly isV4OrHigher: boolean;
    readonly effectiveBaseModel: string;
    readonly effectiveModelSent: string;
    readonly effectiveSteps: number;
    readonly effectiveSampler: string;
    readonly effectiveScheduler?: string;
    readonly resolvedQualityToggle: boolean;
    readonly resolvedUcPreset: NovelAIUcPreset;
    readonly effectiveCfgRescale?: number;
    readonly resolvedSmeaMode?: string;
    readonly resolvedDecrisper?: boolean;
    readonly resolvedVariety?: boolean;
    readonly skipCfgAboveSigma?: number;
    readonly resolvedV5Effort?: NovelAIV5Effort;
    readonly resolvedStraightAlpha?: boolean;
}

function attachNovelAIV4PromptBlocks(
    generationParams: Record<string, unknown>,
    input: NovelAIRequestPayloadInput
): void {
    generationParams['use_coords'] = false;
    generationParams['characterPrompts'] = input.resolvedCharCaptions.map((caption) => ({
        prompt: caption,
        uc: '',
        center: { x: 0.5, y: 0.5 },
        enabled: true,
    }));
    generationParams['v4_prompt'] = {
        caption: {
            base_caption: input.effectiveBasePrompt,
            char_captions: input.resolvedCharCaptions.map((caption) => ({
                char_caption: caption,
                centers: [{ x: 0.5, y: 0.5 }],
            })),
        },
        use_coords: false,
        use_order: true,
    };
    generationParams['v4_negative_prompt'] = {
        caption: {
            base_caption: input.resolvedNegative,
            char_captions: input.resolvedCharCaptions.map(() => ({
                char_caption: '',
                centers: [{ x: 0.5, y: 0.5 }],
            })),
        },
        legacy_uc: false,
    };
}

/**
 * 按 V3 / V4-V4.5 / V5 三代官方协议独立组装 NovelAI 生图请求体，并输出实际生效的参数快照。
 */
export function buildNovelAIRequestPayload(input: NovelAIRequestPayloadInput): BuiltNovelAIRequestPayload {
    const rawModel = input.resolvedModel;
    const lowerModel = rawModel.toLowerCase();
    const modelFamily = resolveNovelAIModelFamily(rawModel);

    // 仅当入参本身是官方 V5 Full（含 -medium 后缀）时，回推基准模型 ID 并保持 metadata.baseModel 一致；
    // 自定义模型（如 custom-nai-5-medium）严禁截断名称。
    const isOfficialV5FullVariant = /^nai-diffusion-5-full(?:-medium)?$/i.test(rawModel);
    const effectiveBaseModel =
        isOfficialV5FullVariant && lowerModel.endsWith('-medium')
            ? rawModel.slice(0, -'-medium'.length)
            : rawModel;
    const requestedEffort: NovelAIV5Effort =
        input.v5Effort === 'medium' || (isOfficialV5FullVariant && lowerModel.endsWith('-medium'))
            ? 'medium'
            : 'high';
    const capabilities = resolveNovelAIModelCapabilities(effectiveBaseModel, requestedEffort);

    const resolvedV5Effort: NovelAIV5Effort | undefined = capabilities.supportsV5Effort
        ? requestedEffort
        : undefined;
    const effectiveModelSent =
        capabilities.supportsV5Effort && requestedEffort === 'medium'
            ? `${effectiveBaseModel}-medium`
            : rawModel;

    const effectiveSteps = capabilities.locksStepsTo ?? input.steps;
    const candidateSampler = capabilities.locksSamplerTo ?? input.sampler;
    const effectiveSampler = capabilities.samplers.some((s) => s.value === candidateSampler)
        ? candidateSampler
        : capabilities.defaultSampler;

    const rawScheduler = capabilities.schedulers.some((s) => s.value === input.scheduler)
        ? input.scheduler
        : capabilities.defaultScheduler;

    const positiveCfgRescale =
        typeof input.cfgRescale === 'number' && Number.isFinite(input.cfgRescale) && input.cfgRescale > 0
            ? input.cfgRescale
            : undefined;

    const isV3Ddim = modelFamily === 'v3' && effectiveSampler === 'ddim_v3';
    const effectiveScheduler = isV3Ddim ? undefined : rawScheduler;
    const resolvedQualityToggle =
        input.qualityToggle === undefined ? true : Boolean(input.qualityToggle);
    const resolvedUcPreset = normalizeNovelAIUcPreset(input.ucPreset, modelFamily);

    const generationParams: Record<string, unknown> = {
        width: input.width,
        height: input.height,
        steps: effectiveSteps,
        scale: input.cfgScale,
        sampler: effectiveSampler,
        seed: input.seed,
        n_samples: 1,
        ucPreset: resolveNovelAIUcPresetIndex(resolvedUcPreset, modelFamily),
        qualityToggle: resolvedQualityToggle,
        negative_prompt: input.resolvedNegative,
    };

    let effectiveCfgRescale: number | undefined;
    let resolvedSmeaMode: string | undefined;
    let resolvedDecrisper: boolean | undefined;
    let resolvedVariety: boolean | undefined;
    let skipCfgAboveSigma: number | undefined;
    let resolvedStraightAlpha: boolean | undefined;

    if (modelFamily === 'v3') {
        if (effectiveScheduler) {
            generationParams['noise_schedule'] = effectiveScheduler;
        }
        if (positiveCfgRescale !== undefined) {
            effectiveCfgRescale = positiveCfgRescale;
            generationParams['cfg_rescale'] = positiveCfgRescale;
        }
        if (!isV3Ddim) {
            const smeaMode = input.smeaMode || 'smea_dyn';
            resolvedSmeaMode = smeaMode;
            if (smeaMode === 'smea_dyn') {
                generationParams['sm'] = true;
                generationParams['sm_dyn'] = true;
            } else if (smeaMode === 'smea') {
                generationParams['sm'] = true;
                generationParams['sm_dyn'] = false;
            }
        }
        if (input.decrisper) {
            resolvedDecrisper = true;
            generationParams['dynamic_thresholding'] = true;
        }
        resolvedVariety = Boolean(input.variety);
        if (resolvedVariety) {
            skipCfgAboveSigma = calculateNovelAISkipCfgAboveSigma(
                input.width,
                input.height,
                effectiveBaseModel
            );
            generationParams['skip_cfg_above_sigma'] = skipCfgAboveSigma;
        }
    } else if (modelFamily === 'v4') {
        generationParams['noise_schedule'] = rawScheduler;
        generationParams['params_version'] = 3;
        generationParams['autoSmea'] = false;
        generationParams['dynamic_thresholding'] = false;
        generationParams['controlnet_strength'] = 1;
        generationParams['legacy'] = false;
        generationParams['add_original_image'] = true;
        effectiveCfgRescale = positiveCfgRescale ?? 0;
        generationParams['cfg_rescale'] = effectiveCfgRescale;
        generationParams['legacy_v3_extend'] = false;
        resolvedVariety = Boolean(input.variety);
        if (resolvedVariety) {
            skipCfgAboveSigma = calculateNovelAISkipCfgAboveSigma(
                input.width,
                input.height,
                effectiveBaseModel
            );
            generationParams['skip_cfg_above_sigma'] = skipCfgAboveSigma;
        } else {
            generationParams['skip_cfg_above_sigma'] = null;
        }
        if (effectiveSampler === 'k_euler_ancestral') {
            generationParams['deliberate_euler_ancestral_bug'] = false;
            generationParams['prefer_brownian'] = true;
        }
        attachNovelAIV4PromptBlocks(generationParams, input);
    } else {
        // V5 独立协议：使用 params_version=4、V5 tag_hint_* 与可选 noise_schedule；省略 V3/V4 专属字段
        if (rawScheduler && rawScheduler !== 'none') {
            generationParams['noise_schedule'] = rawScheduler;
        }
        generationParams['params_version'] = 4;
        generationParams['controlnet_strength'] = 1;
        generationParams['legacy'] = false;
        generationParams['add_original_image'] = true;
        // V5 协议默认附带 tag_hint_uc_preset=0 与 tag_hint_qt=1（不随本地预设切换联动）
        generationParams['tag_hint_uc_preset'] = 0;
        generationParams['tag_hint_qt'] = 1;
        resolvedStraightAlpha = Boolean(input.straightAlpha);
        generationParams['straight_alpha'] = resolvedStraightAlpha;
        if (resolvedStraightAlpha) {
            generationParams['tag_hint_transparent_background'] = true;
        }
        if (capabilities.supportsCfgRescale) {
            effectiveCfgRescale = positiveCfgRescale ?? 0;
            generationParams['cfg_rescale'] = effectiveCfgRescale;
        }
        if (effectiveSampler === 'k_euler_ancestral') {
            generationParams['deliberate_euler_ancestral_bug'] = false;
            generationParams['prefer_brownian'] = true;
        }
        attachNovelAIV4PromptBlocks(generationParams, input);
    }

    const requestBody: Record<string, unknown> = {
        input: input.effectiveBasePrompt,
        model: effectiveModelSent,
        action: 'generate',
        parameters: generationParams,
    };
    if (input.thirdPartyToken) {
        requestBody.token = input.thirdPartyToken;
    }

    return {
        requestBody,
        modelFamily,
        isV4OrHigher: modelFamily !== 'v3',
        effectiveBaseModel,
        effectiveModelSent,
        effectiveSteps,
        effectiveSampler,
        effectiveScheduler,
        resolvedQualityToggle,
        resolvedUcPreset,
        effectiveCfgRescale,
        resolvedSmeaMode,
        resolvedDecrisper,
        resolvedVariety,
        skipCfgAboveSigma,
        resolvedV5Effort,
        resolvedStraightAlpha,
    };
}

/** 响应体内容格式识别结果 */
export type ResponseBodyType =
    | 'zip'
    | 'base64-zip'
    | 'base64-image'
    | 'json'
    | 'image'
    | 'markup'
    | 'unknown';

/** 第三方中转服务返回的 JSON 图像响应格式 */
export interface NovelAIGatewayResponse {
    readonly b64_json?: string;
    readonly image?: string;
    readonly url?: string;
    readonly image_url?: string;
    readonly data?: Array<{ b64_json?: string; image?: string; url?: string }> | { url?: string };
    readonly images?: string[];
    readonly error?: string | { message?: string };
    readonly message?: string;
    readonly detail?: string;
    readonly msg?: string;
}

function extractLeadingTextPrefix(bytes: Uint8Array, maxBytes = 128): string {
    const end = Math.min(bytes.length, maxBytes);
    let idx = 0;
    if (end >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        idx = 3;
    }
    try {
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(idx, end)).trimStart();
    } catch {
        return '';
    }
}

/**
 * 识别 HTTP 响应体内容格式（ZIP 归档、正向位图、标记文档或 JSON）。
 */
export function detectResponseBodyType(bytes: Uint8Array, contentTypeHeader = ''): ResponseBodyType {
    const contentType = contentTypeHeader.trim().toLowerCase().split(';')[0];

    // 1. ZIP 二进制归档魔数: PK\x03\x04 (0x50 0x4B 0x03 0x04)
    if (
        bytes.length >= 4 &&
        bytes[0] === 0x50 &&
        bytes[1] === 0x4b &&
        bytes[2] === 0x03 &&
        bytes[3] === 0x04
    ) {
        return 'zip';
    }

    // 2. 正向位图魔数白名单（PNG / JPEG / WebP / GIF / BMP / AVIF），统一复用 image-metadata 校验
    if (detectImageMimeFromBytes(bytes)) {
        return 'image';
    }

    // 3. 标记文档前置拦截：避免将 image/svg+xml、XML 报错页或 HTML 网页误判为合法位图
    const prefix = extractLeadingTextPrefix(bytes);
    if (
        contentType === 'image/svg+xml' ||
        contentType === 'text/html' ||
        contentType === 'application/xhtml+xml' ||
        contentType === 'application/xml' ||
        contentType === 'text/xml' ||
        /^(?:<svg[\s>]|<\?xml\b|<!doctype\b|<html[\s>])/i.test(prefix)
    ) {
        return 'markup';
    }

    // 4. HTTP 头部声明为 JSON 或 JSON 起始定界符嗅探
    if (contentType.includes('application/json')) {
        return 'json';
    }
    if (prefix.startsWith('{') || prefix.startsWith('[')) {
        return 'json';
    }

    // 5. 若非已知标记文本且声明为非 SVG 位图 MIME，回退兼容特殊二进制图像头
    if (contentType.startsWith('image/')) {
        return 'image';
    }

    // 6. 兼容部分网关以纯文本返回 Base64-ZIP（UEsDB...）或纯文本图像 Base64 / DataURL
    if (prefix.startsWith('UEsDB')) {
        return 'base64-zip';
    }
    if (
        /^data:image\/(?!svg\+xml)[a-z0-9.+-]+;base64,/i.test(prefix) ||
        /^(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)/.test(prefix)
    ) {
        return 'base64-image';
    }

    return 'unknown';
}

/** 判断上游 400/422 报错是否因严格 Schema 校验拒绝了请求体中的 `token` 字段 */
export function isNovelAITokenFieldRejectedError(err: unknown): boolean {
    if (!(err instanceof HttpError) || (err.status !== 400 && err.status !== 422)) {
        return false;
    }
    if (err.isTransportDiagnostic || err.isAuthError) {
        return false;
    }
    const rawDetail =
        typeof err.details === 'string'
            ? err.details
            : err.details !== undefined
              ? JSON.stringify(err.details)
              : '';
    const combined = `${err.statusText} ${rawDetail}`;
    return (
        /token/i.test(combined) &&
        /unsupported\s+field|extra\s+inputs|additional\s+propert|unknown\s+field|unexpected\s+(field|property)|not\s+(allowed|permitted)|unrecognized/i.test(
            combined
        )
    );
}

/**
 * 从网关或第三方服务返回的 JSON 数据中提取业务错误说明。
 */
export function extractGatewayErrorMessage(json: unknown): string | null {
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return null;
    }
    return extractBriefErrorDetail(json) ?? null;
}

/**
 * 将 width/height 向下取整至 64 的整数倍，且最小取值不小于 64。
 */
export function alignTo64(value: number): number {
    if (!Number.isFinite(value)) {
        return 64;
    }
    return Math.max(64, Math.floor(value / 64) * 64);
}
