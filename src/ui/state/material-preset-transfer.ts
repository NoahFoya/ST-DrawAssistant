/**
 * 角色与服装预设 UI 导入导出交互适配层 (MaterialPresetTransfer)。
 *
 * @remarks
 * 将 JSON 解析、重名消歧、`_embeddedAvatarDataUrl` 编解码与存储回滚统一委托给
 * `PresetTransferService` 及 `preset-crud-ops`，本模块仅负责弹窗确认、Toast 提示与草稿参考图池联动。
 */

import type { CharacterPresetData, OutfitPresetData } from '@types';
import {
    buildPresetBundlePayload,
    normalizePresetNameKey,
    parsePresetBatchJson,
    validatePresetPayloadError,
} from '../../domain';
import {
    isPresetBundleOrArrayJson,
    parseSinglePresetJsonPayload,
    presetTransferService,
} from '../../pipeline/preset-transfer-service';
import { settingsStore } from '../../store';
import { materialImageStorage } from '../../store/material-image-storage';
import { downloadJsonFile, readFileAsText } from '../../util/browser-io';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { reportRuntimeError } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import type { PresetController } from './preset-controller';
import { generateUniquePresetId, resolveUniquePresetName } from './preset-crud-ops';

export interface MaterialTransferDeps {
    readonly charController: PresetController<CharacterPresetData>;
    readonly outfitController: PresetController<OutfitPresetData>;
    readonly isDisposed: () => boolean;
    readonly ensureAvatarLoaded: (avatarId: string) => void;
    readonly releaseAvatarIfUnused: (avatarId: string) => void;
}

function resolveMaterialSpec(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): {
    readonly category: 'characters' | 'outfits';
    readonly ctrl: PresetController<CharacterPresetData> | PresetController<OutfitPresetData>;
    readonly idPrefix: string;
    readonly exportPrefix: string;
    readonly fallbackImportName: string;
} {
    return kind === 'character'
        ? {
              category: 'characters',
              ctrl: deps.charController,
              idPrefix: 'char_',
              exportPrefix: 'st-draw-character-',
              fallbackImportName: '导入角色',
          }
        : {
              category: 'outfits',
              ctrl: deps.outfitController,
              idPrefix: 'outfit_',
              exportPrefix: 'st-draw-outfit-',
              fallbackImportName: '导入服装',
          };
}

export async function exportSingleMaterialPreset(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit',
    onExportPayload?: (payload: Record<string, unknown>, filename: string) => void
): Promise<boolean> {
    const spec = resolveMaterialSpec(deps, kind);
    const cur = spec.ctrl.currentPreset.value;
    if (!cur) return false;
    const exportItem = structuredClone(cur) as unknown as Record<string, unknown>;
    const exportData = await presetTransferService.prepareExportDataWithEmbeddedAvatar(
        spec.category,
        spec.ctrl.draftConfig.value as unknown as Record<string, unknown>
    );
    if (deps.isDisposed()) return false;
    exportItem.data = exportData;
    const safeName = (cur.name || cur.id).replace(/\s+/g, '_');
    const filename = `${spec.exportPrefix}${safeName}.json`;

    onExportPayload?.(exportItem, filename);
    downloadJsonFile(filename, exportItem);
    return true;
}

export async function exportAllMaterialPresets(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): Promise<boolean> {
    const spec = resolveMaterialSpec(deps, kind);
    const list = spec.ctrl.fetchPresetsList();
    if (list.length === 0) {
        Toast.show(`当前没有可导出的${kind === 'character' ? '角色' : '服装'}预设`, {
            level: 'warning',
        });
        return false;
    }
    const exportedPresets = await presetTransferService.prepareExportPresetsWithEmbeddedAvatar(
        spec.category,
        list as unknown as Array<import('@types').PresetItem<Record<string, unknown>>>,
        deps.isDisposed
    );
    if (!exportedPresets || deps.isDisposed()) return false;
    const bundle = buildPresetBundlePayload(spec.category, exportedPresets);
    downloadJsonFile(`${spec.exportPrefix}all_${list.length}.json`, bundle);
    Toast.show(`已批量导出 ${list.length} 项预设`, { level: 'success' });
    return true;
}

