/**
 * 统一预设批量导入、单文件解析与带内嵌参考图持久化协调服务 (PresetTransferService)。
 *
 * @remarks
 * 聚合原本散落在预设控制器、提供方选项卡、素材库及跨分类预设中心的重复导入导出链路：
 * 1. 统一负责单预设 JSON 解析、合集数组识别、校验、`AppValidationError` 提取与重名消歧；
 * 2. 统一处理角色/服装预设导出时的 `_embeddedAvatarDataUrl` 附加及导入时的解码入库与失败回滚；
 * 3. 严禁反向依赖 `ui/` 或 `preset-controller`，交互弹窗由上层经回调注入。
 */

import type {
    CharacterPresetData,
    OutfitPresetData,
    PresetCategory,
    PresetItem,
    ProviderType,
} from '@types';
import {
    AppValidationError,
    extractUserFacingErrorMessage,
    formatBatchImportSummary,
    getPresetCategoryMeta,
    normalizeCharacterData,
    normalizeOutfitData,
    resolveBatchUniquePresetName,
    resolveOutfitIdsFromRefs,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
} from '../domain';
import {
    attachEmbeddedAvatarToData,
    importEmbeddedAvatarFromData,
    materialImageStorage,
} from '../store/material-image-storage';
import { settingsStore } from '../store/settings-store';
import { readFileAsText } from '../util/browser-io';
import { logger } from '../util/logger';

export interface BatchImportCandidate<TData> {
    readonly name: string;
    readonly description?: string;
    readonly data: TData;
}

export interface BatchParseResult<TData> {
    readonly candidates: ReadonlyArray<BatchImportCandidate<TData>>;
    readonly skippedErrors?: ReadonlyArray<unknown>;
}

export interface BatchPresetImportOptions<TData> {
    readonly files: readonly File[];
    readonly existingNames: Set<string>;
    readonly fallbackName: string;
    readonly parseFile: (rawText: string, file: File) => BatchParseResult<TData>;
    readonly validateCandidate?: (candidate: BatchImportCandidate<TData>) => AppValidationError | null;
    readonly resolveSingleName?: (
        proposedName: string,
        existingNames: ReadonlySet<string>,
        fallbackName: string
    ) => Promise<string | null>;
    readonly isDirty?: () => boolean;
    readonly confirmOverwrite?: () => Promise<boolean>;
    readonly isDisposed?: () => boolean;
    readonly commitItem: (
        candidate: BatchImportCandidate<TData>,
        finalName: string
    ) =>
        | Promise<{ id?: string; name?: string; avatarFailed?: boolean } | void>
        | { id?: string; name?: string; avatarFailed?: boolean }
        | void;
    readonly logTag?: string;
}

export interface BatchPresetImportResult {
    readonly aborted: boolean;
    readonly importedCount: number;
    readonly failedCount: number;
    readonly avatarFailedCount?: number;
    readonly firstError?: string;
    readonly lastImportedId: string;
    readonly lastImportedName: string;
    readonly summaryMessage: string;
    readonly toastLevel: 'success' | 'info' | 'warning' | 'error';
}

export interface ParsedSinglePresetJson {
    readonly parsed: Record<string, unknown>;
    readonly rawData: Record<string, unknown>;
    readonly proposedName: string;
    readonly description?: string;
}

export interface CommitImportedPresetOptions {
    readonly category: PresetCategory;
    readonly provider?: ProviderType | string;
    readonly idPrefix: string;
    readonly finalName: string;
    readonly description?: string;
    readonly rawData: Record<string, unknown>;
    readonly outfitIdMap?: ReadonlyMap<string, string>;
    readonly existingIds?: Set<string>;
    readonly isDisposed?: () => boolean;
}

export interface CommitImportedPresetResult {
    readonly aborted: boolean;
    readonly id: string;
    readonly name: string;
    readonly importedAvatarId: string;
    readonly avatarFailed?: boolean;
}

