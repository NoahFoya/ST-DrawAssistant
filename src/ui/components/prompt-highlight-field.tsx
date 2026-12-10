/**
 * 带素材宏实时高亮与一键展开/撤销的提示词编辑器 (`PromptHighlightField`)。
 */

import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { uiCatalog } from '../../config/ui-catalog';
import { inspectPromptMacros, resolvePromptMacros } from '../../pipeline/macro-resolver';
import { settingsStore } from '../../store/settings-store';
import { copyTextToClipboard } from '../../util/browser-io';
import { eventBus } from '../../util/event-bus';
import { escapeHtml } from '../../util/format';
import { attachTagAutocomplete, type TagAutocomplete } from '../composite/tag-autocomplete';
import { Toast } from '../feedback/toast';

const ACTION_PANEL_UI = uiCatalog.modals.imageActionPanel;

/** 根据 `inspectPromptMacros` 诊断区间生成宏语法高亮 HTML，保留数字金额与非宏 `$` 片段 */
export function renderHighlightedMacroHtml(text: string): string {
    if (!text) {
        return '';
    }
    const diagnostics = inspectPromptMacros(text, {
        presets: settingsStore.get('presets'),
        materialConfig: settingsStore.get('materialConfig'),
    });
    if (diagnostics.length === 0) {
        return text.endsWith('\n') ? `${escapeHtml(text)}\n` : escapeHtml(text);
    }

    let html = '';
    let cursor = 0;
    for (const diag of diagnostics) {
        const start = Math.max(cursor, diag.startIndex);
        if (diag.endIndex <= start) {
            continue;
        }
        if (start > cursor) {
            html += escapeHtml(text.slice(cursor, start));
        }
        const escaped = escapeHtml(text.slice(start, diag.endIndex));
        const cls = diag.status === 'active' ? 'da-macro--valid' : 'da-macro--invalid';
        html += `<span class="${cls}">${escaped}</span>`;
        cursor = diag.endIndex;
    }

    if (cursor < text.length) {
        html += escapeHtml(text.slice(cursor));
    }

    if (text.endsWith('\n')) {
        html += '\n';
    }
    return html;
}

export interface PromptHighlightFieldProps {
    readonly label: string;
    readonly placeholder: string;
    readonly rows: number;
    readonly value: string;
    readonly undoSnapshot: string | null;
    readonly hidden?: boolean;
    readonly onValueChange: (nextVal: string, undoSnapshot: string | null) => void;
    readonly onShortcutSubmit: () => void;
    readonly onRegisterTextarea: (el: HTMLTextAreaElement | null) => void;
    readonly onRegisterAutocomplete: (ac: TagAutocomplete | null) => void;
}

