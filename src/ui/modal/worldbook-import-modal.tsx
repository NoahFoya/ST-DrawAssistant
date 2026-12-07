/**
 * 酒馆原生世界书按条目勾选导入弹窗与双格式导出弹窗 (WorldbookImportModal)。
 *
 * @remarks
 * 基于 Preact、`ModalShell` 与基础控件库构建：
 * 1. 原生世界书导入 (`openWorldbookImportModal`)：
 *    - 完整展示 `parseStWorldbookEntries` 解析出的全部条目（包含 `═══` 分隔线与 `{{//...}}` 注释项，不自动剔除）；
 *    - 支持「全选 / 全不选 / 仅选原启用项」快捷筛选；
 *    - 支持选择「新建为独立预设」或「追加至当前预设」；
 * 2. 双格式选择导出 (`openPromptExportFormatModal`)：
 *    - 支持在「导出为酒馆原生世界书 JSON」与「导出为插件预设 JSON」之间一键选择并触发下载。
 */

import type { VNode } from 'preact';
import { useCallback, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable, SelectOption } from '../types';
import type {
    PresetCategory,
    PresetItem,
    PromptChannelPresetData,
    PromptInjectionEntry,
} from '@types';
import type { ParsedStWorldbookResult } from '../../pipeline/worldbook-converter';
import { exportToStWorldbookJson } from '../../pipeline/worldbook-converter';
import { splitCommaKeywordTokens } from '../../domain';
import {
    BadgeView,
    ButtonControl,
    CheckboxControl,
    ModalShell,
    SelectControl,
    TextInputControl,
    mountModalPortal,
    type ModalShellController,
} from '../framework';
import { overlayStack } from '../framework/overlay-stack';
import { downloadJsonFile } from '../../util/browser-io';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const WORLDBOOK_UI = uiCatalog.modals.worldbookImport;

/** 原生世界书导入模式 */
export type WorldbookImportApplyMode = 'create_preset' | 'append_current';

/** 原生世界书勾选导入确认结果 */
export interface WorldbookImportConfirmResult {
    /** 导入应用模式 */
    readonly mode: WorldbookImportApplyMode;
    /** 目标预设名称（mode 为 create_preset 时生效） */
    readonly presetName: string;
    /** 用户勾选要导入的提示词条目列表 */
    readonly selectedEntries: PromptInjectionEntry[];
}

/** 原生世界书勾选导入弹窗参数 */
export interface WorldbookImportModalOptions {
    /** 解析后的酒馆原生世界书结构 */
    readonly parsed: ParsedStWorldbookResult;
    /** 当前通道是否已有激活预设（决定是否允许“追加至当前预设”） */
    readonly hasActivePreset?: boolean;
    /** 当前激活预设名称（供展示提示） */
    readonly activePresetName?: string;
    /** 用户点击确认导入后的回调 */
    readonly onConfirm: (result: WorldbookImportConfirmResult) => void;
    /** 弹窗关闭回调 */
    readonly onClose?: () => void;
}

/** 提示词预设导出格式类型 */
export type PromptExportFormat = 'st-worldbook' | 'plugin-preset';

/** 双格式导出选择弹窗参数 */
export interface PromptExportFormatModalOptions {
    /** 当前预设对象 */
    readonly preset: PresetItem<PromptChannelPresetData>;
    /** 所属提示词注入通道分类（用于导出的单文件保留完整 category 标记） */
    readonly category?: PresetCategory;
    /** 当前正在编辑的条目列表（优先导出最新编辑态） */
    readonly entries?: PromptInjectionEntry[];
    /** 文件名前缀 */
    readonly filenamePrefix?: string;
    /** 导出完成后的回调（供调用方或单测断言导出的格式与数据） */
    readonly onExported?: (
        format: PromptExportFormat,
        payload: Record<string, unknown>,
        filename: string
    ) => void;
    /** 弹窗关闭回调 */
    readonly onClose?: () => void;
}

let activeImportModal: Disposable | null = null;
let activeExportModal: Disposable | null = null;