export interface SingleJsonPresetImportOptions {
    readonly rawJsonText: string;
    readonly category: PresetCategory;
    readonly provider?: ProviderType | string;
    readonly idPrefix: string;
    readonly fallbackName: string;
    readonly fallbackFileName?: string;
    readonly existingNames: ReadonlySet<string>;
    readonly isDirty?: () => boolean;
    readonly confirmOverwrite?: () => Promise<boolean>;
    readonly resolveSingleName?: (
        proposedName: string,
        existingNames: ReadonlySet<string>,
        fallbackName: string
    ) => Promise<string | null>;
    readonly isDisposed?: () => boolean;
}

/** 判断解析后的 JSON 是否属于预设数组或合集包格式 */
export function isPresetBundleOrArrayJson(parsed: unknown): boolean {
    return (
        Array.isArray(parsed) ||
        (Boolean(parsed) &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as Record<string, unknown>).presets))
    );
}

/** 解析并校验单条预设 JSON 原文（语法错误或结构不兼容时抛出语义清晰异常） */
export function parseSinglePresetJsonPayload(
    rawJsonText: string,
    expectedCategory: PresetCategory,
    fallbackFileName?: string,
    fallbackDefaultName?: string
): ParsedSinglePresetJson {
    let parsedRaw: unknown;
    try {
        parsedRaw = JSON.parse(rawJsonText);
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`文件内容非有效 JSON 格式: ${message}`);
    }

    if (
        !parsedRaw ||
        typeof parsedRaw !== 'object' ||
        Array.isArray(parsedRaw) ||
        !(parsedRaw as Record<string, unknown>).data ||
        typeof (parsedRaw as Record<string, unknown>).data !== 'object' ||
        Array.isArray((parsedRaw as Record<string, unknown>).data)
    ) {
        throw new Error('预设文件格式错误：缺少有效的 data 对象');
    }

    const parsed = parsedRaw as Record<string, unknown>;
    const rawData = sanitizeImportedObject(parsed.data as Record<string, unknown>);
    const validationErr = validatePresetPayloadError(expectedCategory, rawData);
    if (validationErr) {
        throw new Error(validationErr.userMessage);
    }

    const cleanFileBase = stripJsonExtension(fallbackFileName);
    const fallbackName =
        fallbackDefaultName || getPresetCategoryMeta(expectedCategory).defaultFallbackName;
    const proposedName =
        (typeof parsed.name === 'string' && parsed.name.trim()) ||
        (typeof rawData.name === 'string' && rawData.name.trim()) ||
        cleanFileBase ||
        fallbackName;
    const description =
        typeof parsed.description === 'string' && parsed.description.trim()
            ? parsed.description.trim()
            : typeof rawData.description === 'string' && rawData.description.trim()
              ? rawData.description.trim()
              : undefined;

    return {
        parsed,
        rawData,
        proposedName,
        ...(description ? { description } : {}),
    };
}

function generateNextPresetId(existingIds: Iterable<string>, idPrefix: string): string {
    const used = existingIds instanceof Set ? existingIds : new Set(existingIds);
    const now = Date.now();
    let candidate = `${idPrefix}${now}`;
    let seq = 1;
    while (used.has(candidate)) {
        candidate = `${idPrefix}${now}_${seq++}`;
    }
    used.add(candidate);
    return candidate;
}

export class PresetTransferService {
    /**
     * 导出前克隆预设数据并在角色/服装档案中按需附加 `_embeddedAvatarDataUrl`。
     */
    public async prepareExportDataWithEmbeddedAvatar(
        category: PresetCategory,
        data: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
        const cloned = structuredClone(data);
        if (getPresetCategoryMeta(category).requiresUniqueName) {
            await attachEmbeddedAvatarToData(cloned);
        }
        return cloned;
    }

