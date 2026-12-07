/**
 * 全流程图像重绘规划器 (`regeneration-planner.ts`)。
 *
 * @remarks
 * 作为图库重新生成与楼层编辑重绘共用的纯业务调度规划模块，遵循「单一 raw 管线、单一事实源、缺失即报错」原则：
 * 1. 楼层与图库在编辑重绘时统一只面向原始提示词 (`rawPrompt` / `rawNegativePrompt`)，「生图信息与参数」弹窗独立展示最终提示词；
 * 2. 「复现原参数 ('original')」强依赖记录保存的原参数与关联预设 ID（生图预设、提示词预设、ComfyUI 同/跨模式工作流），
 *    任意前置预设丢失或原图缺少 `rawPrompt` 时均直接报错阻断，不做静默降级或兼容回退；
 * 3. 「按当前配置 ('current')」使用当前激活服务与预设对编辑框内原始提示词执行标准 raw 管线编译。
 */

import type {
    DrawingPresetData,
    GenerationParameters,
    ImageGenerationMetadata,
    PresetItem,
    PromptPresetData,
    ProviderRegistry,
    ProviderType,
    StoredImageRecord,
    WorkflowPresetData,
} from '@types';
import {
    ALL_PROVIDERS,
    assertNever,
    isNovelAIUcPreset,
    resolveGeminiModelCapabilities,
    resolveGrokModelCapabilities,
    resolveNovelAIModelCapabilities,
} from '../domain';
import { getTabDisplayTitle } from '../config/tab-descriptors';
import { providerRegistry } from '../provider/registry';
import { settingsStore, type SettingsStore } from '../store/settings-store';
import type { SubmitTaskOptions } from './generation-orchestrator';

/** 重绘参数来源模式：'original' 复现原图引擎、参数与原绑定预设；'current' 使用当前激活服务与预设 */
export type ReplayMode = 'original' | 'current';

/** 重绘随机种子策略：'random' 重新随机种子；'fixed' 沿用原图记录种子 */
export type SeedMode = 'random' | 'fixed';

/** 局部重绘覆盖参数输入 */
export interface InpaintOverrideInput {
    readonly initImage: Blob | string;
    readonly maskImage: Blob | string;
    readonly width?: number;
    readonly height?: number;
    readonly denoiseStrength?: number;
    readonly maskBlur?: number;
}

/** 面板与引擎交互能力快照 */
export interface RegenActionCapabilities {
    readonly targetProvider: ProviderType;
    readonly supportsNegative: boolean;
    readonly supportsInpaint: boolean;
    readonly supportsSeed: boolean;
}

/** 历史记录重绘诊断与预览信息 */
export interface RecordReplayInspection {
    /** 历史记录是否具备有效来源引擎标识与参数基础 */
    readonly hasReplaySnapshot: boolean;
    /** 历史记录中的原始服务提供方类型 */
    readonly sourceEngine?: ProviderType;
    readonly sourceEngineLabel: string;
    /** 当前全局激活的服务提供方类型 */
    readonly activeEngine: ProviderType;
    readonly activeEngineLabel: string;
    /** 原图是否记录了合法非负随机种子 */
    readonly hasFixedSeed: boolean;
    readonly recordedSeed?: number;
    /** 「复现原参数」模式的简明规格摘要 */
    readonly originalSummary: string;
    /** 「按当前配置」模式的简明规格摘要 */
    readonly currentSummary: string;
    /** 是否具备有效的原始提示词 (rawPrompt) */
    readonly hasRawPrompt: boolean;
    /** 唯一编辑基准：原始正向提示词 */
    readonly rawPrompt: string;
    /** 唯一编辑基准：原始负向提示词 */
    readonly rawNegativePrompt: string;
    /** 「复现原参数」整图重绘阻断原因（预设/工作流/rawPrompt 丢失等） */
    readonly originalBlockingReason?: string;
    /** 「复现原参数」局部重绘阻断原因 */
    readonly originalInpaintBlockingReason?: string;
}

