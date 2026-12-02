/**
 * 角色与服装预设导入、导出与另存迁移服务 (MaterialPresetTransfer)。
 *
 * @remarks
 * 处理全局素材库的单文件/合集导入、嵌入头像打包导出与另存新副本，保持与主状态控制器解耦。
 */

import type { CharacterPresetData, OutfitPresetData } from '@types';
import {
    buildPresetBundlePayload,
    normalizePresetNameKey,
    parsePresetBatchJson,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
    validatePresetPayloadForCategory,
} from '../../domain';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    resolveOutfitIdsFromRefs,
} from '../../pipeline/material-definitions';
import { presetTransferService } from '../../pipeline/preset-transfer-service';
import { promptInjector } from '../../pipeline/prompt-injector';
import { settingsStore } from '../../store';
import {
    attachEmbeddedAvatarToData,
    importEmbeddedAvatarFromData,
    materialImageStorage,
} from '../../store/material-image-storage';
import { downloadJsonFile, readFileAsText } from '../../util/browser-io';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { reportRuntimeError } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import type { PresetController } from './preset-controller';
import { resolveUniquePresetName } from './preset-crud-ops';

export interface MaterialTransferDeps {
    readonly charController: PresetController<CharacterPresetData>;
    readonly outfitController: PresetController<OutfitPresetData>;
    readonly isDisposed: () => boolean;
    readonly ensureAvatarLoaded: (avatarId: string) => void;
    readonly releaseAvatarIfUnused: (avatarId: string) => void;
}

export function generateUniqueMaterialId(kind: 'character' | 'outfit'): string {
    const category = kind === 'character' ? 'characters' : 'outfits';
    const prefix = kind === 'character' ? 'char_' : 'outfit_';
    const existingIds = new Set(settingsStore.getPresets(category).map((p) => p.id));
    const stamp = Date.now().toString(36);
    let candidate = `${prefix}${stamp}`;
    let seq = 1;
    while (existingIds.has(candidate)) {
        candidate = `${prefix}${stamp}_${seq++}`;
    }
    return candidate;
}

function getControllerForKind(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): PresetController<CharacterPresetData> | PresetController<OutfitPresetData> {
    return kind === 'character' ? deps.charController : deps.outfitController;
}

export async function exportSingleMaterialPreset(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit',
    onExportPayload?: (payload: Record<string, unknown>, filename: string) => void
): Promise<boolean> {
    const ctrl = getControllerForKind(deps, kind);
    const cur = ctrl.currentPreset.value;
    if (!cur) return false;
    const exportItem = structuredClone(cur) as unknown as Record<string, unknown>;
    const exportData = await attachEmbeddedAvatarToData(
        structuredClone(ctrl.draftConfig.value) as unknown as Record<string, unknown>
    );
    if (deps.isDisposed()) return false;
    exportItem.data = exportData;
    const prefix = kind === 'character' ? 'st-draw-character-' : 'st-draw-outfit-';
    const safeName = (cur.name || cur.id).replace(/\s+/g, '_');
    const filename = `${prefix}${safeName}.json`;

    onExportPayload?.(exportItem, filename);
    downloadJsonFile(filename, exportItem);
    return true;
}

export async function exportAllMaterialPresets(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): Promise<boolean> {
    const ctrl = getControllerForKind(deps, kind);
    const list = ctrl.fetchPresetsList();
    if (list.length === 0) {
        Toast.show(`当前没有可导出的${kind === 'character' ? '角色' : '服装'}预设`, {
            level: 'warning',
        });
        return false;
    }
    const exportedPresets = await Promise.all(
        list.map(async (item) => ({
            ...item,
            data: await attachEmbeddedAvatarToData(
                structuredClone(item.data) as unknown as Record<string, unknown>
            ),
        }))
    );
    if (deps.isDisposed()) return false;
    const category = kind === 'character' ? 'characters' : 'outfits';
    const bundle = buildPresetBundlePayload(category, exportedPresets);
    const prefix = kind === 'character' ? 'st-draw-character-' : 'st-draw-outfit-';
    downloadJsonFile(`${prefix}all_${list.length}.json`, bundle);
    Toast.show(`已批量导出 ${list.length} 项预设`, { level: 'success' });
    return true;
}

