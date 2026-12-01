/**
 * 生图服务选项卡内嵌提示词预设与 ComfyUI 工作流预设资产管理状态模块 (`ProviderAssetPresetsManager`)。
 *
 * @remarks
 * 从 `ProviderTabState` 中抽离内嵌 `PromptPresetCard` / `WorkflowCard` 的信号派生、草稿脏检查与导入导出增删改查逻辑，
 * 并统一复用 `preset-crud-ops` 的弹窗命名与批量导入流程。
 */

import {
    signal,
    computed,
    effect,
    type Signal,
    type ReadonlySignal,
} from '@preact/signals';
import type {
    PresetItem,
    PromptPresetData,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../../config/constants';
import {
    AppValidationError,
    parsePresetBatchJson,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
    parseComfyWorkflowInput,
} from '../../domain';
import { settingsStore } from '../../store/settings-store';
import { isPlainObject } from '../../util/object-safety';
import type { PresetActionType } from '../composite/preset-toolbar';
import {
    arePromptCardDataEqual,
    clonePromptCardData,
    type PromptCardData,
    type PromptCardPresetItem,
} from '../composite/prompt-preset-card';
import type { WorkflowCardData, WorkflowCardPresetItem } from '../composite/workflow-card';
import { reportRuntimeError } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import {
    confirmAndDeletePreset,
    exportPresetBundleToFile,
    exportSinglePresetToFile,
    generateUniquePresetId,
    promptCreatePresetName,
    promptRenamePreset,
    runStandardPresetImport,
} from './preset-crud-ops';

export interface ProviderAssetPresetsHost {
    readonly provider: ProviderType;
    readonly getBoundPromptPresetId: () => string;
    readonly getBoundWorkflowPresetId: () => string;
    readonly onAssetDeleted: (
        category: 'prompts' | 'workflows',
        deletedId: string,
        remaining: PresetItem<unknown>[]
    ) => void;
}

function resolveInitialEditingId(
    presets: ReadonlyArray<{ id: string }>,
    candidateId: string,
    ignorePollingPlaceholder = false
): string {
    const trimmed = (candidateId || '').trim();
    if (
        trimmed &&
        (!ignorePollingPlaceholder || trimmed !== PROMPT_POLLING_PRESET_ID) &&
        presets.some((p) => p.id === trimmed)
    ) {
        return trimmed;
    }
    return presets[0]?.id || '';
}

export class ProviderAssetPresetsManager {
    private readonly host: ProviderAssetPresetsHost;
    private isDisposed = false;

    public readonly promptPresets: Signal<PresetItem<PromptPresetData>[]>;
    public readonly workflowPresets: Signal<PresetItem<WorkflowPresetData>[]>;

    /** 底部编辑区各自独立持有的选中预设 ID（与顶部生图配置绑定的预设解耦） */
    public readonly editingPromptPresetId: Signal<string>;
    public readonly editingWorkflowPresetId: Signal<string>;

    public readonly promptCardPresets: ReadonlySignal<PromptCardPresetItem[]>;
    public readonly workflowCardPresets: ReadonlySignal<WorkflowCardPresetItem[]>;

    public readonly promptDraft: Signal<PromptCardData>;
    public readonly isPromptDirty: ReadonlySignal<boolean>;
    public readonly workflowDraft: Signal<WorkflowCardData>;
    public readonly isWorkflowDirty: ReadonlySignal<boolean>;

    private readonly promptBaseline: Signal<PromptCardData>;
    private readonly workflowBaseline: Signal<WorkflowCardData>;
    public resolvedPromptPresetId = '';
    public resolvedWorkflowPresetId = '';

    private readonly disposePromptSyncEffect: () => void;
    private readonly disposeWorkflowSyncEffect: () => void;

    public constructor(host: ProviderAssetPresetsHost) {
        this.host = host;

        this.promptPresets = signal<PresetItem<PromptPresetData>[]>(
            settingsStore.getPresets<PromptPresetData>('prompts', host.provider)
        );
        this.workflowPresets = signal<PresetItem<WorkflowPresetData>[]>(
            settingsStore.getPresets<WorkflowPresetData>('workflows')
        );
        this.editingPromptPresetId = signal<string>(
            resolveInitialEditingId(this.promptPresets.peek(), host.getBoundPromptPresetId(), true)
        );
        this.editingWorkflowPresetId = signal<string>(
            resolveInitialEditingId(this.workflowPresets.peek(), host.getBoundWorkflowPresetId())
        );

        this.promptCardPresets = computed(() =>
            this.promptPresets.value.map((p) => ({
                id: p.id,
                name: p.name,
                data: {
                    positivePrefix: p.data?.positivePrefix || '',
                    positiveSuffix: p.data?.positiveSuffix || '',
                    negativePrompt: p.data?.negativePrompt || '',
                    loras: (p.data?.loras || []).map((l, idx) => ({
                        id: `lora_${p.id}_${idx}`,
                        enabled: l.enabled !== false,
                        modelName: l.modelName || '',
                        modelWeight: l.modelWeight ?? 0.8,
                        clipWeight: l.clipWeight ?? l.modelWeight ?? 0.8,
                        triggerWeight: l.triggerWeight ?? 1.0,
                        triggerMode: l.triggerMode === 'keyword' ? 'keyword' : 'always',
                        keywords: l.keywords ?? '',
                    })),
                },
            }))
        );

        this.workflowCardPresets = computed(() =>
            this.workflowPresets.value.map((w) => ({
                id: w.id,
                name: w.name,
                data: {
                    json: w.data?.workflow ? JSON.stringify(w.data.workflow, null, 2) : '{}',
                },
            }))
        );

        this.promptDraft = signal<PromptCardData>(clonePromptCardData());
        this.promptBaseline = signal<PromptCardData>(clonePromptCardData());
        this.isPromptDirty = computed(
            () => !arePromptCardDataEqual(this.promptDraft.value, this.promptBaseline.value)
        );

        this.workflowDraft = signal<WorkflowCardData>({ json: '{}' });
        this.workflowBaseline = signal<WorkflowCardData>({ json: '{}' });
        this.isWorkflowDirty = computed(
            () => this.workflowDraft.value.json !== this.workflowBaseline.value.json
        );

        this.disposePromptSyncEffect = effect(() => {
            const presets = this.promptCardPresets.value;
            const requestedId = this.editingPromptPresetId.value;
            let targetId = requestedId;
            let found = presets.find((p) => p.id === targetId);
            if (!found && presets.length > 0) {
                targetId = presets[0].id;
                found = presets[0];
            }
            const resolvedId = targetId || '';
            const wasDirty = !arePromptCardDataEqual(
                this.promptDraft.peek(),
                this.promptBaseline.peek()
            );
            if (found && wasDirty && resolvedId === this.resolvedPromptPresetId) {
                return;
            }
            this.resolvedPromptPresetId = resolvedId;
            const nextData = clonePromptCardData(found?.data);
            this.promptBaseline.value = clonePromptCardData(nextData);
            this.promptDraft.value = nextData;
        });

        this.disposeWorkflowSyncEffect = effect(() => {
            const presets = this.workflowCardPresets.value;
            const requestedId = this.editingWorkflowPresetId.value;
            let targetId = requestedId;
            let found = presets.find((w) => w.id === targetId);
            if (!found && presets.length > 0) {
                targetId = presets[0].id;
                found = presets[0];
            }
            const resolvedId = targetId || '';
            const wasDirty =
                this.workflowDraft.peek().json !== this.workflowBaseline.peek().json;
            if (
                found?.data?.json !== undefined &&
                wasDirty &&
                resolvedId === this.resolvedWorkflowPresetId
            ) {
                return;
            }
            this.resolvedWorkflowPresetId = resolvedId;
            const nextJson = found?.data?.json ?? '{}';
            this.workflowBaseline.value = { json: nextJson };
            this.workflowDraft.value = { json: nextJson };
        });
    }

    public updatePromptDraft(data: PromptCardData): void {
        this.promptDraft.value = clonePromptCardData(data);
    }

    public discardPromptDraft(): void {
        this.promptDraft.value = clonePromptCardData(this.promptBaseline.value);
    }

    public updateWorkflowDraft(data: WorkflowCardData): void {
        this.workflowDraft.value = { json: data.json };
    }

    public discardWorkflowDraft(): void {
        this.workflowDraft.value = { json: this.workflowBaseline.value.json };
    }

    public refreshAssetPools(): void {
        this.promptPresets.value = settingsStore.getPresets<PromptPresetData>(
            'prompts',
            this.host.provider
        );
        this.workflowPresets.value = settingsStore.getPresets<WorkflowPresetData>('workflows');
        this.ensureValidEditingSelections();
    }

    /** 校验底部编辑区当前选中的预设 ID 在池中是否依然有效（如被外部删除或清空后重建时自动修复） */
    public ensureValidEditingSelections(): void {
        const prompts = this.promptPresets.peek();
        const curPrompt = this.editingPromptPresetId.peek();
        if (!curPrompt || !prompts.some((p) => p.id === curPrompt)) {
            this.editingPromptPresetId.value = resolveInitialEditingId(
                prompts,
                this.host.getBoundPromptPresetId(),
                true
            );
        }

        const workflows = this.workflowPresets.peek();
        const curWf = this.editingWorkflowPresetId.peek();
        if (!curWf || !workflows.some((w) => w.id === curWf)) {
            this.editingWorkflowPresetId.value = resolveInitialEditingId(
                workflows,
                this.host.getBoundWorkflowPresetId()
            );
        }
    }

    /** 当顶部生图参数预设发生切换时，仅同步无未保存草稿的底部编辑区，避免污染生图绑定 */
    public syncEditingSelectionFromBindings(
        boundPromptId: string,
        boundWorkflowId: string
    ): void {
        const prompts = this.promptPresets.peek();
        if (!this.isPromptDirty.peek()) {
            const trimmedPrompt = (boundPromptId || '').trim();
            if (
                trimmedPrompt &&
                trimmedPrompt !== PROMPT_POLLING_PRESET_ID &&
                prompts.some((p) => p.id === trimmedPrompt)
            ) {
                this.editingPromptPresetId.value = trimmedPrompt;
            } else if (
                !this.editingPromptPresetId.peek() ||
                !prompts.some((p) => p.id === this.editingPromptPresetId.peek())
            ) {
                this.editingPromptPresetId.value = prompts[0]?.id || '';
            }
        }

        const workflows = this.workflowPresets.peek();
        if (!this.isWorkflowDirty.peek()) {
            const trimmedWf = (boundWorkflowId || '').trim();
            if (trimmedWf && workflows.some((w) => w.id === trimmedWf)) {
                this.editingWorkflowPresetId.value = trimmedWf;
            } else if (
                !this.editingWorkflowPresetId.peek() ||
                !workflows.some((w) => w.id === this.editingWorkflowPresetId.peek())
            ) {
                this.editingWorkflowPresetId.value = workflows[0]?.id || '';
            }
        }
    }

    /** 将底部提示词卡片聚焦到指定预设 ID（供预设管理总览「前往编辑」跳转定位） */
    public focusPromptPreset(id: string): boolean {
        const trimmed = (id || '').trim();
        if (!trimmed || trimmed === PROMPT_POLLING_PRESET_ID) return false;
        this.refreshAssetPools();
        if (!this.promptPresets.peek().some((p) => p.id === trimmed)) {
            return false;
        }
        this.editingPromptPresetId.value = trimmed;
        return true;
    }

    /** 将底部工作流卡片聚焦到指定工作流 ID（供预设管理总览「前往编辑」跳转定位） */
    public focusWorkflowPreset(id: string): boolean {
        const trimmed = (id || '').trim();
        if (!trimmed) return false;
        this.refreshAssetPools();
        if (!this.workflowPresets.peek().some((w) => w.id === trimmed)) {
            return false;
        }
        this.editingWorkflowPresetId.value = trimmed;
        return true;
    }

    private async runAssetPresetAction<TData>(
        cfg: {
            category: 'prompts' | 'workflows';
            providerScope?: string;
            editingIdSignal: Signal<string>;
            idPrefix: string;
            label: string;
            filePrefix: string;
            buildSaveData: (existing: TData) => TData | null;
            buildExportData?: (existing: TData) => TData | null;
            buildNewData: () => TData;
            buildCloneData: () => TData | null;
        },
        action: PresetActionType,
        id: string
    ): Promise<boolean> {
        const { category, providerScope, editingIdSignal, idPrefix, label, filePrefix } = cfg;

        if (action === 'select') {
            editingIdSignal.value = id;
        } else if (action === 'save') {
            const cur = settingsStore.getPreset<TData>(category, id, providerScope);
            if (!cur) return false;
            const nextData = cfg.buildSaveData(cur.data);
            if (nextData === null) return false;
            const updated: PresetItem<TData> = {
                ...cur,
                data: nextData,
                updatedAt: Date.now(),
            };
            settingsStore.savePreset(category, updated, providerScope);
            Toast.show(`${label} "${updated.name}" 已保存`, { level: 'success' });
        } else if (action === 'new' || action === 'saveAs') {
            const list = settingsStore.getPresets<TData>(category, providerScope);
            const cur = id ? settingsStore.getPreset<TData>(category, id, providerScope) : undefined;
            const defaultName = cur ? `${cur.name} (副本)` : `新建${label}`;
            const newName = await promptCreatePresetName({
                title: `新建 / 另存为${label}`,
                message: `请输入新${label}名称:`,
                defaultValue: defaultName,
                placeholder: `请输入${label}名称`,
                existingPresets: list,
            });
            if (!newName) return false;

            const resolvedData = cur ? cfg.buildCloneData() : cfg.buildNewData();
            if (resolvedData === null) return false;

            const newId = generateUniquePresetId(
                list.map((p) => p.id),
                idPrefix
            );
            const item: PresetItem<TData> = {
                id: newId,
                name: newName,
                data: resolvedData,
                updatedAt: Date.now(),
            };
            settingsStore.savePreset(category, item, providerScope);
            editingIdSignal.value = newId;
            Toast.show(`已创建${label}: ${item.name}`, { level: 'success' });
        } else if (action === 'rename') {
            const cur = settingsStore.getPreset<TData>(category, id, providerScope);
            if (!cur) return false;

            const list = settingsStore.getPresets<TData>(category, providerScope);
            const newName = await promptRenamePreset({
                title: `重命名${label}`,
                message: `请输入${label}新名称:`,
                placeholder: `请输入${label}新名称`,
                current: cur,
                existingPresets: list,
            });
            if (!newName) return false;

            const updated: PresetItem<TData> = {
                ...cur,
                name: newName,
                updatedAt: Date.now(),
            };
            settingsStore.savePreset(category, updated, providerScope);
            Toast.show(`已重命名${label}为 "${updated.name}"`, { level: 'success' });
        } else if (action === 'export') {
            const cur = settingsStore.getPreset<TData>(category, id, providerScope);
            if (!cur) return false;
            const exportData = cfg.buildExportData ? cfg.buildExportData(cur.data) : cur.data;
            if (exportData === null) return false;
            exportSinglePresetToFile(cur, exportData, filePrefix, {
                category,
                ...(providerScope ? { provider: providerScope as ProviderType } : {}),
            });
        } else if (action === 'exportAll') {
            const list = settingsStore.getPresets<TData>(category, providerScope);
            const exported = exportPresetBundleToFile({
                category,
                provider: providerScope as ProviderType | undefined,
                presets: list,
                filenamePrefix: filePrefix,
                emptyWarning: `当前没有可导出的${label}`,
                successMessage: (count) => `已批量导出 ${count} 项${label}`,
            });
            if (!exported) return false;
        } else if (action === 'delete') {
            const list = settingsStore.getPresets<TData>(category, providerScope);
            const res = await confirmAndDeletePreset({
                targetId: id,
                currentList: list,
                title: `删除${label}确认`,
                confirmMessage: (name) => `确定要删除${label}「${name}」吗？此操作无法撤销。`,
                minRemaining: 1,
                minRemainingWarning: `至少保留一套${label}，无法删除`,
                deleteFromStore: (targetId) =>
                    settingsStore.deletePreset(category, targetId, providerScope),
                fetchRemaining: () => settingsStore.getPresets<TData>(category, providerScope),
            });
            if (!res.deleted) return false;

            if (editingIdSignal.peek() === id) {
                editingIdSignal.value = res.remaining[0]?.id || '';
            }
            this.host.onAssetDeleted(category, id, res.remaining);
            Toast.show(`${label}已删除`, { level: 'info' });
        } else if (action === 'reset') {
            Toast.show('已放弃未保存修改', { level: 'info' });
        }

        this.refreshAssetPools();
        return true;
    }

    public async handlePromptAssetAction(
        action: PresetActionType,
        pId: string,
        data?: PromptCardData
    ): Promise<boolean> {
        const effectiveData = data ?? this.promptDraft.value;
        if (action === 'save' && !effectiveData) {
            return false;
        }
        if (action === 'reset') {
            this.discardPromptDraft();
        }
        const buildPromptData = (
            src?: PromptCardData,
            existing?: PromptPresetData
        ): PromptPresetData => ({
            ...existing,
            positivePrefix: src?.positivePrefix || '',
            positiveSuffix: src?.positiveSuffix || '',
            negativePrompt: src?.negativePrompt || '',
            loras: (src?.loras || [])
                .filter((l) => Boolean(l.modelName?.trim()))
                .map((l) => ({
                    modelName: l.modelName.trim(),
                    modelWeight: l.modelWeight,
                    clipWeight: l.clipWeight,
                    triggerWeight: l.triggerWeight,
                    enabled: l.enabled,
                    triggerMode: l.triggerMode === 'keyword' ? 'keyword' : 'always',
                    keywords: l.keywords ?? '',
                })),
        });

        const ok = await this.runAssetPresetAction<PromptPresetData>(
            {
                category: 'prompts',
                providerScope: this.host.provider,
                editingIdSignal: this.editingPromptPresetId,
                idPrefix: 'prompt_',
                label: '提示词预设',
                filePrefix: 'prompt_preset_',
                buildSaveData: (existing) => buildPromptData(effectiveData, existing),
                buildExportData: (existing) =>
                    effectiveData ? buildPromptData(effectiveData, existing) : existing,
                buildNewData: () => ({
                    positivePrefix: '',
                    positiveSuffix: '',
                    negativePrompt: '',
                    loras: [],
                }),
                buildCloneData: () => buildPromptData(effectiveData),
            },
            action,
            pId
        );
        if (ok && (action === 'save' || action === 'saveAs')) {
            const committed = clonePromptCardData(effectiveData);
            this.promptBaseline.value = clonePromptCardData(committed);
            this.promptDraft.value = committed;
        }
        return ok;
    }

    public async handlePromptImportFiles(files: File[]): Promise<void> {
        await runStandardPresetImport<PromptPresetData & Record<string, unknown>>({
            files,
            category: 'prompts',
            provider: this.host.provider,
            idPrefix: 'prompt_',
            fallbackName: '导入的提示词预设',
            logTag: '[ProviderTabState]',
            confirmTitle: '导入提示词预设确认',
            confirmMessage:
                '当前提示词预设存在未保存的修改，导入并切换新预设将放弃当前未保存修改。是否确定继续导入？',
            isDisposed: () => this.isDisposed,
            isDirty: () => this.isPromptDirty.value,
            parseFile: (rawText, f) => {
                const { candidates, skippedErrors } = parsePresetBatchJson(rawText, f.name);
                const results: Array<{
                    name: string;
                    data: PromptPresetData & Record<string, unknown>;
                }> = [];
                const promptErrors: AppValidationError[] = [...skippedErrors];
                for (const candidate of candidates) {
                    const errVal = validatePresetPayloadError('prompts', candidate.data);
                    if (errVal) {
                        promptErrors.push(errVal);
                        continue;
                    }
                    results.push({
                        name: candidate.name,
                        data: candidate.data as PromptPresetData & Record<string, unknown>,
                    });
                }
                return { candidates: results, skippedErrors: promptErrors };
            },
            mapCommitData: (data) => sanitizeImportedObject(data),
            onAfterCommit: (lastImportedId) => {
                this.refreshAssetPools();
                if (lastImportedId) {
                    this.editingPromptPresetId.value = lastImportedId;
                }
            },
            formatSingleSuccessToast: (name) => `已成功导入提示词预设: ${name}`,
        });
    }

    public async handleWorkflowAssetAction(
        action: PresetActionType,
        wfId: string,
        data?: WorkflowCardData
    ): Promise<boolean> {
        const effectiveData = data ?? this.workflowDraft.value;
        if (action === 'save' && effectiveData?.json === undefined) {
            return false;
        }
        if (action === 'reset') {
            this.discardWorkflowDraft();
        }
        const ok = await this.runAssetPresetAction<WorkflowPresetData>(
            {
                category: 'workflows',
                editingIdSignal: this.editingWorkflowPresetId,
                idPrefix: 'workflow_',
                label: '工作流预设',
                filePrefix: 'workflow_preset_',
                buildSaveData: (existing) => {
                    const res = parseComfyWorkflowInput(effectiveData!.json);
                    if (!res.ok) {
                        reportRuntimeError(
                            '[ProviderTabState] 工作流保存解析失败:',
                            '工作流保存失败：配置格式无效，详情见日志',
                            res.error,
                            'warn'
                        );
                        return null;
                    }
                    return { ...existing, workflow: res.workflow };
                },
                buildExportData: (existing) => {
                    if (effectiveData?.json === undefined) return existing;
                    const res = parseComfyWorkflowInput(effectiveData.json);
                    if (!res.ok) {
                        reportRuntimeError(
                            '[ProviderTabState] 工作流导出解析失败:',
                            '工作流导出失败：配置格式无效，详情见日志',
                            res.error,
                            'warn'
                        );
                        return null;
                    }
                    return { ...existing, workflow: res.workflow };
                },
                buildNewData: () => ({ workflow: {} }),
                buildCloneData: () => {
                    if (!effectiveData?.json) return { workflow: {} };
                    const res = parseComfyWorkflowInput(effectiveData.json);
                    if (!res.ok) {
                        reportRuntimeError(
                            '[ProviderTabState] 工作流另存解析失败:',
                            '工作流另存失败：配置格式无效，详情见日志',
                            res.error,
                            'warn'
                        );
                        return null;
                    }
                    return { workflow: res.workflow };
                },
            },
            action,
            wfId
        );
        if (
            ok &&
            effectiveData?.json !== undefined &&
            (action === 'save' || action === 'saveAs')
        ) {
            this.workflowBaseline.value = { json: effectiveData.json };
            this.workflowDraft.value = { json: effectiveData.json };
        }
        return ok;
    }

    public async handleWorkflowImportFiles(files: File[]): Promise<void> {
        await runStandardPresetImport<WorkflowPresetData & Record<string, unknown>>({
            files,
            category: 'workflows',
            idPrefix: 'workflow_',
            fallbackName: '导入的工作流预设',
            logTag: '[ProviderTabState]',
            confirmTitle: '导入工作流预设确认',
            confirmMessage:
                '当前工作流预设存在未保存的修改，导入并切换新预设将放弃当前未保存修改。是否确定继续导入？',
            isDisposed: () => this.isDisposed,
            isDirty: () => this.isWorkflowDirty.value,
            parseFile: (rawText, f) => {
                let parsed: unknown;
                try {
                    parsed = JSON.parse(rawText);
                } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : String(err);
                    throw new AppValidationError('工作流文件非有效 JSON 格式', msg);
                }
                const rawList: unknown[] | null = Array.isArray(parsed)
                    ? parsed
                    : isPlainObject(parsed) && Array.isArray(parsed.presets)
                      ? parsed.presets
                      : null;

                if (rawList) {
                    const results: Array<{
                        name: string;
                        data: WorkflowPresetData & Record<string, unknown>;
                    }> = [];
                    const wfErrors: AppValidationError[] = [];
                    rawList.forEach((entry, idx) => {
                        const res = parseComfyWorkflowInput(entry, { requireNodes: true });
                        if (res.ok) {
                            results.push({
                                name:
                                    res.extractedName ||
                                    `${stripJsonExtension(f.name) || '导入的工作流'} (${idx + 1})`,
                                data: {
                                    ...(res.extraData || {}),
                                    workflow: res.workflow,
                                },
                            });
                        } else {
                            wfErrors.push(new AppValidationError(res.error));
                        }
                    });
                    if (results.length === 0 && wfErrors.length === 0) {
                        throw new AppValidationError('合集文件中未包含有效的工作流预设');
                    }
                    return { candidates: results, skippedErrors: wfErrors };
                }

                const res = parseComfyWorkflowInput(parsed, { requireNodes: true });
                if (!res.ok) {
                    throw new AppValidationError(res.error);
                }
                const resolvedName =
                    res.extractedName || stripJsonExtension(f.name) || '导入的工作流预设';
                return {
                    candidates: [
                        {
                            name: resolvedName,
                            data: {
                                ...(res.extraData || {}),
                                workflow: res.workflow,
                            },
                        },
                    ],
                };
            },
            mapCommitData: (data) => sanitizeImportedObject(data),
            onAfterCommit: (lastImportedId) => {
                this.refreshAssetPools();
                if (lastImportedId) {
                    this.editingWorkflowPresetId.value = lastImportedId;
                }
            },
            formatSingleSuccessToast: (name) => `已成功导入工作流预设: ${name}`,
        });
    }

    public dispose(): void {
        this.isDisposed = true;
        this.disposePromptSyncEffect();
        this.disposeWorkflowSyncEffect();
    }
}
