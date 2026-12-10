/**
 * 「AI 助手 -> 提示词预设」编排工作台面板 (`PromptsPanel`)。
 *
 * @remarks
 * 采用与全局其他设置页一致的双标准卡片层级：
 * 1. 顶部 `PresetToolbar`（`.da-prompts-preset-bar`）：管理自由预设池的新建、保存、重命名、导入、导出与删空；
 * 2. 卡片 1「模型请求参数」（`.da-ai-params-card`）：集中调节采样温度、最大输出 Token 与推理强度；
 * 3. 卡片 2「提示词编排」（`.da-ai-workbench-card`）：内置轻量化工具栏（新增提示词 / 插入上下文占位 / 展开收起全部）与拖拽重排卡片条目列表。
 */

import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { uiCatalog } from '../../../config/ui-catalog';
import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    LlmReasoningEffort,
} from '../../../domain';
import type { AiTaskMarkerSpec } from '../../../pipeline/llm';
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
import { openFloatingSurface, type FloatingMenuEntry } from '../../layout/floating-sheet';
import type { AiAssistantState } from '../../state/ai-assistant-state';
import type { Disposable, SelectOption } from '../../types';

const PROMPTS_UI = uiCatalog.aiAssistant.promptsPanel;

const ROLE_LABELS: Readonly<Record<AiMessageRole, string>> = {
    system: PROMPTS_UI.entryFields.role.options.system,
    user: PROMPTS_UI.entryFields.role.options.user,
    assistant: PROMPTS_UI.entryFields.role.options.assistant,
};

function formatMarkerShortLabel(rawLabel: string): string {
    return rawLabel.replace(/\s*\(@[^)]+\)\s*$/, '').trim() || rawLabel;
}