/** 构造统一重绘提交参数入参 */
export interface BuildRegenSubmitSpecInput {
    readonly record?: StoredImageRecord;
    readonly fallbackRawPrompt?: string;
    readonly fallbackRawNegativePrompt?: string;
    readonly replayMode: ReplayMode;
    readonly seedMode: SeedMode;
    readonly editedPrompt: string;
    readonly editedNegativePrompt?: string;
    readonly inpaint?: InpaintOverrideInput;
    readonly store?: Pick<SettingsStore, 'get' | 'getSettings' | 'getPreset' | 'getProviderConfig'>;
}

type ComfyLoaderKind = 'checkpoint' | 'unet' | 'unknown';

interface OriginalReplayEvaluation {
    readonly valid: boolean;
    readonly blockingReason?: string;
    readonly sourceEngine?: ProviderType;
    readonly drawingPresetItem?: PresetItem<DrawingPresetData>;
    readonly sourceWorkflowId?: string;
    readonly targetWorkflowId?: string;
    readonly isSameComfyWorkflow: boolean;
    readonly loaderFamilyMatches: boolean;
}

const VALID_PROVIDERS = new Set<ProviderType>(ALL_PROVIDERS);

const SEED_CAPABLE_BY_PROVIDER: Readonly<Record<ProviderType, boolean>> = {
    comfyui: true,
    sdwebui: true,
    novelai: true,
    openai: false,
    gemini: false,
    grok: false,
};

/** 校验并归一化服务提供方标识 */
function normalizeProviderType(engine: unknown): ProviderType | undefined {
    if (typeof engine !== 'string') {
        return undefined;
    }
    const trimmed = engine.trim().toLowerCase() as ProviderType;
    return VALID_PROVIDERS.has(trimmed) ? trimmed : undefined;
}

/** 获取服务提供方可读显示名称 */
function getProviderDisplayLabel(provider?: ProviderType): string {
    if (!provider) {
        return '未知服务';
    }
    return getTabDisplayTitle(provider);
}

/** 识别 ComfyUI 工作流节点图的主模型加载器架构类型，避免跨工作流注入不兼容模型 */
function detectComfyLoaderKind(workflow: Record<string, unknown> | undefined): ComfyLoaderKind {
    if (!workflow || typeof workflow !== 'object') {
        return 'unknown';
    }
    let hasCheckpoint = false;
    let hasUnet = false;
    for (const node of Object.values(workflow)) {
        if (!node || typeof node !== 'object') continue;
        const nodeObj = node as { class_type?: unknown; inputs?: Record<string, unknown> };
        const classType = typeof nodeObj.class_type === 'string' ? nodeObj.class_type : '';
        const inputs = nodeObj.inputs;
        if (classType === 'UNETLoader' || (inputs && 'unet_name' in inputs)) {
            hasUnet = true;
        }
        if (classType.includes('CheckpointLoader') || (inputs && 'ckpt_name' in inputs)) {
            hasCheckpoint = true;
        }
    }
    if (hasUnet && !hasCheckpoint) return 'unet';
    if (hasCheckpoint && !hasUnet) return 'checkpoint';
    return 'unknown';
}

function resolveActiveProviderType(
    store: Pick<SettingsStore, 'getSettings'> & Partial<Pick<SettingsStore, 'get'>>
): ProviderType {
    const rawProvider =
        typeof store.get === 'function'
            ? store.get('activeProvider')
            : store.getSettings()?.activeProvider;
    return normalizeProviderType(rawProvider) ?? 'comfyui';
}

/** 解析在当前重绘模式下实际生效的引擎及其功能能力 */
export function resolveRegenCapabilities(
    record: StoredImageRecord | undefined,
    replayMode: ReplayMode,
    store: Pick<SettingsStore, 'getSettings'> & Partial<Pick<SettingsStore, 'get'>> = settingsStore,
    registry: Pick<ProviderRegistry, 'getProvider'> = providerRegistry
): RegenActionCapabilities {
    const activeEngine = resolveActiveProviderType(store);
    const sourceEngine = normalizeProviderType(record?.metadata?.engine);
    const targetProvider =
        replayMode === 'original' && sourceEngine ? sourceEngine : activeEngine;

    const provider = registry.getProvider(targetProvider);
    return {
        targetProvider,
        supportsNegative: provider?.supportsNegativePrompt !== false,
        supportsInpaint: provider?.supportsInpaint === true,
        supportsSeed: SEED_CAPABLE_BY_PROVIDER[targetProvider],
    };
}