export function PromptHighlightField(props: PromptHighlightFieldProps): VNode {
    const {
        label,
        placeholder,
        rows,
        value,
        undoSnapshot,
        hidden = false,
        onValueChange,
        onShortcutSubmit,
        onRegisterTextarea,
        onRegisterAutocomplete,
    } = props;

    const taRef = useRef<HTMLTextAreaElement | null>(null);
    const backdropRef = useRef<HTMLDivElement | null>(null);
    const highlightsRef = useRef<HTMLDivElement | null>(null);
    const isProgrammaticRef = useRef(false);
    const [macroRevision, setMacroRevision] = useState(0);

    useEffect(() => {
        const bump = () => setMacroRevision((v) => v + 1);
        const unlistenSettings = eventBus.on('settings:updated', bump);
        const unlistenMaterials = eventBus.on('session-materials:updated', bump);
        return () => {
            unlistenSettings();
            unlistenMaterials();
        };
    }, []);

    const highlightHtml = useMemo(() => renderHighlightedMacroHtml(value), [value, macroRevision]);

    const syncScrollAndPadding = () => {
        const ta = taRef.current;
        const bd = backdropRef.current;
        const hl = highlightsRef.current;
        if (!ta || !bd || !hl) return;

        bd.scrollTop = ta.scrollTop;
        bd.scrollLeft = ta.scrollLeft;
        const scrollbarWidth = ta.offsetWidth - ta.clientWidth;
        hl.style.paddingRight =
            scrollbarWidth > 0
                ? `calc(var(--da-space-md, 12px) + ${scrollbarWidth}px)`
                : 'var(--da-space-md, 12px)';
    };

    useLayoutEffect(() => {
        const ta = taRef.current;
        const bd = backdropRef.current;
        onRegisterTextarea(ta);
        if (!ta || !bd) return;

        const ac = attachTagAutocomplete(ta, { mode: 'prompt-with-macro' });
        onRegisterAutocomplete(ac);

        let ro: ResizeObserver | undefined;
        if (typeof ResizeObserver !== 'undefined') {
            ro = new ResizeObserver(() => {
                if (backdropRef.current && taRef.current) {
                    backdropRef.current.style.height = `${taRef.current.offsetHeight}px`;
                    syncScrollAndPadding();
                }
            });
            ro.observe(ta);
        }

        return () => {
            ro?.disconnect();
            ac.dispose();
            onRegisterAutocomplete(null);
            onRegisterTextarea(null);
        };
    }, []);

    useLayoutEffect(() => {
        syncScrollAndPadding();
    }, [value]);

    const commitPromptInput = (nextVal: string) => {
        onValueChange(
            nextVal,
            undoSnapshot !== null && nextVal !== undoSnapshot ? null : undoSnapshot
        );
    };

    const notifyTextareaMutated = (ta: HTMLTextAreaElement | null, nextVal: string) => {
        if (!ta) return;
        isProgrammaticRef.current = true;
        ta.value = nextVal;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        isProgrammaticRef.current = false;
    };

    const handleExpandToggle = () => {
        const ta = taRef.current;
        const currentVal = ta ? ta.value : value;

        if (undoSnapshot !== null) {
            const restored = undoSnapshot;
            onValueChange(restored, null);
            notifyTextareaMutated(ta, restored);
            Toast.info('已撤销宏展开');
            return;
        }

        if (!currentVal || !currentVal.includes('$')) {
            Toast.info('未检测到 $素材宏$');
            return;
        }

        const res = resolvePromptMacros(currentVal, {
            presets: settingsStore.get('presets'),
            materialConfig: settingsStore.get('materialConfig'),
        });

        if (res.resolvedMacros.length === 0) {
            if (res.unresolvedMacros.length > 0) {
                Toast.warning(
                    `未定义宏: ${res.unresolvedMacros.map((m) => `$${m}$`).join(', ')}`
                );
            } else {
                Toast.info('未检测到可展开的素材宏');
            }
            return;
        }

        onValueChange(res.text, currentVal);
        notifyTextareaMutated(ta, res.text);

        Toast.success(`已将 ${res.resolvedMacros.length} 个素材宏展开为提示词标签`);
        if (res.unresolvedMacros.length > 0) {
            Toast.warning(
                `注意: ${res.unresolvedMacros.map((m) => `$${m}$`).join(', ')} 未定义并已清空`
            );
        }
    };

    const handleCopy = () => {
        const currentVal = (taRef.current?.value ?? value).trim();
        if (!currentVal) {
            Toast.info('提示词为空');
            return;
        }
        void copyTextToClipboard(currentVal).then((ok) => {
            if (ok) {
                Toast.success('已复制到剪贴板');
            } else {
                Toast.warning('复制失败，请手动选中文本');
            }
        });
    };

    return (
        <div
            className="da-action-panel__field"
            style={hidden ? { display: 'none' } : undefined}
        >
            <div className="da-action-panel__field-header">
                <span className="da-action-panel__label">{label}</span>
                <div className="da-action-panel__field-actions">
                    <button
                        type="button"
                        className="da-action-panel__copy-btn da-action-panel__expand-btn"
                        title={
                            undoSnapshot !== null
                                ? ACTION_PANEL_UI.undoExpandMacroTooltip
                                : ACTION_PANEL_UI.expandMacroTooltip
                        }
                        onClick={handleExpandToggle}
                    >
                        {undoSnapshot !== null
                            ? ACTION_PANEL_UI.undoExpandMacroBtn
                            : ACTION_PANEL_UI.expandMacroBtn}
                    </button>
                    <button
                        type="button"
                        className="da-action-panel__copy-btn"
                        onClick={handleCopy}
                    >
                        {ACTION_PANEL_UI.copyBtn}
                    </button>
                </div>
            </div>

            <div className="da-highlight-editor">
                <div ref={backdropRef} className="da-highlight-editor__backdrop">
                    <div
                        ref={highlightsRef}
                        className="da-highlight-editor__highlights"
                        dangerouslySetInnerHTML={{ __html: highlightHtml }}
                    />
                </div>
                <textarea
                    ref={taRef}
                    className="da-textarea da-action-panel__textarea da-highlight-editor__textarea"
                    placeholder={placeholder}
                    rows={rows}
                    value={value}
                    onCompositionEnd={(e) => {
                        commitPromptInput((e.currentTarget as HTMLTextAreaElement).value);
                    }}
                    onInput={(e) => {
                        if (isProgrammaticRef.current) return;
                        commitPromptInput((e.currentTarget as HTMLTextAreaElement).value);
                    }}
                    onScroll={syncScrollAndPadding}
                    onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                            e.preventDefault();
                            onShortcutSubmit();
                        }
                    }}
                />
            </div>
        </div>
    );
}
