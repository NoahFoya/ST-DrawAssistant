/**
 * 词库选项卡视图 (LexiconTab / createLexiconTabView)。
 *
 * @remarks
 * 纯本地联想词库管理界面（无预设管理器、无酒馆上下文注入设置）：
 * 1. 数据保存于浏览器 IndexedDB (`st_draw_assistant_lexicon`)，
 *    独立于「提示词 -> 词汇指导」，专门为编辑框输入联想提供数据源；
 * 2. 词汇文件 (`files`)：在统一单行列表中展示按需载入的预置 Danbooru 词库分片（默认未载入）与手动导入文件
 *    （支持 Tagcomplete CSV、双列中英 CSV/TSV/TXT 与 JSON），支持原地载入/卸载、独立启停与清空管理；
 * 3. 自定义词汇 (`custom`)：支持表格样式数据网格编辑、尾部空白行自增、右键/长按菜单插入与多行文本解析。
 */

import type { VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { LocalLexiconFileMeta, LocalCustomWordItem } from '@types';
import type { Disposable } from '../types';
import {
    createPreactSettingsView,
    CardView,
    SwitchControl,
    ButtonControl,
    SegmentedControlView,
    TextInputControl,
    TextareaControl,
    type StatefulSettingsView,
} from '../framework';
import type { LocalLexiconStorage } from '../../store/local-lexicon-storage';
import { Toast } from '../feedback/toast';
import { createPointAnchorRect, openFloatingSurface } from '../layout/floating-sheet';
import { LexiconState, type LexiconSubTab } from '../state/lexicon-state';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { getTabDisplayTitle } from '../../config/tab-descriptors';

const LEXICON_UI = uiCatalog.promptsAndMaterials.lexiconTab;

export type { LexiconSubTab };

export interface LexiconLifecycleBridge {
    onActivate?: () => void;
    onDeactivate?: () => void;
    onDispose?: () => void;
}

export interface LexiconTabProps {
    state: LexiconState;
    lifecycleBridge?: LexiconLifecycleBridge;
}

export function LexiconTab(props: LexiconTabProps): VNode {
    const { state, lifecycleBridge } = props;
    const containerRef = useRef<HTMLDivElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const touchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const draftBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const focusCellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const contextMenuHandleRef = useRef<Disposable | null>(null);
    const isKeydownBoundRef = useRef(false);
    const isUnmountedRef = useRef(false);
    const touchStartRef = useRef({ x: 0, y: 0 });

    const handleGlobalKeyDown = (e: KeyboardEvent): void => {
        if (e.key === 'Escape' && state.insertedDraft.value) {
            state.dismissInsertedDraft();
            e.preventDefault();
            e.stopPropagation();
            if (typeof e.stopImmediatePropagation === 'function') {
                e.stopImmediatePropagation();
            }
        }
    };

    const bindGlobalKeyDown = (): void => {
        if (isKeydownBoundRef.current || isUnmountedRef.current || typeof window === 'undefined') {
            return;
        }
        window.addEventListener('keydown', handleGlobalKeyDown, true);
        isKeydownBoundRef.current = true;
    };

    const unbindGlobalKeyDown = (): void => {
        if (!isKeydownBoundRef.current || typeof window === 'undefined') {
            return;
        }
        window.removeEventListener('keydown', handleGlobalKeyDown, true);
        isKeydownBoundRef.current = false;
    };

    const closeContextMenu = (): void => {
        if (contextMenuHandleRef.current) {
            const handle = contextMenuHandleRef.current;
            contextMenuHandleRef.current = null;
            handle.dispose();
        }
    };

    const focusCell = (rowSelector: string, col: 'tag' | 'cn', select = false): void => {
        if (typeof document === 'undefined' || isUnmountedRef.current) return;
        if (focusCellTimerRef.current) {
            clearTimeout(focusCellTimerRef.current);
        }
        focusCellTimerRef.current = setTimeout(() => {
            focusCellTimerRef.current = null;
            if (isUnmountedRef.current) return;
            const row = containerRef.current?.querySelector<HTMLElement>(rowSelector);
            const input = row?.querySelector<HTMLInputElement>(
                col === 'tag' ? '.da-lexicon-cell-tag' : '.da-lexicon-cell-cn'
            );
            if (input) {
                input.focus();
                if (select) {
                    input.select();
                }
            }
        }, 30);
    };

    const scheduleDraftBlurCommit = (): void => {
        if (draftBlurTimerRef.current) {
            clearTimeout(draftBlurTimerRef.current);
        }
        draftBlurTimerRef.current = setTimeout(() => {
            draftBlurTimerRef.current = null;
            if (isUnmountedRef.current) return;
            const activeEl = document.activeElement;
            const inDraft = activeEl?.closest('.da-lexicon-inserted-row');
            if (!inDraft) {
                void state.commitInsertedDraftRow();
            }
        }, 120);
    };

    const handleCellPaste = async (
        e: ClipboardEvent,
        insertIndex: number
    ): Promise<void> => {
        const text = e.clipboardData?.getData('text') || '';
        if (text.includes('\n') || text.includes('\t')) {
            e.preventDefault();
            await state.applyMultiLinePasteText(text, insertIndex);
        }
    };

    const handleCommitTailDraftRow = async (autoFocusNext = false): Promise<void> => {
        const saved = await state.commitTailDraftRow();
        if (saved && autoFocusNext) {
            focusCell('.da-lexicon-tail-draft-row', 'tag');
        }
    };

    const openContextMenu = (
        clientX: number,
        clientY: number,
        item: LocalCustomWordItem,
        index: number,
        anchorEl?: HTMLElement | null
    ): void => {
        closeContextMenu();
        const anchorRect = anchorEl
            ? anchorEl.getBoundingClientRect()
            : createPointAnchorRect(clientX, clientY);

        contextMenuHandleRef.current = openFloatingSurface({
            stackId: 'lexicon-context-menu',
            title: item.tag
                ? formatUiText(LEXICON_UI.customCard.contextMenu.titleTemplate, { tag: item.tag })
                : LEXICON_UI.customCard.contextMenu.fallbackTitle,
            anchorRect,
            preferredPlacement: 'bottom',
            align: anchorEl ? 'end' : 'start',
            desktopWidth: 190,
            estimatedHeight: 220,
            panelClassName: 'da-lexicon-context-menu',
            entries: [
                {
                    label: LEXICON_UI.customCard.contextMenu.copyTag,
                    onSelect: () => {
                        if (typeof navigator !== 'undefined' && navigator.clipboard) {
                            void navigator.clipboard.writeText(item.tag);
                            Toast.show(`已复制 Tag: ${item.tag}`, { level: 'success' });
                        }
                    },
                },
                {
                    label: LEXICON_UI.customCard.contextMenu.editRow,
                    onSelect: () => {
                        const escapedId =
                            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                                ? CSS.escape(item.id)
                                : item.id.replace(/["\\]/g, '\\$&');
                        focusCell(
                            `.da-lexicon-custom-row[data-word-id="${escapedId}"]`,
                            'tag',
                            true
                        );
                    },
                },
                { type: 'divider' },
                {
                    label: LEXICON_UI.customCard.contextMenu.insertAbove,
                    onSelect: () => {
                        state.beginInsertDraftAt(index);
                        focusCell('.da-lexicon-inserted-row', 'tag');
                    },
                },
                {
                    label: LEXICON_UI.customCard.contextMenu.insertBelow,
                    onSelect: () => {
                        state.beginInsertDraftAt(index + 1);
                        focusCell('.da-lexicon-inserted-row', 'tag');
                    },
                },
                { type: 'divider' },
                {
                    label: LEXICON_UI.customCard.contextMenu.deleteWord,
                    danger: true,
                    onSelect: () => {
                        void state.deleteCustomWord(item.id);
                    },
                },
            ],
            onClose: () => {
                contextMenuHandleRef.current = null;
            },
        });
    };

    const handleRowContextMenu = (
        e: MouseEvent,
        item: LocalCustomWordItem,
        index: number
    ): void => {
        e.preventDefault();
        e.stopPropagation();
        openContextMenu(e.clientX, e.clientY, item, index);
    };

    const handleRowTouchStart = (
        e: TouchEvent,
        item: LocalCustomWordItem,
        index: number
    ): void => {
        if (e.touches.length !== 1) return;
        const touch = e.touches[0];
        touchStartRef.current = { x: touch.clientX, y: touch.clientY };
        if (touchTimerRef.current) clearTimeout(touchTimerRef.current);
        touchTimerRef.current = setTimeout(() => {
            touchTimerRef.current = null;
            if (isUnmountedRef.current) return;
            openContextMenu(touch.clientX, touch.clientY, item, index);
        }, 500);
    };

    const handleRowTouchMove = (e: TouchEvent): void => {
        if (!touchTimerRef.current) return;
        const touch = e.touches[0];
        if (!touch) return;
        if (
            Math.hypot(
                touch.clientX - touchStartRef.current.x,
                touch.clientY - touchStartRef.current.y
            ) > 10
        ) {
            clearTimeout(touchTimerRef.current);
            touchTimerRef.current = null;
        }
    };

    const handleRowTouchEnd = (): void => {
        if (touchTimerRef.current) {
            clearTimeout(touchTimerRef.current);
            touchTimerRef.current = null;
        }
    };

    const clearPendingTimers = (): void => {
        if (touchTimerRef.current) {
            clearTimeout(touchTimerRef.current);
            touchTimerRef.current = null;
        }
        if (draftBlurTimerRef.current) {
            clearTimeout(draftBlurTimerRef.current);
            draftBlurTimerRef.current = null;
        }
        if (focusCellTimerRef.current) {
            clearTimeout(focusCellTimerRef.current);
            focusCellTimerRef.current = null;
        }
    };

    useLayoutEffect(() => {
        isUnmountedRef.current = false;
        bindGlobalKeyDown();
        if (lifecycleBridge) {
            lifecycleBridge.onActivate = () => {
                bindGlobalKeyDown();
            };
            lifecycleBridge.onDeactivate = () => {
                unbindGlobalKeyDown();
                closeContextMenu();
            };
            lifecycleBridge.onDispose = () => {
                isUnmountedRef.current = true;
                unbindGlobalKeyDown();
                closeContextMenu();
                clearPendingTimers();
            };
        }
        return () => {
            isUnmountedRef.current = true;
            unbindGlobalKeyDown();
            closeContextMenu();
            clearPendingTimers();
            if (lifecycleBridge) {
                lifecycleBridge.onActivate = undefined;
                lifecycleBridge.onDeactivate = undefined;
                lifecycleBridge.onDispose = undefined;
            }
        };
    }, [state, lifecycleBridge]);

    const renderFilesSubPanel = (): VNode => {
        const files = state.filesMeta.value;
        const manifest = state.presetManifest.value;
        const manifestLoading = state.presetManifestLoading.value;
        const manifestError = state.presetManifestError.value;
        const busySet = state.busyPresetPackIds.value;

        const loadedPresetMap = new Map<string, LocalLexiconFileMeta>();
        for (const f of files) {
            if (f.presetPackId) {
                loadedPresetMap.set(f.presetPackId, f);
            }
        }

        const presetPacks = manifest?.packs ?? [];
        const renderedPresetIds = new Set(presetPacks.map((p) => p.id));
        const customOrExtraFiles = files.filter(
            (f) => !f.presetPackId || !renderedPresetIds.has(f.presetPackId)
        );
        const isAllEmpty =
            !manifestLoading && customOrExtraFiles.length === 0 && presetPacks.length === 0;
        const hasUnloadedPresetPacks = presetPacks.some((p) => !loadedPresetMap.has(p.id));
        const hasLoadedPresetPacks = presetPacks.some((p) => loadedPresetMap.has(p.id));
        const isAnyPackBusy = busySet.size > 0;

        return (
            <CardView
                className="da-card--padded"
                title={formatUiText(LEXICON_UI.filesCard.titleTemplate, { count: files.length })}
                subtitle={LEXICON_UI.filesCard.subtitle}
                actions={
                    <div className="da-extra-fields-toolbar">
                        {presetPacks.length > 0 && hasUnloadedPresetPacks && (
                            <ButtonControl
                                label={LEXICON_UI.filesCard.loadAllBtn}
                                variant="secondary"
                                size="sm"
                                disabled={isAnyPackBusy}
                                onClick={() => void state.loadAllPresetPacks()}
                            />
                        )}
                        {presetPacks.length > 0 && hasLoadedPresetPacks && (
                            <ButtonControl
                                label={LEXICON_UI.filesCard.unloadAllBtn}
                                variant="secondary"
                                size="sm"
                                disabled={isAnyPackBusy}
                                onClick={() => void state.unloadAllPresetPacks()}
                            />
                        )}
                        {files.length > 0 && (
                            <ButtonControl
                                label={LEXICON_UI.filesCard.clearAllBtn}
                                variant="danger"
                                size="sm"
                                className="da-lexicon-clear-files-btn"
                                onClick={() => void state.clearAllFiles(files.length)}
                            />
                        )}
                        <ButtonControl
                            label={LEXICON_UI.filesCard.importFileBtn}
                            variant="primary"
                            size="sm"
                            tooltip={LEXICON_UI.filesCard.importFileTooltip}
                            className="da-lexicon-import-file-btn"
                            onClick={() => fileInputRef.current?.click()}
                        />
                    </div>
                }
            >
                {manifestError && !manifest && (
                    <div className="da-empty-hint da-lexicon-preset-error-bar">
                        <span>本地词库清单读取失败：{manifestError}</span>
                        <ButtonControl
                            label={LEXICON_UI.filesCard.retryBtn}
                            variant="secondary"
                            size="sm"
                            onClick={() => void state.ensurePresetManifestLoaded(true)}
                        />
                    </div>
                )}

                {manifestLoading && !manifest && (
                    <div className="da-empty-hint">{LEXICON_UI.filesCard.loadingText}</div>
                )}

                {isAllEmpty ? (
                    <div className="da-empty-hint da-lexicon-empty-hint">
                        {LEXICON_UI.filesCard.emptyHint}
                    </div>
                ) : (
                    <div className="da-lexicon-files-list">
                        {customOrExtraFiles.map((file) => (
                            <div
                                key={file.id}
                                className="da-lexicon-file-row"
                                data-file-id={file.id}
                            >
                                <div className="da-lexicon-file-row__left">
                                    <SwitchControl
                                        value={Boolean(file.enabled)}
                                        onChange={(checked) => {
                                            void state.setFileEnabled(
                                                file.id,
                                                checked
                                            );
                                        }}
                                    />
                                    <span className="da-lexicon-file-name">
                                        <strong>{file.fileName}</strong>
                                    </span>
                                    <span className="da-lexicon-file-meta">
                                        {formatUiText(LEXICON_UI.filesCard.entryCountTemplate, {
                                            count: file.entryCount.toLocaleString(),
                                        })}
                                    </span>
                                </div>
                                <div className="da-lexicon-file-row__right">
                                    <ButtonControl
                                        label="✕"
                                        variant="danger"
                                        size="sm"
                                        className="da-lexicon-delete-file-btn"
                                        onClick={() =>
                                            void state.deleteFile(file.id, file.fileName)
                                        }
                                    />
                                </div>
                            </div>
                        ))}

                        {presetPacks.map((pack) => {
                            const loadedMeta = loadedPresetMap.get(pack.id);
                            const isLoaded = Boolean(loadedMeta);
                            const isBusy = busySet.has(pack.id);

                            return (
                                <div
                                    key={pack.id}
                                    className={`da-lexicon-file-row${
                                        isLoaded ? '' : ' da-lexicon-file-row--unloaded'
                                    }`}
                                    data-preset-pack-id={pack.id}
                                    {...(loadedMeta ? { 'data-file-id': loadedMeta.id } : {})}
                                >
                                    <div className="da-lexicon-file-row__left">
                                        <SwitchControl
                                            value={isLoaded && Boolean(loadedMeta?.enabled)}
                                            disabled={!isLoaded || isBusy}
                                            onChange={(checked) => {
                                                if (loadedMeta) {
                                                    void state.setFileEnabled(
                                                        loadedMeta.id,
                                                        checked
                                                    );
                                                }
                                            }}
                                        />
                                        <span className="da-lexicon-file-name">
                                            <strong>{pack.displayName}</strong>
                                        </span>
                                        <span className="da-lexicon-file-meta">
                                            {formatUiText(LEXICON_UI.filesCard.entryCountTemplate, {
                                                count: pack.entryCount.toLocaleString(),
                                            })}
                                        </span>
                                    </div>
                                    <div className="da-lexicon-file-row__right">
                                        {isLoaded ? (
                                            <ButtonControl
                                                label={LEXICON_UI.filesCard.unloadPackBtn}
                                                variant="danger"
                                                size="sm"
                                                loading={isBusy}
                                                loadingText={LEXICON_UI.filesCard.unloadingPackText}
                                                disabled={isBusy}
                                                className="da-lexicon-preset-unload-btn"
                                                onClick={() => void state.unloadPresetPack(pack)}
                                            />
                                        ) : (
                                            <ButtonControl
                                                label={LEXICON_UI.filesCard.loadPackBtn}
                                                variant="primary"
                                                size="sm"
                                                loading={isBusy}
                                                loadingText={LEXICON_UI.filesCard.loadingPackText}
                                                disabled={isBusy}
                                                className="da-lexicon-preset-load-btn"
                                                onClick={() => void state.loadPresetPack(pack)}
                                            />
                                        )}
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </CardView>
        );
    };

    const renderCustomWordsSubPanel = (): VNode => {
        const allWords = state.customWords.value;
        const indexedWords = allWords.map((item, origIndex) => ({ item, origIndex }));
        const query = state.customSearchQuery.value.trim().toLowerCase();
        const filteredEntries = query
            ? indexedWords.filter(
                  ({ item }) =>
                      item.tag.toLowerCase().includes(query) ||
                      (item.cn || '').toLowerCase().includes(query)
              )
            : indexedWords;
        const visibleEntries = filteredEntries.slice(0, 120);
        const draft = state.insertedDraft.value;
        const isSearching = Boolean(query);

        // 渲染无任何多余按钮的纯单元格插入行
        const renderInsertedRow = () => {
            if (!draft) return null;
            return (
                <div
                    key="inserted-draft-row"
                    className="da-lexicon-grid-row da-lexicon-inserted-row"
                    data-row-index={draft.index}
                >
                    <input
                        type="text"
                        className="da-input da-lexicon-cell da-lexicon-cell-tag"
                        value={draft.tag}
                        placeholder={LEXICON_UI.customCard.insertedTagPlaceholder}
                        autoFocus
                        onInput={(e) => {
                            if (state.insertedDraft.value) {
                                state.insertedDraft.value = {
                                    ...state.insertedDraft.value,
                                    tag: (e.currentTarget as HTMLInputElement).value,
                                };
                            }
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Tab' && !e.shiftKey) {
                                e.preventDefault();
                                focusCell('.da-lexicon-inserted-row', 'cn');
                            } else if (e.key === 'Enter') {
                                e.preventDefault();
                                void state.commitInsertedDraftRow();
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                state.dismissInsertedDraft();
                            }
                        }}
                        onBlur={() => scheduleDraftBlurCommit()}
                        onPaste={(e) => void handleCellPaste(e, draft.index)}
                    />
                    <input
                        type="text"
                        className="da-input da-lexicon-cell da-lexicon-cell-cn"
                        value={draft.cn}
                        placeholder={LEXICON_UI.customCard.insertedCnPlaceholder}
                        onInput={(e) => {
                            if (state.insertedDraft.value) {
                                state.insertedDraft.value = {
                                    ...state.insertedDraft.value,
                                    cn: (e.currentTarget as HTMLInputElement).value,
                                };
                            }
                        }}
                        onKeyDown={(e) => {
                            if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey)) {
                                e.preventDefault();
                                void state.commitInsertedDraftRow();
                            } else if (e.key === 'Escape') {
                                e.preventDefault();
                                state.dismissInsertedDraft();
                            }
                        }}
                        onBlur={() => scheduleDraftBlurCommit()}
                        onPaste={(e) => void handleCellPaste(e, draft.index)}
                    />
                    <span className="da-lexicon-row-placeholder-handle" />
                </div>
            );
        };

        return (
            <CardView
                className="da-card--padded"
                title={formatUiText(LEXICON_UI.customCard.titleTemplate, { count: allWords.length })}
                subtitle={LEXICON_UI.customCard.subtitle}
                actions={
                    <div className="da-extra-fields-toolbar">
                        <ButtonControl
                            label={LEXICON_UI.customCard.addWordBtn}
                            variant="primary"
                            size="sm"
                            className="da-lexicon-add-word-btn"
                            onClick={() => {
                                focusCell('.da-lexicon-tail-draft-row', 'tag');
                            }}
                        />
                        <ButtonControl
                            label={
                                state.showBatchBox.value
                                    ? LEXICON_UI.customCard.closeBatchBtn
                                    : LEXICON_UI.customCard.openBatchBtn
                            }
                            variant="secondary"
                            size="sm"
                            className="da-lexicon-toggle-batch-btn"
                            onClick={() => {
                                state.showBatchBox.value = !state.showBatchBox.value;
                            }}
                        />
                        <ButtonControl
                            label={LEXICON_UI.customCard.exportJsonBtn}
                            variant="secondary"
                            size="sm"
                            disabled={allWords.length === 0}
                            onClick={() => {
                                void state.handleExportCustomWords('json');
                            }}
                        />
                        <ButtonControl
                            label={LEXICON_UI.customCard.exportCsvBtn}
                            variant="secondary"
                            size="sm"
                            disabled={allWords.length === 0}
                            onClick={() => {
                                void state.handleExportCustomWords('csv');
                            }}
                        />
                        {allWords.length > 0 && (
                            <ButtonControl
                                label={LEXICON_UI.customCard.clearAllBtn}
                                variant="danger"
                                size="sm"
                                className="da-lexicon-clear-custom-btn"
                                onClick={() => void state.clearCustomWords(allWords.length)}
                            />
                        )}
                    </div>
                }
            >
                {/* 1. 批量导入抽屉 */}
                {state.showBatchBox.value && (
                    <div className="da-lexicon-batch-box">
                        <TextareaControl
                            className="da-lexicon-batch-textarea"
                            rows={5}
                            value={state.batchPasteText.value}
                            placeholder={LEXICON_UI.customCard.batchPlaceholder}
                            onChange={(val) => {
                                state.batchPasteText.value = val;
                            }}
                        />
                        <div className="da-extra-fields-toolbar">
                            <ButtonControl
                                label={LEXICON_UI.customCard.batchImportBtn}
                                variant="primary"
                                size="sm"
                                className="da-lexicon-batch-import-btn"
                                onClick={() => {
                                    void state.runBatchImportCustomWords();
                                }}
                            />
                        </div>
                    </div>
                )}

                {/* 2. 搜索过滤栏 */}
                {allWords.length > 0 && (
                    <div className="da-lexicon-filter-bar">
                        <TextInputControl
                            value={state.customSearchQuery.value}
                            clearable
                            inputClassName="da-lexicon-custom-search-input"
                            placeholder={LEXICON_UI.customCard.searchPlaceholder}
                            onChange={(val) => {
                                state.customSearchQuery.value = val;
                            }}
                        />
                    </div>
                )}

                {/* 3. 自定义词汇表格数据网格 */}
                <div className="da-lexicon-table-container">
                    <div className="da-lexicon-table-header">
                        <span className="da-lexicon-th-tag">{LEXICON_UI.customCard.tableHeaders.tag}</span>
                        <span className="da-lexicon-th-cn">{LEXICON_UI.customCard.tableHeaders.cn}</span>
                        <span className="da-lexicon-th-action">{LEXICON_UI.customCard.tableHeaders.action}</span>
                    </div>

                    <div className="da-lexicon-custom-list">
                        {allWords.length === 0 && !isSearching && (
                            <div className="da-lexicon-empty-state">
                                <div className="da-lexicon-empty-state__icon">
                                    <svg
                                        width="28"
                                        height="28"
                                        viewBox="0 0 24 24"
                                        fill="none"
                                        stroke="currentColor"
                                        strokeWidth="1.75"
                                        strokeLinecap="round"
                                        strokeLinejoin="round"
                                    >
                                        <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
                                        <line x1="7" y1="7" x2="7.01" y2="7" />
                                    </svg>
                                </div>
                                <div className="da-lexicon-empty-state__title">{LEXICON_UI.customCard.emptyTitle}</div>
                                <div className="da-lexicon-empty-state__subtitle">
                                    {LEXICON_UI.customCard.emptySubtitle}
                                </div>
                            </div>
                        )}

                        {visibleEntries.map(({ item, origIndex }, idx) => (
                            <>
                                {draft && draft.index === origIndex && renderInsertedRow()}
                                <div
                                    key={item.id}
                                    className="da-lexicon-custom-row da-lexicon-grid-row"
                                    data-word-id={item.id}
                                    data-row-index={idx}
                                    onContextMenu={(e) =>
                                        handleRowContextMenu(e, item, origIndex)
                                    }
                                    onTouchStart={(e) =>
                                        handleRowTouchStart(e, item, origIndex)
                                    }
                                    onTouchMove={(e) => handleRowTouchMove(e)}
                                    onTouchEnd={() => handleRowTouchEnd()}
                                    onTouchCancel={() => handleRowTouchEnd()}
                                >
                                    <input
                                        type="text"
                                        className="da-input da-lexicon-cell da-lexicon-cell-tag"
                                        value={item.tag}
                                        placeholder={LEXICON_UI.customCard.rowTagPlaceholder}
                                        onFocus={(e) => {
                                            state.cellBackupValue.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                        }}
                                        onBlur={(e) => {
                                            void state.handleExistingTagBlur(
                                                item,
                                                (e.currentTarget as HTMLInputElement)
                                                    .value
                                            );
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Tab' && !e.shiftKey) {
                                                e.preventDefault();
                                                focusCell(
                                                    `.da-lexicon-grid-row[data-row-index="${idx}"]`,
                                                    'cn'
                                                );
                                            } else if (e.key === 'Enter') {
                                                e.preventDefault();
                                                if (idx + 1 < visibleEntries.length) {
                                                    focusCell(
                                                        `.da-lexicon-grid-row[data-row-index="${idx + 1}"]`,
                                                        'tag'
                                                    );
                                                } else {
                                                    focusCell(
                                                        '.da-lexicon-tail-draft-row',
                                                        'tag'
                                                    );
                                                }
                                            } else if (e.key === 'Escape') {
                                                e.preventDefault();
                                                (
                                                    e.currentTarget as HTMLInputElement
                                                ).value = state.cellBackupValue.value;
                                                (
                                                    e.currentTarget as HTMLInputElement
                                                ).blur();
                                            }
                                        }}
                                        onPaste={(e) => void handleCellPaste(e, origIndex)}
                                    />
                                    <input
                                        type="text"
                                        className="da-input da-lexicon-cell da-lexicon-cell-cn"
                                        value={item.cn || ''}
                                        placeholder={LEXICON_UI.customCard.rowCnPlaceholder}
                                        onFocus={(e) => {
                                            state.cellBackupValue.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                        }}
                                        onBlur={(e) => {
                                            void state.handleExistingCnBlur(
                                                item,
                                                (e.currentTarget as HTMLInputElement)
                                                    .value
                                            );
                                        }}
                                        onKeyDown={(e) => {
                                            if (e.key === 'Tab' && !e.shiftKey) {
                                                e.preventDefault();
                                                if (idx + 1 < visibleEntries.length) {
                                                    focusCell(
                                                        `.da-lexicon-grid-row[data-row-index="${idx + 1}"]`,
                                                        'tag'
                                                    );
                                                } else {
                                                    focusCell(
                                                        '.da-lexicon-tail-draft-row',
                                                        'tag'
                                                    );
                                                }
                                            } else if (e.key === 'Enter') {
                                                e.preventDefault();
                                                if (idx + 1 < visibleEntries.length) {
                                                    focusCell(
                                                        `.da-lexicon-grid-row[data-row-index="${idx + 1}"]`,
                                                        'cn'
                                                    );
                                                } else {
                                                    focusCell(
                                                        '.da-lexicon-tail-draft-row',
                                                        'tag'
                                                    );
                                                }
                                            } else if (e.key === 'Escape') {
                                                e.preventDefault();
                                                (
                                                    e.currentTarget as HTMLInputElement
                                                ).value = state.cellBackupValue.value;
                                                (
                                                    e.currentTarget as HTMLInputElement
                                                ).blur();
                                            }
                                        }}
                                        onPaste={(e) => void handleCellPaste(e, origIndex)}
                                    />
                                    <div className="da-lexicon-row-actions">
                                        <button
                                            type="button"
                                            className="da-lexicon-row-del-btn"
                                            title="删除此词条"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                void state.deleteCustomWord(
                                                    item.id,
                                                    `已删除词条: ${item.tag}`
                                                );
                                            }}
                                        >
                                            <svg
                                                width="13"
                                                height="13"
                                                viewBox="0 0 24 24"
                                                fill="none"
                                                stroke="currentColor"
                                                strokeWidth="2"
                                                strokeLinecap="round"
                                                strokeLinejoin="round"
                                            >
                                                <polyline points="3 6 5 6 21 6" />
                                                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                                            </svg>
                                        </button>
                                        <button
                                            type="button"
                                            className="da-lexicon-row-more-btn"
                                            title="更多操作 (复制 / 上下插入行)"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                openContextMenu(
                                                    e.clientX,
                                                    e.clientY,
                                                    item,
                                                    origIndex,
                                                    e.currentTarget as HTMLElement
                                                );
                                            }}
                                        >
                                            ⋮
                                        </button>
                                    </div>
                                </div>
                            </>
                        ))}

                        {/* 在列表末尾处展开的插入行 */}
                        {draft &&
                            !visibleEntries.some((entry) => entry.origIndex === draft.index) &&
                            renderInsertedRow()}

                        {/* 搜索无匹配项提示 */}
                        {isSearching && visibleEntries.length === 0 && (
                            <div className="da-empty-hint">
                                未找到匹配的自定义词汇。
                            </div>
                        )}

                        {/* 4. 末端空白追加行 (Tail Blank Row) - 无独立提交按钮 */}
                        {!isSearching && (
                            <div
                                className="da-lexicon-custom-row da-lexicon-grid-row da-lexicon-tail-draft-row"
                                data-row-index={visibleEntries.length}
                            >
                                <input
                                    type="text"
                                    className="da-input da-lexicon-cell da-lexicon-cell-tag da-lexicon-tail-tag"
                                    value={state.tailDraft.value.tag}
                                    placeholder={LEXICON_UI.customCard.tailTagPlaceholder}
                                    onInput={(e) => {
                                        state.tailDraft.value = {
                                            ...state.tailDraft.value,
                                            tag: (e.currentTarget as HTMLInputElement)
                                                .value,
                                        };
                                    }}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Tab' && !e.shiftKey) {
                                            e.preventDefault();
                                            focusCell(
                                                '.da-lexicon-tail-draft-row',
                                                'cn'
                                            );
                                        } else if (e.key === 'Enter') {
                                            e.preventDefault();
                                            void handleCommitTailDraftRow(true);
                                        } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            state.tailDraft.value = {
                                                ...state.tailDraft.value,
                                                tag: '',
                                            };
                                        }
                                    }}
                                    onBlur={() => {
                                        void handleCommitTailDraftRow(false);
                                    }}
                                    onPaste={(e) =>
                                        void handleCellPaste(
                                            e,
                                            allWords.length
                                        )
                                    }
                                />
                                <input
                                    type="text"
                                    className="da-input da-lexicon-cell da-lexicon-cell-cn da-lexicon-tail-cn"
                                    value={state.tailDraft.value.cn}
                                    placeholder={LEXICON_UI.customCard.tailCnPlaceholder}
                                    onInput={(e) => {
                                        state.tailDraft.value = {
                                            ...state.tailDraft.value,
                                            cn: (e.currentTarget as HTMLInputElement)
                                                .value,
                                        };
                                    }}
                                    onKeyDown={(e) => {
                                        if (
                                            e.key === 'Enter' ||
                                            (e.key === 'Tab' && !e.shiftKey)
                                        ) {
                                            e.preventDefault();
                                            void handleCommitTailDraftRow(true);
                                        } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            state.tailDraft.value = {
                                                ...state.tailDraft.value,
                                                cn: '',
                                            };
                                        }
                                    }}
                                    onBlur={() => {
                                        void handleCommitTailDraftRow(false);
                                    }}
                                    onPaste={(e) =>
                                        void handleCellPaste(
                                            e,
                                            allWords.length
                                        )
                                    }
                                />
                                <span className="da-lexicon-row-placeholder-handle" />
                            </div>
                        )}
                    </div>
                </div>
            </CardView>
        );
    };

    const files = state.filesMeta.value;
    const enabledFilesCount = files.filter((f) => f.enabled).length;
    const enabledFileWordsCount = files
        .filter((f) => f.enabled)
        .reduce((sum, f) => sum + (f.entryCount || 0), 0);
    const customWordsCount = state.customWords.value.length;
    const currentSubTab = state.subTab.value;

    return (
        <div ref={containerRef} className="da-lexicon-view-container">
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".csv,.tsv,.txt,.json"
                className="da-hidden"
                onChange={(e) => {
                    const input = e.currentTarget as HTMLInputElement;
                    const fileList = Array.from(input.files || []);
                    input.value = '';
                    if (fileList.length > 0) {
                        void state.importFiles(fileList);
                    }
                }}
            />

            {/* 1. 子页分栏导航栏 */}
            <div className="da-subtab-nav-bar da-lexicon-subtab-bar">
                <SegmentedControlView
                    size="lg"
                    value={currentSubTab}
                    options={[
                        {
                            label: formatUiText(LEXICON_UI.subTabs.filesTemplate, {
                                count: files.length,
                            }),
                            value: 'files',
                        },
                        {
                            label: formatUiText(LEXICON_UI.subTabs.customTemplate, {
                                count: customWordsCount,
                            }),
                            value: 'custom',
                        },
                    ]}
                    onChange={(val) => {
                        state.subTab.value = val as LexiconSubTab;
                    }}
                />
            </div>

            {/* 2. 顶部全景度量与索引就绪状态栏 */}
            <div className="da-lexicon-stat-banner">
                <div className="da-lexicon-stat-group">
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.filesLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {enabledFilesCount} 启用 / 共 {files.length}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.externalWordsLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {enabledFileWordsCount.toLocaleString()}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.customWordsLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {customWordsCount.toLocaleString()}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill da-lexicon-stat-pill--ready">
                        <span className="da-lexicon-stat-dot" />
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.indexLabel}</span>
                        <strong className="da-lexicon-stat-val">{LEXICON_UI.stats.indexReadyText}</strong>
                    </span>
                </div>
                <div className="da-lexicon-stat-actions">
                    <ButtonControl
                        label={LEXICON_UI.stats.reindexLabel}
                        variant="secondary"
                        size="sm"
                        className="da-lexicon-reindex-btn"
                        tooltip={LEXICON_UI.stats.reindexTooltip}
                        onClick={() => void state.rebuildIndex()}
                    />
                </div>
            </div>

            {/* 3. 子页面卡片 */}
            {currentSubTab === 'files' && renderFilesSubPanel()}
            {currentSubTab === 'custom' && renderCustomWordsSubPanel()}
        </div>
    );
}

export function createLexiconTabView(
    storageInstance?: LocalLexiconStorage
): StatefulSettingsView<LexiconState> {
    const state = new LexiconState(storageInstance);
    const lifecycleBridge: LexiconLifecycleBridge = {};
    return createPreactSettingsView<LexiconState>({
        id: 'lexicon',
        title: getTabDisplayTitle('lexicon'),
        className: 'da-tab-pane da-view-lexicon',
        state,
        render: () => <LexiconTab state={state} lifecycleBridge={lifecycleBridge} />,
        onActivate: () => {
            state.activate();
            lifecycleBridge.onActivate?.();
        },
        onDeactivate: () => {
            lifecycleBridge.onDeactivate?.();
        },
        onDispose: () => {
            lifecycleBridge.onDispose?.();
            state.dispose();
        },
        onNavigateSubTab: (sub) => {
            if (sub === 'files' || sub === 'custom') {
                state.subTab.value = sub;
            }
        },
    });
}
