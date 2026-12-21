/**
 * 「AI 助手 -> 提示词预设」编排工作台面板 (`PromptsPanel`)。
 *
 * @remarks
 * 采用与具体任务解耦的自由预设编排设计：
 * 1. 顶部 `PresetToolbar`（`.da-prompts-preset-bar`）：明确区分「新建空白预设」与「另存为副本」，并支持导入导出与删空；
 * 2. 兼容性状态条（`.da-ai-preset-status-area`）：展示当前预设正被哪些功能绑定及推荐占位缺口提醒（非强制锁死）；
 * 3. 卡片 1「模型请求参数」（`.da-ai-params-card`）：默认折叠并呈现头部摘要，展开可调温度、最大输出与推理强度；
 * 4. 卡片 2「提示词编排」（`.da-ai-workbench-card`）：严格区隔「静态提示词条目」与「唯一动态上下文占位槽」，提供试编译预览。
 */

import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PresetItem } from '@types';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';
import {
    isAiPromptMarkerEntry,
    type AiMessageRole,
    type AiPromptEntry,
    type AiPromptPresetData,
    type AiTaskId,
    type LlmReasoningEffort,
} from '../../../domain';
import type { AiTaskDefinition, AiTaskMarkerDescriptor } from '../../../pipeline/llm';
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
    ModalShell,
    NumberInputControl,
    SelectControl,
    SwitchControl,
    TextInputControl,
    TextareaControl,
    mountModalPortal,
    type ModalPortalHandle,
} from '../../framework';
import { openFloatingSurface, type FloatingMenuEntry } from '../../layout/floating-sheet';
import type { AiAssistantState, PresetMarkerGapItem } from '../../state/ai-assistant-state';
import type { Disposable, SelectOption } from '../../types';

const PROMPTS_UI = uiCatalog.aiAssistant.promptsPanel;
const TOOLBAR_UI = uiCatalog.providers.shared.presetToolbar;

const ROLE_LABELS: Readonly<Record<AiMessageRole, string>> = {
    system: PROMPTS_UI.entryFields.role.options.system,
    user: PROMPTS_UI.entryFields.role.options.user,
    assistant: PROMPTS_UI.entryFields.role.options.assistant,
};

const EFFORT_SHORT_LABELS: Readonly<Record<LlmReasoningEffort, string>> =
    PROMPTS_UI.paramsFields.reasoningEffort.shortLabels;
const DIALOGS_UI = PROMPTS_UI.dialogs;
const BINDINGS_UI = uiCatalog.aiAssistant.bindingsPanel;

function formatEntryDisplayName(
    entry: AiPromptEntry,
    descriptorMap: ReadonlyMap<string, AiTaskMarkerDescriptor>
): string {
    if (isAiPromptMarkerEntry(entry)) {
        return descriptorMap.get(entry.marker)?.label ?? `@${entry.marker}`;
    }
    return entry.name;
}