/** 格式化紧凑参数摘要文本（用于动作面板展示） */
function formatReplaySummary(
    engine: ProviderType | undefined,
    meta: ImageGenerationMetadata | undefined
): string {
    const parts: string[] = [getProviderDisplayLabel(engine)];
    if (meta?.width && meta?.height) {
        parts.push(`${meta.width}×${meta.height}`);
    } else if (meta?.aspectRatio) {
        parts.push(meta.aspectRatio);
    }
    if (meta?.sampler) {
        parts.push(meta.sampler);
    }
    if (typeof meta?.steps === 'number' && Number.isFinite(meta.steps)) {
        parts.push(`${meta.steps}步`);
    }
    return parts.join(' · ');
}

/**
 * 单一事实校验：「复现原参数」模式下核查原始提示词、引擎、生图预设、提示词预设及工作流模板是否齐备。
 */
function evaluateOriginalReplay(
    record: StoredImageRecord | undefined,
    rawPrompt: string,
    isInpaint: boolean,
    store: Pick<SettingsStore, 'getPreset'>
): OriginalReplayEvaluation {
    const fail = (blockingReason: string): OriginalReplayEvaluation => ({
        valid: false,
        blockingReason,
        isSameComfyWorkflow: false,
        loaderFamilyMatches: false,
    });

    if (!rawPrompt.trim()) {
        return fail('原图记录缺少原始提示词 (rawPrompt)，无法按单一 raw 管线复现原参数，请切换「按当前配置」或重新生成');
    }

    const meta = record?.metadata;
    const sourceEngine = normalizeProviderType(meta?.engine);
    if (!sourceEngine || !meta) {
        return fail('原图记录缺少有效的服务引擎与参数快照，无法复现原参数');
    }

    const drawingPresetId =
        typeof meta.resolvedDrawingPresetId === 'string'
            ? meta.resolvedDrawingPresetId.trim()
            : '';
    if (!drawingPresetId) {
        return fail('原图记录未保存生图参数预设标识，无法复现原参数，请切换「按当前配置」');
    }

    const drawingPresetItem = store.getPreset<DrawingPresetData>(
        'drawing',
        drawingPresetId,
        sourceEngine
    );
    if (!drawingPresetItem?.data) {
        const label = meta.resolvedDrawingPresetName || drawingPresetId;
        return fail(
            `原参数关联的生图参数预设 (${label}) 已丢失或被删除，无法复现原参数，请切换「按当前配置」`
        );
    }

    const promptPresetId =
        typeof meta.resolvedPromptPresetId === 'string'
            ? meta.resolvedPromptPresetId.trim()
            : '';
    if (promptPresetId) {
        const promptPresetItem = store.getPreset<PromptPresetData>(
            'prompts',
            promptPresetId,
            sourceEngine
        );
        if (!promptPresetItem?.data) {
            const label = meta.resolvedPromptPresetName || promptPresetId;
            return fail(
                `原参数关联的提示词预设 (${label}) 已丢失或被删除，无法复现原参数，请切换「按当前配置」`
            );
        }
    }

    if (sourceEngine === 'comfyui') {
        const sourceWfId =
            typeof meta.workflowId === 'string' ? meta.workflowId.trim() : '';
        const isSourceInpaint = meta.mode === 'inpaint';
        const isSameMode = isInpaint === isSourceInpaint;

        if (isSameMode) {
            if (!sourceWfId) {
                return fail('原图记录缺少 ComfyUI 工作流模板标识，无法复现原参数');
            }
            const sourceWf = store.getPreset<WorkflowPresetData>('workflows', sourceWfId);
            if (!sourceWf?.data?.workflow) {
                return fail(
                    `原图使用的 ComfyUI 工作流预设 (${sourceWfId}) 已丢失或被删除，无法复现原参数，请切换「按当前配置」`
                );
            }
            return {
                valid: true,
                sourceEngine,
                drawingPresetItem,
                sourceWorkflowId: sourceWfId,
                targetWorkflowId: sourceWfId,
                isSameComfyWorkflow: true,
                loaderFamilyMatches: true,
            };
        }

        // 跨模式重绘（文生图 <-> 局部重绘）：必须从原记录所属生图预设读取对应工作流，丢失即直接报错
        const targetWfId = (
            isInpaint
                ? drawingPresetItem.data.inpaintPresetId
                : drawingPresetItem.data.txt2imgWorkflowId
        )?.trim();
        if (!targetWfId) {
            const label = drawingPresetItem.name || drawingPresetId;
            return fail(
                `原参数关联的生图预设 (${label}) 未绑定${isInpaint ? '局部重绘' : '文生图'}工作流，无法执行跨模式重绘`
            );
        }
        const targetWf = store.getPreset<WorkflowPresetData>('workflows', targetWfId);
        if (!targetWf?.data?.workflow) {
            return fail(
                `原预设绑定的${isInpaint ? '局部重绘' : '文生图'}工作流 (${targetWfId}) 已丢失或被删除，请先修复预设或切换「按当前配置」`
            );
        }

        const sourceWf = sourceWfId
            ? store.getPreset<WorkflowPresetData>('workflows', sourceWfId)
            : undefined;
        const isSameGraph = targetWfId === sourceWfId;
        const srcKind = detectComfyLoaderKind(sourceWf?.data?.workflow);
        const targetKind = detectComfyLoaderKind(targetWf.data.workflow);
        const loaderFamilyMatches =
            isSameGraph || (srcKind !== 'unknown' && srcKind === targetKind);

        return {
            valid: true,
            sourceEngine,
            drawingPresetItem,
            sourceWorkflowId: sourceWfId || undefined,
            targetWorkflowId: targetWfId,
            isSameComfyWorkflow: isSameGraph,
            loaderFamilyMatches,
        };
    }

    return {
        valid: true,
        sourceEngine,
        drawingPresetItem,
        isSameComfyWorkflow: false,
        loaderFamilyMatches: true,
    };
}

