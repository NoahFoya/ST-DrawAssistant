/**
 * 统一预设管理选项卡无 DOM 状态模型 (PresetsManagerState)。
 *
 * @remarks
 * 作为总控协调器组合：
 * - `unified-preset-catalog`：12 类预设描述符、只读列表聚合与筛选逻辑；
 * - `preset-collection-transfer`：单条导出、跨分类合集包导入导出与参考图迁移。
 */

import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type { PresetCategory, ProviderType, WorkflowPresetData } from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../../config/constants';
import { getPresetCategoryMeta, isProviderMapPresetCategory } from '../../domain';
import { settingsStore } from '../../store/settings-store';
import { materialImageStorage } from '../../store/material-image-storage';
import { eventBus } from '../../util/event-bus';
import { isPlainObject } from '../../util/object-safety';
import { pruneMaterialAvatarPools } from './material-avatar-service';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { reportRuntimeError } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import { themeService } from '../theme/theme-service';
import type { Disposable } from '../types';
import {
    generateUniquePresetId,
    promptCreatePresetName,
    promptRenamePreset,
} from './preset-crud-ops';
import {
    collectUnifiedEntries,
    DESCRIPTOR_BY_CATEGORY,
    filterUnifiedEntries,
    isInpaintWorkflowPreset,
    MATERIAL_CONFIG_ACTIVE_FIELD_MAP,
    PRESET_CATEGORY_DESCRIPTORS,
    PRESET_CATEGORY_FILTER_OPTIONS,
    PRESET_PROVIDER_FILTER_OPTIONS,
    PROMPT_CHANNEL_KEY_MAP,
    resolveActiveDrawingItem,
    buildUnifiedPresetKey,
    type PresetEditTarget,
    type PresetsManagerSubTab,
    type UnifiedPresetEntry,
} from './unified-preset-catalog';
import {
    exportSingleUnifiedPreset,
    exportUnifiedPresetBundle,
    importUnifiedPresetCollectionFiles,
} from './preset-collection-transfer';

export {
    PRESET_CATEGORY_DESCRIPTORS,
    PRESET_CATEGORY_FILTER_OPTIONS,
    PRESET_PROVIDER_FILTER_OPTIONS,
    buildUnifiedPresetKey,
    type PresetEditTarget,
    type PresetsManagerSubTab,
    type UnifiedPresetEntry,
};

export interface PresetsManagerStateOptions {
    readonly onNavigateToTarget?: (target: PresetEditTarget, entry?: UnifiedPresetEntry) => void;
}

export class PresetsManagerState implements Disposable {
    public readonly subTab: Signal<PresetsManagerSubTab>;
    public readonly selectedCategory: Signal<'all' | PresetCategory>;
    public readonly selectedProvider: Signal<'all' | ProviderType>;
    public readonly searchQuery: Signal<string>;
    public readonly selectedKeys: Signal<Set<string>>;
    public readonly allEntries: Signal<UnifiedPresetEntry[]>;
    public readonly isBusy: Signal<boolean>;

    public readonly filteredEntries: ReadonlySignal<UnifiedPresetEntry[]>;
    public readonly showProviderFilter: ReadonlySignal<boolean>;

    private readonly onNavigateToTarget?: (
        target: PresetEditTarget,
        entry?: UnifiedPresetEntry
    ) => void;
    private unlistenSettings: (() => void) | null = null;
    private disposed = false;

    public constructor(options: PresetsManagerStateOptions = {}) {
        this.onNavigateToTarget = options.onNavigateToTarget;
        this.subTab = signal<PresetsManagerSubTab>('overview');
        this.selectedCategory = signal<'all' | PresetCategory>('all');
        this.selectedProvider = signal<'all' | ProviderType>('all');
        this.searchQuery = signal<string>('');
        this.selectedKeys = signal<Set<string>>(new Set());
        this.allEntries = signal<UnifiedPresetEntry[]>(
            collectUnifiedEntries(settingsStore.getSettings())
        );
        this.isBusy = signal<boolean>(false);

        this.showProviderFilter = computed(() => {
            const cat = this.selectedCategory.value;
            return cat === 'all' || isProviderMapPresetCategory(cat);
        });

        this.filteredEntries = computed(() =>
            filterUnifiedEntries(
                this.allEntries.value,
                this.selectedCategory.value,
                this.selectedProvider.value,
                this.searchQuery.value
            )
        );

        this.unlistenSettings = eventBus.on('settings:updated', () => {
            if (!this.disposed) {
                this.refreshEntries();
            }
        });
    }

