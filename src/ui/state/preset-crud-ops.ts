/**
 * 预设状态控制器共享的增删改查、命名校验与导入导出操作工具 (`preset-crud-ops`)。
 *
 * @remarks
 * 由 `PresetController`、`ProviderAssetPresetsManager` 及提示词/素材状态管理等模块共享复用，消除弹窗命名、批量导入与删除确认的重复实现；
 * 运行时严禁引用任何 DOM/浏览器全局对象，保持 `ui/state/` 纯无 DOM 架构边界。
 */

import type { PresetCategory, PresetItem, ProviderType } from '@types';
import {
    AppValidationError,
    buildPresetBundlePayload,
    normalizePresetNameKey,
} from '../../domain';
import {
    presetTransferService,
    type BatchParseResult,
    type BatchImportCandidate,
} from '../../pipeline/preset-transfer-service';
import { settingsStore } from '../../store/settings-store';
import { downloadJsonFile } from '../../util/browser-io';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';

/** 基于已有 ID 集合与前缀生成全局唯一的预设 ID */
export function generateUniquePresetId(existingIds: Iterable<string>, idPrefix: string): string {
    const used = new Set(existingIds);
    const now = Date.now();
    let candidate = `${idPrefix}${now}`;
    let seq = 1;
    while (used.has(candidate)) {
        candidate = `${idPrefix}${now}_${seq++}`;
    }
    return candidate;
}

/** 统一校验并在同名冲突时通过弹窗协商唯一预设名称 */
export async function resolveUniquePresetName(
    proposedName: string,
    existingNormalizedNames: ReadonlySet<string>,
    fallbackName: string
): Promise<string | null> {
    const cleanBase = proposedName.trim() || fallbackName;
    if (!existingNormalizedNames.has(normalizePresetNameKey(cleanBase))) {
        return cleanBase;
    }
    const negotiated = await ConfirmDialog.prompt({
        title: '导入预设名称冲突',
        message: `已存在同名预设「${cleanBase}」，请为导入预设指定一个新名称:`,
        defaultValue: `${cleanBase} (导入)`,
        placeholder: '请输入唯一的预设名称',
        validator: (val) => {
            const trimmed = val.trim();
            if (!trimmed) {
                return '预设名称不能为空';
            }
            if (existingNormalizedNames.has(normalizePresetNameKey(trimmed))) {
                return '预设名称已存在，请换一个名称';
            }
            return null;
        },
    });
    if (!negotiated || !negotiated.trim()) {
        return null;
    }
    return negotiated.trim();
}

/** 弹窗输入并校验新预设名称（含非空与重名拦截） */
export async function promptCreatePresetName(options: {
    title: string;
    message: string;
    defaultValue: string;
    placeholder?: string;
    existingPresets: ReadonlyArray<PresetItem<unknown>>;
}): Promise<string | null> {
    const existingNames = new Set(
        options.existingPresets.map((p) => normalizePresetNameKey(p.name))
    );
    const targetName = await ConfirmDialog.prompt({
        title: options.title,
        message: options.message,
        defaultValue: options.defaultValue,
        placeholder: options.placeholder ?? '请输入预设名称',
        validator: (val) => {
            const trimmed = val.trim();
            if (!trimmed) {
                return '预设名称不能为空';
            }
            if (existingNames.has(normalizePresetNameKey(trimmed))) {
                return '预设名称已存在，请换一个名称';
            }
            return null;
        },
    });
    const trimmed = targetName?.trim();
    return trimmed || null;
}

/** 弹窗输入并校验重命名目标名称（含非空、同原名与跨项重名拦截） */
export async function promptRenamePreset(options: {
    title: string;
    message: string;
    placeholder?: string;
    current: PresetItem<unknown>;
    existingPresets: ReadonlyArray<PresetItem<unknown>>;
}): Promise<string | null> {
    const otherNames = new Set(
        options.existingPresets
            .filter((p) => p.id !== options.current.id)
            .map((p) => normalizePresetNameKey(p.name))
    );
    const newName = await ConfirmDialog.prompt({
        title: options.title,
        message: options.message,
        defaultValue: options.current.name,
        placeholder: options.placeholder ?? '请输入预设新名称',
        validator: (val) => {
            const trimmed = val.trim();
            if (!trimmed) {
                return '预设名称不能为空';
            }
            if (trimmed === options.current.name) {
                return '新名称不能与当前名称相同';
            }
            if (otherNames.has(normalizePresetNameKey(trimmed))) {
                return '预设名称已存在，请换一个名称';
            }
            return null;
        },
    });
    const trimmed = newName?.trim();
    if (!trimmed || trimmed === options.current.name) {
        return null;
    }
    return trimmed;
}

/** 导出单个预设项为格式化 JSON 文件 */
export function exportSinglePresetToFile<TData>(
    preset: PresetItem<TData>,
    data: TData,
    filenamePrefix: string,
    meta?: { readonly category: PresetCategory; readonly provider?: ProviderType }
): void {
    const exportPayload: PresetItem<TData> & {
        category?: PresetCategory;
        provider?: ProviderType;
    } = {
        ...preset,
        data,
        updatedAt: Date.now(),
        ...(meta
            ? {
                  category: meta.category,
                  ...(meta.provider ? { provider: meta.provider } : {}),
              }
            : {}),
    };
    const safeName = (preset.name || preset.id).replace(/\s+/g, '_');
    downloadJsonFile(`${filenamePrefix}${safeName}.json`, exportPayload);
}

