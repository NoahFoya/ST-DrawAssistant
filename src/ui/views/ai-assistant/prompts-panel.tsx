/**
 * 「AI 助手 -> 提示词预设」统一预设工作台面板 (`PromptsPanel`)。
 *
 * @remarks
 * 采用与 `PromptsTab` 一致的视觉层级与对齐节奏：
 * 1. 顶部独立 `PresetToolbar`（`.da-prompts-preset-bar`）：管理自由预设池的新建、保存、重命名、导入、导出与删空；
 * 2. 当预设池为空时展示引导卡片，支持一键「新建空白预设」或「导入 JSON 预设」；
 * 3. 主工作台卡片（`.da-ai-workbench-card`）：直接编辑当前预设自带的模型请求参数（采样温度 / 最大输出 Token / 推理强度）及模块化提示词条目；
 * 4. 实时编译预览卡片（`.da-card--padded`）：支持任选已注册业务场景模拟上下文数据，即时查看编排结果与请求参数摘要。
 */

import type { VNode } from 'preact';
import { useRef, useState } from 'preact/hooks';
import { uiCatalog } from '../../../config/ui-catalog';
import type {
    AiMessageRole,
    AiPromptEntry,
    AiPromptMarkerType,
    AiPromptPreset,
    AiTaskId,
    CompilePromptResult,
    LlmReasoningEffort,
} from '../../../domain';
import { parseEntryGroupMeta } from '../../../domain';
import type { AiTaskDefinition, AiTaskMarkerSpec } from '../../../pipeline/llm';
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

