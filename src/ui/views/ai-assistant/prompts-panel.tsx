/**
 * 「AI 助手 -> 提示词预设」模块化编排工作台面板 (`PromptsPanel`)。
 *
 * @remarks
 * 采用与 `PromptsTab` 一致的视觉层级与对齐节奏：
 * 1. 任务选择卡片（`.da-ai-task-card`）：下拉选择目标任务 + 对齐内嵌任务描述条；
 * 2. 独立 PresetToolbar 操作栏（`.da-prompts-preset-bar`）与酒馆导入辅助条；
 * 3. 主工作台卡片（`.da-ai-workbench-card`）：可折叠 `.da-section-banner` 采样覆盖 + 16px 内边距模块化条目区；
 * 4. 实时编译预览卡片（`.da-card--padded`）。
 */

import type { VNode } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { uiCatalog } from '../../../config/ui-catalog';
import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    AiPromptSamplingOverride,
    AiTaskId,
    CompilePromptResult,
    LlmReasoningEffort,
} from '../../../domain';
import { parseEntryGroupMeta } from '../../../domain';
import type { AiTaskDefinition } from '../../../pipeline/llm';
import { downloadJsonFile } from '../../../util/browser-io';
import { Icon } from '../../components/icon';
import { PresetToolbar, type PresetActionType } from '../../composite/preset-toolbar';
import { ConfirmDialog } from '../../feedback/confirm-dialog';
import { Toast } from '../../feedback/toast';
import {
    BadgeView,
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SelectControl,
    SwitchControl,
    TextInputControl,
    TextareaControl,
} from '../../framework';
import type { AiAssistantState } from '../../state/ai-assistant-state';
import type { SelectOption } from '../../types';

const PROMPTS_UI = uiCatalog.aiAssistant.promptsPanel;

const QUICK_SNIPPETS: ReadonlyArray<{ readonly label: string; readonly code: string }> = [
    { label: '+ 注释 {{// }}', code: '{{// 此处内容仅作备注，编译时自动忽略 }}' },
    { label: '+ 变量赋值', code: '{{setvar::key::value}}' },
    { label: '+ 读取变量', code: '{{getvar::key}}' },
    { label: '+ 占位外框', code: '<context>\n{{marker_content}}\n</context>' },
];

function buildSamplingDraftValue(
    override: AiPromptSamplingOverride | undefined,
    patch: Partial<{
        temperature?: number | null;
        maxTokens?: number | null;
        reasoningEffort?: LlmReasoningEffort | 'inherit';
    }>
): AiPromptSamplingOverride | undefined {
    const nextTemp =
        patch.temperature === null
            ? undefined
            : patch.temperature !== undefined
              ? patch.temperature
              : override?.temperature;
    const nextMax =
        patch.maxTokens === null
            ? undefined
            : patch.maxTokens !== undefined
              ? patch.maxTokens
              : override?.maxTokens;
    const nextEffort =
        patch.reasoningEffort === 'inherit'
            ? undefined
            : patch.reasoningEffort !== undefined
              ? patch.reasoningEffort
              : override?.reasoningEffort;

    const merged: {
        temperature?: number;
        maxTokens?: number;
        reasoningEffort?: LlmReasoningEffort;
    } = {};
    if (typeof nextTemp === 'number' && Number.isFinite(nextTemp)) {
        merged.temperature = Math.min(2, Math.max(0, Number(nextTemp.toFixed(2))));
    }
    if (typeof nextMax === 'number' && Number.isFinite(nextMax)) {
        merged.maxTokens = Math.min(65536, Math.max(128, Math.round(nextMax)));
    }
    if (nextEffort) {
        merged.reasoningEffort = nextEffort;
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
}

export function PromptsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    const activeTaskId = state.activeTaskId.value;
    const draft = state.draftPreset.value;
    const preview = state.previewCompiled.value;
    const registeredTasks = state.registeredTasks.value;
    const taskDef =
        registeredTasks.find((def) => def.taskId === activeTaskId) ?? registeredTasks[0];

    if (!draft || !taskDef || !preview || registeredTasks.length === 0) {
        return (
            <div className="da-ai-prompts-panel">
                <CardView
                    className="da-card--padded"
                    title={PROMPTS_UI.taskCard.title}
                    subtitle={PROMPTS_UI.taskCard.subtitle}
                >
                    <div className="da-empty-hint">
                        暂无外部功能向 AI 助手注册提示词任务，请先启用相关业务功能或前往具体页面触发任务注册。
                    </div>
                </CardView>
            </div>
        );
    }

    return (
        <PromptsWorkbenchBody
            state={state}
            activeTaskId={activeTaskId}
            draft={draft}
            preview={preview}
            registeredTasks={registeredTasks}
            taskDef={taskDef}
        />
    );
}

