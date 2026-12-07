/**
 * 生图服务选项卡通用状态控制器 (ProviderTabState)。
 *
 * @remarks
 * 作为统一门面组合 `PresetController<DrawingPresetData>`、`ProviderConnectionSync` 与 `ProviderAssetPresetsManager`，
 * 封装 ComfyUI、SD-WebUI、NovelAI、OpenAI 兼容、Google Gemini 与 xAI Grok 各生图服务视图的数据状态与交互逻辑：
 * 1. 管理当前服务商的生图参数预设草稿与脏状态；
 * 2. 委托 `ProviderConnectionSync` 维护服务通信配置 (serverUrl / apiKey / serviceId)、连通性检测与服务端资产同步；
 * 3. 响应式派生主模型、VAE、提示词预设、ComfyUI 工作流预设的下拉选项，自动对缺失引用打上失效标记；
 * 4. 委托 `ProviderAssetPresetsManager` 处理内嵌提示词预设管理器与工作流管理器的增删改查联动。
 */

import { computed, type Signal, type ReadonlySignal } from '@preact/signals';
import type {
    DrawingPresetData,
    PresetItem,
    PromptPollingPoolItem,
    PromptPresetData,
    ProviderHealthResult,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import { PROMPT_POLLING_PRESET_ID } from '../../config/constants';
import { resolvePromptPollingCandidates } from '../../pipeline/prompt-pipeline';
import { settingsStore } from '../../store/settings-store';
import { matchAssetText } from '../../util/asset-matcher';
import { eventBus } from '../../util/event-bus';
import type { AssetFetchResult, ConnectionCardData } from '../composite/connection-card';
import type { PresetActionType } from '../composite/preset-toolbar';
import type { PromptCardData, PromptCardPresetItem } from '../composite/prompt-preset-card';
import type { WorkflowCardData, WorkflowCardPresetItem } from '../composite/workflow-card';
import type { Disposable, SelectOptGroup, SelectOption } from '../types';
import { PresetController } from './preset-controller';
import { ProviderAssetPresetsManager } from './provider-asset-presets';
import { ProviderConnectionSync } from './provider-connection-sync';

export interface ProviderTabStateOptions {
    /** 提供商类型标识 */
    provider: ProviderType;
    /** 默认服务端地址 */
    defaultServerUrl: string;
    /** 默认服务商模板 ID（如 openai-official） */
    defaultServiceId?: string;
    /** 新建预设弹窗提示语 */
    promptMessageForNew?: string;
    /** 新建预设默认名称 */
    defaultNewName?: string;
    /** 新建预设 ID 前缀 */
    idPrefix?: string;
    /** 初始内置模型选项（如 NovelAI / OpenAI / Gemini / Grok 预置模型列表） */
    defaultModels?: SelectOption[];
    /** 根据当前服务连接配置动态派生内置模型列表（优先于 defaultModels） */
    getDefaultModels?: (connection: ConnectionCardData) => SelectOption[];
    /** 当前预设列表为空时，新建预设所使用的初始干净草稿模板 */
    defaultDraftTemplate?: () => DrawingPresetData;
    /**
     * 启用按服务商独立保存的连接信息与资产缓存。
     * - fixedUrls: 地址由服务商固定的服务商（键为 serviceId，值为固定地址）
     * - defaultUrls: 目标服务商尚未保存自定义地址时预填的默认地址
     */
    serviceProfiles?: {
        fixedUrls?: Record<string, string>;
        defaultUrls?: Record<string, string>;
    };
    /** 初始内置 VAE 选项 */
    defaultVaes?: SelectOption[];
    /** 初始内置采样器选项 */
    defaultSamplers?: SelectOption[];
    /** 初始内置调度器选项 */
    defaultSchedulers?: SelectOption[];
    /** 是否校验 ComfyUI 工作流绑定 ID（txt2imgWorkflowId / inpaintPresetId） */
    checkWorkflowBindings?: boolean;
    /** 新建预设前的必填项校验 */
    validateRequired?: (draft: DrawingPresetData) => string[];
    /** 预设动作前置拦截校验（如 OpenAI 自定义 JSON 语法检查） */
    canPerformAction?: (
        action: PresetActionType,
        draft: DrawingPresetData
    ) => { allowed: boolean; message?: string };
    /** 自定义脏字段集计算函数 */
    evaluateDirtyFields?: (draft: DrawingPresetData, baseline: DrawingPresetData) => Set<string>;
    /** 预设应用或切换回调 */
    onPresetApplied?: (preset: PresetItem<DrawingPresetData> | null, draft: DrawingPresetData) => void;
    /** 草稿数据变更回调 */
    onDraftChanged?: (draft: DrawingPresetData) => void;
}

export class ProviderTabState implements Disposable {
    public readonly provider: ProviderType;
    private readonly options: ProviderTabStateOptions;
    private readonly connectionSync: ProviderConnectionSync;
    private readonly assetPresets: ProviderAssetPresetsManager;

    /** 生图参数预设控制器 */
    public readonly presetController: PresetController<DrawingPresetData>;

    /** 服务连接卡片实时数据（转发自 ProviderConnectionSync） */
    public readonly connectionData: Signal<ConnectionCardData>;
    public readonly categorizedModels: Signal<{ checkpoints: string[]; unets: string[] } | null>;
    public readonly serverModels: Signal<string[]>;
    public readonly hasFetchedModels: Signal<boolean>;
    public readonly serverVaes: Signal<string[]>;
    public readonly hasFetchedVaes: Signal<boolean>;
    public readonly serverClips: Signal<string[]>;
    public readonly hasFetchedClips: Signal<boolean>;
    public readonly serverLoras: Signal<string[]>;
    public readonly hasFetchedLoras: Signal<boolean>;
    public readonly samplerOptions: Signal<SelectOption[]>;
    public readonly schedulerOptions: Signal<SelectOption[]>;

    /** 提示词/工作流资产池与内嵌草稿信号（转发自 ProviderAssetPresetsManager） */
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

    /** 派生下拉选项列表 */
    public readonly effectiveModelOptions: ReadonlySignal<Array<SelectOption | SelectOptGroup>>;
    public readonly effectiveVaeOptions: ReadonlySignal<SelectOption[]>;
    public readonly effectiveClipOptions: ReadonlySignal<SelectOption[]>;
    public readonly promptPresetOptions: ReadonlySignal<SelectOption[]>;
    public readonly txt2imgWorkflowOptions: ReadonlySignal<SelectOption[]>;
    public readonly inpaintPresetOptions: ReadonlySignal<SelectOption[]>;

    private unlistenSettings: (() => void) | null = null;
    private lastSyncedDrawingPresetId: string | null = null;
    private isDisposed = false;

    public constructor(options: ProviderTabStateOptions) {
        this.provider = options.provider;
        this.options = options;

        this.connectionSync = new ProviderConnectionSync({
            provider: options.provider,
            defaultServerUrl: options.defaultServerUrl,
            defaultServiceId: options.defaultServiceId,
            serviceProfiles: options.serviceProfiles,
            defaultSamplers: options.defaultSamplers,
            defaultSchedulers: options.defaultSchedulers,
        });

        this.connectionData = this.connectionSync.connectionData;
        this.categorizedModels = this.connectionSync.categorizedModels;
        this.serverModels = this.connectionSync.serverModels;
        this.hasFetchedModels = this.connectionSync.hasFetchedModels;
        this.serverVaes = this.connectionSync.serverVaes;
        this.hasFetchedVaes = this.connectionSync.hasFetchedVaes;
        this.serverClips = this.connectionSync.serverClips;
        this.hasFetchedClips = this.connectionSync.hasFetchedClips;
        this.serverLoras = this.connectionSync.serverLoras;
        this.hasFetchedLoras = this.connectionSync.hasFetchedLoras;
        this.samplerOptions = this.connectionSync.samplerOptions;
        this.schedulerOptions = this.connectionSync.schedulerOptions;

        this.presetController = new PresetController<DrawingPresetData>({
            category: 'drawing',
            provider: this.provider,
            idPrefix: options.idPrefix ?? `${this.provider}_preset_`,
            promptMessageForNew: options.promptMessageForNew ?? '请输入新生图参数预设名称:',
            defaultNewName: options.defaultNewName ?? '新建预设',
            promptMessageForSaveAs: '请输入另存生图参数预设的新名称:',
            promptMessageForRename: '请输入生图参数预设的新名称:',
            defaultTemplate: () => {
                const list = settingsStore.getPresets<DrawingPresetData>('drawing', this.provider);
                if (list[0]?.data) {
                    return structuredClone(list[0].data);
                }
                return options.defaultDraftTemplate
                    ? options.defaultDraftTemplate()
                    : ({} as DrawingPresetData);
            },
            exportFilenamePrefix: `${this.provider}_preset_`,
            getActiveId: () => this.connectionSync.readProviderStoreConfig().activeDrawingPresetId || '',
            setActiveId: (id) => {
                settingsStore.setProviderConfig(this.provider, {
                    activeDrawingPresetId: id,
                });
            },
            onPresetApplied: (preset, draft) => {
                options.onPresetApplied?.(preset, draft);
                this.syncAssetEditingIfBindingPresetChanged(preset?.id || '', draft);
            },
            onDraftChanged: options.onDraftChanged,
            validateRequired: options.validateRequired,
            canPerformAction: options.canPerformAction,
            evaluateDirtyFields: options.evaluateDirtyFields,
            evaluateInvalidFields: (draft) => this.computeInvalidBindings(draft),
            showToast: true,
        });

        this.assetPresets = new ProviderAssetPresetsManager({
            provider: this.provider,
            getBoundPromptPresetId: () =>
                this.presetController.draftConfig.peek().promptPresetId || '',
            getBoundWorkflowPresetId: () =>
                this.presetController.draftConfig.peek().txt2imgWorkflowId || '',
            onAssetDeleted: (category, deletedId, remaining) =>
                this.reconcileDeletedAssetBinding(category, deletedId, remaining),
        });
        this.lastSyncedDrawingPresetId = this.presetController.activePresetId.peek() || '';

        this.promptPresets = this.assetPresets.promptPresets;
        this.workflowPresets = this.assetPresets.workflowPresets;
        this.editingPromptPresetId = this.assetPresets.editingPromptPresetId;
        this.editingWorkflowPresetId = this.assetPresets.editingWorkflowPresetId;
        this.promptCardPresets = this.assetPresets.promptCardPresets;
        this.workflowCardPresets = this.assetPresets.workflowCardPresets;
        this.promptDraft = this.assetPresets.promptDraft;
        this.isPromptDirty = this.assetPresets.isPromptDirty;
        this.workflowDraft = this.assetPresets.workflowDraft;
        this.isWorkflowDirty = this.assetPresets.isWorkflowDirty;

        this.effectiveModelOptions = computed(() => this.buildEffectiveModelOptions());
        this.effectiveVaeOptions = computed(() => this.buildEffectiveVaeOptions());
        this.effectiveClipOptions = computed(() => this.buildEffectiveClipOptions());
        this.promptPresetOptions = computed(() => this.buildPromptPresetOptions());
        this.txt2imgWorkflowOptions = computed(() => this.buildTxt2imgWorkflowOptions());
        this.inpaintPresetOptions = computed(() => this.buildInpaintPresetOptions());
    }

    /** 是否按服务商独立保存连接信息与资产缓存 */
    public get hasServiceProfiles(): boolean {
        return this.connectionSync.hasServiceProfiles;
    }

    /** 当前提供方是否支持从服务端拉取模型/LoRA/采样器等资产 */
    public get supportsAssetSync(): boolean {
        return this.connectionSync.supportsAssetSync;
    }

    /** 更新内嵌提示词草稿 */
    public updatePromptDraft(data: PromptCardData): void {
        this.assetPresets.updatePromptDraft(data);
    }

    /** 放弃内嵌提示词未保存修改并恢复基线 */
    public discardPromptDraft(): void {
        this.assetPresets.discardPromptDraft();
    }

    /** 更新内嵌工作流草稿 */
    public updateWorkflowDraft(data: WorkflowCardData): void {
        this.assetPresets.updateWorkflowDraft(data);
    }

    /** 放弃内嵌工作流未保存修改并恢复基线 */
    public discardWorkflowDraft(): void {
        this.assetPresets.discardWorkflowDraft();
    }

    /** 查询主预设及内嵌提示词/工作流卡片是否存在未保存草稿 */
    public hasUnsavedChanges(): boolean {
        return (
            this.presetController.isDirty.value ||
            this.isPromptDirty.value ||
            this.isWorkflowDirty.value
        );
    }

    /** 依次保存主预设与内嵌提示词/工作流卡片的未保存修改 */
    public async saveUnsavedChanges(): Promise<boolean> {
        if (this.isWorkflowDirty.value) {
            const activeWfId = this.assetPresets.resolvedWorkflowPresetId || '';
            const ok = await this.handleWorkflowAssetAction(
                activeWfId ? 'save' : 'saveAs',
                activeWfId,
                this.workflowDraft.value
            );
            if (!ok) return false;
        }
        if (this.isPromptDirty.value) {
            const activePromptId = this.assetPresets.resolvedPromptPresetId || '';
            const ok = await this.handlePromptAssetAction(
                activePromptId ? 'save' : 'saveAs',
                activePromptId,
                this.promptDraft.value
            );
            if (!ok) return false;
        }
        if (this.presetController.isDirty.value) {
            return await this.presetController.handleAction('save');
        }
        return true;
    }

    /** 放弃主预设及内嵌卡片全部未保存草稿 */
    public discardUnsavedChanges(): void {
        this.discardWorkflowDraft();
        this.discardPromptDraft();
        this.presetController.discardDraft();
    }

    /** 更新服务连接参数并即时写回 SettingsStore */
    public updateConnection(data: ConnectionCardData): void {
        this.connectionSync.updateConnection(data);
    }

    /** 切换服务商并载入目标服务商档案的连接配置与资产缓存 */
    public switchService(nextId: string): void {
        this.connectionSync.switchService(nextId);
    }

    /** 执行提供商连通性健康检测（统一返回 ProviderHealthResult） */
    public async testPing(signal?: AbortSignal): Promise<ProviderHealthResult> {
        return await this.connectionSync.testPing(signal);
    }

    /** 通过服务提供方查询订阅等级与剩余额度（当前主要用于 NovelAI） */
    public async querySubscription(signal?: AbortSignal): Promise<{
        readonly supported: boolean;
        readonly ok: boolean;
        readonly isAuthError?: boolean;
        readonly corsBlocked?: boolean;
        readonly unavailable?: boolean;
        readonly summary: string;
    }> {
        return await this.connectionSync.querySubscription(signal);
    }

    /** 从服务端拉取模型、VAE、LoRA 与采样器列表，持久化至本地资产缓存并合并到响应式信号中 */
    public async refreshServerAssets(
        silent = false,
        options?: { skipHealthCheck?: boolean; signal?: AbortSignal }
    ): Promise<AssetFetchResult> {
        return await this.connectionSync.refreshServerAssets(silent, options);
    }

    /** 更新当前生图参数预设草稿的提示词轮询候选池配置 */
    public updatePromptPollingPool(pool: PromptPollingPoolItem[]): void {
        this.presetController.updateDraft(
            'promptPollingPool',
            pool.map((item) => ({ ...item }))
        );
    }

    /** 刷新当前提供商专属提示词与全局工作流预设池信号 */
    public refreshAssetPools(): void {
        this.assetPresets.refreshAssetPools();
    }

    /** 将底部提示词预设卡片聚焦至指定预设 ID（不影响顶部生图配置当前绑定） */
    public focusPromptPreset(id: string): boolean {
        return this.assetPresets.focusPromptPreset(id);
    }

    /** 将底部工作流预设卡片聚焦至指定工作流 ID（不影响顶部生图配置当前绑定） */
    public focusWorkflowPreset(id: string): boolean {
        return this.assetPresets.focusWorkflowPreset(id);
    }

    /** 响应内嵌 PromptPresetCard 的操作动作 */
    public async handlePromptAssetAction(
        action: PresetActionType,
        pId: string,
        data?: PromptCardData
    ): Promise<boolean> {
        return await this.assetPresets.handlePromptAssetAction(action, pId, data);
    }

    /** 批量解析并导入外部提示词预设 JSON 文件（支持多选及合集 JSON） */
    public async handlePromptImportFiles(files: File[]): Promise<void> {
        await this.assetPresets.handlePromptImportFiles(files);
    }

    /** 响应内嵌 WorkflowCard 的操作动作 */
    public async handleWorkflowAssetAction(
        action: PresetActionType,
        wfId: string,
        data?: WorkflowCardData
    ): Promise<boolean> {
        return await this.assetPresets.handleWorkflowAssetAction(action, wfId, data);
    }

    /** 批量解析并导入外部工作流预设 JSON 文件 */
    public async handleWorkflowImportFiles(files: File[]): Promise<void> {
        await this.assetPresets.handleWorkflowImportFiles(files);
    }

    /** 视图激活时同步外部存储并建立事件监听 */
    public activate(): void {
        if (this.isDisposed) return;
        const cfg = this.connectionSync.syncOnActivate();
        this.refreshAssetPools();
        if (!this.presetController.isDirty.value) {
            this.presetController.applyActivePreset(cfg.activeDrawingPresetId || '', {
                persist: false,
                silent: true,
            });
            this.syncAssetEditingIfBindingPresetChanged();
        }

        if (!this.unlistenSettings) {
            this.unlistenSettings = eventBus.on('settings:updated', (payload) => {
                const freshCfg = this.connectionSync.syncOnSettingsUpdated(payload?.key);
                const freshActiveId = freshCfg.activeDrawingPresetId || '';
                if (
                    !this.presetController.isDirty.value &&
                    freshActiveId !== this.presetController.activePresetId.value
                ) {
                    this.presetController.applyActivePreset(freshActiveId, { persist: false });
                }

                if (
                    !payload ||
                    payload.isReset ||
                    payload.key === 'presets.prompts' ||
                    payload.key === 'presets.workflows' ||
                    payload.key === 'presets.drawing' ||
                    payload.keys?.includes('presets')
                ) {
                    this.refreshAssetPools();
                    if (
                        !this.presetController.isDirty.value &&
                        (payload?.isReset ||
                            payload?.key === 'presets.drawing' ||
                            payload?.keys?.includes('presets'))
                    ) {
                        this.presetController.reloadFromStore();
                        this.syncAssetEditingIfBindingPresetChanged();
                    }
                }
            });
        }
    }

    /** 视图切出时解绑事件监听并取消在途请求 */
    public deactivate(): void {
        this.connectionSync.deactivate();
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
    }

    /** 释放视图模型资源 */
    public dispose(): void {
        this.isDisposed = true;
        this.assetPresets.dispose();
        this.presetController.dispose();
        this.connectionSync.dispose();
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
    }

    private syncAssetEditingIfBindingPresetChanged(
        presetId = this.presetController.activePresetId.peek() || '',
        draft = this.presetController.draftConfig.peek()
    ): void {
        if (!this.assetPresets || this.lastSyncedDrawingPresetId === presetId) {
            return;
        }
        this.lastSyncedDrawingPresetId = presetId;
        this.assetPresets.syncEditingSelectionFromBindings(
            draft.promptPresetId || '',
            draft.txt2imgWorkflowId || ''
        );
    }

    /** @internal 触发后台轻量资产同步检查（供集成与回归测试直接触发） */
    public async runBackgroundAssetSync(): Promise<void> {
        await this.connectionSync.runBackgroundAssetSync();
    }

    private reconcileDeletedAssetBinding(
        category: 'prompts' | 'workflows',
        deletedId: string,
        remaining: PresetItem<unknown>[]
    ): void {
        if (!this.presetController.isDirty.value) {
            this.presetController.reloadFromStore();
            return;
        }
        const draft = this.presetController.draftConfig.value;
        const patch: Partial<DrawingPresetData> = {};
        if (category === 'prompts') {
            if (draft.promptPresetId === deletedId) {
                patch.promptPresetId = remaining[0]?.id || '';
            }
            if (
                Array.isArray(draft.promptPollingPool) &&
                draft.promptPollingPool.some((item) => item?.presetId === deletedId)
            ) {
                patch.promptPollingPool = draft.promptPollingPool.filter(
                    (item) => item?.presetId !== deletedId
                );
            }
        } else if (category === 'workflows') {
            if (draft.txt2imgWorkflowId === deletedId) {
                patch.txt2imgWorkflowId = '';
            }
            if (draft.inpaintPresetId === deletedId) {
                patch.inpaintPresetId = '';
            }
        }
        if (Object.keys(patch).length > 0) {
            this.presetController.patchDraft(patch);
        }
    }

    private buildEffectiveModelOptions(): Array<SelectOption | SelectOptGroup> {
        const currentModel = (this.presetController.draftConfig.value.baseModel as string) || '';
        const cat = this.categorizedModels.value;
        const fetched = this.serverModels.value;
        const hasFetched = this.hasFetchedModels.value;
        const defaults =
            this.options.getDefaultModels?.(this.connectionData.value) ??
            this.options.defaultModels ??
            [];

        if (hasFetched && cat && (cat.checkpoints.length > 0 || cat.unets.length > 0)) {
            const groups: Array<SelectOption | SelectOptGroup> = [];
            if (cat.checkpoints.length > 0) {
                groups.push({
                    label: 'Checkpoint (完整模型)',
                    options: cat.checkpoints.map((m) => ({ label: m, value: m })),
                });
            }
            if (cat.unets.length > 0) {
                groups.push({
                    label: 'UNet / 扩散模型',
                    options: cat.unets.map((m) => ({ label: m, value: m })),
                });
            }
            const allKnown = [...cat.checkpoints, ...cat.unets];
            if (currentModel && !allKnown.includes(currentModel)) {
                groups.unshift({ label: currentModel, value: currentModel });
            }
            return groups;
        }

        if (hasFetched && fetched.length > 0) {
            const baseList: SelectOption[] =
                defaults.length > 0
                    ? [
                          ...defaults,
                          ...fetched
                              .filter((m) => !defaults.some((d) => d.value === m))
                              .map((m) => ({ label: m, value: m })),
                      ]
                    : fetched.map((m) => ({ label: m, value: m }));

            if (currentModel && !baseList.some((o) => o.value === currentModel)) {
                return [{ label: currentModel, value: currentModel }, ...baseList];
            }
            return baseList;
        }

        if (defaults.length > 0) {
            if (currentModel && !defaults.some((o) => o.value === currentModel)) {
                return [{ label: currentModel, value: currentModel }, ...defaults];
            }
            return defaults;
        }

        return currentModel
            ? [{ label: currentModel, value: currentModel }]
            : [{ label: '未选择主模型', value: '' }];
    }

    private buildEffectiveVaeOptions(): SelectOption[] {
        const currentVae = (this.presetController.draftConfig.value.vaeName as string) || '';
        const fetched = this.serverVaes.value;
        const hasFetched = this.hasFetchedVaes.value;
        const isComfy = this.provider === 'comfyui';

        const defaultLabel = isComfy ? '使用模型内置' : '自动匹配 (automatic)';
        const defaultValue = isComfy ? '' : 'automatic';

        const baseOpts: SelectOption[] = [{ label: defaultLabel, value: defaultValue }];
        if (!isComfy) {
            baseOpts.push({ label: '不使用外置 VAE (None)', value: 'None' });
        }

        if (hasFetched && fetched.length > 0) {
            const opts: SelectOption[] = [
                ...baseOpts,
                ...fetched.map((v) => ({ label: v, value: v })),
            ];
            if (currentVae && currentVae !== defaultValue && !fetched.includes(currentVae)) {
                opts.splice(1, 0, { label: currentVae, value: currentVae });
            }
            return opts;
        }

        if (this.options.defaultVaes) {
            baseOpts.push(...this.options.defaultVaes.filter((o) => o.value !== defaultValue));
        }

        if (currentVae && !baseOpts.some((o) => o.value === currentVae)) {
            baseOpts.push({ label: currentVae, value: currentVae });
        }
        return baseOpts;
    }

    private buildEffectiveClipOptions(): SelectOption[] {
        const currentClip = (this.presetController.draftConfig.value.clipName as string) || '';
        const fetched = this.serverClips.value;
        const hasFetched = this.hasFetchedClips.value;

        const opts: SelectOption[] = [{ label: '使用模型内置', value: '' }];
        if (hasFetched && fetched.length > 0) {
            opts.push(...fetched.map((c) => ({ label: c, value: c })));
        }

        if (currentClip && !opts.some((o) => o.value === currentClip)) {
            opts.push({ label: currentClip, value: currentClip });
        }
        return opts;
    }

    private buildPromptPresetOptions(): SelectOption[] {
        const prompts = this.promptPresets.value;
        const boundId = this.presetController.draftConfig.value.promptPresetId || '';
        const opts: SelectOption[] = [
            { label: '未选择提示词预设', value: '' },
            { label: '使用轮询 (随机抽取提示词预设)', value: PROMPT_POLLING_PRESET_ID },
            ...prompts.map((p) => ({
                label: p.name || '未命名提示词预设',
                value: p.id,
            })),
        ];
        if (
            boundId &&
            boundId !== PROMPT_POLLING_PRESET_ID &&
            !prompts.some((p) => p.id === boundId)
        ) {
            opts.splice(2, 0, { label: boundId, value: boundId });
        }
        return opts;
    }

    private buildTxt2imgWorkflowOptions(): SelectOption[] {
        const workflows = this.workflowPresets.value;
        const boundId = this.presetController.draftConfig.value.txt2imgWorkflowId || '';
        const opts: SelectOption[] = workflows.map((w) => ({ label: w.name, value: w.id }));
        if (boundId && !workflows.some((w) => w.id === boundId)) {
            opts.unshift({ label: boundId, value: boundId });
        }
        return opts;
    }

    private buildInpaintPresetOptions(): SelectOption[] {
        const workflows = this.workflowPresets.value;
        const boundId = this.presetController.draftConfig.value.inpaintPresetId || '';
        const opts: SelectOption[] = [
            { label: '未选择局部重绘工作流', value: '' },
            ...workflows.map((w) => ({ label: w.name, value: w.id })),
        ];
        if (boundId && !workflows.some((w) => w.id === boundId)) {
            opts.unshift({ label: boundId, value: boundId });
        }
        return opts;
    }

    private computeInvalidBindings(draft: DrawingPresetData): Set<string> {
        const invalid = new Set<string>();

        const currentModel = (draft.baseModel as string) || '';
        const hasCustomModel = Boolean(((draft.customModel as string) || '').trim());
        const fetchedModels = this.serverModels.value;
        const hasFetchedModels = this.hasFetchedModels.value;
        if (
            currentModel &&
            !hasCustomModel &&
            hasFetchedModels &&
            fetchedModels.length > 0 &&
            !matchAssetText(currentModel, fetchedModels)
        ) {
            invalid.add('baseModel');
        }

        const currentVae = (draft.vaeName as string) || '';
        const fetchedVaes = this.serverVaes.value;
        const hasFetchedVaes = this.hasFetchedVaes.value;
        const defaultVae = this.provider === 'comfyui' ? '' : 'automatic';
        if (
            currentVae &&
            currentVae !== defaultVae &&
            currentVae !== 'None' &&
            currentVae !== 'none' &&
            hasFetchedVaes &&
            fetchedVaes.length > 0 &&
            !matchAssetText(currentVae, fetchedVaes)
        ) {
            invalid.add('vaeName');
        }

        const currentClip = (draft.clipName as string) || '';
        const fetchedClips = this.serverClips.value;
        const hasFetchedClips = this.hasFetchedClips.value;
        if (
            currentClip &&
            hasFetchedClips &&
            fetchedClips.length > 0 &&
            !matchAssetText(currentClip, fetchedClips)
        ) {
            invalid.add('clipName');
        }

        const prompts = this.promptPresets.value;
        if (draft.promptPresetId === PROMPT_POLLING_PRESET_ID) {
            const pollingInfo = resolvePromptPollingCandidates(settingsStore, this.provider, draft);
            if (pollingInfo.hasExplicitPool && pollingInfo.candidates.length === 0) {
                invalid.add('promptPresetId');
            }
        } else if (draft.promptPresetId && !prompts.some((p) => p.id === draft.promptPresetId)) {
            invalid.add('promptPresetId');
        }

        if (this.options.checkWorkflowBindings) {
            const workflows = this.workflowPresets.value;
            if (draft.txt2imgWorkflowId && !workflows.some((w) => w.id === draft.txt2imgWorkflowId)) {
                invalid.add('txt2imgWorkflowId');
            }
            if (draft.inpaintPresetId && !workflows.some((w) => w.id === draft.inpaintPresetId)) {
                invalid.add('inpaintPresetId');
            }
        }
        return invalid;
    }
}