/** 批量打包并导出指定分类下的全部预设合集 JSON */
export function exportPresetBundleToFile<TData>(options: {
    category: PresetCategory;
    provider?: ProviderType;
    presets: PresetItem<TData>[];
    filenamePrefix: string;
    emptyWarning: string;
    successMessage: (count: number) => string;
    showToast?: boolean;
}): boolean {
    if (options.presets.length === 0) {
        Toast.show(options.emptyWarning, { level: 'warning' });
        return false;
    }
    const bundle = buildPresetBundlePayload(
        options.category,
        options.presets,
        options.provider
    );
    downloadJsonFile(`${options.filenamePrefix}all_${options.presets.length}.json`, bundle);
    if (options.showToast !== false) {
        Toast.show(options.successMessage(options.presets.length), { level: 'success' });
    }
    return true;
}

/** 执行最少保留校验、删除确认弹窗及存储层移除 */
export async function confirmAndDeletePreset<TData>(options: {
    targetId: string;
    currentList: PresetItem<TData>[];
    title: string;
    confirmMessage: (targetName: string) => string;
    minRemaining?: number;
    minRemainingWarning?: string;
    deleteFromStore: (targetId: string) => void;
    fetchRemaining: () => PresetItem<TData>[];
}): Promise<{ deleted: boolean; remaining: PresetItem<TData>[] }> {
    const minRemaining = options.minRemaining ?? 0;
    if (options.currentList.length <= minRemaining) {
        Toast.show(options.minRemainingWarning ?? '至少保留一套基准预设，无法删除', {
            level: 'warning',
        });
        return { deleted: false, remaining: options.currentList };
    }

    const targetItem = options.currentList.find((p) => p.id === options.targetId);
    const confirmed = await ConfirmDialog.confirm({
        title: options.title,
        message: options.confirmMessage(targetItem?.name || options.targetId),
        isDanger: true,
        confirmText: '删除',
    });
    if (!confirmed) {
        return { deleted: false, remaining: options.currentList };
    }

    options.deleteFromStore(options.targetId);
    return { deleted: true, remaining: options.fetchRemaining() };
}

/** 执行统一的多文件预设批量读取、解析校验、持久化提交与结果提示 */
export async function runStandardPresetImport<
    TParsed extends Record<string, unknown>,
    TStored extends Record<string, unknown> = TParsed,
>(options: {
    files: File[];
    category: PresetCategory;
    provider?: string;
    idPrefix: string;
    fallbackName: string;
    logTag: string;
    confirmTitle: string;
    confirmMessage: string;
    isDisposed: () => boolean;
    isDirty: () => boolean;
    fetchExistingPresets?: () => PresetItem<TStored>[];
    parseFile: (rawText: string, file: File) => BatchParseResult<TParsed>;
    validateCandidate?: (candidate: BatchImportCandidate<TParsed>) => AppValidationError | null;
    mapCommitData: (data: TParsed, finalName: string) => TStored;
    onAfterCommit?: (lastImportedId: string) => void;
    formatSingleSuccessToast?: (lastImportedName: string, summaryMessage: string) => string | null;
}): Promise<void> {
    const existingList = options.fetchExistingPresets
        ? options.fetchExistingPresets()
        : settingsStore.getPresets<TStored>(options.category, options.provider);
    const existingNames = new Set(existingList.map((p) => normalizePresetNameKey(p.name)));

    const result = await presetTransferService.importFiles<TParsed>({
        files: options.files,
        existingNames,
        fallbackName: options.fallbackName,
        logTag: options.logTag,
        isDisposed: options.isDisposed,
        isDirty: options.isDirty,
        confirmOverwrite: () =>
            ConfirmDialog.confirm({
                title: options.confirmTitle,
                message: options.confirmMessage,
            }),
        resolveSingleName: resolveUniquePresetName,
        parseFile: options.parseFile,
        validateCandidate: options.validateCandidate,
        commitItem: (candidate, finalName) => {
            const currentPresets = options.fetchExistingPresets
                ? options.fetchExistingPresets()
                : settingsStore.getPresets<TStored>(options.category, options.provider);
            const newId = generateUniquePresetId(
                currentPresets.map((p) => p.id),
                options.idPrefix
            );
            const importedItem: PresetItem<TStored> = {
                id: newId,
                name: finalName,
                ...(candidate.description ? { description: candidate.description } : {}),
                data: options.mapCommitData(candidate.data, finalName),
                updatedAt: Date.now(),
            };
            settingsStore.savePreset(options.category, importedItem, options.provider);
            return { id: newId, name: finalName };
        },
    });

    if (result.aborted) return;

    options.onAfterCommit?.(result.lastImportedId);

    if (result.importedCount === 1 && result.failedCount === 0) {
        if (options.formatSingleSuccessToast) {
            const customMsg = options.formatSingleSuccessToast(
                result.lastImportedName,
                result.summaryMessage
            );
            if (customMsg) {
                Toast.show(customMsg, { level: 'success' });
            }
        } else {
            Toast.show(result.summaryMessage, { level: 'success' });
        }
    } else {
        Toast.show(result.summaryMessage, { level: result.toastLevel });
    }
}