function PromptsWorkbenchBody(props: {
    readonly state: AiAssistantState;
    readonly activeTaskId: AiTaskId;
    readonly draft: AiPromptPreset;
    readonly preview: CompilePromptResult;
    readonly registeredTasks: readonly AiTaskDefinition[];
    readonly taskDef: AiTaskDefinition;
}): VNode {
    const { state, activeTaskId, draft, preview, registeredTasks, taskDef } = props;
    const stFileInputRef = useRef<HTMLInputElement | null>(null);
    const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
    const [samplingOpen, setSamplingOpen] = useState<boolean>(false);

    const dirty = state.presetDirty.value;
    const expandedIds = state.expandedEntryIds.value;
    const collapsedGroups = state.collapsedGroups.value;
    const warnings = state.stImportWarnings.value;

    const presetsList = state.getPresetsForActiveTask();
    const channelLabel = taskDef.capability === 'vision' ? '多模态视觉通道' : '纯文本通道';

    const samplingOverrideCount =
        (typeof draft.sampling?.temperature === 'number' ? 1 : 0) +
        (typeof draft.sampling?.maxTokens === 'number' ? 1 : 0) +
        (draft.sampling?.reasoningEffort ? 1 : 0);

    const taskOptions: SelectOption[] = registeredTasks.map((def) => ({
        value: def.taskId,
        label: def.label,
    }));

    const roleOptions: SelectOption[] = [
        { value: 'system', label: PROMPTS_UI.entryFields.role.options.system },
        { value: 'user', label: PROMPTS_UI.entryFields.role.options.user },
        { value: 'assistant', label: PROMPTS_UI.entryFields.role.options.assistant },
    ];

    const markerOptions: SelectOption[] = [
        { value: 'none', label: PROMPTS_UI.entryFields.marker.options.none },
        ...(taskDef.supportedMarkers ?? []).map((spec) => ({
            value: spec.type,
            label: spec.label,
        })),
    ];

    const effortOptions: SelectOption[] = [
        { value: 'inherit', label: PROMPTS_UI.samplingFields.reasoningEffort.options.inherit },
        { value: 'default', label: PROMPTS_UI.samplingFields.reasoningEffort.options.default },
        { value: 'none', label: PROMPTS_UI.samplingFields.reasoningEffort.options.none },
        { value: 'low', label: PROMPTS_UI.samplingFields.reasoningEffort.options.low },
        { value: 'medium', label: PROMPTS_UI.samplingFields.reasoningEffort.options.medium },
        { value: 'high', label: PROMPTS_UI.samplingFields.reasoningEffort.options.high },
        { value: 'max', label: PROMPTS_UI.samplingFields.reasoningEffort.options.max },
    ];

    const handleTaskChange = async (nextTaskRaw: string) => {
        const nextTask = nextTaskRaw as AiTaskId;
        if (nextTask === activeTaskId) return;
        if (state.presetDirty.peek()) {
            const ok = await ConfirmDialog.confirm({
                message: '当前提示词预设有未保存的修改，切换任务将放弃这些草稿更改，确定继续吗？',
                title: '切换 AI 任务',
                confirmText: '放弃并切换',
                cancelText: '取消',
                isDanger: true,
            });
            if (!ok) return;
        }
        state.selectTask(nextTask);
    };

    const handleToolbarAction = async (action: PresetActionType, targetId?: string) => {
        switch (action) {
            case 'select': {
                if (!targetId || targetId === draft.id) return;
                if (state.presetDirty.peek()) {
                    const ok = await ConfirmDialog.confirm({
                        message: '当前预设有未保存修改，切换预设将丢弃未保存内容，确定继续吗？',
                        title: '切换提示词预设',
                        confirmText: '放弃并切换',
                        cancelText: '取消',
                        isDanger: true,
                    });
                    if (!ok) return;
                }
                state.selectPreset(targetId);
                return;
            }
            case 'save': {
                state.saveDraftPreset();
                return;
            }
            case 'new':
            case 'saveAs': {
                const name = await ConfirmDialog.prompt({
                    message: '请输入新提示词预设名称：',
                    title: '另存提示词预设',
                    defaultValue: `${draft.name} (自定义)`,
                    placeholder: '请输入预设名称',
                    validator: (v: string) => (!v.trim() ? '预设名称不能为空' : null),
                });
                if (name && name.trim()) {
                    state.createNewPreset(name.trim(), true);
                }
                return;
            }
            case 'rename': {
                const name = await ConfirmDialog.prompt({
                    message: '请输入新的提示词预设名称：',
                    title: '重命名提示词预设',
                    defaultValue: draft.name,
                    placeholder: '请输入预设名称',
                    validator: (v: string) => (!v.trim() ? '预设名称不能为空' : null),
                });
                if (name && name.trim()) {
                    state.renameActivePreset(name.trim());
                }
                return;
            }
            case 'reset': {
                state.resetDraftToSaved();
                return;
            }
            case 'export': {
                const payload = state.buildExportActivePayload();
                if (payload) {
                    downloadJsonFile(payload.filename, payload.content);
                    Toast.success('已导出当前提示词预设');
                }
                return;
            }
            case 'exportAll': {
                const payload = state.buildExportTaskAllPayload();
                if (payload) {
                    downloadJsonFile(payload.filename, payload.content);
                    Toast.success('已批量导出当前任务的全部提示词预设');
                }
                return;
            }
            case 'delete': {
                if (draft.builtin || draft.id.startsWith('builtin_')) {
                    Toast.info('内置默认预设不可删除；若已自定义编辑，可点击下方「恢复内置默认」');
                    return;
                }
                const ok = await ConfirmDialog.confirm({
                    message: `确定永久删除自定义提示词预设「${draft.name}」吗？`,
                    title: '删除提示词预设',
                    confirmText: '确认删除',
                    cancelText: '取消',
                    isDanger: true,
                });
                if (ok) {
                    state.deleteActivePreset();
                }
                return;
            }
        }
    };

    const handleImportAiPresetFiles = async (files: File[]) => {
        try {
            const texts = await Promise.all(files.map((f) => f.text()));
            state.importAiPresetTexts(texts);
        } catch (err: unknown) {
            Toast.error(err instanceof Error ? err.message : '导入 AI 助手提示词预设失败');
        }
    };

    const handleImportStFile = async (file: File) => {
        try {
            const rawText = await file.text();
            const fallbackName = file.name.replace(/\.json$/i, '').trim() || undefined;
            state.importStPresetText(rawText, fallbackName);
        } catch (err: unknown) {
            Toast.error(err instanceof Error ? err.message : '导入 SillyTavern 对话预设失败');
        }
    };

    const handleRestoreBuiltin = async () => {
        const taskTitle = taskDef.label ?? activeTaskId;
        const ok = await ConfirmDialog.confirm({
            message: `确定将「${taskTitle}」恢复为出厂默认内置预设吗？自定义命名预设不会被删除，内置基准内容将被还原。`,
            title: '恢复内置默认预设',
            confirmText: '恢复默认',
            cancelText: '取消',
        });
        if (ok) {
            state.restoreBuiltinDefault();
        }
    };

    const groupRuns = new Map<number, { group: string; enabledCount: number; totalCount: number }>();
    for (let i = 0; i < draft.entries.length; i += 1) {
        const curGroup = parseEntryGroupMeta(draft.entries[i].name).group;
        if (!curGroup) continue;
        const prevGroup = i > 0 ? parseEntryGroupMeta(draft.entries[i - 1].name).group : null;
        if (prevGroup === curGroup) continue;
        let end = i;
        let enabledCount = 0;
        while (end < draft.entries.length && parseEntryGroupMeta(draft.entries[end].name).group === curGroup) {
            if (draft.entries[end].enabled) enabledCount += 1;
            end += 1;
        }
        groupRuns.set(i, { group: curGroup, enabledCount, totalCount: end - i });
    }

    return (
        <div className="da-ai-prompts-panel">
            {/* 1. 目标任务选择卡片 */}
            <CardView
                title={PROMPTS_UI.taskCard.title}
                subtitle={PROMPTS_UI.taskCard.subtitle}
                className="da-ai-task-card"
                titleBadges={<BadgeView text={channelLabel} variant="primary" />}
            >
                <FormFieldView
                    label={PROMPTS_UI.taskSelector.label}
                    tooltip={PROMPTS_UI.taskSelector.tooltip}
                    width="w-240"
                >
                    <SelectControl
                        value={activeTaskId}
                        options={taskOptions}
                        onChange={(val) => void handleTaskChange(val)}
                    />
                </FormFieldView>

                {taskDef.description && (
                    <div className="da-ai-task-desc-row">{taskDef.description}</div>
                )}
            </CardView>

            {/* 2. 独立预设管理工具栏（与 PromptsTab 保持同一水平节奏） */}
            <div className="da-prompts-preset-bar">
                <PresetToolbar
                    presets={presetsList.map((p) => ({
                        id: p.id,
                        name: p.builtin ? `${p.name} [内置]` : p.name,
                    }))}
                    activePresetId={draft.id}
                    dirty={dirty}
                    onAction={(act, id) => handleToolbarAction(act, id)}
                    onImportFiles={(files) => void handleImportAiPresetFiles(files)}
                />
            </div>

            <div className="da-ai-prompts-utility-bar">
                <ButtonControl
                    size="sm"
                    variant="secondary"
                    icon="fileImport"
                    label={PROMPTS_UI.actions.importSt}
                    onClick={() => stFileInputRef.current?.click()}
                />
                <ButtonControl
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    label={PROMPTS_UI.actions.restoreBuiltin}
                    onClick={() => void handleRestoreBuiltin()}
                />
                <input
                    ref={stFileInputRef}
                    type="file"
                    accept=".json,application/json"
                    className="da-hidden"
                    onChange={(e) => {
                        const inputEl = e.currentTarget as HTMLInputElement;
                        const file = inputEl.files?.[0];
                        if (file) {
                            void handleImportStFile(file);
                            inputEl.value = '';
                        }
                    }}
                />
            </div>

            {warnings.length > 0 && (
                <div className="da-ai-import-warnings" role="status">
                    <div className="da-ai-import-warnings-head">
                        <strong>酒馆预设导入提示（{warnings.length} 项）</strong>
                        <ButtonControl
                            size="sm"
                            variant="ghost"
                            label={PROMPTS_UI.actions.clearWarnings}
                            onClick={() => state.clearStImportWarnings()}
                        />
                    </div>
                    <ul className="da-ai-import-warnings-list">
                        {warnings.slice(0, 8).map((w, idx) => (
                            <li key={`${idx}_${w}`}>{w}</li>
                        ))}
                        {warnings.length > 8 && (
                            <li>……其余 {warnings.length - 8} 条已折叠</li>
                        )}
                    </ul>
                </div>
            )}

            {/* 3. 主工作台卡片（含可折叠采样参数覆盖与模块化条目清单） */}
            <CardView
                className="da-ai-workbench-card"
                title={PROMPTS_UI.entriesCard.title}
                subtitle={PROMPTS_UI.entriesCard.subtitle}
                actions={
                    <div className="da-ai-entries-toolbar">
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            icon="plus"
                            label={PROMPTS_UI.actions.addEntry}
                            onClick={() => state.addEntry()}
                        />
                        <ButtonControl
                            size="sm"
                            variant="ghost"
                            icon="chevronsUpDown"
                            label={PROMPTS_UI.actions.expandAll}
                            onClick={() => state.expandAllEntries()}
                        />
                        <ButtonControl
                            size="sm"
                            variant="ghost"
                            icon="chevronsDownUp"
                            label={PROMPTS_UI.actions.collapseAll}
                            onClick={() => state.collapseAllEntries()}
                        />
                    </div>
                }
            >
                <button
                    type="button"
                    className="da-section-banner da-ai-sampling-banner"
                    aria-expanded={samplingOpen}
                    onClick={() => setSamplingOpen((v) => !v)}
                >
                    <span className="da-ai-group-arrow">
                        <Icon name={samplingOpen ? 'chevronDown' : 'chevronRight'} />
                    </span>
                    <span className="da-section-banner__title">{PROMPTS_UI.samplingCard.title}</span>
                    <span className="da-ai-sampling-banner-meta">
                        <BadgeView
                            text={
                                samplingOverrideCount > 0
                                    ? `已覆盖 ${samplingOverrideCount} 项`
                                    : '继承通道默认'
                            }
                            variant={samplingOverrideCount > 0 ? 'primary' : 'neutral'}
                        />
                    </span>
                </button>

                {samplingOpen && (
                    <div className="da-ai-sampling-rows">
                        <FormFieldView
                            label={PROMPTS_UI.samplingFields.temperature.label}
                            tooltip={PROMPTS_UI.samplingFields.temperature.tooltip}
                            width="w-240"
                        >
                            <div className="da-ai-sampling-override-control">
                                {typeof draft.sampling?.temperature === 'number' ? (
                                    <>
                                        <NumberInputControl
                                            value={draft.sampling.temperature}
                                            min={0}
                                            max={2}
                                            step={0.1}
                                            precision={1}
                                            onChange={(val) =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        temperature: val,
                                                    })
                                                )
                                            }
                                        />
                                        <ButtonControl
                                            size="sm"
                                            variant="ghost"
                                            label="继承"
                                            tooltip="清除覆盖并恢复跟随通道默认 Temperature"
                                            onClick={() =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        temperature: null,
                                                    })
                                                )
                                            }
                                        />
                                    </>
                                ) : (
                                    <>
                                        <BadgeView text="跟随通道" variant="neutral" />
                                        <ButtonControl
                                            size="sm"
                                            variant="secondary"
                                            label="覆盖"
                                            onClick={() =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        temperature: 0.7,
                                                    })
                                                )
                                            }
                                        />
                                    </>
                                )}
                            </div>
                        </FormFieldView>

                        <FormFieldView
                            label={PROMPTS_UI.samplingFields.maxTokens.label}
                            tooltip={PROMPTS_UI.samplingFields.maxTokens.tooltip}
                            width="w-240"
                        >
                            <div className="da-ai-sampling-override-control">
                                {typeof draft.sampling?.maxTokens === 'number' ? (
                                    <>
                                        <NumberInputControl
                                            value={draft.sampling.maxTokens}
                                            min={128}
                                            max={65536}
                                            step={256}
                                            precision={0}
                                            onChange={(val) =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        maxTokens: val,
                                                    })
                                                )
                                            }
                                        />
                                        <ButtonControl
                                            size="sm"
                                            variant="ghost"
                                            label="继承"
                                            tooltip="清除覆盖并恢复跟随通道默认 Max Tokens"
                                            onClick={() =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        maxTokens: null,
                                                    })
                                                )
                                            }
                                        />
                                    </>
                                ) : (
                                    <>
                                        <BadgeView text="跟随通道" variant="neutral" />
                                        <ButtonControl
                                            size="sm"
                                            variant="secondary"
                                            label="覆盖"
                                            onClick={() =>
                                                state.updateDraftSampling(
                                                    buildSamplingDraftValue(draft.sampling, {
                                                        maxTokens: 2048,
                                                    })
                                                )
                                            }
                                        />
                                    </>
                                )}
                            </div>
                        </FormFieldView>

                        <FormFieldView
                            label={PROMPTS_UI.samplingFields.reasoningEffort.label}
                            tooltip={PROMPTS_UI.samplingFields.reasoningEffort.tooltip}
                            width="w-240"
                        >
                            <SelectControl
                                value={draft.sampling?.reasoningEffort ?? 'inherit'}
                                options={effortOptions}
                                onChange={(val) =>
                                    state.updateDraftSampling(
                                        buildSamplingDraftValue(draft.sampling, {
                                            reasoningEffort: val as LlmReasoningEffort | 'inherit',
                                        })
                                    )
                                }
                            />
                        </FormFieldView>
                    </div>
                )}

                <div className="da-section-banner">
                    <span className="da-section-banner__title">条目前序与启用编排</span>
                </div>

                <div className="da-ai-entries-body">
                    <div className="da-ai-entries-list">
                        {draft.entries.map((entry: AiPromptEntry, idx: number) => {
                            const meta = parseEntryGroupMeta(entry.name);
                            const groupHeader = groupRuns.get(idx);
                            const isGroupCollapsed =
                                meta.group !== null && collapsedGroups.has(meta.group);
                            const isExpanded = expandedIds.has(entry.id);
                            const isDraggingTarget = dragOverIdx === idx && dragFromIdx !== idx;

                            return (
                                <div key={entry.id} className="da-ai-entry-slot">
                                    {groupHeader && (
                                        <button
                                            type="button"
                                            className="da-ai-group-header"
                                            onClick={() => state.toggleGroupCollapsed(groupHeader.group)}
                                        >
                                            <span className="da-ai-group-arrow">
                                                <Icon
                                                    name={
                                                        collapsedGroups.has(groupHeader.group)
                                                            ? 'chevronRight'
                                                            : 'chevronDown'
                                                    }
                                                />
                                            </span>
                                            <span className="da-ai-group-name">[{groupHeader.group}]</span>
                                            <BadgeView
                                                text={`${groupHeader.enabledCount}/${groupHeader.totalCount} 启用`}
                                                variant={
                                                    groupHeader.enabledCount > 0 ? 'primary' : 'neutral'
                                                }
                                            />
                                        </button>
                                    )}

                                    {!isGroupCollapsed && (
                                        <div
                                            className={[
                                                'da-ai-entry-item',
                                                entry.enabled ? 'is-enabled' : 'is-disabled',
                                                isDraggingTarget ? 'is-drag-over' : '',
                                            ]
                                                .filter(Boolean)
                                                .join(' ')}
                                            draggable={true}
                                            onDragStart={() => setDragFromIdx(idx)}
                                            onDragOver={(e) => {
                                                e.preventDefault();
                                                if (dragOverIdx !== idx) setDragOverIdx(idx);
                                            }}
                                            onDrop={(e) => {
                                                e.preventDefault();
                                                if (dragFromIdx !== null && dragFromIdx !== idx) {
                                                    state.moveEntry(dragFromIdx, idx);
                                                }
                                                setDragFromIdx(null);
                                                setDragOverIdx(null);
                                            }}
                                            onDragEnd={() => {
                                                setDragFromIdx(null);
                                                setDragOverIdx(null);
                                            }}
                                        >
                                            <div className="da-ai-entry-row">
                                                <span className="da-ai-entry-grip" title="拖拽排序">
                                                    <Icon name="grip" />
                                                </span>
                                                <button
                                                    type="button"
                                                    className="da-ai-entry-expand"
                                                    aria-label={
                                                        isExpanded ? '收起条目详情' : '展开条目详情'
                                                    }
                                                    onClick={() => state.toggleEntryExpanded(entry.id)}
                                                >
                                                    <Icon
                                                        name={
                                                            isExpanded
                                                                ? 'chevronDown'
                                                                : 'chevronRight'
                                                        }
                                                    />
                                                </button>
                                                <SwitchControl
                                                    value={entry.enabled}
                                                    onChange={(checked) =>
                                                        state.toggleEntry(entry.id, checked)
                                                    }
                                                />

                                                <div
                                                    className="da-ai-entry-title-area"
                                                    onClick={() => state.toggleEntryExpanded(entry.id)}
                                                >
                                                    <span className="da-ai-entry-name">
                                                        {meta.displayName || entry.name}
                                                    </span>
                                                    <span className="da-ai-entry-badges">
                                                        <BadgeView
                                                            text={entry.role.toUpperCase()}
                                                            variant="neutral"
                                                        />
                                                        {meta.selectMode === 'radio' && (
                                                            <BadgeView text="单选" variant="primary" />
                                                        )}
                                                        {meta.selectMode === 'multi' && (
                                                            <BadgeView text="多选" variant="neutral" />
                                                        )}
                                                        {entry.marker && (
                                                            <BadgeView
                                                                text={`@${entry.marker}`}
                                                                variant="warning"
                                                            />
                                                        )}
                                                    </span>
                                                </div>

                                                <div className="da-ai-entry-ops">
                                                    <ButtonControl
                                                        variant="icon"
                                                        tooltip={PROMPTS_UI.actions.moveUp}
                                                        disabled={idx === 0}
                                                        icon="chevronUp"
                                                        onClick={() => state.moveEntry(idx, idx - 1)}
                                                    />
                                                    <ButtonControl
                                                        variant="icon"
                                                        tooltip={PROMPTS_UI.actions.moveDown}
                                                        disabled={idx === draft.entries.length - 1}
                                                        icon="chevronDown"
                                                        onClick={() => state.moveEntry(idx, idx + 1)}
                                                    />
                                                    <ButtonControl
                                                        variant="icon"
                                                        tooltip={PROMPTS_UI.actions.duplicateEntry}
                                                        icon="copy"
                                                        onClick={() => state.duplicateEntry(entry.id)}
                                                    />
                                                    <ButtonControl
                                                        variant="icon"
                                                        tooltip={PROMPTS_UI.actions.deleteEntry}
                                                        icon="trash"
                                                        onClick={() => state.removeEntry(entry.id)}
                                                    />
                                                </div>
                                            </div>

                                            {isExpanded && (
                                                <div className="da-ai-entry-drawer">
                                                    <div className="da-ai-entry-meta-grid">
                                                        <div className="da-ai-entry-field">
                                                            <label className="da-ai-inline-label">
                                                                {PROMPTS_UI.entryFields.name.label}
                                                            </label>
                                                            <TextInputControl
                                                                value={entry.name}
                                                                placeholder={
                                                                    PROMPTS_UI.entryFields.name
                                                                        .placeholder
                                                                }
                                                                debounceMs={120}
                                                                onChange={(val) =>
                                                                    state.updateEntry(entry.id, {
                                                                        name: val,
                                                                    })
                                                                }
                                                            />
                                                        </div>

                                                        <div className="da-ai-entry-field">
                                                            <label className="da-ai-inline-label">
                                                                {PROMPTS_UI.entryFields.role.label}
                                                            </label>
                                                            <SelectControl
                                                                value={entry.role}
                                                                options={roleOptions}
                                                                onChange={(val) =>
                                                                    state.updateEntry(entry.id, {
                                                                        role: val as AiMessageRole,
                                                                    })
                                                                }
                                                            />
                                                        </div>

                                                        <div className="da-ai-entry-field">
                                                            <label className="da-ai-inline-label">
                                                                {PROMPTS_UI.entryFields.marker.label}
                                                            </label>
                                                            <SelectControl
                                                                value={entry.marker ?? 'none'}
                                                                options={markerOptions}
                                                                onChange={(val) =>
                                                                    state.updateEntry(entry.id, {
                                                                        marker:
                                                                            val === 'none'
                                                                                ? null
                                                                                : (val as AiPromptMarkerType),
                                                                    })
                                                                }
                                                            />
                                                        </div>
                                                    </div>

                                                    <div className="da-ai-entry-snippets">
                                                        {QUICK_SNIPPETS.map((s) => (
                                                            <button
                                                                key={s.label}
                                                                type="button"
                                                                className="da-ai-snippet-chip"
                                                                onClick={() =>
                                                                    state.appendSnippetToEntry(
                                                                        entry.id,
                                                                        s.code
                                                                    )
                                                                }
                                                            >
                                                                {s.label}
                                                            </button>
                                                        ))}
                                                    </div>

                                                    <TextareaControl
                                                        value={entry.content}
                                                        placeholder={
                                                            PROMPTS_UI.entryFields.content.placeholder
                                                        }
                                                        rows={4}
                                                        onChange={(val) =>
                                                            state.updateEntry(entry.id, {
                                                                content: val,
                                                            })
                                                        }
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            </CardView>

            {/* 4. 实时编译预览（da-card--padded 提供标题底线与标准内边距） */}
            <CardView
                className="da-card--padded da-ai-preview-card"
                title={PROMPTS_UI.previewCard.title}
                subtitle={PROMPTS_UI.previewCard.subtitle}
                badges={
                    <div className="da-ai-preview-stats">
                        <BadgeView text={`${preview.previews.length} 条消息`} variant="primary" />
                        <BadgeView text={`${preview.totalChars} 字符`} variant="neutral" />
                        <BadgeView
                            text={`≈ ${preview.estimatedTokens} Tokens`}
                            variant="neutral"
                        />
                        {preview.omittedEmptyEntryIds.length > 0 && (
                            <BadgeView
                                text={`省略 ${preview.omittedEmptyEntryIds.length} 空条`}
                                variant="warning"
                            />
                        )}
                    </div>
                }
            >
                <div className="da-ai-preview-list">
                    {preview.previews.map((item, idx) => (
                        <div key={`${item.entryId}_${idx}`} className="da-ai-preview-item">
                            <div className="da-ai-preview-item-head">
                                <span className="da-ai-preview-seq">#{idx + 1}</span>
                                <BadgeView text={item.role} variant="primary" />
                                <span className="da-ai-preview-title">{item.entryName}</span>
                                {item.hasImage && (
                                    <BadgeView text="含图片" variant="success" />
                                )}
                                <span className="da-ai-preview-tokens">
                                    ≈ {item.estimatedTokens}t
                                </span>
                            </div>
                            <pre className="da-ai-preview-text">{item.textPreview}</pre>
                        </div>
                    ))}
                </div>
            </CardView>
        </div>
    );
}
