/**
 * 词库视图「自定义词汇」表格数据网格子面板 (`LexiconCustomGrid`)。
 *
 * @remarks
 * 支持单元格直接编辑、行插入草稿、末尾空白自增行、多行文本剪贴板解析及右键/长按快捷菜单。
 */

import type { RefObject, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { LocalCustomWordItem } from '@types';
import type { Disposable } from '../../types';
import {
    ButtonControl,
    CardView,
    TextInputControl,
    TextareaControl,
} from '../../framework';
import { Toast } from '../../feedback/toast';
import { createPointAnchorRect, openFloatingSurface } from '../../layout/floating-sheet';
import type { LexiconState } from '../../state/lexicon-state';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';
import { escapeCssAttrValue } from '../../../util/format';

const LEXICON_UI = uiCatalog.promptsAndMaterials.lexiconTab;

export interface LexiconCustomGridProps {
    state: LexiconState;
    containerRef: RefObject<HTMLDivElement | null>;
}

export function LexiconCustomGrid(props: LexiconCustomGridProps): VNode {
    const { state, containerRef } = props;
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
                        const escapedId = escapeCssAttrValue(item.id);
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
        return () => {
            isUnmountedRef.current = true;
            unbindGlobalKeyDown();
            closeContextMenu();
            clearPendingTimers();
        };
    }, [state]);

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
                                            (e.currentTarget as HTMLInputElement).value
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
                                                focusCell('.da-lexicon-tail-draft-row', 'tag');
                                            }
                                        } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            (
                                                e.currentTarget as HTMLInputElement
                                            ).value = state.cellBackupValue.value;
                                            (e.currentTarget as HTMLInputElement).blur();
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
                                            (e.currentTarget as HTMLInputElement).value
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
                                                focusCell('.da-lexicon-tail-draft-row', 'tag');
                                            }
                                        } else if (e.key === 'Enter') {
                                            e.preventDefault();
                                            if (idx + 1 < visibleEntries.length) {
                                                focusCell(
                                                    `.da-lexicon-grid-row[data-row-index="${idx + 1}"]`,
                                                    'cn'
                                                );
                                            } else {
                                                focusCell('.da-lexicon-tail-draft-row', 'tag');
                                            }
                                        } else if (e.key === 'Escape') {
                                            e.preventDefault();
                                            (
                                                e.currentTarget as HTMLInputElement
                                            ).value = state.cellBackupValue.value;
                                            (e.currentTarget as HTMLInputElement).blur();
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
                                        tag: (e.currentTarget as HTMLInputElement).value,
                                    };
                                }}
                                onKeyDown={(e) => {
                                    if (e.key === 'Tab' && !e.shiftKey) {
                                        e.preventDefault();
                                        focusCell('.da-lexicon-tail-draft-row', 'cn');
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
                                onPaste={(e) => void handleCellPaste(e, allWords.length)}
                            />
                            <input
                                type="text"
                                className="da-input da-lexicon-cell da-lexicon-cell-cn da-lexicon-tail-cn"
                                value={state.tailDraft.value.cn}
                                placeholder={LEXICON_UI.customCard.tailCnPlaceholder}
                                onInput={(e) => {
                                    state.tailDraft.value = {
                                        ...state.tailDraft.value,
                                        cn: (e.currentTarget as HTMLInputElement).value,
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
                                onPaste={(e) => void handleCellPaste(e, allWords.length)}
                            />
                            <span className="da-lexicon-row-placeholder-handle" />
                        </div>
                    )}
                </div>
            </div>
        </CardView>
    );
}