/**
 * 诊断图像资产记录的重绘可复现信息、唯一 raw 编辑正文与前置预设缺失状态。
 */
export function inspectRecordForRegeneration(
    record: StoredImageRecord | undefined,
    fallbackRawPrompt = '',
    fallbackRawNegativePrompt = '',
    store: Pick<SettingsStore, 'getSettings' | 'getPreset'> &
        Partial<Pick<SettingsStore, 'get'>> = settingsStore
): RecordReplayInspection {
    const activeEngine = resolveActiveProviderType(store);
    const meta = record?.metadata;
    const sourceEngine = normalizeProviderType(meta?.engine);
    const hasReplaySnapshot = Boolean(
        sourceEngine &&
            meta &&
            (meta.prompt ||
                meta.rawPrompt ||
                meta.width ||
                meta.height ||
                meta.baseModel ||
                meta.workflowId ||
                meta.aspectRatio ||
                meta.steps !== undefined)
    );

    const rawSeed = meta?.seed;
    const hasFixedSeed =
        typeof rawSeed === 'number' && Number.isFinite(rawSeed) && rawSeed >= 0;
    const recordedSeed = hasFixedSeed ? Math.floor(rawSeed) : undefined;

    const rawPrompt = (meta?.rawPrompt || fallbackRawPrompt || '').trim();
    const rawNegativePrompt = (
        meta?.rawNegativePrompt ||
        fallbackRawNegativePrompt ||
        ''
    ).trim();
    const hasRawPrompt = Boolean(rawPrompt);

    const wholeEval = evaluateOriginalReplay(record, rawPrompt, false, store);
    const inpaintEval = evaluateOriginalReplay(record, rawPrompt, true, store);

    return {
        hasReplaySnapshot,
        sourceEngine,
        sourceEngineLabel: getProviderDisplayLabel(sourceEngine),
        activeEngine,
        activeEngineLabel: getProviderDisplayLabel(activeEngine),
        hasFixedSeed,
        recordedSeed,
        originalSummary: hasReplaySnapshot
            ? formatReplaySummary(sourceEngine, meta)
            : '无完整参数快照',
        currentSummary: getProviderDisplayLabel(activeEngine),
        hasRawPrompt,
        rawPrompt,
        rawNegativePrompt,
        originalBlockingReason: wholeEval.valid ? undefined : wholeEval.blockingReason,
        originalInpaintBlockingReason: inpaintEval.valid ? undefined : inpaintEval.blockingReason,
    };
}