function DraftCompilePreviewModalContent(props: {
    readonly state: AiAssistantState;
    readonly preset: PresetItem<AiPromptPresetData>;
    readonly tasks: readonly AiTaskDefinition[];
    readonly initialTaskId: AiTaskId;
    readonly descriptorMap: ReadonlyMap<string, AiTaskMarkerDescriptor>;
    readonly onClose: () => void;
}): VNode {
    const { state, preset, tasks, initialTaskId, descriptorMap, onClose } = props;
    const [selectedTaskId, setSelectedTaskId] = useState<AiTaskId>(
        initialTaskId || tasks[0]?.taskId || ''
    );
    const previewUi = PROMPTS_UI.draftPreviewModal;
    const activeTask = tasks.find((t) => t.taskId === selectedTaskId) ?? tasks[0];
    const compiled = activeTask ? state.previewDraftForTask(activeTask.taskId) : null;

    const taskOptions: SelectOption[] = tasks.map((def) => ({
        value: def.taskId,
        label: def.label,
    }));

    const omittedNames =
        compiled && compiled.omittedEmptyEntryIds.length > 0
            ? compiled.omittedEmptyEntryIds
                  .map((id) => {
                      const found = preset.data.entries.find((e) => e.id === id);
                      return found ? formatEntryDisplayName(found, descriptorMap) : id;
                  })
                  .join('、')
            : '';

    return (
        <ModalShell
            id="ai-draft-preview-modal"
            size="md"
            title={`${previewUi.title} · ${preset.name}`}
            subtitle={previewUi.subtitle}
            panelClassName="da-ai-draft-preview-panel"
            onClose={onClose}
            footerRight={
                <ButtonControl
                    size="sm"
                    variant="secondary"
                    label={previewUi.closeBtn}
                    onClick={onClose}
                />
            }
        >
            {tasks.length === 0 ? (
                <div className="da-empty-hint">{previewUi.noTaskHint}</div>
            ) : (
                <div className="da-ai-draft-preview-body">
                    <div className="da-ai-preview-scenario-bar">
                        <span className="da-ai-inline-label">{previewUi.taskLabel}</span>
                        <div className="da-ai-preview-scenario-select">
                            <SelectControl
                                value={activeTask?.taskId ?? ''}
                                options={taskOptions}
                                onChange={(val) => setSelectedTaskId(val as AiTaskId)}
                            />
                        </div>
                    </div>

                    {omittedNames && (
                        <div className="da-ai-preview-omitted-note">
                            <Icon name="info" size={14} />
                            <span>
                                {formatUiText(previewUi.omittedNoteTemplate, {
                                    count: compiled!.omittedEmptyEntryIds.length,
                                    names: omittedNames,
                                })}
                            </span>
                        </div>
                    )}

                    {!compiled || compiled.previews.length === 0 ? (
                        <div className="da-empty-hint">{previewUi.emptyHint}</div>
                    ) : (
                        <div className="da-ai-preview-list">
                            {compiled.previews.map((item, idx) => (
                                <div key={`${item.entryId}_${idx}`} className="da-ai-preview-item">
                                    <div className="da-ai-preview-item-head">
                                        <span className="da-ai-preview-seq">#{idx + 1}</span>
                                        <BadgeView text={item.role} variant="primary" />
                                        <span className="da-ai-preview-title">
                                            {item.entryName}
                                        </span>
                                        {item.hasImage && (
                                            <BadgeView
                                                text={BINDINGS_UI.previewCard.hasImageBadge}
                                                variant="success"
                                            />
                                        )}
                                    </div>
                                    <pre className="da-ai-preview-text">{item.textPreview}</pre>
                                </div>
                            ))}
                        </div>
                    )}
                </div>
            )}
        </ModalShell>
    );
}