    public activate(): void {
        if (this.disposed) return;
        this.refreshEntries();
    }

    public setSubTab(nextTab: PresetsManagerSubTab): void {
        this.subTab.value = nextTab;
    }

    public navigateToSubTab(sub: string): void {
        if (sub === 'overview' || sub === 'static') {
            this.setSubTab(sub);
        }
    }

    public refreshEntries(): void {
        const nextEntries = collectUnifiedEntries(settingsStore.getSettings());
        this.allEntries.value = nextEntries;

        const validKeys = new Set(nextEntries.map((e) => e.key));
        const currentSelected = this.selectedKeys.peek();
        if (currentSelected.size > 0) {
            const pruned = new Set<string>();
            for (const key of currentSelected) {
                if (validKeys.has(key)) pruned.add(key);
            }
            if (pruned.size !== currentSelected.size) {
                this.selectedKeys.value = pruned;
            }
        }
    }

    public setCategoryFilter(category: 'all' | PresetCategory): void {
        this.selectedCategory.value = category;
        const desc = category !== 'all' ? DESCRIPTOR_BY_CATEGORY.get(category) : undefined;
        if (desc && !desc.supportsProvider) {
            this.selectedProvider.value = 'all';
        }
    }

    public setProviderFilter(provider: 'all' | ProviderType): void {
        this.selectedProvider.value = provider;
    }

    public setSearchQuery(query: string): void {
        this.searchQuery.value = query;
    }

    public toggleSelection(key: string): void {
        const next = new Set(this.selectedKeys.value);
        if (next.has(key)) {
            next.delete(key);
        } else {
            next.add(key);
        }
        this.selectedKeys.value = next;
    }

    public toggleSelectAllFiltered(): void {
        const filtered = this.filteredEntries.value;
        if (filtered.length === 0) return;
        const current = this.selectedKeys.value;
        const allChecked = filtered.every((e) => current.has(e.key));
        const next = new Set(current);
        if (allChecked) {
            for (const item of filtered) {
                next.delete(item.key);
            }
        } else {
            for (const item of filtered) {
                next.add(item.key);
            }
        }
        this.selectedKeys.value = next;
    }

    public clearSelection(): void {
        if (this.selectedKeys.value.size > 0) {
            this.selectedKeys.value = new Set();
        }
    }