/** 将局部重绘输入统一写入生成参数字典（避免文生图/局部重绘两分支重复赋值） */
function applyInpaintParameters(
    params: GenerationParameters,
    inpaint: InpaintOverrideInput
): void {
    params.mode = 'inpaint';
    params.sourceImage = inpaint.initImage;
    params.maskImage = inpaint.maskImage;
    if (inpaint.width && inpaint.height) {
        params.width = inpaint.width;
        params.height = inpaint.height;
    }
    if (typeof inpaint.denoiseStrength === 'number') {
        params.denoiseStrength = inpaint.denoiseStrength;
    }
    if (typeof inpaint.maskBlur === 'number') {
        params.maskBlur = inpaint.maskBlur;
    }
}

/** 将历史元数据快照完整映射为对应 Provider 可直接消费的覆盖参数对象 */
function buildOriginalParameterOverrides(
    providerType: ProviderType,
    meta: ImageGenerationMetadata,
    evaluation: OriginalReplayEvaluation,
    seedMode: SeedMode,
    inpaint: InpaintOverrideInput | undefined,
    sourceImageId: string | undefined
): GenerationParameters {
    const params: GenerationParameters = {};

    if (sourceImageId) {
        params.parentImageId = sourceImageId;
    }

    if (evaluation.drawingPresetItem?.id) {
        params.drawingPresetId = evaluation.drawingPresetItem.id;
    }

    // 显式传递原图所使用的提示词预设 ID；若原图刻意未选预设，则传空串阻止顺延当前预设默认值
    params.promptPresetId =
        typeof meta.resolvedPromptPresetId === 'string' && meta.resolvedPromptPresetId.trim()
            ? meta.resolvedPromptPresetId.trim()
            : '';

    if (SEED_CAPABLE_BY_PROVIDER[providerType]) {
        const recordedSeed =
            typeof meta.seed === 'number' && Number.isFinite(meta.seed) && meta.seed >= 0
                ? Math.floor(meta.seed)
                : undefined;
        params.seed = seedMode === 'fixed' && recordedSeed !== undefined ? recordedSeed : -1;
    }

    if (!inpaint) {
        if (typeof meta.width === 'number' && Number.isFinite(meta.width) && meta.width > 0) {
            params.width = meta.width;
        }
        if (typeof meta.height === 'number' && Number.isFinite(meta.height) && meta.height > 0) {
            params.height = meta.height;
        }
    } else {
        applyInpaintParameters(params, inpaint);
    }

    if (typeof meta.steps === 'number' && Number.isFinite(meta.steps)) {
        params.steps = meta.steps;
    }
    if (typeof meta.cfgScale === 'number' && Number.isFinite(meta.cfgScale)) {
        params.cfgScale = meta.cfgScale;
    }
    if (typeof meta.sampler === 'string' && meta.sampler.trim()) {
        params.samplerName = meta.sampler.trim();
    }
    if (typeof meta.scheduler === 'string' && meta.scheduler.trim()) {
        params.scheduler = meta.scheduler.trim();
    }

    const applyFixedBaseModelOverride = () => {
        if (typeof meta.baseModel === 'string' && meta.baseModel.trim()) {
            params.baseModel = meta.baseModel.trim();
            // 显式置空 customModel 覆盖当前预设自定义模型，确保复现原图模型而不被后续预设劫持
            params.customModel = '';
        }
    };

    switch (providerType) {
        case 'comfyui': {
            if (evaluation.targetWorkflowId) {
                params.workflowId = evaluation.targetWorkflowId;
                if (inpaint) {
                    params.inpaintPresetId = evaluation.targetWorkflowId;
                } else {
                    params.txt2imgWorkflowId = evaluation.targetWorkflowId;
                }
            }
            if (
                evaluation.loaderFamilyMatches &&
                typeof meta.baseModel === 'string' &&
                meta.baseModel.trim()
            ) {
                params.baseModel = meta.baseModel.trim();
            }
            if (evaluation.isSameComfyWorkflow) {
                if (typeof meta.clipName === 'string' && meta.clipName.trim()) {
                    params.clipName = meta.clipName.trim();
                }
                if (typeof meta.vaeName === 'string' && meta.vaeName.trim()) {
                    params.vaeName = meta.vaeName.trim();
                }
                if (Array.isArray(meta.extraModels) && meta.extraModels.length > 0) {
                    params.extraModels = [...meta.extraModels];
                }
            }
            break;
        }
        case 'sdwebui': {
            applyFixedBaseModelOverride();
            if (typeof meta.vaeName === 'string' && meta.vaeName.trim()) {
                params.vaeName = meta.vaeName.trim();
            }
            if (typeof meta.clipSkip === 'number' && Number.isFinite(meta.clipSkip)) {
                params.clipSkip = meta.clipSkip;
            }
            if (!inpaint) {
                if (meta.enableHires !== undefined) {
                    params.enableHires = Boolean(meta.enableHires);
                    if (meta.hiresUpscaler) params.hiresUpscaler = String(meta.hiresUpscaler);
                    if (typeof meta.hiresScale === 'number') params.hiresScale = meta.hiresScale;
                    if (typeof meta.hiresSteps === 'number') params.hiresSteps = meta.hiresSteps;
                    if (typeof meta.hiresDenoise === 'number') {
                        params.hiresDenoise = meta.hiresDenoise;
                    }
                } else {
                    params.enableHires = false;
                }
            }
            break;
        }
        case 'novelai': {
            applyFixedBaseModelOverride();
            const naiCaps =
                typeof meta.baseModel === 'string' && meta.baseModel.trim()
                    ? resolveNovelAIModelCapabilities(meta.baseModel.trim(), meta.v5Effort ?? 'high')
                    : undefined;
            if (typeof meta.qualityToggle === 'boolean') {
                params.qualityToggle = meta.qualityToggle;
            }
            if (isNovelAIUcPreset(meta.ucPreset)) {
                params.ucPreset = meta.ucPreset;
            }
            if (typeof meta.cfgRescale === 'number' && Number.isFinite(meta.cfgRescale)) {
                params.cfgRescale = meta.cfgRescale;
            } else if (naiCaps?.supportsCfgRescale) {
                params.cfgRescale = 0;
            }
            if (typeof meta.smeaMode === 'string' && meta.smeaMode.trim()) {
                params.smeaMode = meta.smeaMode.trim();
            }
            if (meta.decrisper !== undefined) {
                params.decrisper = Boolean(meta.decrisper);
            } else if (naiCaps?.supportsDecrisper) {
                params.decrisper = false;
            }
            if (meta.variety !== undefined) {
                params.variety = Boolean(meta.variety);
            } else if (naiCaps?.supportsVariety) {
                params.variety = false;
            }
            if (meta.v5Effort === 'high' || meta.v5Effort === 'medium') {
                params.v5Effort = meta.v5Effort;
            }
            if (meta.straightAlpha !== undefined) {
                params.straightAlpha = Boolean(meta.straightAlpha);
            } else if (naiCaps?.supportsStraightAlpha) {
                params.straightAlpha = false;
            }
            break;
        }
        case 'openai': {
            applyFixedBaseModelOverride();
            if (typeof meta.aspectRatio === 'string' && meta.aspectRatio.trim()) {
                params.aspectRatio = meta.aspectRatio.trim();
            } else if (!inpaint && params.width && params.height) {
                // OpenAI 固定像素历史记录缺乏 aspectRatio 字段时显式锁定 custom，防止被预设默认值 'auto' 覆盖
                params.aspectRatio = 'custom';
            }
            if (typeof meta.quality === 'string' && meta.quality.trim()) {
                params.quality = meta.quality.trim();
            }
            if (typeof meta.style === 'string' && meta.style.trim()) {
                params.style = meta.style.trim();
            }
            if (typeof meta.background === 'string' && meta.background.trim()) {
                params.background = meta.background.trim();
            }
            if (typeof meta.outputFormat === 'string' && meta.outputFormat.trim()) {
                params.outputFormat = meta.outputFormat.trim();
            }
            break;
        }
        case 'gemini': {
            applyFixedBaseModelOverride();
            if (typeof meta.aspectRatio === 'string' && meta.aspectRatio.trim()) {
                params.aspectRatio = meta.aspectRatio.trim();
            }
            if (typeof meta.imageSize === 'string' && meta.imageSize.trim()) {
                params.imageSize = meta.imageSize.trim();
            } else if (
                meta.baseModel &&
                resolveGeminiModelCapabilities(meta.baseModel).supportsImageSize
            ) {
                params.imageSize = 'auto';
            }
            break;
        }
        case 'grok': {
            applyFixedBaseModelOverride();
            const grokCaps = resolveGrokModelCapabilities(meta.baseModel);
            if (
                grokCaps.supportsAspectRatio &&
                typeof meta.aspectRatio === 'string' &&
                meta.aspectRatio.trim()
            ) {
                params.aspectRatio = meta.aspectRatio.trim();
            }
            if (
                grokCaps.supportsResolution &&
                typeof meta.resolution === 'string' &&
                meta.resolution.trim()
            ) {
                params.resolution = meta.resolution.trim();
            }
            if (
                grokCaps.supportsQuality &&
                typeof meta.quality === 'string' &&
                meta.quality.trim()
            ) {
                params.quality = meta.quality.trim();
            }
            break;
        }
        default:
            assertNever(providerType, '未支持重绘参数复现的服务类型');
    }

    return params;
}