export async function saveAsMaterialPreset(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): Promise<boolean> {
    const ctrl = getControllerForKind(deps, kind);
    const cur = ctrl.currentPreset.value;
    const list = ctrl.fetchPresetsList();
    const existingNames = new Set(list.map((p) => normalizePresetNameKey(p.name)));
    const targetName = await ConfirmDialog.prompt({
        title: '新建 / 另存为预设',
        message: kind === 'character' ? '请输入角色名称:' : '请输入服装名称:',
        defaultValue: cur
            ? `${cur.name || '档案'} (副本)`
            : kind === 'character'
              ? '新角色档案'
              : '新服装档案',
        placeholder: '请输入唯一的预设名称',
        validator: (val) =>
            existingNames.has(normalizePresetNameKey(val))
                ? '预设名称已存在，请换一个名称'
                : null,
    });
    if (!targetName || !targetName.trim() || deps.isDisposed()) return false;

    const cleanName = targetName.trim();
    const clonedData = structuredClone(ctrl.draftConfig.value);
    clonedData.name = cleanName;

    let duplicatedAvatarId = '';
    if (clonedData.avatarId) {
        const blob = await materialImageStorage.getAvatarBlob(clonedData.avatarId);
        if (deps.isDisposed()) return false;
        if (blob) {
            duplicatedAvatarId = await materialImageStorage.saveAvatar(blob);
            clonedData.avatarId = duplicatedAvatarId;
        } else {
            clonedData.avatarId = '';
        }
    }
    if (deps.isDisposed()) {
        if (duplicatedAvatarId) {
            deps.releaseAvatarIfUnused(duplicatedAvatarId);
        }
        return false;
    }

    try {
        const newId = generateUniqueMaterialId(kind);
        if (kind === 'character') {
            const charData = clonedData as CharacterPresetData;
            settingsStore.savePreset('characters', {
                id: newId,
                name: cleanName,
                description: charData.description,
                data: charData,
                updatedAt: Date.now(),
            });
            deps.charController.applyActivePreset(newId);
        } else {
            const outfitData = clonedData as OutfitPresetData;
            settingsStore.savePreset('outfits', {
                id: newId,
                name: cleanName,
                description: outfitData.description,
                data: outfitData,
                updatedAt: Date.now(),
            });
            deps.outfitController.applyActivePreset(newId);
        }
        if (duplicatedAvatarId) {
            deps.ensureAvatarLoaded(duplicatedAvatarId);
        }
        Toast.show(`已另存预设: ${cleanName}`, { level: 'success' });
        return true;
    } catch (err: unknown) {
        if (duplicatedAvatarId) {
            deps.releaseAvatarIfUnused(duplicatedAvatarId);
        }
        reportRuntimeError(
            '[MaterialsState] 另存预设失败:',
            '另存预设失败，请前往「日志与统计」查看详情',
            err
        );
        return false;
    }
}

export async function importSingleMaterialJson(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit',
    rawJsonText: string,
    fallbackFileName?: string
): Promise<void> {
    if (deps.isDisposed()) return;
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(rawJsonText) as Record<string, unknown>;
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`文件内容非有效 JSON 格式: ${message}`);
    }
    if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        !parsed.data ||
        typeof parsed.data !== 'object' ||
        Array.isArray(parsed.data)
    ) {
        throw new Error('预设文件格式错误：缺少有效的 data 对象');
    }

    const rawData = sanitizeImportedObject(parsed.data as Record<string, unknown>);
    const validationError = validatePresetPayloadForCategory(
        kind === 'character' ? 'characters' : 'outfits',
        rawData
    );
    if (validationError) {
        throw new Error(validationError);
    }

    const ctrl = getControllerForKind(deps, kind);
    if (ctrl.isDirty.value) {
        const confirmed = await ConfirmDialog.confirm({
            title: '导入预设确认',
            message:
                '当前档案存在未保存的修改，导入并切换新档案将放弃当前未保存修改。是否确定继续导入？',
        });
        if (!confirmed || deps.isDisposed()) return;
    }

    const list = ctrl.fetchPresetsList();
    const existingNames = new Set(list.map((p) => normalizePresetNameKey(p.name)));
    const cleanFileBase = stripJsonExtension(fallbackFileName);
    const fallbackName = kind === 'character' ? '导入角色' : '导入服装';
    const baseName =
        (typeof parsed.name === 'string' && parsed.name.trim()) ||
        (typeof rawData.name === 'string' && rawData.name.trim()) ||
        cleanFileBase ||
        fallbackName;

    const finalName = await resolveUniquePresetName(baseName, existingNames, fallbackName);
    if (!finalName || deps.isDisposed()) return;

    const avatarRes = await importEmbeddedAvatarFromData(rawData, deps.isDisposed);
    if (avatarRes.aborted) return;
    const resolvedAvatarId = avatarRes.avatarId;

    const unsavedDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
    const baseDraftAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
    const newId = generateUniqueMaterialId(kind);
    try {
        if (kind === 'character') {
            const baseCharData = normalizeCharacterData({
                ...rawData,
                name: finalName,
                avatarId: resolvedAvatarId,
            });
            const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
            const charData: CharacterPresetData = {
                ...baseCharData,
                boundOutfitIds: resolveOutfitIdsFromRefs(
                    baseCharData.boundOutfitIds,
                    existingOutfits
                ),
            };
            settingsStore.savePreset('characters', {
                id: newId,
                name: finalName,
                description: charData.description,
                data: charData,
                updatedAt: Date.now(),
            });
            deps.charController.applyActivePreset(newId);
        } else {
            const outfitData = normalizeOutfitData({
                ...rawData,
                name: finalName,
                avatarId: resolvedAvatarId,
            });
            settingsStore.savePreset('outfits', {
                id: newId,
                name: finalName,
                description: outfitData.description,
                data: outfitData,
                updatedAt: Date.now(),
            });
            deps.outfitController.applyActivePreset(newId);
        }
    } catch (err: unknown) {
        if (resolvedAvatarId) {
            void materialImageStorage.deleteAvatar(resolvedAvatarId);
        }
        reportRuntimeError(
            '[MaterialsState] 导入预设保存失败:',
            '导入预设保存失败，请前往「日志与统计」查看详情',
            err
        );
        return;
    }

    if (unsavedDraftAvatar && unsavedDraftAvatar !== baseDraftAvatar) {
        deps.releaseAvatarIfUnused(unsavedDraftAvatar);
    }
    if (resolvedAvatarId) {
        deps.ensureAvatarLoaded(resolvedAvatarId);
    }
    void promptInjector.scheduleSyncToHost();
    Toast.show(`已成功导入预设: ${finalName}`, { level: 'success' });
}

