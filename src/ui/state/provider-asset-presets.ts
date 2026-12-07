/**
 * 生图服务选项卡内嵌提示词预设与 ComfyUI 工作流预设资产管理状态模块 (`ProviderAssetPresetsManager`)。
 *
 * @remarks
 * 基于支持局部独立选中态与双向草稿适配的 `PresetController` 托管 `PromptPresetCard` 与 `WorkflowCard`：
 * 1. 两张底部卡片均以 `selectionMode: 'local'` 运行，切选、新建或导入仅切换编辑器焦点，不改写顶部生图绑定；
 * 2. 所有增删改查、脏状态比对、命名协商与批量导入统一复用 `PresetController` 能力，仅保留卡片视图转换与删除引用联动。
 */

import { computed, type Signal, type ReadonlySignal } from '@preact/signals';
import type {
    PresetItem,
    PromptPresetData,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../../config/constants';
import {
    parseComfyWorkflowBatchJson,
    parseComfyWorkflowInput,
} from '../../domain';
import type { PresetActionType } from '../composite/preset-toolbar';
import {
    arePromptCardDataEqual,
    clonePromptCardData,
    type PromptCardData,
    type PromptCardPresetItem,
} from '../composite/prompt-preset-card';
import type { WorkflowCardData, WorkflowCardPresetItem } from '../composite/workflow-card';
import { reportRuntimeError } from '../feedback/error-feedback';
import { PresetController } from './preset-controller';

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

function hydratePromptCardData(
    stored: PromptPresetData | undefined,
    preset: PresetItem<PromptPresetData>
): PromptCardData {
    return {
        positivePrefix: stored?.positivePrefix || '',
        positiveSuffix: stored?.positiveSuffix || '',
        negativePrompt: stored?.negativePrompt || '',
        loras: (stored?.loras || []).map((l, idx) => ({
            id: `lora_${preset.id}_${idx}`,
            enabled: l.enabled !== false,
            modelName: l.modelName || '',
            modelWeight: l.modelWeight ?? 0.8,
            clipWeight: l.clipWeight ?? l.modelWeight ?? 0.8,
            triggerWeight: l.triggerWeight ?? 1.0,
            triggerMode: l.triggerMode === 'keyword' ? 'keyword' : 'always',
            keywords: l.keywords ?? '',
        })),
    };
}

function buildPromptPresetFromCard(
    src?: PromptCardData,
    existing?: PromptPresetData
): PromptPresetData {
    return {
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
    };
}

function sanitizePromptCardDraft(draft?: PromptCardData): PromptCardData {
    return clonePromptCardData({
        ...(draft ?? {}),
        loras: (draft?.loras || [])
            .filter((l) => Boolean(l.modelName?.trim()))
            .map((l) => ({
                ...l,
                modelName: l.modelName.trim(),
            })),
    });
}

function resolveInitialEditingId<T>(
    presets: ReadonlyArray<PresetItem<T>>,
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

function parseWorkflowOrReport(jsonText: string, actionLabel: string): Record<string, unknown> | null {
    const res = parseComfyWorkflowInput(jsonText);
    if (!res.ok) {
        reportRuntimeError(
            `[ProviderAssetPresetsManager] ${actionLabel}解析失败:`,
            `${actionLabel}失败：配置格式无效，详情见日志`,
            res.error,
            'warn'
        );
        return null;
    }
    return res.workflow;
}

export class ProviderAssetPresetsManager {
    private readonly host: ProviderAssetPresetsHost;
    private readonly promptController: PresetController<PromptPresetData, PromptCardData>;
    private readonly workflowController: PresetController<WorkflowPresetData, WorkflowCardData>;

    public readonly promptPresets: Signal<PresetItem<PromptPresetData>[]>;
    public readonly workflowPresets: Signal<PresetItem<WorkflowPresetData>[]>;
    public readonly editingPromptPresetId: Signal<string>;
    public readonly editingWorkflowPresetId: Signal<string>;
    public readonly promptCardPresets: ReadonlySignal<PromptCardPresetItem[]>;
    public readonly workflowCardPresets: ReadonlySignal<WorkflowCardPresetItem[]>;
    public readonly promptDraft: Signal<PromptCardData>;
    public readonly isPromptDirty: ReadonlySignal<boolean>;
    public readonly workflowDraft: Signal<WorkflowCardData>;
    public readonly isWorkflowDirty: ReadonlySignal<boolean>;

    public constructor(host: ProviderAssetPresetsHost) {
        this.host = host;

        this.promptController = new PresetController<PromptPresetData, PromptCardData>({
            category: 'prompts',
            provider: host.provider,
            selectionMode: 'local',
            idPrefix: 'prompt_',
            promptMessageForNew: '请输入新提示词预设名称:',
            defaultNewName: '新建提示词预设',
            promptMessageForSaveAs: '请输入新提示词预设名称:',
            promptMessageForRename: '请输入提示词预设新名称:',
            defaultImportName: '导入的提示词预设',
            exportFilenamePrefix: 'prompt_preset_',
            minRemainingOnDelete: 1,
            minRemainingWarning: '至少保留一套提示词预设，无法删除',
            confirmSwitchWhenDirty: false,
            showToast: true,
            getActiveId: () => host.getBoundPromptPresetId(),
            resolveFallbackId: (list, candidateId) =>
                resolveInitialEditingId(list, candidateId || host.getBoundPromptPresetId(), true),
            emptyDraft: () => clonePromptCardData(),
            cloneDraft: (draft) => clonePromptCardData(draft),
            hydrateDraft: (stored, preset) => hydratePromptCardData(stored, preset),
            serializeDraft: (draft, existing, action) =>
                action === 'new'
                    ? {
                          positivePrefix: '',
                          positiveSuffix: '',
                          negativePrompt: '',
                          loras: [],
                      }
                    : buildPromptPresetFromCard(draft, existing),
            evaluateDirtyFields: (draft, base) =>
                arePromptCardDataEqual(draft, base) ? new Set() : new Set(['prompt']),
            formatImportToast: (name) => `已成功导入提示词预设: ${name}`,
            onPresetDeleted: (deletedId, remaining) =>
                host.onAssetDeleted('prompts', deletedId, remaining as PresetItem<unknown>[]),
        });

        this.workflowController = new PresetController<WorkflowPresetData, WorkflowCardData>({
            category: 'workflows',
            selectionMode: 'local',
            idPrefix: 'workflow_',
            promptMessageForNew: '请输入新工作流预设名称:',
            defaultNewName: '新建工作流预设',
            promptMessageForSaveAs: '请输入新工作流预设名称:',
            promptMessageForRename: '请输入工作流预设新名称:',
            defaultImportName: '导入的工作流预设',
            exportFilenamePrefix: 'workflow_preset_',
            minRemainingOnDelete: 1,
            minRemainingWarning: '至少保留一套工作流预设，无法删除',
            confirmSwitchWhenDirty: false,
            showToast: true,
            getActiveId: () => host.getBoundWorkflowPresetId(),
            resolveFallbackId: (list, candidateId) =>
                resolveInitialEditingId(list, candidateId || host.getBoundWorkflowPresetId()),
            emptyDraft: () => ({ json: '{}' }),
            cloneDraft: (draft) => ({ json: draft.json }),
            hydrateDraft: (stored) => ({
                json: stored?.workflow ? JSON.stringify(stored.workflow, null, 2) : '{}',
            }),
            serializeDraft: (draft, existing, action) => {
                if (action === 'new') {
                    return { workflow: {} };
                }
                if (action === 'saveAs') {
                    if (!draft?.json) return { workflow: {} };
                    const wf = parseWorkflowOrReport(draft.json, '工作流另存');
                    return wf ? { workflow: wf } : null;
                }
                if (action === 'export') {
                    if (draft?.json === undefined) return existing ?? { workflow: {} };
                    const wf = parseWorkflowOrReport(draft.json, '工作流导出');
                    return wf ? { ...existing, workflow: wf } : null;
                }
                const wf = parseWorkflowOrReport(draft.json, '工作流保存');
                return wf ? { ...existing, workflow: wf } : null;
            },
            evaluateDirtyFields: (draft, base) =>
                draft.json !== base.json ? new Set(['json']) : new Set(),
            parseBatchFile: (rawText, file) => parseComfyWorkflowBatchJson(rawText, file.name),
            validateImportCandidate: () => null,
            formatImportToast: (name) => `已成功导入工作流预设: ${name}`,
            onPresetDeleted: (deletedId, remaining) =>
                host.onAssetDeleted('workflows', deletedId, remaining as PresetItem<unknown>[]),
        });

        this.promptPresets = this.promptController.presets;
        this.workflowPresets = this.workflowController.presets;
        this.editingPromptPresetId = this.promptController.activePresetId;
        this.editingWorkflowPresetId = this.workflowController.activePresetId;
        this.promptDraft = this.promptController.draftConfig;
        this.isPromptDirty = this.promptController.isDirty;
        this.workflowDraft = this.workflowController.draftConfig;
        this.isWorkflowDirty = this.workflowController.isDirty;

        this.promptCardPresets = computed(() =>
            this.promptPresets.value.map((p) => ({
                id: p.id,
                name: p.name,
                data: hydratePromptCardData(p.data, p),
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
    }

    public get resolvedPromptPresetId(): string {
        return this.promptController.activePresetId.peek();
    }

    public get resolvedWorkflowPresetId(): string {
        return this.workflowController.activePresetId.peek();
    }

    public updatePromptDraft(data: PromptCardData): void {
        this.promptController.replaceDraft(clonePromptCardData(data));
    }

    public discardPromptDraft(): void {
        this.promptController.discardDraft();
    }

    public updateWorkflowDraft(data: WorkflowCardData): void {
        this.workflowController.replaceDraft({ json: data.json });
    }

    public discardWorkflowDraft(): void {
        this.workflowController.discardDraft();
    }

    public refreshAssetPools(): void {
        this.promptController.ensureValidSelection(this.host.getBoundPromptPresetId());
        this.workflowController.ensureValidSelection(this.host.getBoundWorkflowPresetId());
    }

    /** 校验底部编辑区当前选中的预设 ID 在池中是否依然有效 */
    public ensureValidEditingSelections(): void {
        this.refreshAssetPools();
    }

    /** 当顶部生图参数预设发生切换时，仅同步无未保存草稿的底部编辑区，避免污染生图绑定 */
    public syncEditingSelectionFromBindings(
        boundPromptId: string,
        boundWorkflowId: string
    ): void {
        this.promptController.syncSelectionIfClean(boundPromptId);
        this.workflowController.syncSelectionIfClean(boundWorkflowId);
    }

    /** 将底部提示词卡片聚焦到指定预设 ID（供预设管理总览「前往编辑」跳转定位） */
    public focusPromptPreset(id: string): boolean {
        const trimmed = (id || '').trim();
        if (!trimmed || trimmed === PROMPT_POLLING_PRESET_ID) return false;
        return this.promptController.focusPreset(trimmed);
    }

    /** 将底部工作流卡片聚焦到指定工作流 ID（供预设管理总览「前往编辑」跳转定位） */
    public focusWorkflowPreset(id: string): boolean {
        return this.workflowController.focusPreset(id);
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
        if (data !== undefined && (action === 'save' || action === 'saveAs' || action === 'export')) {
            this.promptController.replaceDraft(effectiveData);
        }
        if (action === 'save' || action === 'saveAs') {
            this.promptController.replaceDraft(sanitizePromptCardDraft(effectiveData));
        }
        return await this.promptController.handleAction(
            action,
            action === 'select' ? pId : pId || undefined
        );
    }

    public async handlePromptImportFiles(files: File[]): Promise<void> {
        await this.promptController.handleImportFiles(files);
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
        if (data !== undefined && (action === 'save' || action === 'saveAs' || action === 'export')) {
            this.workflowController.replaceDraft({ json: effectiveData.json });
        }
        return await this.workflowController.handleAction(
            action,
            action === 'select' ? wfId : wfId || undefined
        );
    }

    public async handleWorkflowImportFiles(files: File[]): Promise<void> {
        await this.workflowController.handleImportFiles(files);
    }

    public dispose(): void {
        this.promptController.dispose();
        this.workflowController.dispose();
    }
}