/**
 * 将用户在操作面板做出的重绘决策统一构建为 `GenerationOrchestrator.submitTask` 可直接消费的规范提交对象。
 * 原参数预设缺失或原始提示词缺失时直接抛出错误。
 */
export function buildRegenerationSubmitSpec(
    input: BuildRegenSubmitSpecInput
): Omit<SubmitTaskOptions, 'destination' | 'target'> {
    const store = input.store ?? settingsStore;
    const activeEngine = resolveActiveProviderType(store);
    const meta = input.record?.metadata;
    const editedPrompt = (input.editedPrompt || '').trim();

    if (!editedPrompt) {
        throw new Error('缺少有效的原始正向提示词，无法执行重绘');
    }

    if (input.replayMode === 'original') {
        const baselineRaw = (meta?.rawPrompt || input.fallbackRawPrompt || '').trim();
        const evaluation = evaluateOriginalReplay(
            input.record,
            baselineRaw,
            Boolean(input.inpaint),
            store
        );
        if (!evaluation.valid || !evaluation.sourceEngine || !meta) {
            throw new Error(evaluation.blockingReason || '原图记录缺少有效的原参数快照，无法复现原参数');
        }

        const parameters = buildOriginalParameterOverrides(
            evaluation.sourceEngine,
            meta,
            evaluation,
            input.seedMode,
            input.inpaint,
            input.record?.imageId
        );
        const trimmedNeg = (input.editedNegativePrompt || '').trim();
        if (trimmedNeg) {
            parameters.negativePrompt = trimmedNeg;
        }

        return {
            providerType: evaluation.sourceEngine,
            sourceImageId: input.record?.imageId,
            sourceChatId: input.record?.chatId,
            rawPrompt: editedPrompt,
            sourceImage: input.inpaint?.initImage,
            maskImage: input.inpaint?.maskImage,
            parameters,
        };
    }

    // 「按当前全局配置」模式：统一走单一 raw 管线
    const parameters: GenerationParameters = {};
    if (input.record?.imageId) {
        parameters.parentImageId = input.record.imageId;
    }

    const trimmedNeg = (input.editedNegativePrompt || '').trim();
    if (trimmedNeg) {
        parameters.negativePrompt = trimmedNeg;
    }

    if (SEED_CAPABLE_BY_PROVIDER[activeEngine]) {
        const recordedSeed =
            typeof meta?.seed === 'number' && Number.isFinite(meta.seed) && meta.seed >= 0
                ? Math.floor(meta.seed)
                : undefined;
        if (input.seedMode === 'fixed' && recordedSeed !== undefined) {
            parameters.seed = recordedSeed;
        } else if (input.seedMode === 'random') {
            parameters.seed = -1;
        }
    }

    if (input.inpaint) {
        applyInpaintParameters(parameters, input.inpaint);
    }

    return {
        providerType: activeEngine,
        sourceImageId: input.record?.imageId,
        sourceChatId: input.record?.chatId,
        rawPrompt: editedPrompt,
        sourceImage: input.inpaint?.initImage,
        maskImage: input.inpaint?.maskImage,
        parameters: Object.keys(parameters).length > 0 ? parameters : undefined,
    };
}