export function PromptsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    void state.aiSettingsSignal.value;

    const emptyImportInputRef = useRef<HTMLInputElement | null>(null);
    const draft = state.draftPreset.value;
    const availableMarkers = state.availableMarkers.value;
    const presetsList = state.getPresets();
    const dirty = state.presetDirty.value;

    const handleImportAiPresetFiles = async (files: File[]) => {
        try {
            const texts = await Promise.all(files.map((f) => f.text()));
            state.importAiPresetTexts(texts);
        } catch (err: unknown) {
            Toast.error(`导入提示词预设失败: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    const handleCreatePresetPrompt = async (copyCurrent: boolean) => {
        const name = await ConfirmDialog.prompt({
            title: copyCurrent ? '另存为新提示词预设' : '新建提示词预设',
            message: '请输入新提示词预设的名称：',
            placeholder: '例如：识图精简版 / 剧情细节追踪',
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
                        message: '当前编辑的提示词预设尚有未保存修改，切换将丢失未保存编辑，确定继续吗？',
                        title: '未保存提示',
                        confirmText: '放弃并切换',
                        cancelText: '取消',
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
                    title: '重命名提示词预设',
                    message: '请输入新的预设名称：',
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
                    message: `确定永久删除提示词预设「${draft.name}」吗？（删除后关联此预设的任务将恢复为未绑定状态，直到您重新指定）`,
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

    return (
        <div className="da-ai-prompts-panel">
            {/* 1. 顶部独立预设操作栏 */}
            <div className="da-prompts-preset-bar">
                <PresetToolbar
                    presets={presetsList.map((p) => ({
                        id: p.id,
                        name: p.name,
                    }))}
                    activePresetId={draft?.id ?? ''}
                    dirty={dirty}
                    onAction={(act, id) => handleToolbarAction(act, id)}
                    onImportFiles={(files) => void handleImportAiPresetFiles(files)}
                />
            </div>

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
                    availableMarkers={availableMarkers}
                />
            )}
        </div>
    );
}

function PromptsWorkbenchBody(props: {
    readonly state: AiAssistantState;
    readonly draft: AiPromptPreset;
    readonly availableMarkers: readonly AiTaskMarkerSpec[];
}): VNode {
    const { state, draft, availableMarkers } = props;
    const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
    const [paramsOpen, setParamsOpen] = useState<boolean>(true);
    const markerMenuRef = useRef<Disposable | null>(null);

    useEffect(() => {
        return () => {
            markerMenuRef.current?.dispose();
            markerMenuRef.current = null;
        };
    }, []);

    const expandedIds = state.expandedEntryIds.value;
    const hasAnyExpanded = draft.entries.some((entry) => expandedIds.has(entry.id));

    const roleOptions: SelectOption[] = [
        { value: 'system', label: PROMPTS_UI.entryFields.role.options.system },
        { value: 'user', label: PROMPTS_UI.entryFields.role.options.user },
        { value: 'assistant', label: PROMPTS_UI.entryFields.role.options.assistant },
    ];

    const markerLabelMap = new Map<string, string>();
    for (const spec of availableMarkers) {
        markerLabelMap.set(spec.type, formatMarkerShortLabel(spec.label));
    }

    const markerOptions: SelectOption[] = [
        { value: 'none', label: PROMPTS_UI.entryFields.marker.options.none },
        ...availableMarkers.map((spec) => ({
            value: spec.type,
            label: `${formatMarkerShortLabel(spec.label)} (@${spec.type})`,
        })),
    ];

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
        const menuEntries: FloatingMenuEntry[] = availableMarkers.map((spec) => ({
            type: 'item',
            id: spec.type,
            badgeText: `@${spec.type}`,
            label: formatMarkerShortLabel(spec.label),
            onSelect: () => state.addMarkerEntry(spec.type, spec.label),
        }));
        markerMenuRef.current = openFloatingSurface({
            stackId: 'ai-prompt-marker-picker',
            title: PROMPTS_UI.actions.markerMenuTitle,
            anchorRect: anchorEl.getBoundingClientRect(),
            preferredPlacement: 'bottom',
            align: 'start',
            desktopWidth: 280,
            entries: menuEntries,
            onClose: () => {
                markerMenuRef.current = null;
            },
        });
    };

    return (
        <>
            {/* 2. 卡片 1：模型请求参数 */}
            <CardView
                className="da-ai-params-card"
                title={PROMPTS_UI.paramsCard.title}
                subtitle={PROMPTS_UI.paramsCard.subtitle}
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
                                value={draft.params.temperature}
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
                                value={draft.params.maxTokens}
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
                                value={draft.params.reasoningEffort}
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

            {/* 3. 卡片 2：提示词编排（类酒馆卡片列表 + 卡片内置轻工具栏） */}
            <CardView
                className="da-ai-workbench-card"
                title={PROMPTS_UI.orchestratorCard.title}
                subtitle={PROMPTS_UI.orchestratorCard.subtitle}
                titleBadges={<BadgeView text={`${draft.entries.length} 条`} variant="neutral" />}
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
                                onClick={(e) =>
                                    handleOpenMarkerMenu(e.currentTarget as HTMLElement | null)
                                }
                            />
                        </div>
                        <div className="da-ai-entries-toolbar__right">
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

                    {draft.entries.length === 0 ? (
                        <div className="da-empty-hint">{PROMPTS_UI.entryFields.emptyHint}</div>
                    ) : (
                        <div className="da-ai-entries-list">
                            {draft.entries.map((entry: AiPromptEntry, idx: number) => {
                                const isExpanded = expandedIds.has(entry.id);
                                const isDraggingTarget = dragOverIdx === idx && dragFromIdx !== idx;
                                const markerShortLabel = entry.marker
                                    ? (markerLabelMap.get(entry.marker) ?? `@${entry.marker}`)
                                    : '';

                                return (
                                    <div
                                        key={entry.id}
                                        className={[
                                            'da-ai-entry-item',
                                            entry.enabled ? 'is-enabled' : 'is-disabled',
                                            entry.marker ? 'is-marker' : '',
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
                                                <span className="da-ai-entry-name">{entry.name}</span>
                                                {entry.marker && (
                                                    <span className="da-ai-marker-pill">
                                                        {markerShortLabel}
                                                    </span>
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
                                                <SwitchControl
                                                    value={entry.enabled}
                                                    onChange={(checked) =>
                                                        state.toggleEntry(entry.id, checked)
                                                    }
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

                                                {entry.marker && (
                                                    <div className="da-ai-marker-hint-bar">
                                                        <span className="da-ai-marker-hint-text">
                                                            {entry.marker === 'reference_image'
                                                                ? PROMPTS_UI.entryFields.content
                                                                      .imageMarkerHint
                                                                : PROMPTS_UI.entryFields.content
                                                                      .textMarkerHint}
                                                        </span>
                                                        {entry.marker !== 'reference_image' &&
                                                            !entry.content.includes(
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
                                                )}

                                                <div className="da-ai-entry-field">
                                                    <label className="da-ai-inline-label">
                                                        {entry.marker &&
                                                        entry.marker !== 'reference_image'
                                                            ? PROMPTS_UI.entryFields.content
                                                                  .wrapperLabel
                                                            : PROMPTS_UI.entryFields.content.label}
                                                    </label>
                                                    <TextareaControl
                                                        value={entry.content}
                                                        placeholder={
                                                            entry.marker &&
                                                            entry.marker !== 'reference_image'
                                                                ? PROMPTS_UI.entryFields.content
                                                                      .markerPlaceholder
                                                                : PROMPTS_UI.entryFields.content
                                                                      .placeholder
                                                        }
                                                        rows={entry.marker ? 3 : 4}
                                                        onChange={(val) =>
                                                            state.updateEntry(entry.id, {
                                                                content: val,
                                                            })
                                                        }
                                                    />
                                                </div>
                                            </div>
                                        )}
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