    /**
     * 批量克隆预设列表并为角色/服装条目附加 `_embeddedAvatarDataUrl`。
     */
    public async prepareExportPresetsWithEmbeddedAvatar<T extends Record<string, unknown>>(
        category: PresetCategory,
        presets: readonly PresetItem<T>[],
        isDisposed?: () => boolean
    ): Promise<PresetItem<Record<string, unknown>>[] | null> {
        const result: PresetItem<Record<string, unknown>>[] = [];
        for (const item of presets) {
            const exportData = await this.prepareExportDataWithEmbeddedAvatar(
                category,
                item.data as unknown as Record<string, unknown>
            );
            if (isDisposed?.()) {
                return null;
            }
            result.push({
                ...item,
                data: exportData,
            });
        }
        return result;
    }

    /**
     * 统一提交单条已校验的导入预设：按需解码 `_embeddedAvatarDataUrl` 入库、规范化角色/服装与绑定服装引用，
     * 并在持久化失败时自动回滚已写入的新头像。
     */
    public async commitImportedPresetItem(
        options: CommitImportedPresetOptions
    ): Promise<CommitImportedPresetResult> {
        const { category, provider, idPrefix, finalName, rawData, outfitIdMap, isDisposed } =
            options;
        const meta = getPresetCategoryMeta(category);
        let importedAvatarId = '';
        let avatarFailed = false;
        let committedData: Record<string, unknown> = sanitizeImportedObject({ ...rawData });

        if (meta.requiresUniqueName) {
            const avatarRes = await importEmbeddedAvatarFromData(committedData, isDisposed);
            if (avatarRes.aborted) {
                return {
                    aborted: true,
                    id: '',
                    name: finalName,
                    importedAvatarId: '',
                };
            }
            importedAvatarId = avatarRes.avatarId;
            avatarFailed = Boolean(avatarRes.avatarFailed);

            if (category === 'characters') {
                const baseChar = normalizeCharacterData({
                    ...committedData,
                    name: finalName,
                    avatarId: importedAvatarId,
                });
                const remappedRefs = outfitIdMap
                    ? (baseChar.boundOutfitIds || []).map((ref) => outfitIdMap.get(ref) ?? ref)
                    : baseChar.boundOutfitIds;
                const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                const normalizedChar: CharacterPresetData = {
                    ...baseChar,
                    boundOutfitIds: resolveOutfitIdsFromRefs(remappedRefs, existingOutfits),
                };
                committedData = normalizedChar as unknown as Record<string, unknown>;
            } else {
                const normalizedOutfit: OutfitPresetData = normalizeOutfitData({
                    ...committedData,
                    name: finalName,
                    avatarId: importedAvatarId,
                });
                committedData = normalizedOutfit as unknown as Record<string, unknown>;
            }
        }

        const existingIds =
            options.existingIds ??
            new Set(
                settingsStore.getPresets<Record<string, unknown>>(category, provider).map((p) => p.id)
            );
        const newId = generateNextPresetId(existingIds, idPrefix);

        const resolvedDesc =
            options.description ??
            (typeof committedData.description === 'string' && committedData.description.trim()
                ? committedData.description.trim()
                : undefined);

        try {
            settingsStore.savePreset(
                category,
                {
                    id: newId,
                    name: finalName,
                    ...(resolvedDesc ? { description: resolvedDesc } : {}),
                    data: committedData,
                    updatedAt: Date.now(),
                },
                provider
            );
        } catch (err: unknown) {
            if (importedAvatarId) {
                void materialImageStorage.deleteAvatar(importedAvatarId);
            }
            throw err;
        }

        return {
            aborted: false,
            id: newId,
            name: finalName,
            importedAvatarId,
            ...(avatarFailed ? { avatarFailed: true } : {}),
        };
    }