export function PromptsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    void state.aiSettingsSignal.value;

    const emptyImportInputRef = useRef<HTMLInputElement | null>(null);
    const draft = state.draftPreset.value;
    const descriptorList = state.availableMarkerDescriptors.value;
    const registeredTasks = state.registeredTasks.value;
    const boundTasks = state.boundTasksForDraft.value;
    const markerGaps = state.recommendedMarkerGaps.value;
    const presetsList = state.getPresets();
    const dirty = state.presetDirty.value;

    const handleImportAiPresetFiles = async (files: File[]) => {
        try {
            await state.importPresetFiles(files);
        } catch (err: unknown) {
            Toast.error(`导入提示词预设失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    const handleCreatePresetPrompt = async (copyCurrent: boolean) => {
        const name = await ConfirmDialog.prompt({
            title: copyCurrent ? DIALOGS_UI.copySaveAsTitle : DIALOGS_UI.createNewTitle,
            message: copyCurrent ? DIALOGS_UI.copySaveAsMessage : DIALOGS_UI.createNewMessage,
            placeholder: DIALOGS_UI.createPlaceholder,
            defaultValue:
                copyCurrent && draft ? `${draft.name} (副本)` : `AI 预设 #${presetsList.length + 1}`,
        });
        if (!name || !name.trim()) return;
        state.createNewPreset(name.trim(), copyCurrent);
    };

    const handleToolbarAction = async (action: PresetActionType, targetId: string) => {
        switch (action) {
            case 'select': {
                if (!targetId || targetId === state.selectedPresetId.peek()) return;
                if (state.presetDirty.peek()) {
                    const ok = await ConfirmDialog.confirm({
                        message: DIALOGS_UI.switchDirtyMessage,
                        title: DIALOGS_UI.switchDirtyTitle,
                        confirmText: DIALOGS_UI.switchDirtyConfirm,
                        cancelText: DIALOGS_UI.switchDirtyCancel,
                        isDanger: true,
                    });
                    if (!ok) return;
                }
                state.selectPresetForEdit(targetId);
                return;
            }
            case 'new':
                await handleCreatePresetPrompt(false);
                return;
            case 'saveAs':
                await handleCreatePresetPrompt(true);
                return;
            case 'save':
                state.saveDraftPreset();
                return;
            case 'reset':
                state.resetDraftToSaved();
                return;
            case 'rename': {
                if (!draft) return;
                const nextName = await ConfirmDialog.prompt({
                    title: DIALOGS_UI.renameTitle,
                    message: DIALOGS_UI.renameMessage,
                    defaultValue: draft.name,
                });
                if (!nextName || !nextName.trim()) return;
                state.renameActivePreset(nextName.trim());
                return;
            }
            case 'export': {
                const payload = state.buildExportActivePayload();
                if (!payload) return;
                downloadJsonFile(payload.filename, payload.content);
                Toast.success(`已导出预设：${payload.filename}`);
                return;
            }
            case 'exportAll': {
                const payload = state.buildExportAllPayload();
                if (!payload) return;
                downloadJsonFile(payload.filename, payload.content);
                Toast.success(`已批量导出全部预设：${payload.filename}`);
                return;
            }
            case 'delete': {
                if (!draft) return;
                const ok = await ConfirmDialog.confirm({
                    message: formatUiText(DIALOGS_UI.deleteMessageTemplate, { name: draft.name }),
                    title: DIALOGS_UI.deleteTitle,
                    confirmText: DIALOGS_UI.deleteConfirm,
                    cancelText: DIALOGS_UI.deleteCancel,
                    isDanger: true,
                });
                if (ok) {
                    state.deleteActivePreset();
                }
                return;
            }
        }
    };

    return (
        <div className="da-ai-prompts-panel">
            {/* 1. 顶部独立预设操作栏（仅在预设池非空时显示，避免空态与卡片按钮重复） */}
            {draft && (
                <div className="da-prompts-preset-bar">
                    <PresetToolbar
                        presets={presetsList.map((p) => ({
                            id: p.id,
                            name: p.name,
                        }))}
                        activePresetId={draft.id}
                        dirty={dirty}
                        showNewButton={true}
                        newButtonTooltip={TOOLBAR_UI.actions.new}
                        onAction={(act, id) => handleToolbarAction(act, id)}
                        onImportFiles={(files) => void handleImportAiPresetFiles(files)}
                    />
                </div>
            )}

            {!draft ? (
                <CardView
                    className="da-card--padded da-ai-empty-presets"
                    title={PROMPTS_UI.emptyCard.title}
                    subtitle={PROMPTS_UI.emptyCard.subtitle}
                >
                    <div className="da-ai-empty-presets-actions">
                        <ButtonControl
                            size="md"
                            variant="primary"
                            icon="plus"
                            label={PROMPTS_UI.emptyCard.newBtn}
                            onClick={() => void handleCreatePresetPrompt(false)}
                        />
                        <ButtonControl
                            size="md"
                            variant="secondary"
                            icon="fileImport"
                            label={PROMPTS_UI.emptyCard.importBtn}
                            onClick={() => emptyImportInputRef.current?.click()}
                        />
                        <input
                            ref={emptyImportInputRef}
                            type="file"
                            accept=".json,application/json"
                            multiple={true}
                            className="da-hidden"
                            onChange={(e) => {
                                const inputEl = e.currentTarget as HTMLInputElement;
                                const files = inputEl.files ? Array.from(inputEl.files) : [];
                                if (files.length > 0) {
                                    void handleImportAiPresetFiles(files);
                                    inputEl.value = '';
                                }
                            }}
                        />
                    </div>
                </CardView>
            ) : (
                <PromptsWorkbenchBody
                    state={state}
                    draft={draft}
                    descriptorList={descriptorList}
                    registeredTasks={registeredTasks}
                    boundTasks={boundTasks}
                    markerGaps={markerGaps}
                />
            )}
        </div>
    );
}

