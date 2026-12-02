/**
 * 素材管理视图共享类型与可复用部位标签管理器。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import {
    CHARACTER_LAYER_VIEW_OPTIONS,
    CHAR_PART_GROUPS,
    OUTFIT_LAYER_VIEW_OPTIONS,
    OUTFIT_PART_GROUPS,
    countPartLayersByState,
    estimateTagTokens,
    readLayeredPartLayerRaw,
    setLayeredPartLayerRaw,
    validateLayeredPartRawValue,
    validateSingleLayerPartValue,
    type MaterialLayerKind,
    type MaterialPartDef,
    type MaterialPartLayerViewMode,
} from '../../../pipeline/material-definitions';
import { evaluatePresetDataDirty } from '../../state/preset-controller';
import {
    DEFAULT_SANDBOX_SAMPLE,
    type MaterialsSubTab,
} from '../../state/materials-state';
import { SegmentedControlView } from '../../framework';
import { lightboxModal } from '../../media/lightbox-modal';
import { Toast } from '../../feedback/toast';

export {
    type MaterialsSubTab,
    DEFAULT_SANDBOX_SAMPLE,
    evaluatePresetDataDirty,
    CHAR_PART_GROUPS,
    OUTFIT_PART_GROUPS,
};

interface InvalidLayerDraft {
    readonly layer: Exclude<MaterialPartLayerViewMode, 'all'>;
    readonly value: string;
    readonly error: string;
}

export interface FullWidthTagFieldOptions {
    fieldKey: string;
    label: string;
    suffixBadge?: string;
    hint: string;
    inheritedHint?: string;
    value: string;
    placeholder: string;
    rows?: number;
    dirty?: boolean;
    errorMessage?: string | null;
    disabled?: boolean;
    extraClass?: string;
    onChange: (nextVal: string) => void;
}

/**
 * 渲染单行 100% 全宽的 Tag 文本域字段（支持继承层提示、错误高亮及右上角实时 Token 估算）。
 */
function renderFullWidthTagField(options: FullWidthTagFieldOptions): VNode {
    const tokenCount = estimateTagTokens(options.value);
    const hasError = Boolean(options.errorMessage);
    return (
        <div
            key={options.fieldKey}
            className={`da-fullwidth-tag-field${options.dirty ? ' is-dirty' : ''}${
                hasError ? ' is-invalid' : ''
            }`}
        >
            <div className="da-fullwidth-tag-field__header">
                <div className="da-fullwidth-tag-field__meta">
                    <span className="da-fullwidth-tag-field__label">{options.label}</span>
                    {options.suffixBadge && (
                        <code className="da-fullwidth-tag-field__suffix">
                            {options.suffixBadge}
                        </code>
                    )}
                    <span className="da-fullwidth-tag-field__hint">{options.hint}</span>
                </div>
                <span className="da-fullwidth-tag-field__tokens">
                    (Token: ~{tokenCount})
                </span>
            </div>

            {options.inheritedHint && (
                <div className="da-part-inherited-hint" title={options.inheritedHint}>
                    <span className="da-part-inherited-hint__label">基础继承:</span>
                    <span className="da-part-inherited-hint__value">{options.inheritedHint}</span>
                </div>
            )}

            <textarea
                className={`da-textarea da-material-tag-textarea${
                    hasError ? ' is-invalid' : ''
                }${options.extraClass ? ` ${options.extraClass}` : ''}`}
                data-part-key={options.fieldKey}
                rows={options.rows ?? 2}
                value={options.value}
                disabled={options.disabled}
                placeholder={options.placeholder}
                onInput={(e) =>
                    options.onChange((e.currentTarget as HTMLTextAreaElement).value)
                }
            />

            {hasError && (
                <div className="da-part-validation-error" role="alert">
                    {options.errorMessage}
                </div>
            )}
        </div>
    );
}

export interface RenderAvatarBoxOptions {
    kind: 'character' | 'outfit';
    avatarId: string;
    displayTitle: string;
    avatarUrl: string;
    onUploadAvatar: (file: File) => Promise<string>;
    onRemoveAvatar: () => void;
    onEnsureAvatarLoaded?: (avatarId: string) => void;
}

