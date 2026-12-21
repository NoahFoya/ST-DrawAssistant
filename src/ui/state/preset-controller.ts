/**
 * 通用预设状态控制器 (PresetController)。
 *
 * @remarks
 * 封装预设的查询、切换、新建、保存、另存为、重命名、导入、导出与删除逻辑：
 * 1. 基于 `@preact/signals` 维护当前预设快照、未保存草稿、修改字段集与失效字段集；
 * 2. 支持持久化主选中模式 (`selectionMode: 'store'`) 与局部独立编辑选中模式 (`selectionMode: 'local'`)；
 * 3. 支持可选存储结构与表单草稿结构的双向转换 (`hydrateDraft` / `serializeDraft`)。
 */

import { signal, computed, type Signal, type ReadonlySignal } from '@preact/signals';
import type { PresetCategory, PresetItem, ProviderType } from '@types';
import type { PresetActionType, PresetToolbarItem } from '../composite/preset-toolbar';
import { settingsStore } from '../../store/settings-store';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import {
    AppValidationError,
    getPresetCategoryMeta,
    parsePresetBatchJson,
    sanitizeImportedObject,
    validatePresetPayloadError,
} from '../../domain';
import type {
    BatchImportCandidate,
    BatchParseResult,
} from '../../pipeline/preset-transfer-service';
import {
    confirmAndDeletePreset,
    exportPresetBundleToFile,
    exportSinglePresetToFile,
    generateUniquePresetId,
    promptCreatePresetName,
    promptRenamePreset,
    runStandardPresetImport,
} from './preset-crud-ops';

/** 比较预设草稿与基线快照的脏字段（复用 PresetController 键序无关深比较实现） */
export function evaluatePresetDataDirty(
    draft: Record<string, unknown>,
    base: Record<string, unknown>
): Set<string> {
    return PresetController.defaultEvaluateDirty(draft, base);
}

export interface PresetControllerOptions<
    TStored extends object,
    TDraft extends object = TStored,
> {
    /** 预设所属分类 */
    category: PresetCategory;
    /** 若为按提供商分桶分类（如 drawing / prompts），需指定归属提供商类型 */
    provider?: ProviderType;
    /** 选中态管理模式：'store' 同步读写持久化指针，'local' 仅维护控制器内部独立编辑选中 ID */
    selectionMode?: 'store' | 'local';
    /** 新建或克隆预设时的 ID 前缀 */
    idPrefix?: string;
    /** 新建预设弹窗的提示语，默认 "请输入新预设名称:" */
    promptMessageForNew?: string;
    /** 新建预设弹窗的默认名称 */
    defaultNewName?: string;
    /** 重命名弹窗的提示语，默认 "请输入预设新名称:" */
    promptMessageForRename?: string;
    /** 另存为预设弹窗提示语 */
    promptMessageForSaveAs?: string;
    /** 导入预设缺省名称 */
    defaultImportName?: string;
    /** 导出文件名前缀 */
    exportFilenamePrefix?: string;
    /** 新建预设时的干净初始默认存储数据生成函数 */
    defaultTemplate?: () => TStored;
    /** 删除时要求至少保留的预设数量 */
    minRemainingOnDelete?: number;
    /** 删除受阻时的提示消息 */
    minRemainingWarning?: string;
    /** 自定义获取预设列表函数 */
    getPresetsOverride?: () => PresetItem<TStored>[];
    /** 持久化选中模式下读取当前激活预设 ID 的函数 */
    getActiveId?: () => string;
    /** 持久化选中模式下写回激活预设 ID 的函数 */
    setActiveId?: (id: string) => void;
    /** 当选中 ID 缺失或无效时的初始/回落预设解析函数 */
    resolveFallbackId?: (
        presets: ReadonlyArray<PresetItem<TStored>>,
        candidateId: string
    ) => string;
    /** 切换或重置脏草稿时是否由控制器弹出确认框（卡片组件自管理确认时设为 false） */
    confirmSwitchWhenDirty?: boolean;
    /** 将存储层预设映射为表单草稿结构 */
    hydrateDraft?: (stored: TStored | undefined, preset: PresetItem<TStored>) => TDraft;
    /** 将表单草稿还原为存储层结构（返回 null 表示校验未通过并中止操作） */
    serializeDraft?: (
        draft: TDraft,
        existing: TStored | undefined,
        action: 'save' | 'new' | 'saveAs' | 'export'
    ) => TStored | null;
    /** 自定义草稿克隆方法 */
    cloneDraft?: (draft: TDraft) => TDraft;
    /** 切换/新建预设前空池默认值草稿 */
    emptyDraft?: () => TDraft;
    /** 保存或另存为预设前的必填项校验，返回缺失字段名称列表 */
    validateRequired?: (draft: TDraft) => string[];
    /** 执行动作前的前置校验 */
    canPerformAction?: (
        action: PresetActionType,
        draft: TDraft
    ) => { allowed: boolean; message?: string };
    /** 自定义脏字段集计算函数 */
    evaluateDirtyFields?: (draft: TDraft, baseline: TDraft) => Set<string>;
    /** 自定义失效字段集计算函数 */
    evaluateInvalidFields?: (draft: TDraft) => Set<string>;
    /** 自定义批量文件解析函数 */
    parseBatchFile?: (rawText: string, file: File) => BatchParseResult<Record<string, unknown>>;
    /** 自定义导入条目校验（undefined 则沿用分类标准校验） */
    validateImportCandidate?: (
        candidate: BatchImportCandidate<Record<string, unknown>>
    ) => AppValidationError | null;
    /** 预设切换、重置或保存完成后的回调 */
    onPresetApplied?: (preset: PresetItem<TStored> | null, draft: TDraft) => void;
    /** 预设被删除后的通知回调 */
    onPresetDeleted?: (deletedId: string, remaining: PresetItem<TStored>[]) => void;
    /** 草稿字段发生修改时的回调 */
    onDraftChanged?: (draft: TDraft) => void;
    /** 动作成功单文件导入 Toast 格式化函数 */
    formatImportToast?: (importedName: string, summaryMessage: string) => string | null;
    /** 是否在保存、新建、重命名、删除、重置时弹出 Toast 提示 */
    showToast?: boolean;
}