export function PromptsPanel(props: { readonly state: AiAssistantState }): VNode {
    const { state } = props;
    void state.aiSettingsSignal.value;

    const emptyImportInputRef = useRef<HTMLInputElement | null>(null);
    const draft = state.draftPreset.value;
    const preview = state.previewCompiled.value;
    const registeredTasks = state.registeredTasks.value;
    const availableMarkers = state.availableMarkers.value;
    const presetsList = state.getPresets();
    const dirty = state.presetDirty.value;

    const handleImportAiPresetFiles = async (files: File[]) => {
        try {
            const texts = await Promise.all(files.map((f) => f.text()));
            state.importAiPresetTexts(texts);
        } catch (err: unknown) {
            Toast.error(err instanceof Error ? err.message : '导入 AI 助手提示词预设失败');
        }
    };

    const handleCreatePresetPrompt = async (copyCurrent: boolean) => {
        const baseName =
            copyCurrent && draft?.name ? `${draft.name} (自定义)` : '新建提示词预设';
        const name = await ConfirmDialog.prompt({
            message: '请输入提示词预设名称：',
            title: copyCurrent ? '另存提示词预设' : '新建空白提示词预设',
            defaultValue: baseName,
            placeholder: '请输入预设名称',
            validator: (v: string) => (!v.trim() ? '预设名称不能为空' : null),
        });
        if (name && name.trim()) {
            state.createNewPreset(name.trim(), copyCurrent);
        }
    };

    const handleToolbarAction = async (
        action: PresetActionType,
        targetId?: string
    ): Promise<boolean | void> => {
        switch (action) {
            case 'select': {
                if (!targetId || targetId === draft?.id) return;
                if (state.presetDirty.peek()) {
                    const ok = await ConfirmDialog.confirm({
                        message: '当前预设有未保存修改，切换预设将丢弃未保存内容，确定继续吗？',
                        title: '切换提示词预设',
                        confirmText: '放弃并切换',
                        cancelText: '取消',
                        isDanger: true,
                    });
                    if (!ok) return false;
                }
                state.selectPresetForEdit(targetId);
                return true;
            }
            case 'save': {
                state.saveDraftPreset();
                return;
            }
            case 'new': {
                if (state.presetDirty.peek()) {
                    const ok = await ConfirmDialog.confirm({
                        message: '当前预设有未保存修改，新建空白预设将丢弃未保存内容，确定继续吗？',
                        title: '新建空白提示词预设',
                        confirmText: '放弃并新建',
                        cancelText: '取消',
                        isDanger: true,
                    });
                    if (!ok) return false;
                }
                await handleCreatePresetPrompt(false);
                return;
            }
            case 'saveAs': {
                await handleCreatePresetPrompt(Boolean(draft));
                return;
            }
            case 'rename': {
                if (!draft) return;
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
                const payload = state.buildExportAllPayload();
                if (payload) {
                    downloadJsonFile(payload.filename, payload.content);
                    Toast.success('已批量导出全部提示词预设');
                }
                return;
            }
            case 'delete': {
                if (!draft) return;
                const ok = await ConfirmDialog.confirm({
                    message: `确定永久删除提示词预设「${draft.name}」吗？若有功能任务正在绑定该预设，其绑定状态将被一并解除。`,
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
            {/* 1. 顶部统一预设操作栏 */}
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

            {!draft || !preview ? (
                <CardView
                    className="da-card--padded da-ai-empty-presets"
                    title={PROMPTS_UI.emptyCard.title}
                    subtitle={PROMPTS_UI.emptyCard.subtitle}
                >
                    <p className="da-ai-empty-presets-desc">{PROMPTS_UI.emptyCard.description}</p>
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
                    preview={preview}
                    registeredTasks={registeredTasks}
                    availableMarkers={availableMarkers}
                />
            )}
        </div>
    );
}

function PromptsWorkbenchBody(props: {
    readonly state: AiAssistantState;
    readonly draft: AiPromptPreset;
    readonly preview: CompilePromptResult;
    readonly registeredTasks: readonly AiTaskDefinition[];
    readonly availableMarkers: readonly AiTaskMarkerSpec[];
}): VNode {
    const { state, draft, preview, registeredTasks, availableMarkers } = props;
    const [dragFromIdx, setDragFromIdx] = useState<number | null>(null);
    const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);
    const [paramsOpen, setParamsOpen] = useState<boolean>(true);

    const expandedIds = state.expandedEntryIds.value;
    const collapsedGroups = state.collapsedGroups.value;
    const previewTaskId = state.previewTaskId.value;

    const roleOptions: SelectOption[] = [
        { value: 'system', label: PROMPTS_UI.entryFields.role.options.system },
        { value: 'user', label: PROMPTS_UI.entryFields.role.options.user },
        { value: 'assistant', label: PROMPTS_UI.entryFields.role.options.assistant },
    ];

    const markerOptions: SelectOption[] = [
        { value: 'none', label: PROMPTS_UI.entryFields.marker.options.none },
        ...availableMarkers.map((spec) => ({
            value: spec.type,
            label: spec.label,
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

    const scenarioOptions: SelectOption[] = [
        { value: '', label: PROMPTS_UI.previewCard.defaultScenario },
        ...registeredTasks.map((def) => ({
            value: def.taskId,
            label: `${def.label} (${def.capability === 'vision' ? '多模态推理模型' : '纯文本推理模型'})`,
        })),
    ];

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
        <>
            {/* 2. 主工作台卡片（含预设自带模型请求参数与模块化条目清单） */}
            <CardView
                className="da-ai-workbench-card"
                title={PROMPTS_UI.workbenchCard.title}
                subtitle={PROMPTS_UI.workbenchCard.subtitle}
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
                    className="da-section-banner da-ai-params-banner"
                    aria-expanded={paramsOpen}
                    onClick={() => setParamsOpen((v) => !v)}
                >
                    <span className="da-ai-group-arrow">
                        <Icon name={paramsOpen ? 'chevronDown' : 'chevronRight'} />
                    </span>
                    <span className="da-section-banner__title">{PROMPTS_UI.paramsBanner.title}</span>
                    <span className="da-ai-params-banner-meta">
                        <BadgeView
                            text={`Temp ${draft.params.temperature} · Max ${draft.params.maxTokens} · 思考 ${draft.params.reasoningEffort}`}
                            variant="neutral"
                        />
                    </span>
                </button>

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
                                step={256}
                                precision={0}
                                onChange={(val) =>
                                    state.updateDraftParams({ maxTokens: Math.round(val) })
                                }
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

                <div className="da-section-banner">
                    <span className="da-section-banner__title">{PROMPTS_UI.entriesBanner.title}</span>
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

            {/* 3. 实时编译预览 */}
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
                <div className="da-ai-preview-scenario-bar">
                    <span className="da-ai-inline-label">{PROMPTS_UI.previewCard.scenarioLabel}</span>
                    <div className="da-ai-preview-scenario-select">
                        <SelectControl
                            value={previewTaskId}
                            options={scenarioOptions}
                            onChange={(val) => state.setPreviewTaskId(val as AiTaskId)}
                        />
                    </div>
                </div>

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
        </>
    );
}