function formatPositionSummary(entry: PromptInjectionEntry): string {
    const roleLabel = entry.role === 1 ? 'USER' : entry.role === 2 ? 'ASSISTANT' : 'SYSTEM';
    if (entry.position === 1) {
        return `@D=${entry.depth} · ${roleLabel} · Order=${entry.order}`;
    }
    if (entry.position === 2) {
        return `前置 · ${roleLabel} · Order=${entry.order}`;
    }
    return `后置 · ${roleLabel} · Order=${entry.order}`;
}

function WorldbookImportModalView(props: {
    options: WorldbookImportModalOptions;
    onDisposeModal: () => void;
}): VNode {
    const { options, onDisposeModal } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const items = options.parsed.items || [];
    const canAppend = options.hasActivePreset !== false;

    const [mode, setMode] = useState<WorldbookImportApplyMode>('create_preset');
    const [presetName, setPresetName] = useState(
        () => options.parsed.name || WORLDBOOK_UI.importModal.defaultPresetName
    );
    const [checkedStates, setCheckedStates] = useState<boolean[]>(() =>
        items.map(() => true)
    );

    const modeOptions = useMemo<SelectOption[]>(() => {
        const list: SelectOption[] = [
            { value: 'create_preset', label: WORLDBOOK_UI.importModal.createModeLabel },
        ];
        if (canAppend) {
            list.push({
                value: 'append_current',
                label: options.activePresetName
                    ? formatUiText(WORLDBOOK_UI.importModal.appendModeNamedTemplate, {
                          name: options.activePresetName,
                      })
                    : WORLDBOOK_UI.importModal.appendModeUnnamed,
            });
        }
        return list;
    }, [canAppend, options.activePresetName]);

    const selectedCount = useMemo(
        () => checkedStates.filter(Boolean).length,
        [checkedStates]
    );
    const trimmedPresetName = presetName.trim();
    const isNameValid = mode === 'append_current' || Boolean(trimmedPresetName);

    const handleConfirm = useCallback(() => {
        const selectedEntries = items
            .filter((_, i) => checkedStates[i])
            .map((item) => structuredClone(item.entry));
        if (selectedEntries.length === 0) {
            return;
        }
        options.onConfirm({
            mode,
            presetName:
                trimmedPresetName ||
                options.parsed.name ||
                WORLDBOOK_UI.importModal.defaultPresetName,
            selectedEntries,
        });
        shellControllerRef.current?.forceClose();
    }, [items, checkedStates, options, mode, trimmedPresetName]);

    return (
        <ModalShell
            id="worldbook-import-modal"
            size="md"
            title={formatUiText(WORLDBOOK_UI.importModal.titleTemplate, {
                name: options.parsed.name,
            })}
            subtitle={formatUiText(WORLDBOOK_UI.importModal.subtitleTemplate, {
                count: items.length,
            })}
            backdropClassName="da-prompt-import-backdrop"
            panelClassName="da-prompt-import-panel"
            bodyClassName="da-prompt-import-body"
            closeButtonAriaLabel={WORLDBOOK_UI.importModal.closeAriaLabel}
            controllerRef={shellControllerRef}
            onClose={onDisposeModal}
            footerLeft={
                <span className="da-prompt-import-count">
                    {formatUiText(WORLDBOOK_UI.importModal.selectedCountTemplate, {
                        selected: selectedCount,
                        total: items.length,
                    })}
                </span>
            }
            footerRight={
                <>
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={WORLDBOOK_UI.importModal.cancelBtn}
                        onClick={() => {
                            void shellControllerRef.current?.requestClose();
                        }}
                    />
                    <ButtonControl
                        variant="primary"
                        size="sm"
                        label={WORLDBOOK_UI.importModal.confirmBtn}
                        className="da-prompt-import-submit"
                        disabled={selectedCount === 0 || !isNameValid}
                        onClick={handleConfirm}
                    />
                </>
            }
        >
            <div className="da-prompt-import-controls">
                <div className="da-prompt-import-mode-row">
                    <SelectControl
                        value={mode}
                        options={modeOptions}
                        selectClassName="da-prompt-import-mode-select"
                        onChange={(val) => setMode(val as WorldbookImportApplyMode)}
                    />
                    {mode === 'create_preset' && (
                        <TextInputControl
                            value={presetName}
                            placeholder={WORLDBOOK_UI.importModal.namePlaceholder}
                            inputClassName="da-prompt-import-name-input"
                            onChange={setPresetName}
                        />
                    )}
                </div>

                <div className="da-prompt-import-filter-row">
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={WORLDBOOK_UI.importModal.selectAllBtn}
                        className="da-prompt-select-all"
                        onClick={() => setCheckedStates(items.map(() => true))}
                    />
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={WORLDBOOK_UI.importModal.selectNoneBtn}
                        className="da-prompt-select-none"
                        onClick={() => setCheckedStates(items.map(() => false))}
                    />
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={WORLDBOOK_UI.importModal.selectEnabledBtn}
                        className="da-prompt-select-enabled"
                        onClick={() =>
                            setCheckedStates(items.map((item) => Boolean(item.entry.enabled)))
                        }
                    />
                </div>
            </div>

            <div className="da-prompt-import-list">
                {items.map((item, idx) => {
                    const { uid, entry } = item;
                    const kwCount = splitCommaKeywordTokens(entry.keywords).length;
                    return (
                        <CheckboxControl
                            key={`${uid}_${idx}`}
                            checked={Boolean(checkedStates[idx])}
                            className="da-prompt-import-row"
                            inputClassName="da-prompt-import-checkbox"
                            onChange={(checked) => {
                                setCheckedStates((prev) => {
                                    const next = [...prev];
                                    next[idx] = checked;
                                    return next;
                                });
                            }}
                        >
                            <BadgeView text={`#${uid}`} variant="neutral" />
                            <span className="da-prompt-import-row__name">{entry.name}</span>
                            <div className="da-prompt-import-row__meta">
                                <BadgeView
                                    text={
                                        entry.enabled
                                            ? WORLDBOOK_UI.importModal.badgeOriginalEnabled
                                            : WORLDBOOK_UI.importModal.badgeOriginalDisabled
                                    }
                                    variant={entry.enabled ? 'success' : 'neutral'}
                                />
                                <BadgeView
                                    text={
                                        entry.triggerMode === 'always'
                                            ? WORLDBOOK_UI.importModal.badgeAlways
                                            : formatUiText(
                                                  WORLDBOOK_UI.importModal.badgeKeywordTemplate,
                                                  { count: kwCount }
                                              )
                                    }
                                    variant={
                                        entry.triggerMode === 'always' ? 'primary' : 'warning'
                                    }
                                />
                                <BadgeView
                                    text={formatPositionSummary(entry)}
                                    variant="neutral"
                                />
                            </div>
                        </CheckboxControl>
                    );
                })}
            </div>
        </ModalShell>
    );
}