/**
 * 居中紧凑 3:4 比例参考图上传与预览组件。
 */
export function AvatarBox(options: RenderAvatarBoxOptions): VNode {
    const {
        kind,
        avatarId,
        displayTitle,
        avatarUrl,
        onUploadAvatar,
        onRemoveAvatar,
        onEnsureAvatarLoaded,
    } = options;
    const fileInputRef = useRef<HTMLInputElement>(null);

    useEffect(() => {
        if (avatarId && onEnsureAvatarLoaded) {
            onEnsureAvatarLoaded(avatarId);
        }
    }, [avatarId, onEnsureAvatarLoaded]);

    const handleFileSelect = (e: Event) => {
        const input = e.currentTarget as HTMLInputElement;
        const file = input.files?.[0];
        if (file) {
            void onUploadAvatar(file).catch(() => {
                Toast.show('处理参考图片失败，请更换图片重试', { level: 'error' });
            });
        }
        input.value = '';
    };

    return (
        <div className="da-material-avatar-box">
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="da-material-avatar-file-input da-hidden"
                onChange={handleFileSelect}
            />

            {avatarUrl ? (
                <div className="da-material-avatar-preview">
                    <img
                        src={avatarUrl}
                        alt={displayTitle || '参考图'}
                        className="da-material-avatar-img"
                        title="点击放大预览"
                        onClick={() =>
                            lightboxModal.openItems([
                                {
                                    url: avatarUrl,
                                    title:
                                        displayTitle ||
                                        (kind === 'character' ? '角色参考图' : '服装预览图'),
                                },
                            ])
                        }
                    />
                    <div className="da-material-avatar-actions">
                        <button
                            type="button"
                            className="da-material-avatar-btn"
                            onClick={() => fileInputRef.current?.click()}
                        >
                            更换
                        </button>
                        <button
                            type="button"
                            className="da-material-avatar-btn da-material-avatar-btn--danger"
                            onClick={onRemoveAvatar}
                        >
                            移除
                        </button>
                    </div>
                </div>
            ) : (
                <button
                    type="button"
                    className="da-material-avatar-placeholder"
                    onClick={() => fileInputRef.current?.click()}
                >
                    <span className="da-material-avatar-placeholder__title">
                        {kind === 'character' ? '上传角色参考图' : '上传服装参考图'}
                    </span>
                    <span className="da-material-avatar-placeholder__sub">
                        点击选择图片
                    </span>
                </button>
            )}
        </div>
    );
}

export interface MaterialPartsManagerProps<K extends string> {
    kind: MaterialLayerKind;
    groups: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly keys: readonly K[];
        readonly defaultExpanded?: boolean;
    }>;
    defs: ReadonlyArray<MaterialPartDef<K>>;
    parts: Record<K, string>;
    expandedSignal?: Signal<Record<string, boolean>>;
    dirtySet?: Set<string>;
    expandAllByDefault?: boolean;
    extraTextareaClass?: string;
    onChangePart: (key: K, value: string) => void;
    onValidationChange?: (errors: Record<string, string>) => void;
}

/**
 * 可复用多状态分层部位标签管理器（统一复用于角色管理、服装管理、会话档案弹窗与楼层提取确认弹窗）。
 *
 * @remarks
 * 支持「全部(all)」原始多层语法视图与各状态独立分层视图；输入校验遵循显式报错原则，不进行隐性静默降级。
 */