    /**
     * 执行单条 JSON 预设解析、脏状态确认、重名协商与持久化入库。
     */
    public async importSinglePresetJson(
        options: SingleJsonPresetImportOptions
    ): Promise<CommitImportedPresetResult> {
        const isDisposed = options.isDisposed ?? (() => false);
        if (isDisposed()) {
            return { aborted: true, id: '', name: '', importedAvatarId: '' };
        }

        const parsedPayload = parseSinglePresetJsonPayload(
            options.rawJsonText,
            options.category,
            options.fallbackFileName,
            options.fallbackName
        );

        if (options.isDirty?.() && options.confirmOverwrite) {
            const confirmed = await options.confirmOverwrite();
            if (!confirmed || isDisposed()) {
                return { aborted: true, id: '', name: '', importedAvatarId: '' };
            }
        }

        let finalName: string | null = parsedPayload.proposedName;
        if (options.resolveSingleName) {
            finalName = await options.resolveSingleName(
                parsedPayload.proposedName,
                options.existingNames,
                options.fallbackName
            );
            if (!finalName || isDisposed()) {
                return { aborted: true, id: '', name: '', importedAvatarId: '' };
            }
        } else {
            finalName = resolveBatchUniquePresetName(
                parsedPayload.proposedName,
                new Set(options.existingNames),
                options.fallbackName
            );
        }

        return await this.commitImportedPresetItem({
            category: options.category,
            provider: options.provider,
            idPrefix: options.idPrefix,
            finalName,
            description: parsedPayload.description,
            rawData: parsedPayload.rawData,
            isDisposed,
        });
    }