export async function saveAsMaterialPreset(
    deps: MaterialTransferDeps,
    kind: 'character' | 'outfit'
): Promise<boolean> {
    const spec = resolveMaterialSpec(deps, kind);
    const cur = spec.ctrl.currentPreset.value;
    const list = spec.ctrl.fetchPresetsList();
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
    const clonedData = structuredClone(spec.ctrl.draftConfig.value);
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
        const newId = generateUniquePresetId(
            list.map((p) => p.id),
            spec.idPrefix
        );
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
    const spec = resolveMaterialSpec(deps, kind);

    // 解析与结构校验失败保持抛出，持久化存储失败则记录报错提示并中止
    parseSinglePresetJsonPayload(rawJsonText, spec.category, fallbackFileName, spec.fallbackImportName);

    const existingNames = new Set(
        spec.ctrl.fetchPresetsList().map((p) => normalizePresetNameKey(p.name))
    );
    const unsavedDraftAvatar = spec.ctrl.draftConfig.value?.avatarId || '';
    const baseDraftAvatar = spec.ctrl.baselineSnapshot.value?.avatarId || '';

    let commitResult;
    try {
        commitResult = await presetTransferService.importSinglePresetJson({
            rawJsonText,
            category: spec.category,
            idPrefix: spec.idPrefix,
            fallbackName: spec.fallbackImportName,
            fallbackFileName,
            existingNames,
            isDisposed: deps.isDisposed,
            isDirty: () => spec.ctrl.isDirty.value,
            confirmOverwrite: () =>
                ConfirmDialog.confirm({
                    title: '导入预设确认',
                    message:
                        '当前档案存在未保存的修改，导入并切换新档案将放弃当前未保存修改。是否确定继续导入？',
                }),
            resolveSingleName: resolveUniquePresetName,
        });
    } catch (err: unknown) {
        reportRuntimeError(
            '[MaterialsState] 导入预设保存失败:',
            '导入预设保存失败，请前往「日志与统计」查看详情',
            err
        );
        return;
    }

    if (commitResult.aborted || !commitResult.id) return;

    spec.ctrl.applyActivePreset(commitResult.id);
    if (unsavedDraftAvatar && unsavedDraftAvatar !== baseDraftAvatar) {
        deps.releaseAvatarIfUnused(unsavedDraftAvatar);
    }
    if (commitResult.importedAvatarId) {
        deps.ensureAvatarLoaded(commitResult.importedAvatarId);
    }
    if (commitResult.avatarFailed) {
        Toast.show(
            `已导入预设: ${commitResult.name}（但内嵌参考图未能保存，可能因存储空间已满）`,
            { level: 'warning' }
        );
    } else {
        Toast.show(`已成功导入预设: ${commitResult.name}`, { level: 'success' });
    }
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
            if (!isPresetBundleOrArrayJson(parsed)) {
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

    const spec = resolveMaterialSpec(deps, kind);
    const existingNames = new Set(
        spec.ctrl.fetchPresetsList().map((p) => normalizePresetNameKey(p.name))
    );
    const unsavedDraftAvatar = spec.ctrl.draftConfig.value?.avatarId || '';
    const baseDraftAvatar = spec.ctrl.baselineSnapshot.value?.avatarId || '';
    let lastAvatarId = '';

    const result = await presetTransferService.importFiles<Record<string, unknown>>({
        files,
        existingNames,
        fallbackName: spec.fallbackImportName,
        logTag: '[MaterialsState]',
        isDisposed: deps.isDisposed,
        isDirty: () => spec.ctrl.isDirty.value,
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
                        spec.fallbackImportName,
                    ...(candidate.description ? { description: candidate.description } : {}),
                    data: candidate.data,
                })),
                skippedErrors,
            };
        },
        validateCandidate: (candidate) => validatePresetPayloadError(spec.category, candidate.data),
        commitItem: async (candidate, finalName) => {
            const committed = await presetTransferService.commitImportedPresetItem({
                category: spec.category,
                idPrefix: spec.idPrefix,
                finalName,
                description: candidate.description,
                rawData: candidate.data,
                isDisposed: deps.isDisposed,
            });
            if (committed.aborted) return;
            lastAvatarId = committed.importedAvatarId;
            return {
                id: committed.id,
                name: committed.name,
                ...(committed.avatarFailed ? { avatarFailed: true } : {}),
            };
        },
    });

    if (result.aborted) return;

    if (result.lastImportedId) {
        spec.ctrl.applyActivePreset(result.lastImportedId);
        if (unsavedDraftAvatar && unsavedDraftAvatar !== baseDraftAvatar) {
            deps.releaseAvatarIfUnused(unsavedDraftAvatar);
        }
        if (lastAvatarId) {
            deps.ensureAvatarLoaded(lastAvatarId);
        }
    }
    Toast.show(result.summaryMessage, { level: result.toastLevel });
}