export function MaterialPartsManager<K extends string>(
    props: MaterialPartsManagerProps<K>
): VNode {
    const {
        kind,
        groups,
        defs,
        parts,
        expandedSignal,
        dirtySet,
        expandAllByDefault = false,
        extraTextareaClass,
        onChangePart,
        onValidationChange,
    } = props;

    const [activeLayer, setActiveLayer] = useState<MaterialPartLayerViewMode>('all');
    const [invalidDrafts, setInvalidDrafts] = useState<Record<string, InvalidLayerDraft>>({});
    const [localExpanded, setLocalExpanded] = useState<Record<string, boolean>>(() => {
        const init: Record<string, boolean> = {};
        groups.forEach((grp, idx) => {
            init[grp.id] = expandAllByDefault ? true : grp.defaultExpanded ?? idx === 0;
        });
        return init;
    });

    const layerOptions =
        kind === 'character' ? CHARACTER_LAYER_VIEW_OPTIONS : OUTFIT_LAYER_VIEW_OPTIONS;
    const isWholePartsDirty = Boolean(dirtySet?.has('parts'));

    const layerCounts = useMemo(
        () => countPartLayersByState(kind, parts as Record<string, string>),
        [kind, parts]
    );

    const activeErrors = useMemo(() => {
        const errs: Record<string, string> = {};
        for (const def of defs) {
            const rawVal = parts[def.key] || '';
            const rawErr = validateLayeredPartRawValue(kind, rawVal);
            if (rawErr) {
                errs[def.key] = rawErr;
                continue;
            }
            const pending = invalidDrafts[def.key];
            if (pending) {
                errs[def.key] = pending.error;
            }
        }
        return errs;
    }, [defs, kind, parts, invalidDrafts]);

    const onValidationChangeRef = useRef(onValidationChange);
    onValidationChangeRef.current = onValidationChange;

    useLayoutEffect(() => {
        onValidationChangeRef.current?.(activeErrors);
    }, [activeErrors]);

    const currentLayerMeta =
        layerOptions.find((opt) => opt.value === activeLayer) || layerOptions[0];
    const errorCount = Object.keys(activeErrors).length;

    const isGroupExpanded = (grpId: string): boolean => {
        if (expandedSignal) {
            return Boolean(expandedSignal.value[grpId]);
        }
        return Boolean(localExpanded[grpId]);
    };

    const toggleGroupExpanded = (grpId: string) => {
        if (expandedSignal) {
            expandedSignal.value = {
                ...expandedSignal.value,
                [grpId]: !expandedSignal.value[grpId],
            };
        } else {
            setLocalExpanded((prev) => ({
                ...prev,
                [grpId]: !prev[grpId],
            }));
        }
    };

    return (
        <div className="da-parts-manager">
            <div className="da-parts-layer-bar">
                <SegmentedControlView
                    size="sm"
                    value={activeLayer}
                    options={layerOptions.map((opt) => ({
                        value: opt.value,
                        label:
                            opt.value === 'all' || (layerCounts[opt.value] || 0) === 0
                                ? opt.label
                                : `${opt.label} (${layerCounts[opt.value]})`,
                    }))}
                    onChange={(val) => setActiveLayer(val as MaterialPartLayerViewMode)}
                />
                <div className="da-parts-layer-bar__meta">
                    <span className="da-parts-layer-desc">{currentLayerMeta.description}</span>
                    {errorCount > 0 && (
                        <span className="da-badge da-badge--error">
                            {errorCount} 处语法错误
                        </span>
                    )}
                </div>
            </div>

            {groups.map((grp) => {
                const isExpanded = isGroupExpanded(grp.id);
                const groupDefs = grp.keys
                    .map((k) => defs.find((d) => d.key === k))
                    .filter((d): d is MaterialPartDef<K> => Boolean(d));
                const filledCount = groupDefs.filter((d) => {
                    const rawVal = parts[d.key] || '';
                    if (activeLayer === 'all') {
                        return Boolean(rawVal.trim());
                    }
                    return Boolean(readLayeredPartLayerRaw(kind, rawVal, activeLayer).trim());
                }).length;

                return (
                    <div key={grp.id} className="da-shot-group-accordion">
                        <button
                            type="button"
                            className="da-shot-group-accordion__header"
                            aria-expanded={isExpanded}
                            onClick={() => toggleGroupExpanded(grp.id)}
                        >
                            <div className="da-shot-group-accordion__title">
                                <span>{isExpanded ? '▾' : '▸'}</span>
                                <span>{grp.label}</span>
                            </div>
                            <span className="da-shot-group-accordion__badge">
                                已填 {filledCount}/{groupDefs.length} 项
                            </span>
                        </button>

                        {isExpanded && (
                            <div className="da-shot-group-accordion__body">
                                {groupDefs.map((def) => {
                                    const rawVal = parts[def.key] || '';
                                    const rawErr = validateLayeredPartRawValue(kind, rawVal);

                                    if (activeLayer === 'all') {
                                        return renderFullWidthTagField({
                                            fieldKey: def.key,
                                            label: def.label,
                                            suffixBadge: def.key,
                                            hint: def.hint,
                                            value: rawVal,
                                            placeholder: def.placeholder,
                                            rows: 2,
                                            dirty:
                                                isWholePartsDirty ||
                                                Boolean(dirtySet?.has(`parts.${def.key}`)) ||
                                                Boolean(dirtySet?.has(def.key)),
                                            errorMessage: rawErr,
                                            extraClass: extraTextareaClass,
                                            onChange: (nextVal) => {
                                                if (invalidDrafts[def.key]) {
                                                    setInvalidDrafts((prev) => {
                                                        const copy = { ...prev };
                                                        delete copy[def.key];
                                                        return copy;
                                                    });
                                                }
                                                onChangePart(def.key, nextVal);
                                            },
                                        });
                                    }

                                    const pending = invalidDrafts[def.key];
                                    const hasActivePending =
                                        Boolean(pending) && pending.layer === activeLayer;
                                    const displayVal = rawErr
                                        ? rawVal
                                        : hasActivePending
                                          ? pending.value
                                          : readLayeredPartLayerRaw(kind, rawVal, activeLayer);
                                    const fieldErr = rawErr
                                        ? `「全部」视图存在语法错误（${rawErr}），请切回「全部」修正`
                                        : hasActivePending
                                          ? pending.error
                                          : null;

                                    const inheritedCommon =
                                        activeLayer !== 'common' && !rawErr
                                            ? readLayeredPartLayerRaw(kind, rawVal, 'common').trim()
                                            : '';

                                    return renderFullWidthTagField({
                                        fieldKey: `${def.key}:${activeLayer}`,
                                        label: def.label,
                                        suffixBadge: def.key,
                                        hint: def.hint,
                                        inheritedHint: inheritedCommon || undefined,
                                        value: displayVal,
                                        placeholder:
                                            activeLayer === 'common'
                                                ? '填写各状态通用的基础标签（如 fair_skin, long_hair）'
                                                : `仅填写 [${activeLayer}] 专属补充标签（无需输入 | 或 [...]）`,
                                        rows: 2,
                                        dirty:
                                            isWholePartsDirty ||
                                            Boolean(dirtySet?.has(`parts.${def.key}`)) ||
                                            Boolean(dirtySet?.has(def.key)),
                                        errorMessage: fieldErr,
                                        disabled: Boolean(rawErr),
                                        extraClass: extraTextareaClass,
                                        onChange: (nextLayerVal) => {
                                            const layerErr = validateSingleLayerPartValue(
                                                kind,
                                                activeLayer,
                                                nextLayerVal
                                            );
                                            if (layerErr) {
                                                setInvalidDrafts((prev) => ({
                                                    ...prev,
                                                    [def.key]: {
                                                        layer: activeLayer,
                                                        value: nextLayerVal,
                                                        error: layerErr,
                                                    },
                                                }));
                                                return;
                                            }
                                            if (invalidDrafts[def.key]) {
                                                setInvalidDrafts((prev) => {
                                                    const copy = { ...prev };
                                                    delete copy[def.key];
                                                    return copy;
                                                });
                                            }
                                            const nextRaw = setLayeredPartLayerRaw(
                                                kind,
                                                rawVal,
                                                activeLayer,
                                                nextLayerVal
                                            );
                                            onChangePart(def.key, nextRaw);
                                        },
                                    });
                                })}
                            </div>
                        )}
                    </div>
                );
            })}
        </div>
    );
}