const PROMPT_EXPORT_PREFIX_CATEGORY_RULES: ReadonlyArray<readonly [string, PresetCategory]> = [
    ['story', 'prompt_story'],
    ['character', 'prompt_character'],
    ['vocab', 'prompt_vocab'],
    ['material', 'prompt_material'],
];

function inferPromptExportCategory(prefix: string): PresetCategory | undefined {
    return PROMPT_EXPORT_PREFIX_CATEGORY_RULES.find(([token]) => prefix.includes(token))?.[1];
}

function PromptExportFormatModalView(props: {
    options: PromptExportFormatModalOptions;
    onDisposeModal: () => void;
}): VNode {
    const { options, onDisposeModal } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const presetName =
        options.preset.name ||
        options.preset.id ||
        WORLDBOOK_UI.exportFormatModal.fallbackPresetName;
    const entries = options.entries ?? options.preset.data?.entries ?? [];
    const safeName = presetName.replace(/\s+/g, '_');
    const prefix = options.filenamePrefix ?? 'st-draw-prompt-';

    const handleExportStWorldbook = useCallback(() => {
        const payload = exportToStWorldbookJson(presetName, entries);
        const filename = `worldbook_${safeName}.json`;
        downloadJsonFile(filename, payload);
        options.onExported?.('st-worldbook', payload, filename);
        shellControllerRef.current?.forceClose();
    }, [presetName, entries, safeName, options]);

    const handleExportPluginPreset = useCallback(() => {
        const exportCategory = options.category ?? inferPromptExportCategory(prefix);
        const payload: Record<string, unknown> = {
            ...options.preset,
            ...(exportCategory ? { category: exportCategory } : {}),
            data: { entries: structuredClone(entries) },
            updatedAt: Date.now(),
        };
        const filename = `${prefix}${safeName}.json`;
        downloadJsonFile(filename, payload);
        options.onExported?.('plugin-preset', payload, filename);
        shellControllerRef.current?.forceClose();
    }, [options, entries, prefix, safeName]);

    return (
        <ModalShell
            id="prompt-export-format-modal"
            size="sm"
            title={formatUiText(WORLDBOOK_UI.exportFormatModal.titleTemplate, { name: presetName })}
            subtitle={formatUiText(WORLDBOOK_UI.exportFormatModal.subtitleTemplate, {
                count: entries.length,
            })}
            backdropClassName="da-prompt-export-backdrop"
            panelClassName="da-prompt-export-panel"
            closeButtonAriaLabel={WORLDBOOK_UI.exportFormatModal.closeAriaLabel}
            controllerRef={shellControllerRef}
            onClose={onDisposeModal}
            footerRight={
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={WORLDBOOK_UI.exportFormatModal.cancelBtn}
                    className="da-prompt-export-cancel-btn"
                    onClick={() => {
                        void shellControllerRef.current?.requestClose();
                    }}
                />
            }
        >
            <div className="da-prompt-export-choices">
                <ButtonControl
                    variant="primary"
                    size="sm"
                    label={WORLDBOOK_UI.exportFormatModal.exportStWorldbookBtn}
                    className="da-prompt-export-st-btn"
                    onClick={handleExportStWorldbook}
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={WORLDBOOK_UI.exportFormatModal.exportPluginPresetBtn}
                    className="da-prompt-export-plugin-btn"
                    onClick={handleExportPluginPreset}
                />
            </div>
        </ModalShell>
    );
}