function PromptsWorkbenchBody(props: {
    readonly state: AiAssistantState;
    readonly draft: PresetItem<AiPromptPresetData>;
    readonly descriptorList: readonly AiTaskMarkerDescriptor[];
    readonly registeredTasks: readonly AiTaskDefinition[];
    readonly boundTasks: readonly AiTaskDefinition[];
    readonly markerGaps: readonly PresetMarkerGapItem[];
}): VNode {
    const { state, draft, descriptorList, registeredTasks, boundTasks, markerGaps } = props;
    const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
    const [paramsOpen, setParamsOpen] = useState<boolean>(false);
    const markerMenuRef = useRef<Disposable | null>(null);
    const previewPortalRef = useRef<ModalPortalHandle | null>(null);

    useEffect(() => {
        return () => {
            markerMenuRef.current?.dispose();
            markerMenuRef.current = null;
            previewPortalRef.current?.dispose();
            previewPortalRef.current = null;
        };
    }, []);

    const expandedIds = state.expandedEntryIds.value;
    const draftMarkerSet = state.draftMarkerSet.value;
    const hasAnyExpanded = draft.data.entries.some((entry) => expandedIds.has(entry.id));

    const roleOptions: SelectOption[] = [
        { value: 'system', label: PROMPTS_UI.entryFields.role.options.system },
        { value: 'user', label: PROMPTS_UI.entryFields.role.options.user },
        { value: 'assistant', label: PROMPTS_UI.entryFields.role.options.assistant },
    ];

    const descriptorMap = new Map<string, AiTaskMarkerDescriptor>();
    for (const spec of descriptorList) {
        descriptorMap.set(spec.type, spec);
    }

    const boundTaskIdSet = new Set(boundTasks.map((t) => t.taskId));

    const effortOptions: SelectOption[] = [
        { value: 'default', label: PROMPTS_UI.paramsFields.reasoningEffort.options.default },
        { value: 'none', label: PROMPTS_UI.paramsFields.reasoningEffort.options.none },
        { value: 'low', label: PROMPTS_UI.paramsFields.reasoningEffort.options.low },
        { value: 'medium', label: PROMPTS_UI.paramsFields.reasoningEffort.options.medium },
        { value: 'high', label: PROMPTS_UI.paramsFields.reasoningEffort.options.high },
        { value: 'max', label: PROMPTS_UI.paramsFields.reasoningEffort.options.max },
    ];

    const handleOpenMarkerMenu = (anchorEl: HTMLElement | null) => {
        if (!anchorEl) return;

        const universalItems: AiTaskMarkerDescriptor[] = [];
        const exclusiveGroups = new Map<string, { label: string; items: AiTaskMarkerDescriptor[] }>();

        for (const spec of descriptorList) {
            if (spec.sourceTasks.length === 1) {
                const owner = spec.sourceTasks[0];
                const existing = exclusiveGroups.get(owner.taskId);
                if (existing) {
                    existing.items.push(spec);
                } else {
                    exclusiveGroups.set(owner.taskId, {
                        label: formatUiText(PROMPTS_UI.exclusiveGroupSuffixTemplate, {
                            group: owner.shortLabel,
                        }).replace(/^\s*·\s*/, ''),
                        items: [spec],
                    });
                }
            } else {
                universalItems.push(spec);
            }
        }

        const buildItemEntry = (spec: AiTaskMarkerDescriptor): FloatingMenuEntry => {
            const added = draftMarkerSet.has(spec.type);
            return {
                type: 'item',
                id: spec.type,
                disabled: added,
                badgeText: added
                    ? `@${spec.type} · ${PROMPTS_UI.entryFields.markerAlreadyAdded}`
                    : `@${spec.type}`,
                label: spec.label,
                description: added
                    ? PROMPTS_UI.entryFields.markerAlreadyAddedDesc
                    : spec.description,
                onSelect: () => {
                    state.addMarkerEntry(spec.type);
                },
            };
        };

        const menuEntries: FloatingMenuEntry[] = [];
        if (universalItems.length > 0) {
            menuEntries.push({
                type: 'header',
                label: PROMPTS_UI.entryFields.markerScopeUniversal,
            });
            for (const item of universalItems) {
                menuEntries.push(buildItemEntry(item));
            }
        }
        for (const group of exclusiveGroups.values()) {
            menuEntries.push({
                type: 'header',
                label: group.label,
            });
            for (const item of group.items) {
                menuEntries.push(buildItemEntry(item));
            }
        }

        markerMenuRef.current = openFloatingSurface({
            stackId: 'ai-prompt-marker-picker',
            title: PROMPTS_UI.actions.markerMenuTitle,
            anchorRect: anchorEl.getBoundingClientRect(),
            preferredPlacement: 'bottom',
            align: 'start',
            desktopWidth: 320,
            entries: menuEntries,
            onClose: () => {
                markerMenuRef.current = null;
            },
        });
    };

    const handleOpenDraftPreview = () => {
        previewPortalRef.current?.dispose();
        const latestDraft = state.draftPreset.peek() ?? draft;
        const defaultTaskId = boundTasks[0]?.taskId ?? registeredTasks[0]?.taskId ?? '';
        const portal = mountModalPortal(
            (handle) => (
                <DraftCompilePreviewModalContent
                    state={state}
                    preset={latestDraft}
                    tasks={registeredTasks}
                    initialTaskId={defaultTaskId}
                    descriptorMap={descriptorMap}
                    onClose={() => handle.dispose()}
                />
            ),
            {
                onDispose: () => {
                    if (previewPortalRef.current === portal) {
                        previewPortalRef.current = null;
                    }
                },
            }
        );
        previewPortalRef.current = portal;
    };

    const effortSummary =
        EFFORT_SHORT_LABELS[draft.data.params.reasoningEffort] ?? draft.data.params.reasoningEffort;
    const paramsSummaryText = formatUiText(PROMPTS_UI.paramsSummaryTemplate, {
        temperature: draft.data.params.temperature,
        maxTokens: draft.data.params.maxTokens,
        effort: effortSummary,
    });
    const allMarkersAdded =
        descriptorList.length > 0 &&
        descriptorList.every((spec) => draftMarkerSet.has(spec.type));

    return (
        <>
            {/* 1.5 当前预设绑定关系与兼容性温和提醒 */}
            <div className="da-ai-preset-status-area">
                <div className="da-ai-binding-status-bar">
                    {boundTasks.length > 0 ? (
                        <>
                            <span className="da-ai-binding-status-label">
                                {PROMPTS_UI.bindingStatus.boundPrefix}
                            </span>
                            <div className="da-ai-binding-status-badges">
                                {boundTasks.map((task) => (
                                    <BadgeView
                                        key={task.taskId}
                                        variant="info"
                                        text={task.shortLabel || task.label}
                                    />
                                ))}
                            </div>
                        </>
                    ) : (
                        <span className="da-ai-binding-status-unbound">
                            {PROMPTS_UI.bindingStatus.unboundText}
                        </span>
                    )}
                </div>

                {markerGaps.length > 0 && (
                    <div className="da-ai-compat-notice">
                        <div className="da-ai-compat-notice__text">
                            <Icon name="alertTriangle" size={14} />
                            <span>
                                {PROMPTS_UI.bindingStatus.missingHintPrefix}
                                {markerGaps
                                    .map((g) => `${g.descriptor.label} (@${g.descriptor.type})`)
                                    .join('、')}
                            </span>
                        </div>
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label={PROMPTS_UI.bindingStatus.fixMissingBtn}
                            onClick={() => {
                                void state.fixMissingRecommendedMarkers();
                            }}
                        />
                    </div>
                )}
            </div>

            {/* 2. 卡片 1：模型请求参数（默认折叠并显示摘要，让出首屏） */}
            <CardView
                className="da-ai-params-card"
                title={PROMPTS_UI.paramsCard.title}
                subtitle={PROMPTS_UI.paramsCard.subtitle}
                titleBadges={<BadgeView text={paramsSummaryText} variant="neutral" />}
                actions={
                    <ButtonControl
                        size="sm"
                        variant="ghost"
                        icon={paramsOpen ? 'chevronUp' : 'chevronDown'}
                        label={paramsOpen ? PROMPTS_UI.actions.collapse : PROMPTS_UI.actions.expand}
                        onClick={() => setParamsOpen((v) => !v)}
                    />
                }
            >
                {paramsOpen && (
                    <div className="da-ai-params-rows">
                        <FormFieldView
                            label={PROMPTS_UI.paramsFields.temperature.label}
                            tooltip={PROMPTS_UI.paramsFields.temperature.tooltip}
                            width="w-120"
                        >
                            <NumberInputControl
                                value={draft.data.params.temperature}
                                min={0}
                                max={2}
                                step={0.1}
                                precision={2}
                                onChange={(val) => state.updateDraftParams({ temperature: val })}
                            />
                        </FormFieldView>

                        <FormFieldView
                            label={PROMPTS_UI.paramsFields.maxTokens.label}
                            tooltip={PROMPTS_UI.paramsFields.maxTokens.tooltip}
                            width="w-120"
                        >
                            <NumberInputControl
                                value={draft.data.params.maxTokens}
                                min={128}
                                max={65536}
                                step={128}
                                precision={0}
                                onChange={(val) => state.updateDraftParams({ maxTokens: val })}
                            />
                        </FormFieldView>

                        <FormFieldView
                            label={PROMPTS_UI.paramsFields.reasoningEffort.label}
                            tooltip={PROMPTS_UI.paramsFields.reasoningEffort.tooltip}
                            width="w-240"
                        >
                            <SelectControl
                                value={draft.data.params.reasoningEffort}
                                options={effortOptions}
                                onChange={(val) =>
                                    state.updateDraftParams({
                                        reasoningEffort: val as LlmReasoningEffort,
                                    })
                                }
                            />
                        </FormFieldView>
                    </div>
                )}
            </CardView>

            {/* 3. 卡片 2：提示词编排（静态提示词块 + 唯一动态上下文占位槽） */}
            <CardView
                className="da-ai-workbench-card"
                title={PROMPTS_UI.orchestratorCard.title}
                subtitle={PROMPTS_UI.orchestratorCard.subtitle}
                titleBadges={<BadgeView text={`${draft.data.entries.length} 条`} variant="neutral" />}
            >
                <div className="da-ai-entries-body">
                    <div className="da-ai-entries-toolbar">
                        <div className="da-ai-entries-toolbar__left">
                            <ButtonControl
                                size="sm"
                                variant="primary"
                                icon="plus"
                                label={PROMPTS_UI.actions.addEntry}
                                onClick={() => state.addEntry()}
                            />
                            <ButtonControl
                                size="sm"
                                variant="secondary"
                                icon="sparkles"
                                label={PROMPTS_UI.actions.addMarker}
                                tooltip={
                                    allMarkersAdded
                                        ? PROMPTS_UI.actions.allMarkersAdded
                                        : PROMPTS_UI.actions.markerMenuTitle
                                }
                                disabled={descriptorList.length === 0}
                                onClick={(e) =>
                                    handleOpenMarkerMenu(e.currentTarget as HTMLElement | null)
                                }
                            />
                        </div>
                        <div className="da-ai-entries-toolbar__right">
                            <ButtonControl
                                size="sm"
                                variant="ghost"
                                icon="eye"
                                label={PROMPTS_UI.actions.previewDraft}
                                disabled={registeredTasks.length === 0}
                                onClick={handleOpenDraftPreview}
                            />
                            <ButtonControl
                                size="sm"
                                variant="ghost"
                                icon={hasAnyExpanded ? 'chevronsDownUp' : 'chevronsUpDown'}
                                label={
                                    hasAnyExpanded
                                        ? PROMPTS_UI.actions.collapseAll
                                        : PROMPTS_UI.actions.expandAll
                                }
                                onClick={() =>
                                    hasAnyExpanded
                                        ? state.collapseAllEntries()
                                        : state.expandAllEntries()
                                }
                            />
                        </div>
                    </div>

                    {draft.data.entries.length === 0 ? (
                        <div className="da-empty-hint">{PROMPTS_UI.entryFields.emptyHint}</div>
                    ) : (
                        <div className="da-ai-entries-list">
                            {draft.data.entries.map((entry: AiPromptEntry, idx: number) => {
                                const isMarker = isAiPromptMarkerEntry(entry);
                                const isExpanded = expandedIds.has(entry.id);
                                const isDraggingTarget = dragOverIdx === idx && dragFromIdx !== idx;
                                const descriptor = isMarker
                                    ? descriptorMap.get(entry.marker)
                                    : undefined;
                                const displayName = isMarker
                                    ? descriptor?.label ?? `@${entry.marker}`
                                    : entry.name;
                                const sourceTasks = descriptor?.sourceTasks ?? [];
                                const isUnusedByBound =
                                    isMarker &&
                                    boundTasks.length > 0 &&
                                    sourceTasks.length > 0 &&
                                    !sourceTasks.some((t) => boundTaskIdSet.has(t.taskId));
                                const scopeText =
                                    sourceTasks.length === 1
                                        ? sourceTasks[0].shortLabel
                                        : PROMPTS_UI.entryFields.markerScopeUniversal;

                                return (
                                    <div
                                        key={entry.id}
                                        className={[
                                            'da-ai-entry-item',
                                            entry.enabled ? 'is-enabled' : 'is-disabled',
                                            isMarker ? 'is-marker' : 'is-prompt',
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
                                            <span className="da-ai-entry-grip" title="拖拽调整顺序">
                                                <Icon name="grip" />
                                            </span>
                                            <button
                                                type="button"
                                                className="da-ai-entry-expand"
                                                aria-label={isExpanded ? '收起条目' : '展开条目'}
                                                aria-expanded={isExpanded}
                                                onClick={() => state.toggleEntryExpanded(entry.id)}
                                            >
                                                <Icon
                                                    name={isExpanded ? 'chevronDown' : 'chevronRight'}
                                                />
                                            </button>

                                            <span className={`da-ai-role-pill is-${entry.role}`}>
                                                {ROLE_LABELS[entry.role]}
                                            </span>

                                            <div
                                                className="da-ai-entry-title-area"
                                                onClick={() => state.toggleEntryExpanded(entry.id)}
                                            >
                                                <span className="da-ai-entry-name">
                                                    {displayName}
                                                </span>
                                                {isMarker && (
                                                    <>
                                                        <span className="da-ai-marker-pill">
                                                            @{entry.marker}
                                                        </span>
                                                        <span
                                                            className={`da-ai-scope-pill${
                                                                isUnusedByBound ? ' is-unused' : ''
                                                            }`}
                                                        >
                                                            {isUnusedByBound
                                                                ? `${scopeText} · ${PROMPTS_UI.entryFields.markerUnusedByBound}`
                                                                : scopeText}
                                                        </span>
                                                    </>
                                                )}
                                            </div>

                                            <div className="da-ai-entry-right">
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
                                                        disabled={idx === draft.data.entries.length - 1}
                                                        icon="chevronDown"
                                                        onClick={() => state.moveEntry(idx, idx + 1)}
                                                    />
                                                    {!isMarker && (
                                                        <ButtonControl
                                                            variant="icon"
                                                            tooltip={
                                                                PROMPTS_UI.actions.duplicateEntry
                                                            }
                                                            icon="copy"
                                                            onClick={() => {
                                                                void state.duplicateEntry(entry.id);
                                                            }}
                                                        />
                                                    )}
                                                    <ButtonControl
                                                        variant="icon"
                                                        tooltip={
                                                            isMarker
                                                                ? PROMPTS_UI.actions.removeMarker
                                                                : PROMPTS_UI.actions.deleteEntry
                                                        }
                                                        icon="trash"
                                                        onClick={() => state.removeEntry(entry.id)}
                                                    />
                                                </div>
                                                <SwitchControl
                                                    value={entry.enabled}
                                                    onChange={(checked) =>
                                                        state.toggleEntry(entry.id, checked)
                                                    }
                                                />
                                            </div>
                                        </div>

                                        {isExpanded &&
                                            (isMarker ? (
                                                <div className="da-ai-entry-drawer">
                                                    <div className="da-ai-marker-info-box">
                                                        <div className="da-ai-marker-info-head">
                                                            <span className="da-ai-marker-info-title">
                                                                {PROMPTS_UI.entryFields.markerBadgePrefix}
                                                                ：{displayName}
                                                            </span>
                                                            <span className="da-ai-marker-pill">
                                                                @{entry.marker}
                                                            </span>
                                                            <span className="da-ai-scope-pill">
                                                                {scopeText}
                                                            </span>
                                                        </div>
                                                        <div className="da-ai-marker-hint-text">
                                                            {descriptor?.description ||
                                                                (entry.marker === 'reference_image'
                                                                    ? PROMPTS_UI.entryFields.content
                                                                          .imageMarkerHint
                                                                    : PROMPTS_UI.entryFields.content
                                                                          .textMarkerHint)}
                                                        </div>
                                                    </div>

                                                    <div className="da-ai-marker-meta-row">
                                                        <div className="da-ai-entry-field">
                                                            <label className="da-ai-inline-label">
                                                                {PROMPTS_UI.entryFields.role.label}
                                                            </label>
                                                            <SelectControl
                                                                value={entry.role}
                                                                options={roleOptions}
                                                                onChange={(val) =>
                                                                    state.updateMarkerEntry(
                                                                        entry.id,
                                                                        {
                                                                            role: val as AiMessageRole,
                                                                        }
                                                                    )
                                                                }
                                                            />
                                                        </div>
                                                        {descriptor?.description && (
                                                            <div className="da-ai-marker-role-hint">
                                                                {entry.marker === 'reference_image'
                                                                    ? PROMPTS_UI.entryFields.content
                                                                          .imageMarkerHint
                                                                    : PROMPTS_UI.entryFields.content
                                                                          .textMarkerHint}
                                                            </div>
                                                        )}
                                                    </div>

                                                    <div className="da-ai-entry-field">
                                                        <div className="da-ai-wrapper-label-row">
                                                            <label className="da-ai-inline-label">
                                                                {entry.marker === 'reference_image'
                                                                    ? PROMPTS_UI.entryFields.content
                                                                          .imageWrapperLabel
                                                                    : PROMPTS_UI.entryFields.content
                                                                          .wrapperLabel}
                                                            </label>
                                                            {entry.marker !== 'reference_image' &&
                                                                !(entry.wrapper || '').includes(
                                                                    '{{marker_content}}'
                                                                ) && (
                                                                    <button
                                                                        type="button"
                                                                        className="da-ai-snippet-chip"
                                                                        onClick={() =>
                                                                            state.insertMarkerTokenInEntry(
                                                                                entry.id
                                                                            )
                                                                        }
                                                                    >
                                                                        {
                                                                            PROMPTS_UI.actions
                                                                                .insertMarkerToken
                                                                        }
                                                                    </button>
                                                                )}
                                                        </div>
                                                        <div className="da-ai-field-subhint">
                                                            {entry.marker === 'reference_image'
                                                                ? PROMPTS_UI.entryFields.content
                                                                      .imageWrapperSubhint
                                                                : PROMPTS_UI.entryFields.content
                                                                      .wrapperSubhint}
                                                        </div>
                                                        <TextareaControl
                                                            value={entry.wrapper || ''}
                                                            placeholder={
                                                                entry.marker === 'reference_image'
                                                                    ? PROMPTS_UI.entryFields.content
                                                                          .imagePlaceholder
                                                                    : PROMPTS_UI.entryFields.content
                                                                          .markerPlaceholder
                                                            }
                                                            rows={3}
                                                            onChange={(val) =>
                                                                state.updateMarkerEntry(entry.id, {
                                                                    wrapper: val,
                                                                })
                                                            }
                                                        />
                                                    </div>
                                                </div>
                                            ) : (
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
                                                                    state.updatePromptEntry(
                                                                        entry.id,
                                                                        {
                                                                            name: val,
                                                                        }
                                                                    )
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
                                                                    state.updatePromptEntry(
                                                                        entry.id,
                                                                        {
                                                                            role: val as AiMessageRole,
                                                                        }
                                                                    )
                                                                }
                                                            />
                                                        </div>
                                                    </div>

                                                    <div className="da-ai-entry-field">
                                                        <label className="da-ai-inline-label">
                                                            {PROMPTS_UI.entryFields.content.label}
                                                        </label>
                                                        <TextareaControl
                                                            value={entry.content}
                                                            placeholder={
                                                                PROMPTS_UI.entryFields.content
                                                                    .placeholder
                                                            }
                                                            rows={4}
                                                            onChange={(val) =>
                                                                state.updatePromptEntry(entry.id, {
                                                                    content: val,
                                                                })
                                                            }
                                                        />
                                                    </div>
                                                </div>
                                            ))}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </CardView>
        </>
    );
}