    public activatePreset(entry: UnifiedPresetEntry, options?: { silent?: boolean }): boolean {
        const settings = settingsStore.getSettings();
        const showToast = !options?.silent;

        if (entry.category === 'themes') {
            settingsStore.set('activeThemePresetId', entry.id);
            themeService.applyCurrentTheme();
            if (showToast) {
                Toast.show(`已切换主题预设: ${entry.name}`, { level: 'success' });
            }
            return true;
        }

        if (entry.category === 'drawing' && entry.provider) {
            settingsStore.setProviderConfig(entry.provider, {
                activeDrawingPresetId: entry.id,
            });
            if (showToast) {
                Toast.show(`已切换 ${entry.providerLabel} 生图预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category === 'prompts' && entry.provider) {
            const activeDrawing = resolveActiveDrawingItem(settings, entry.provider);
            if (!activeDrawing) {
                if (showToast) {
                    Toast.show(`请先为 ${entry.providerLabel} 选定一套生效的生图参数预设`, {
                        level: 'warning',
                    });
                }
                return false;
            }
            settingsStore.savePreset(
                'drawing',
                {
                    ...activeDrawing,
                    data: {
                        ...activeDrawing.data,
                        promptPresetId: entry.id,
                    },
                    updatedAt: Date.now(),
                },
                entry.provider
            );
            if (showToast) {
                Toast.show(`已将 ${entry.providerLabel} 当前提示词预设切换为: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category === 'workflows') {
            const comfyActive = resolveActiveDrawingItem(settings, 'comfyui');
            const wfPreset = settingsStore.getPreset<WorkflowPresetData>('workflows', entry.id);
            if (!comfyActive || !wfPreset) {
                if (showToast) {
                    Toast.show('请先为 ComfyUI 选定一套生效的生图参数预设', { level: 'warning' });
                }
                return false;
            }
            const field = isInpaintWorkflowPreset(wfPreset)
                ? 'inpaintPresetId'
                : 'txt2imgWorkflowId';
            settingsStore.savePreset(
                'drawing',
                {
                    ...comfyActive,
                    data: {
                        ...comfyActive.data,
                        [field]: entry.id,
                    },
                    updatedAt: Date.now(),
                },
                'comfyui'
            );
            if (showToast) {
                Toast.show(
                    `已将当前 ComfyUI ${field === 'inpaintPresetId' ? '局部重绘' : '文生图'}工作流切换为: ${entry.name}`,
                    { level: 'success' }
                );
            }
            return true;
        }

        if (entry.category in PROMPT_CHANNEL_KEY_MAP) {
            const channel = PROMPT_CHANNEL_KEY_MAP[entry.category]!;
            const curInj = settingsStore.get('promptInjection');
            settingsStore.set('promptInjection', {
                ...curInj,
                [channel]: {
                    ...curInj[channel],
                    activePresetId: entry.id,
                },
            });
            if (showToast) {
                Toast.show(`已切换「${entry.categoryLabel}」预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category in MATERIAL_CONFIG_ACTIVE_FIELD_MAP) {
            const field = MATERIAL_CONFIG_ACTIVE_FIELD_MAP[entry.category]!;
            const curMat = settingsStore.get('materialConfig');
            settingsStore.set('materialConfig', {
                ...curMat,
                [field]: entry.id,
            });
            if (showToast) {
                Toast.show(`已切换「${entry.categoryLabel}」预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        return false;
    }

    /** 供总览页按钮调用：若覆盖提示词轮询模式则先弹窗确认 */
    public async activatePresetWithConfirm(entry: UnifiedPresetEntry): Promise<boolean> {
        if (entry.category === 'prompts' && entry.provider) {
            const settings = settingsStore.getSettings();
            const activeDrawing = resolveActiveDrawingItem(settings, entry.provider);
            if (activeDrawing?.data?.promptPresetId === PROMPT_POLLING_PRESET_ID) {
                const confirmed = await ConfirmDialog.confirm({
                    title: '退出轮询模式确认',
                    message: `当前 ${entry.providerLabel} 正处于「提示词轮询」模式，绑定固定预设 "${entry.name}" 将关闭轮询并切换为单一预设，确定继续吗？`,
                    confirmText: '确认切换',
                    cancelText: '取消',
                });
                if (!confirmed || this.disposed) return false;
            }
        }
        return this.activatePreset(entry);
    }

    public navigateToEdit(entry: UnifiedPresetEntry): void {
        if (entry.category === 'prompts') {
            this.onNavigateToTarget?.(
                { tabId: entry.provider || 'comfyui', subTab: `prompt:${entry.id}` },
                entry
            );
            return;
        }
        if (entry.category === 'workflows') {
            this.onNavigateToTarget?.(
                { tabId: 'comfyui', subTab: `workflow:${entry.id}` },
                entry
            );
            return;
        }
        if (entry.category === 'ai_prompts') {
            this.onNavigateToTarget?.(
                { tabId: 'ai-assistant', subTab: `prompt:${entry.id}` },
                entry
            );
            return;
        }
        this.onNavigateToTarget?.(entry.target, entry);
    }

    public async renamePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const list = settingsStore.getPresets<Record<string, unknown>>(
            entry.category,
            entry.provider
        );
        const current = list.find((p) => p.id === entry.id);
        if (!current) return false;

        const newName = await promptRenamePreset({
            title: '重命名预设',
            message: `请输入「${entry.categoryLabel}」预设的新名称:`,
            current,
            existingPresets: list,
        });
        if (!newName || this.disposed) return false;

        const nextData = structuredClone(current.data);
        if (
            (entry.category === 'characters' || entry.category === 'outfits') &&
            isPlainObject(nextData)
        ) {
            nextData.name = newName;
        }

        try {
            settingsStore.savePreset(
                entry.category,
                {
                    ...current,
                    name: newName,
                    data: nextData,
                    updatedAt: Date.now(),
                },
                entry.provider
            );
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已重命名预设: ${newName}`, { level: 'success' });
            return true;
        } catch (err: unknown) {
            reportRuntimeError(
                '[PresetsManagerState] 重命名预设失败:',
                '重命名预设失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    public async duplicatePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const list = settingsStore.getPresets<Record<string, unknown>>(
            entry.category,
            entry.provider
        );
        const current = list.find((p) => p.id === entry.id);
        if (!current) return false;

        const targetName = await promptCreatePresetName({
            title: '复制预设',
            message: `请输入新「${entry.categoryLabel}」预设名称:`,
            defaultValue: `${current.name} (副本)`,
            existingPresets: list,
        });
        if (!targetName || this.disposed) return false;

        const desc = DESCRIPTOR_BY_CATEGORY.get(entry.category);
        const idPrefix = entry.provider
            ? `${entry.provider}_${desc?.idPrefix || 'preset_'}`
            : desc?.idPrefix || 'preset_';
        const newId = generateUniquePresetId(
            list.map((p) => p.id),
            idPrefix
        );
        const clonedData = structuredClone(current.data);
        let clonedAvatarId = '';

        if (
            (entry.category === 'characters' || entry.category === 'outfits') &&
            isPlainObject(clonedData)
        ) {
            clonedData.name = targetName;
            const rawAvatarId =
                typeof clonedData.avatarId === 'string' ? clonedData.avatarId.trim() : '';
            if (rawAvatarId) {
                try {
                    const blob = await materialImageStorage.getAvatarBlob(rawAvatarId);
                    if (this.disposed) return false;
                    if (blob) {
                        clonedAvatarId = await materialImageStorage.saveAvatar(blob);
                        if (this.disposed) {
                            if (clonedAvatarId) {
                                void materialImageStorage.deleteAvatar(clonedAvatarId);
                            }
                            return false;
                        }
                        clonedData.avatarId = clonedAvatarId;
                    } else {
                        clonedData.avatarId = '';
                    }
                } catch {
                    clonedData.avatarId = '';
                }
            }
        }

        try {
            settingsStore.savePreset(
                entry.category,
                {
                    id: newId,
                    name: targetName,
                    ...(current.description ? { description: current.description } : {}),
                    data: clonedData,
                    updatedAt: Date.now(),
                },
                entry.provider
            );
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已复制预设: ${targetName}`, { level: 'success' });
            return true;
        } catch (err: unknown) {
            if (clonedAvatarId) {
                void materialImageStorage.deleteAvatar(clonedAvatarId);
            }
            reportRuntimeError(
                '[PresetsManagerState] 复制预设失败:',
                '复制预设失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    public async exportSinglePreset(entry: UnifiedPresetEntry): Promise<void> {
        await exportSingleUnifiedPreset(entry, () => this.disposed);
    }

    public async exportBundle(): Promise<void> {
        const selectedSet = this.selectedKeys.value;
        const sourceEntries =
            selectedSet.size > 0
                ? this.allEntries.value.filter((e) => selectedSet.has(e.key))
                : this.filteredEntries.value;

        await exportUnifiedPresetBundle(sourceEntries, {
            isDisposed: () => this.disposed,
            setBusy: (busy) => {
                this.isBusy.value = busy;
            },
        });
    }

    public async deleteSinglePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const meta = getPresetCategoryMeta(entry.category);
        if (meta.minRemainingOnDelete > 0) {
            const existingList = settingsStore.getPresets(entry.category, entry.provider);
            if (existingList.length <= meta.minRemainingOnDelete) {
                Toast.show(`「${entry.categoryLabel}」至少需要保留 ${meta.minRemainingOnDelete} 项预设，无法删除最后一项`, {
                    level: 'warning',
                });
                return false;
            }
        }
        const activeWarning = entry.isActive
            ? '\n（注意：该预设当前处于生效或绑定状态，删除后将自动切换为同分类下一可用预设或清空引用）'
            : '';
        const confirmed = await ConfirmDialog.confirm({
            title: '删除预设确认',
            message: `确定要删除「${entry.categoryLabel}」预设 "${entry.name}" 吗？此操作无法撤销。${activeWarning}`,
            confirmText: '删除',
            isDanger: true,
        });
        if (!confirmed || this.disposed) return false;

        const candidateAvatarIds: string[] = [];
        if (entry.category === 'characters' || entry.category === 'outfits') {
            const target = settingsStore
                .getPresets(entry.category)
                .find((p) => p.id === entry.id);
            const avatarId =
                isPlainObject(target?.data) && typeof target.data.avatarId === 'string'
                    ? target.data.avatarId
                    : '';
            if (avatarId) {
                candidateAvatarIds.push(avatarId);
            }
        }

        const ok = settingsStore.deletePreset(entry.category, entry.id, entry.provider);
        if (ok) {
            if (candidateAvatarIds.length > 0) {
                pruneMaterialAvatarPools(candidateAvatarIds);
            }
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已删除预设: ${entry.name}`, { level: 'info' });
        }
        return ok;
    }

    public async deleteSelectedPresets(): Promise<number> {
        const selectedSet = this.selectedKeys.value;
        if (selectedSet.size === 0) return 0;

        const targets = this.allEntries.value.filter((e) => selectedSet.has(e.key));
        if (targets.length === 0) return 0;

        const grouped = new Map<string, UnifiedPresetEntry[]>();
        for (const t of targets) {
            const gk = `${t.category}:${t.provider || ''}`;
            const arr = grouped.get(gk) ?? [];
            arr.push(t);
            grouped.set(gk, arr);
        }
        for (const groupItems of grouped.values()) {
            const sample = groupItems[0];
            const meta = getPresetCategoryMeta(sample.category);
            if (meta.minRemainingOnDelete > 0) {
                const totalInBucket = settingsStore.getPresets(sample.category, sample.provider).length;
                if (totalInBucket - groupItems.length < meta.minRemainingOnDelete) {
                    Toast.show(
                        `「${sample.categoryLabel}」至少需保留 ${meta.minRemainingOnDelete} 项预设，请至少取消勾选 1 项后再删除`,
                        { level: 'warning' }
                    );
                    return 0;
                }
            }
        }

        const activeCount = targets.filter((t) => t.isActive).length;
        const activeNote =
            activeCount > 0
                ? `\n其中包含 ${activeCount} 项当前正在使用的预设，删除后将自动回退或清空失效关联。`
                : '';

        const confirmed = await ConfirmDialog.confirm({
            title: '批量删除预设',
            message: `确定要删除已勾选的 ${targets.length} 项预设吗？此操作无法撤销。${activeNote}`,
            confirmText: `删除 ${targets.length} 项`,
            isDanger: true,
        });
        if (!confirmed || this.disposed) return 0;

        const touchedCategories = new Set<PresetCategory>();
        const candidateAvatarIds: string[] = [];
        let deletedCount = 0;
        for (const target of targets) {
            if (target.category === 'characters' || target.category === 'outfits') {
                const existing = settingsStore
                    .getPresets(target.category)
                    .find((p) => p.id === target.id);
                const avatarId =
                    isPlainObject(existing?.data) && typeof existing.data.avatarId === 'string'
                        ? existing.data.avatarId
                        : '';
                if (avatarId) {
                    candidateAvatarIds.push(avatarId);
                }
            }
            if (settingsStore.deletePreset(target.category, target.id, target.provider)) {
                deletedCount += 1;
                touchedCategories.add(target.category);
            }
        }
        this.selectedKeys.value = new Set();
        if (candidateAvatarIds.length > 0) {
            pruneMaterialAvatarPools(candidateAvatarIds);
        }
        this.afterPresetsMutated(touchedCategories);
        if (deletedCount > 0) {
            Toast.show(`已批量删除 ${deletedCount} 项预设`, { level: 'info' });
        }
        return deletedCount;
    }

    public async importPresetFiles(files: readonly File[]): Promise<void> {
        await importUnifiedPresetCollectionFiles(files, {
            isDisposed: () => this.disposed,
            getSelectedCategoryFilter: () => this.selectedCategory.value,
            getSelectedProviderFilter: () => this.selectedProvider.value,
            setBusy: (busy) => {
                this.isBusy.value = busy;
            },
            onPresetsMutated: (categories) => this.afterPresetsMutated(categories),
        });
    }

    private afterPresetsMutated(categories: ReadonlySet<PresetCategory>): void {
        if (categories.has('themes')) {
            themeService.applyCurrentTheme();
        }
        // `settings:updated` 监听已自动刷新列表，此处无需重复执行 `refreshEntries()`
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
    }
}