/**
 * 打开酒馆原生世界书按条目勾选导入弹窗。
 */
export function openWorldbookImportModal(options: WorldbookImportModalOptions): Disposable {
    if (typeof document === 'undefined' || !options.parsed) {
        return { dispose: () => {} };
    }

    if (activeImportModal) {
        activeImportModal.dispose();
        activeImportModal = null;
    }

    let isDisposed = false;
    let portalDispose = () => {};

    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        portalDispose();
        overlayStack.remove('worldbook-import-modal');
        if (activeImportModal?.dispose === dispose) {
            activeImportModal = null;
        }
        options.onClose?.();
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return <WorldbookImportModalView options={options} onDisposeModal={dispose} />;
    });
    portalDispose = portal.dispose;

    const handle: Disposable = { dispose };
    activeImportModal = handle;
    return handle;
}

/**
 * 打开提示词预设双格式导出选择对话框（支持导出为酒馆原生世界书 JSON 或插件预设 JSON）。
 */
export function openPromptExportFormatModal(
    options: PromptExportFormatModalOptions
): Disposable {
    if (typeof document === 'undefined' || !options.preset) {
        return { dispose: () => {} };
    }

    if (activeExportModal) {
        activeExportModal.dispose();
        activeExportModal = null;
    }

    let isDisposed = false;
    let portalDispose = () => {};

    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        portalDispose();
        overlayStack.remove('prompt-export-format-modal');
        if (activeExportModal?.dispose === dispose) {
            activeExportModal = null;
        }
        options.onClose?.();
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return <PromptExportFormatModalView options={options} onDisposeModal={dispose} />;
    });
    portalDispose = portal.dispose;

    const handle: Disposable = { dispose };
    activeExportModal = handle;
    return handle;
}