export async function importMaterialPresetFiles(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit',
    files: File[]
): Promise<void> {
    if (deps.isDisposed() || files.length === 0) return;

    if (files.length === 1) {
        try {
            const rawText = await readFileAsText(files[0]);
            if (deps.isDisposed()) return;
            const parsed: unknown = JSON.parse(rawText);
            const isBundle =
                Array.isArray(parsed) ||
                (Boolean(parsed) &&
                    typeof parsed === 'object' &&
                    Array.isArray((parsed as Record<string, unknown>).presets));
            if (!isBundle) {
                await importSingleMaterialJson(deps, kind, rawText, files[0].name);
                return;
            }
        } catch (err: unknown) {
            if (deps.isDisposed()) return;
            reportRuntimeError(
                '[MaterialsState] 导入预设解析失败:',
                '导入解析失败，请检查文件格式或在日志查看详情',
                err
            );
            return;
        }
    }

    const ctrl = getControllerForKind(deps, kind);
    const existingNames = new Set(
        ctrl.fetchPresetsList().map((p) => normalizePresetNameKey(p.name))
    );
    const fallbackName = kind === 'character' ? '导入角色' : '导入服装';
    let lastAvatarId = '';

    const result = await presetTransferService.importFiles<Record<string, unknown>>({
        files,
        existingNames,
        fallbackName,
        logTag: '[MaterialsState]',
        isDisposed: deps.isDisposed,
        isDirty: () => ctrl.isDirty.value,
        confirmOverwrite: () =>
            ConfirmDialog.confirm({
                title: '导入预设确认',
                message:
                    '当前档案存在未保存的修改，导入并切换新档案将放弃当前未保存修改。是否确定继续导入？',
            }),
        parseFile: (rawText, file) => {
            const { candidates, skippedErrors } = parsePresetBatchJson(rawText, file.name);
            return {
                candidates: candidates.map((candidate) => ({
                    name:
                        candidate.name ||
                        (typeof candidate.data.name === 'string' ? candidate.data.name : '') ||
                        fallbackName,
                    data: candidate.data,
                })),
                skippedErrors,
            };
        },
        validateCandidate: (candidate) =>
            validatePresetPayloadError(
                kind === 'character' ? 'characters' : 'outfits',
                candidate.data
            ),
        commitItem: async (candidate, finalName) => {
            const rawData = { ...candidate.data };
            const avatarRes = await importEmbeddedAvatarFromData(rawData, deps.isDisposed);
            if (avatarRes.aborted) return;
            const resolvedAvatarId = avatarRes.avatarId;

            const newId = generateUniqueMaterialId(kind);
            try {
                if (kind === 'character') {
                    const baseChar = normalizeCharacterData(rawData);
                    baseChar.name = finalName;
                    baseChar.avatarId = resolvedAvatarId;
                    const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                    const normalized: CharacterPresetData = {
                        ...baseChar,
                        boundOutfitIds: resolveOutfitIdsFromRefs(
                            baseChar.boundOutfitIds,
                            existingOutfits
                        ),
                    };
                    settingsStore.savePreset('characters', {
                        id: newId,
                        name: finalName,
                        description: normalized.description,
                        data: normalized,
                        updatedAt: Date.now(),
                    });
                } else {
                    const normalized = normalizeOutfitData(rawData);
                    normalized.name = finalName;
                    normalized.avatarId = resolvedAvatarId;
                    settingsStore.savePreset('outfits', {
                        id: newId,
                        name: finalName,
                        description: normalized.description,
                        data: normalized,
                        updatedAt: Date.now(),
                    });
                }
            } catch (err: unknown) {
                if (resolvedAvatarId) {
                    void materialImageStorage.deleteAvatar(resolvedAvatarId);
                }
                throw err;
            }
            lastAvatarId = resolvedAvatarId;
            return { id: newId, name: finalName };
        },
    });

    if (result.aborted) return;

    if (result.lastImportedId) {
        ctrl.applyActivePreset(result.lastImportedId);
        if (lastAvatarId) {
            deps.ensureAvatarLoaded(lastAvatarId);
        }
        void promptInjector.scheduleSyncToHost();
    }
    Toast.show(result.summaryMessage, { level: result.toastLevel });
}