export class PresetController<
    TStored extends object,
    TDraft extends object = TStored,
> {
    private readonly options: PresetControllerOptions<TStored, TDraft>;
    private readonly idPrefix: string;
    private readonly selectionMode: 'store' | 'local';
    private readonly requiresUniqueName: boolean;
    private isDisposed = false;

    /** 当前分类下的预设列表 */
    public readonly presets: Signal<PresetItem<TStored>[]>;
    /** 当前激活（或局部编辑选中）的预设 ID */
    public readonly activePresetId: Signal<string>;
    /** 当前选中的预设完整对象（无预设时为 null） */
    public readonly currentPreset: Signal<PresetItem<TStored> | null>;
    /** 选中预设的基线快照 */
    public readonly baselineSnapshot: Signal<TDraft>;
    /** 表单当前正在编辑的未保存草稿 */
    public readonly draftConfig: Signal<TDraft>;
    /** 外部手动标记的附加失效字段集 */
    public readonly extraInvalidFields: Signal<Set<string>>;

    /** 供 PresetToolbar 直接消费的轻量条目列表 */
    public readonly toolbarItems: ReadonlySignal<PresetToolbarItem[]>;
    /** 自动派生的已修改字段集合 */
    public readonly dirtyFields: ReadonlySignal<Set<string>>;
    /** 当前是否存在未保存修改 */
    public readonly isDirty: ReadonlySignal<boolean>;
    /** 自动派生的失效字段集合 */
    public readonly invalidFields: ReadonlySignal<Set<string>>;

    public constructor(options: PresetControllerOptions<TStored, TDraft>) {
        this.options = options;
        const categoryMeta = getPresetCategoryMeta(options.category);
        this.requiresUniqueName = categoryMeta.requiresUniqueName;
        this.selectionMode = options.selectionMode ?? 'store';
        this.idPrefix =
            options.idPrefix ??
            (options.provider ? `${options.provider}_preset_` : `${options.category}_preset_`);

        const emptyDraft = this.createEmptyDraft();
        this.presets = signal<PresetItem<TStored>[]>([]);
        this.activePresetId = signal<string>('');
        this.currentPreset = signal<PresetItem<TStored> | null>(null);
        this.baselineSnapshot = signal<TDraft>(this.cloneDraftValue(emptyDraft));
        this.draftConfig = signal<TDraft>(emptyDraft);
        this.extraInvalidFields = signal<Set<string>>(new Set());

        this.toolbarItems = computed(() =>
            this.presets.value.map((p) => ({ id: p.id, name: p.name }))
        );

        this.dirtyFields = computed(() => {
            const draft = this.draftConfig.value;
            const base = this.baselineSnapshot.value;
            if (this.options.evaluateDirtyFields) {
                return this.options.evaluateDirtyFields(draft, base);
            }
            return PresetController.defaultEvaluateDirty(draft, base);
        });

        this.isDirty = computed(() => this.dirtyFields.value.size > 0);

        this.invalidFields = computed(() => {
            const result = this.options.evaluateInvalidFields
                ? new Set(this.options.evaluateInvalidFields(this.draftConfig.value))
                : new Set<string>();
            for (const f of this.extraInvalidFields.value) {
                result.add(f);
            }
            return result;
        });

        const initialId = this.options.getActiveId?.() || '';
        this.applyActivePreset(initialId, { persist: false, silent: true });
    }

    /**
     * 规范化深比较两个值（忽略对象键顺序，将 undefined 属性视作缺失）。
     */
    public static isCanonicalEqual(a: unknown, b: unknown): boolean {
        if (Object.is(a, b)) return true;
        if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
            return false;
        }
        if (Array.isArray(a) || Array.isArray(b)) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
            for (let i = 0; i < a.length; i++) {
                if (!PresetController.isCanonicalEqual(a[i], b[i])) return false;
            }
            return true;
        }
        const objA = a as Record<string, unknown>;
        const objB = b as Record<string, unknown>;
        const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined);
        const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined);
        if (keysA.length !== keysB.length) return false;
        for (const k of keysA) {
            if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
            if (!PresetController.isCanonicalEqual(objA[k], objB[k])) return false;
        }
        return true;
    }

    /**
     * 默认的逐字段规范化脏状态计算（键序无关，顶层将 undefined 与空串视作等价）。
     */
    public static defaultEvaluateDirty<T extends object>(
        draft: T,
        baseline: T
    ): Set<string> {
        const draftRec = (draft || {}) as Record<string, unknown>;
        const baseRec = (baseline || {}) as Record<string, unknown>;
        const dirty = new Set<string>();
        const allKeys = new Set([...Object.keys(draftRec), ...Object.keys(baseRec)]);
        for (const key of allKeys) {
            const curVal = draftRec[key];
            const baseVal = baseRec[key];
            if (curVal === baseVal) continue;
            if ((curVal === undefined || curVal === '') && (baseVal === undefined || baseVal === '')) {
                continue;
            }
            if (!PresetController.isCanonicalEqual(curVal, baseVal)) {
                dirty.add(key);
            }
        }
        return dirty;
    }

    private cloneDraftValue(draft: TDraft): TDraft {
        if (this.options.cloneDraft) {
            return this.options.cloneDraft(draft);
        }
        return structuredClone(draft);
    }

    private createEmptyDraft(): TDraft {
        if (this.options.emptyDraft) {
            return this.options.emptyDraft();
        }
        return {} as TDraft;
    }

    private hydrateStoredPreset(preset: PresetItem<TStored>): TDraft {
        if (this.options.hydrateDraft) {
            return this.options.hydrateDraft(preset.data, preset);
        }
        return structuredClone(preset.data || ({} as TStored)) as unknown as TDraft;
    }

    private serializeDraftValue(
        draft: TDraft,
        existing: TStored | undefined,
        action: 'save' | 'new' | 'saveAs' | 'export'
    ): TStored | null {
        if (this.options.serializeDraft) {
            return this.options.serializeDraft(draft, existing, action);
        }
        return structuredClone(draft) as unknown as TStored;
    }

    /**
     * 查询最新预设列表。
     */
    public fetchPresetsList(): PresetItem<TStored>[] {
        if (this.options.getPresetsOverride) {
            return this.options.getPresetsOverride();
        }
        return settingsStore.getPresets<TStored>(this.options.category, this.options.provider);
    }

    /**
     * 刷新预设列表信号（当外部新增或修改了预设池时调用）。
     */
    public refreshPresets(): void {
        this.presets.value = this.fetchPresetsList();
    }

    /**
     * 校验当前选中预设 ID 是否仍在预设池中，缺失时才触发回退应用（不破坏有效未保存草稿）。
     */
    public ensureValidSelection(preferredId?: string): void {
        const list = this.fetchPresetsList();
        this.presets.value = list;
        const curId = this.activePresetId.peek();
        if (curId && list.some((p) => p.id === curId)) {
            return;
        }
        const nextId = this.options.resolveFallbackId
            ? this.options.resolveFallbackId(list, preferredId ?? '')
            : preferredId || '';
        this.applyActivePreset(nextId, { persist: false, silent: true });
    }

    /**
     * 在当前无未保存修改时将局部选中 ID 对齐到外部候选 ID。
     */
    public syncSelectionIfClean(candidateId: string): void {
        const list = this.presets.peek();
        if (this.isDirty.peek()) {
            return;
        }
        const resolved = this.options.resolveFallbackId
            ? this.options.resolveFallbackId(list, candidateId)
            : (candidateId || '').trim();
        if (resolved && list.some((p) => p.id === resolved)) {
            if (resolved !== this.activePresetId.peek()) {
                this.applyActivePreset(resolved, { persist: false, silent: true });
            }
        } else if (!this.activePresetId.peek() || !list.some((p) => p.id === this.activePresetId.peek())) {
            this.applyActivePreset(list[0]?.id || '', { persist: false, silent: true });
        }
    }

    /**
     * 刷新预设池并定位至指定有效预设 ID。
     */
    public focusPreset(id: string): boolean {
        const trimmed = (id || '').trim();
        if (!trimmed) return false;
        this.refreshPresets();
        const exists = this.presets.peek().some((p) => p.id === trimmed);
        if (!exists) return false;
        if (trimmed !== this.activePresetId.peek()) {
            this.applyActivePreset(trimmed, { persist: false, silent: true });
        }
        return true;
    }

    /**
     * 从存储层重新加载预设列表并同步当前激活预设快照。
     */
    public reloadFromStore(): void {
        const targetId =
            this.selectionMode === 'local'
                ? this.activePresetId.peek()
                : this.options.getActiveId?.() || this.activePresetId.peek();
        this.applyActivePreset(targetId, { persist: false, silent: true });
    }

    /**
     * 激活并选中指定的预设。
     */
    public applyActivePreset(
        presetId: string,
        options?: { persist?: boolean; silent?: boolean }
    ): void {
        const list = this.fetchPresetsList();
        this.presets.value = list;

        const resolvedCandidate = this.options.resolveFallbackId
            ? this.options.resolveFallbackId(list, presetId)
            : presetId;
        const target =
            list.find((p) => p.id === resolvedCandidate) ?? (list.length > 0 ? list[0] : null);

        if (target) {
            const hydrated = this.hydrateStoredPreset(target);
            this.currentPreset.value = target;
            this.activePresetId.value = target.id;
            this.baselineSnapshot.value = this.cloneDraftValue(hydrated);
            this.draftConfig.value = hydrated;
            this.extraInvalidFields.value = new Set();

            if (this.selectionMode === 'store' && this.options.setActiveId) {
                const currentStoredId = this.options.getActiveId?.() ?? '';
                if (options?.persist !== false && target.id !== currentStoredId) {
                    this.options.setActiveId(target.id);
                }
            }
        } else {
            this.currentPreset.value = null;
            this.activePresetId.value = '';
            this.baselineSnapshot.value = this.createEmptyDraft();
            this.extraInvalidFields.value = new Set();
            if (this.selectionMode === 'store' && this.options.setActiveId) {
                if (options?.persist !== false && (this.options.getActiveId?.() ?? '') !== '') {
                    this.options.setActiveId('');
                }
            }
        }

        if (!options?.silent) {
            this.options.onPresetApplied?.(this.currentPreset.value, this.draftConfig.value);
        }
    }

    /**
     * 直接替换当前表单草稿对象（常用于内嵌受控编辑器传回整份草稿对象）。
     */
    public replaceDraft(nextDraft: TDraft): void {
        this.draftConfig.value = this.cloneDraftValue(nextDraft);
        this.options.onDraftChanged?.(this.draftConfig.value);
    }

    /**
     * 更新草稿中的单个字段并触发响应式脏状态重算。
     */
    public updateDraft<K extends keyof TDraft>(key: K, value: TDraft[K]): void {
        this.draftConfig.value = {
            ...this.draftConfig.value,
            [key]: value,
        };
        this.options.onDraftChanged?.(this.draftConfig.value);
    }

    /**
     * 批量合并更新草稿中的多个字段。
     */
    public patchDraft(patch: Partial<TDraft>): void {
        this.draftConfig.value = {
            ...this.draftConfig.value,
            ...patch,
        };
        this.options.onDraftChanged?.(this.draftConfig.value);
    }

    /**
     * 手动标记或解除某个字段的校验失效状态。
     */
    public setFieldInvalid(key: string, invalid: boolean): void {
        const next = new Set(this.extraInvalidFields.value);
        if (invalid) {
            next.add(key);
        } else {
            next.delete(key);
        }
        this.extraInvalidFields.value = next;
    }

    /**
     * 统一响应 PresetToolbar 的预设切换与工具栏操作动作。
     */
    public async handleAction(
        action: PresetActionType,
        targetId?: string
    ): Promise<boolean> {
        try {
            return await this.executeAction(action, targetId);
        } catch (err: unknown) {
            reportRuntimeError(
                '[PresetController] 预设操作异常:',
                '预设操作失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    private isMaterialArchiveCategory(): boolean {
        return this.requiresUniqueName;
    }

    private syncMaterialInnerName(data: TStored, nextName: string): TStored {
        if (!this.isMaterialArchiveCategory() || !data || typeof data !== 'object') {
            return data;
        }
        return {
            ...data,
            name: nextName,
        };
    }

    private syncMaterialDraftName(draft: TDraft, nextName: string): TDraft {
        if (!this.isMaterialArchiveCategory() || !draft || typeof draft !== 'object') {
            return draft;
        }
        return {
            ...draft,
            name: nextName,
        };
    }

    private resolveTargetPreset(targetId?: string): PresetItem<TStored> | null {
        const list = this.fetchPresetsList();
        const resolvedId = targetId ?? this.currentPreset.value?.id;
        if (!resolvedId) return null;
        return list.find((p) => p.id === resolvedId) ?? this.currentPreset.value;
    }

    private async executeAction(
        action: PresetActionType,
        targetId?: string
    ): Promise<boolean> {
        const categoryMeta = getPresetCategoryMeta(this.options.category);
        if (this.options.canPerformAction) {
            const check = this.options.canPerformAction(action, this.draftConfig.value);
            if (!check.allowed) {
                if (check.message) {
                    Toast.show(check.message, { level: 'error' });
                }
                return false;
            }
        }

        switch (action) {
            case 'select': {
                if (targetId !== undefined) {
                    if (
                        this.options.confirmSwitchWhenDirty !== false &&
                        targetId !== this.activePresetId.value &&
                        this.isDirty.value
                    ) {
                        const confirmed = await ConfirmDialog.confirm({
                            title: '切换预设确认',
                            message:
                                '当前预设存在未保存的修改，切换将放弃未保存的修改。是否确定继续切换？',
                        });
                        if (!confirmed) {
                            return false;
                        }
                    }
                    this.applyActivePreset(targetId);
                    if (this.options.showToast && this.currentPreset.value) {
                        Toast.show(`已切换预设: ${this.currentPreset.value.name}`, { level: 'info' });
                    }
                }
                return true;
            }

            case 'new':
            case 'saveAs': {
                const isBlankNew = action === 'new';
                if (!isBlankNew && this.options.validateRequired) {
                    const missing = this.options.validateRequired(this.draftConfig.value);
                    if (missing.length > 0) {
                        Toast.show(`请先填写必填项：${missing.join('、')}`, { level: 'warning' });
                        return false;
                    }
                }
                const list = this.fetchPresetsList();
                const cur =
                    !isBlankNew && targetId
                        ? list.find((p) => p.id === targetId) ?? null
                        : isBlankNew
                          ? null
                          : this.currentPreset.value;
                const defaultName = cur
                    ? `${cur.name || '预设'} (副本)`
                    : (this.options.defaultNewName ?? categoryMeta.defaultNewName);
                const promptMsg = cur
                    ? (this.options.promptMessageForSaveAs ?? '请输入新预设名称:')
                    : (this.options.promptMessageForNew ?? '请输入新预设名称:');

                const cleanTargetName = await promptCreatePresetName({
                    title: isBlankNew ? '新建空白预设' : '另存为新预设',
                    message: promptMsg,
                    defaultValue: defaultName,
                    placeholder: '请输入预设名称',
                    existingPresets: list,
                });
                if (!cleanTargetName) return false;

                const serializeAction = action;
                let baseData: TStored | null;
                if (isBlankNew) {
                    baseData = this.options.defaultTemplate
                        ? this.options.defaultTemplate()
                        : this.serializeDraftValue(
                              this.cloneDraftValue(this.draftConfig.value),
                              undefined,
                              serializeAction
                          );
                } else if (cur || this.isDirty.value) {
                    baseData = this.serializeDraftValue(
                        this.draftConfig.value,
                        cur?.data,
                        serializeAction
                    );
                } else if (this.options.defaultTemplate) {
                    baseData = this.options.defaultTemplate();
                } else {
                    baseData = this.serializeDraftValue(
                        this.draftConfig.value,
                        undefined,
                        serializeAction
                    );
                }
                if (baseData === null) return false;

                const newId = this.generateUniqueId();
                const created: PresetItem<TStored> = {
                    id: newId,
                    name: cleanTargetName,
                    data: this.syncMaterialInnerName(baseData, cleanTargetName),
                    updatedAt: Date.now(),
                };
                settingsStore.savePreset(this.options.category, created, this.options.provider);
                if (!isBlankNew && this.options.hydrateDraft && cur) {
                    // 另存为时同步切至新条目，确保草稿快照匹配刚保存内容
                    this.refreshPresets();
                    this.activePresetId.value = newId;
                    this.currentPreset.value =
                        this.presets.value.find((p) => p.id === newId) ?? created;
                    const snap = this.cloneDraftValue(this.draftConfig.value);
                    this.baselineSnapshot.value = this.cloneDraftValue(snap);
                    this.draftConfig.value = snap;
                    this.extraInvalidFields.value = new Set();
                } else {
                    this.applyActivePreset(newId);
                }
                if (this.options.showToast) {
                    Toast.show(`已创建预设: ${cleanTargetName}`, { level: 'success' });
                }
                return true;
            }

            case 'save': {
                if (this.options.validateRequired) {
                    const missing = this.options.validateRequired(this.draftConfig.value);
                    if (missing.length > 0) {
                        Toast.show(`请先填写必填项：${missing.join('、')}`, { level: 'warning' });
                        return false;
                    }
                }
                const cur = this.resolveTargetPreset(targetId);
                if (!cur) {
                    const list = this.fetchPresetsList();
                    const cleanNewName = await promptCreatePresetName({
                        title: '保存预设',
                        message: this.options.promptMessageForNew ?? '请输入预设名称:',
                        defaultValue: this.options.defaultNewName ?? categoryMeta.defaultNewName,
                        placeholder: '请输入预设名称',
                        existingPresets: list,
                    });
                    if (!cleanNewName) return false;

                    const serialized = this.serializeDraftValue(
                        this.draftConfig.value,
                        undefined,
                        'save'
                    );
                    if (serialized === null) return false;

                    const newId = this.generateUniqueId();
                    const newPreset: PresetItem<TStored> = {
                        id: newId,
                        name: cleanNewName,
                        data: this.syncMaterialInnerName(serialized, cleanNewName),
                        updatedAt: Date.now(),
                    };
                    settingsStore.savePreset(this.options.category, newPreset, this.options.provider);
                    this.applyActivePreset(newId);
                    if (this.options.showToast) {
                        Toast.show(`已新建并保存预设: ${newPreset.name}`, { level: 'success' });
                    }
                    return true;
                }

                const serialized = this.serializeDraftValue(
                    this.draftConfig.value,
                    cur.data,
                    'save'
                );
                if (serialized === null) return false;

                const rawDraftName =
                    typeof (this.draftConfig.value as Record<string, unknown>).name === 'string'
                        ? ((this.draftConfig.value as Record<string, unknown>).name as string).trim()
                        : '';
                const effectiveName =
                    this.isMaterialArchiveCategory() && rawDraftName ? rawDraftName : cur.name;

                const toSave: PresetItem<TStored> = {
                    ...cur,
                    name: effectiveName,
                    data: this.syncMaterialInnerName(serialized, effectiveName),
                    updatedAt: Date.now(),
                };
                settingsStore.savePreset(this.options.category, toSave, this.options.provider);
                const persisted = this.fetchPresetsList().find((p) => p.id === cur.id) ?? toSave;
                const savedDraft = this.syncMaterialDraftName(
                    this.cloneDraftValue(this.draftConfig.value),
                    persisted.name
                );

                if (cur.id === this.activePresetId.peek() || !targetId) {
                    this.currentPreset.value = persisted;
                    this.baselineSnapshot.value = this.cloneDraftValue(savedDraft);
                    this.draftConfig.value = savedDraft;
                    this.refreshPresets();
                    this.options.onPresetApplied?.(persisted, this.draftConfig.value);
                } else {
                    this.refreshPresets();
                }
                if (this.options.showToast) {
                    Toast.show('已成功保存修改', { level: 'success' });
                }
                return true;
            }

            case 'rename': {
                const cur = this.resolveTargetPreset(targetId);
                if (!cur) return false;

                const list = this.fetchPresetsList();
                const cleanNewName = await promptRenamePreset({
                    title: '重命名预设',
                    message: this.options.promptMessageForRename ?? '请输入预设新名称:',
                    placeholder: '请输入预设新名称',
                    current: cur,
                    existingPresets: list,
                });
                if (!cleanNewName) return false;

                const updated: PresetItem<TStored> = {
                    ...cur,
                    name: cleanNewName,
                    data: this.syncMaterialInnerName(cur.data, cleanNewName),
                    updatedAt: Date.now(),
                };
                settingsStore.savePreset(this.options.category, updated, this.options.provider);
                const persisted = this.fetchPresetsList().find((p) => p.id === cur.id) ?? updated;
                if (cur.id === this.activePresetId.peek() || !targetId) {
                    this.currentPreset.value = persisted;
                    if (this.isMaterialArchiveCategory()) {
                        this.baselineSnapshot.value = this.syncMaterialDraftName(
                            this.baselineSnapshot.value,
                            cleanNewName
                        );
                        this.draftConfig.value = this.syncMaterialDraftName(
                            this.draftConfig.value,
                            cleanNewName
                        );
                    }
                }
                this.refreshPresets();
                if (this.options.showToast) {
                    Toast.show('已重命名预设', { level: 'success' });
                }
                break;
            }

            case 'export': {
                const cur = this.resolveTargetPreset(targetId);
                if (!cur) return false;

                const serialized = this.serializeDraftValue(
                    this.draftConfig.value,
                    cur.data,
                    'export'
                );
                if (serialized === null) return false;

                const exportData = this.syncMaterialInnerName(serialized, cur.name);
                const prefix =
                    this.options.exportFilenamePrefix ??
                    `${this.options.provider || this.options.category}_preset_`;
                exportSinglePresetToFile(cur, exportData, prefix, {
                    category: this.options.category,
                    ...(this.options.provider ? { provider: this.options.provider } : {}),
                });
                break;
            }

            case 'exportAll': {
                const list = this.fetchPresetsList();
                const prefix =
                    this.options.exportFilenamePrefix ??
                    `${this.options.provider || this.options.category}_preset_`;
                const exported = exportPresetBundleToFile({
                    category: this.options.category,
                    provider: this.options.provider,
                    presets: list,
                    filenamePrefix: prefix,
                    emptyWarning: '当前分类下没有可导出的预设',
                    successMessage: (count) => `已批量导出 ${count} 项预设`,
                    showToast: this.options.showToast,
                });
                if (!exported) return false;
                break;
            }

            case 'reset': {
                if (this.options.confirmSwitchWhenDirty !== false && this.isDirty.value) {
                    const confirmed = await ConfirmDialog.confirm({
                        title: '重置修改确认',
                        message: '确定要放弃当前未保存的修改并恢复为激活预设初始值吗？',
                    });
                    if (!confirmed) return false;
                }
                this.discardDraft();
                if (this.options.showToast) {
                    Toast.show('已放弃未保存修改', { level: 'info' });
                }
                break;
            }

            case 'delete': {
                const targetIdToDelete = targetId ?? this.currentPreset.value?.id;
                if (!targetIdToDelete) return false;

                const currentList = this.fetchPresetsList();
                const res = await confirmAndDeletePreset({
                    targetId: targetIdToDelete,
                    currentList,
                    title: '删除预设确认',
                    confirmMessage: (name) => `确定要删除预设「${name}」吗？此操作无法撤销。`,
                    minRemaining:
                        this.options.minRemainingOnDelete ?? categoryMeta.minRemainingOnDelete,
                    minRemainingWarning:
                        this.options.minRemainingWarning ?? '至少保留一套基准预设，无法删除',
                    deleteFromStore: (id) =>
                        settingsStore.deletePreset(this.options.category, id, this.options.provider),
                    fetchRemaining: () => this.fetchPresetsList(),
                });
                if (!res.deleted) return false;

                const isDeletingActive = this.activePresetId.peek() === targetIdToDelete;
                const remaining = res.remaining;

                if (isDeletingActive) {
                    if (remaining.length > 0) {
                        this.applyActivePreset(remaining[0].id);
                    } else {
                        this.presets.value = [];
                        this.currentPreset.value = null;
                        this.activePresetId.value = '';
                        this.baselineSnapshot.value = this.cloneDraftValue(this.draftConfig.value);
                        if (this.selectionMode === 'store') {
                            this.options.setActiveId?.('');
                        }
                        this.options.onPresetApplied?.(null, this.draftConfig.value);
                    }
                } else {
                    this.presets.value = remaining;
                }

                this.options.onPresetDeleted?.(targetIdToDelete, remaining);
                if (this.options.showToast) {
                    Toast.show('已删除指定预设', { level: 'info' });
                }
                break;
            }
        }
        return true;
    }

    /**
     * 静默放弃当前未保存草稿，恢复为激活预设基线快照。
     */
    public discardDraft(): void {
        this.draftConfig.value = this.cloneDraftValue(this.baselineSnapshot.value);
        this.extraInvalidFields.value = new Set();
        this.options.onDraftChanged?.(this.draftConfig.value);
        this.options.onPresetApplied?.(this.currentPreset.value, this.draftConfig.value);
    }

    /** 标记控制器已释放，阻断在途异步导入回调写回状态 */
    public dispose(): void {
        this.isDisposed = true;
    }

    /**
     * 批量解析并导入一个或多个外部 JSON 预设文件（支持单预设及合集数组格式）。
     */
    public async handleImportFiles(files: File[]): Promise<void> {
        const categoryMeta = getPresetCategoryMeta(this.options.category);
        const fallbackName =
            this.options.defaultImportName || categoryMeta.defaultFallbackName;

        await runStandardPresetImport<Record<string, unknown>, TStored>({
            files,
            category: this.options.category,
            provider: this.options.provider,
            idPrefix: this.idPrefix,
            fallbackName,
            logTag: '[PresetController]',
            confirmTitle: '导入预设确认',
            confirmMessage:
                '当前预设存在未保存的修改，导入并切换新预设将放弃当前未保存修改。是否确定继续导入？',
            isDisposed: () => this.isDisposed,
            isDirty: () => this.isDirty.value,
            fetchExistingPresets: () => this.fetchPresetsList(),
            parseFile: this.options.parseBatchFile
                ? this.options.parseBatchFile
                : (rawText, file) => parsePresetBatchJson(rawText, file.name),
            validateCandidate: this.options.validateImportCandidate
                ? this.options.validateImportCandidate
                : (candidate) => validatePresetPayloadError(this.options.category, candidate.data),
            mapCommitData: (data, finalName) =>
                this.syncMaterialInnerName(sanitizeImportedObject(data) as TStored, finalName),
            onAfterCommit: (lastImportedId) => {
                this.refreshPresets();
                if (lastImportedId) {
                    this.applyActivePreset(lastImportedId);
                }
            },
            formatSingleSuccessToast: (name, summary) => {
                if (!this.options.showToast) return null;
                return this.options.formatImportToast
                    ? this.options.formatImportToast(name, summary)
                    : summary;
            },
        });
    }

    private generateUniqueId(): string {
        return generateUniquePresetId(
            this.fetchPresetsList().map((p) => p.id),
            this.idPrefix
        );
    }
}