    /**
     * 执行多文件预设批量导入标准流程：
     * 1. 读取全部文件并解析校验（未改写任何存储）；
     * 2. 若无有效候选直接汇总错误结果；
     * 3. 当存在未保存草稿时通过 `confirmOverwrite` 请求确认；
     * 4. 单文件单预设时允许调用 `resolveSingleName` 交互式命名，其余情况自动追加序号消歧；
     * 5. 逐条提交并生成统一汇总结果与 Toast 级别。
     */
    public async importFiles<TData>(
        options: BatchPresetImportOptions<TData>
    ): Promise<BatchPresetImportResult> {
        const logTag = options.logTag || '[PresetTransferService]';
        const isDisposed = options.isDisposed ?? (() => false);

        if (isDisposed() || options.files.length === 0) {
            return {
                aborted: true,
                importedCount: 0,
                failedCount: 0,
                lastImportedId: '',
                lastImportedName: '',
                summaryMessage: '',
                toastLevel: 'info',
            };
        }

        const validCandidates: Array<BatchImportCandidate<TData>> = [];
        let failedCount = 0;
        let firstError: string | undefined;

        for (const file of options.files) {
            try {
                const rawText = await readFileAsText(file);
                if (isDisposed()) {
                    return {
                        aborted: true,
                        importedCount: 0,
                        failedCount,
                        firstError,
                        lastImportedId: '',
                        lastImportedName: '',
                        summaryMessage: '',
                        toastLevel: 'info',
                    };
                }

                const { candidates, skippedErrors = [] } = options.parseFile(rawText, file);
                if (skippedErrors.length > 0) {
                    failedCount += skippedErrors.length;
                    logger.warn(`${logTag} 批量导入跳过无效条目 (${file.name}):`, skippedErrors[0]);
                    firstError ??= extractUserFacingErrorMessage(skippedErrors[0]);
                }

                if (candidates.length === 0 && skippedErrors.length === 0) {
                    const emptyErr = new AppValidationError(`${file.name} 未包含有效预设`);
                    failedCount += 1;
                    logger.warn(`${logTag} 批量导入文件为空 (${file.name})`);
                    firstError ??= extractUserFacingErrorMessage(emptyErr);
                    continue;
                }

                for (const candidate of candidates) {
                    if (options.validateCandidate) {
                        const validationError = options.validateCandidate(candidate);
                        if (validationError) {
                            failedCount += 1;
                            logger.warn(
                                `${logTag} 批量导入预设校验失败 (${file.name} / ${candidate.name}):`,
                                validationError
                            );
                            firstError ??= extractUserFacingErrorMessage(validationError);
                            continue;
                        }
                    }
                    validCandidates.push(candidate);
                }
            } catch (err: unknown) {
                failedCount += 1;
                logger.warn(`${logTag} 批量导入文件读取/解析失败 (${file.name}):`, err);
                firstError ??= extractUserFacingErrorMessage(err);
            }
        }

        if (validCandidates.length === 0) {
            return {
                aborted: false,
                importedCount: 0,
                failedCount,
                firstError,
                lastImportedId: '',
                lastImportedName: '',
                summaryMessage: formatBatchImportSummary(0, failedCount, firstError),
                toastLevel: 'error',
            };
        }

        if (options.isDirty?.() && options.confirmOverwrite) {
            const confirmed = await options.confirmOverwrite();
            if (!confirmed || isDisposed()) {
                return {
                    aborted: true,
                    importedCount: 0,
                    failedCount,
                    firstError,
                    lastImportedId: '',
                    lastImportedName: '',
                    summaryMessage: '',
                    toastLevel: 'warning',
                };
            }
        }

        const isSingleInteractive =
            Boolean(options.resolveSingleName) &&
            validCandidates.length === 1 &&
            options.files.length === 1;

        let lastImportedId = '';
        let lastImportedName = '';
        let importedCount = 0;
        let avatarFailedCount = 0;

        for (const candidate of validCandidates) {
            if (isDisposed()) {
                return {
                    aborted: true,
                    importedCount,
                    failedCount,
                    firstError,
                    lastImportedId,
                    lastImportedName,
                    summaryMessage: '',
                    toastLevel: 'warning',
                };
            }

            let finalName: string | null;
            if (isSingleInteractive && options.resolveSingleName) {
                finalName = await options.resolveSingleName(
                    candidate.name,
                    options.existingNames,
                    options.fallbackName
                );
                if (!finalName || isDisposed()) {
                    return {
                        aborted: true,
                        importedCount,
                        failedCount,
                        firstError,
                        lastImportedId,
                        lastImportedName,
                        summaryMessage: '',
                        toastLevel: 'warning',
                    };
                }
                options.existingNames.add(finalName.trim().toLowerCase());
            } else {
                finalName = resolveBatchUniquePresetName(
                    candidate.name,
                    options.existingNames,
                    options.fallbackName
                );
            }

            const committed = await options.commitItem(candidate, finalName);
            if (isDisposed()) {
                return {
                    aborted: true,
                    importedCount,
                    failedCount,
                    firstError,
                    lastImportedId,
                    lastImportedName,
                    summaryMessage: '',
                    toastLevel: 'warning',
                };
            }
            if (!committed) {
                continue;
            }
            lastImportedId = committed.id ?? lastImportedId;
            lastImportedName = committed.name ?? finalName;
            if (committed.avatarFailed) {
                avatarFailedCount += 1;
            }
            importedCount += 1;
        }

        const baseSummary =
            importedCount === 1 && failedCount === 0
                ? `已成功导入预设: ${lastImportedName}`
                : formatBatchImportSummary(importedCount, failedCount, firstError);
        const summaryMessage =
            avatarFailedCount > 0
                ? `${baseSummary}（有 ${avatarFailedCount} 张参考图未成功保存，可能因存储空间已满）`
                : baseSummary;

        return {
            aborted: false,
            importedCount,
            failedCount,
            ...(avatarFailedCount > 0 ? { avatarFailedCount } : {}),
            firstError,
            lastImportedId,
            lastImportedName,
            summaryMessage,
            toastLevel:
                importedCount === 0
                    ? 'error'
                    : failedCount > 0 || avatarFailedCount > 0
                      ? 'warning'
                      : 'success',
        };
    }
}

export const presetTransferService = new PresetTransferService();
