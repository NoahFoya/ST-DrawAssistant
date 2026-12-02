/**
 * 素材管理视图共享类型与可复用部位标签管理器。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import {
    CHAR_PART_GROUPS,
    OUTFIT_PART_GROUPS,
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
import { BadgeView, SegmentedControlView, TextareaControl } from '../../framework';
import { renderIcon } from '../../components/icons';
import { lightboxModal } from '../../media/lightbox-modal';
import { Toast } from '../../feedback/toast';
import { uiCatalog } from '../../../config/ui-catalog';

const MATERIALS_UI = uiCatalog.promptsAndMaterials.materialsTab;
const AVATAR_UI = MATERIALS_UI.profileEditor.avatar;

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
    hint: string;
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
 * 渲染单行 100% 全宽的 Tag 文本域字段（简洁名称 + 悬停说明 + 右上角 Token 估算 + 报错反馈）。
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
                    {options.hint && (
                        <span
                            className="da-help-icon da-fullwidth-tag-field__help"
                            data-tooltip={options.hint}
                            role="button"
                            tabIndex={0}
                            aria-label={`${options.label}填写说明`}
                        >
                            ?
                        </span>
                    )}
                </div>
                <span className="da-fullwidth-tag-field__tokens">
                    (Token: ~{tokenCount})
                </span>
            </div>

            <TextareaControl
                className={`da-material-tag-textarea${
                    options.extraClass ? ` ${options.extraClass}` : ''
                }`}
                dataPartKey={options.fieldKey}
                rows={options.rows ?? 2}
                value={options.value}
                dirty={options.dirty}
                invalid={hasError}
                disabled={options.disabled}
                placeholder={options.placeholder}
                onChange={options.onChange}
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
                        alt={displayTitle || AVATAR_UI.altFallback}
                        className="da-material-avatar-img"
                        title={AVATAR_UI.previewTitle}
                        onClick={() =>
                            lightboxModal.openItems([
                                {
                                    url: avatarUrl,
                                    title:
                                        displayTitle ||
                                        (kind === 'character'
                                            ? AVATAR_UI.characterLightboxFallback
                                            : AVATAR_UI.outfitLightboxFallback),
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
                            {AVATAR_UI.changeBtn}
                        </button>
                        <button
                            type="button"
                            className="da-material-avatar-btn da-material-avatar-btn--danger"
                            onClick={onRemoveAvatar}
                        >
                            {AVATAR_UI.removeBtn}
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
                        {kind === 'character'
                            ? AVATAR_UI.uploadCharacterTitle
                            : AVATAR_UI.uploadOutfitTitle}
                    </span>
                    <span className="da-material-avatar-placeholder__sub">
                        {AVATAR_UI.uploadSub}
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

    const [activeLayerByGroup, setActiveLayerByGroup] = useState<
        Record<string, MaterialPartLayerViewMode>
    >({});
    const [invalidDrafts, setInvalidDrafts] = useState<Record<string, InvalidLayerDraft>>({});
    const [localExpanded, setLocalExpanded] = useState<Record<string, boolean>>(() => {
        const init: Record<string, boolean> = {};
        groups.forEach((grp, idx) => {
            init[grp.id] = expandAllByDefault ? true : grp.defaultExpanded ?? idx === 0;
        });
        return init;
    });

    const layerOptions =
        kind === 'character'
            ? MATERIALS_UI.layerViewOptions.character
            : MATERIALS_UI.layerViewOptions.outfit;
    const isWholePartsDirty = Boolean(dirtySet?.has('parts'));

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

    const setGroupExpanded = (grpId: string, nextExpanded: boolean) => {
        if (expandedSignal) {
            expandedSignal.value = {
                ...expandedSignal.value,
                [grpId]: nextExpanded,
            };
        } else {
            setLocalExpanded((prev) => ({
                ...prev,
                [grpId]: nextExpanded,
            }));
        }
    };

    const handleChangeGroupLayer = (
        groupId: string,
        groupKeys: readonly K[],
        nextLayer: MaterialPartLayerViewMode,
        shouldAutoExpand: boolean
    ) => {
        setActiveLayerByGroup((prev) => ({
            ...prev,
            [groupId]: nextLayer,
        }));
        setInvalidDrafts((prev) => {
            let changed = false;
            const copy = { ...prev };
            for (const key of groupKeys) {
                if (copy[key]) {
                    delete copy[key];
                    changed = true;
                }
            }
            return changed ? copy : prev;
        });
        if (shouldAutoExpand) {
            setGroupExpanded(groupId, true);
        }
    };

    const isGroupExpanded = (grpId: string): boolean => {
        if (expandedSignal) {
            return Boolean(expandedSignal.value[grpId]);
        }
        return Boolean(localExpanded[grpId]);
    };

    const toggleGroupExpanded = (grpId: string) => {
        setGroupExpanded(grpId, !isGroupExpanded(grpId));
    };

    return (
        <div className="da-parts-manager">
            {groups.map((grp) => {
                const isExpanded = isGroupExpanded(grp.id);
                const groupLayer: MaterialPartLayerViewMode =
                    activeLayerByGroup[grp.id] || 'all';
                const groupDefs = grp.keys
                    .map((k) => defs.find((d) => d.key === k))
                    .filter((d): d is MaterialPartDef<K> => Boolean(d));
                const filledCount = groupDefs.filter((d) => {
                    const rawVal = parts[d.key] || '';
                    if (groupLayer === 'all') {
                        return Boolean(rawVal.trim());
                    }
                    return Boolean(readLayeredPartLayerRaw(kind, rawVal, groupLayer).trim());
                }).length;
                const groupErrorCount = groupDefs.filter((d) =>
                    Boolean(activeErrors[d.key])
                ).length;

                return (
                    <div key={grp.id} className="da-shot-group-accordion">
                        <div
                            className="da-shot-group-accordion__header"
                            onClick={(e) => {
                                if (
                                    (e.target as HTMLElement).closest(
                                        '.da-segmented, .da-shot-group-accordion__toggle'
                                    )
                                ) {
                                    return;
                                }
                                toggleGroupExpanded(grp.id);
                            }}
                        >
                            <button
                                type="button"
                                className="da-shot-group-accordion__toggle"
                                aria-expanded={isExpanded}
                                onClick={() => toggleGroupExpanded(grp.id)}
                            >
                                <span
                                    className="da-shot-group-accordion__arrow"
                                    dangerouslySetInnerHTML={{
                                        __html: renderIcon('chevronRight', 13),
                                    }}
                                />
                                <span className="da-shot-group-accordion__label">
                                    {grp.label}
                                </span>
                                <span className="da-shot-group-accordion__badge">
                                    已填 {filledCount}/{groupDefs.length} 项
                                </span>
                            </button>

                            <div className="da-shot-group-accordion__right">
                                {groupErrorCount > 0 && (
                                    <BadgeView
                                        text={`${groupErrorCount} 处错误`}
                                        variant="danger"
                                    />
                                )}
                                <SegmentedControlView
                                    size="sm"
                                    value={groupLayer}
                                    options={layerOptions.map((opt) => ({
                                        value: opt.value,
                                        label: opt.label,
                                    }))}
                                    onChange={(val) =>
                                        handleChangeGroupLayer(
                                            grp.id,
                                            grp.keys,
                                            val as MaterialPartLayerViewMode,
                                            !isExpanded
                                        )
                                    }
                                />
                            </div>
                        </div>

                        {isExpanded && (
                            <div className="da-shot-group-accordion__body">
                                {groupDefs.map((def) => {
                                    const rawVal = parts[def.key] || '';
                                    const rawErr = validateLayeredPartRawValue(kind, rawVal);

                                    if (groupLayer === 'all') {
                                        return renderFullWidthTagField({
                                            fieldKey: def.key,
                                            label: def.label,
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
                                        Boolean(pending) && pending.layer === groupLayer;
                                    const displayVal = rawErr
                                        ? rawVal
                                        : hasActivePending
                                          ? pending.value
                                          : readLayeredPartLayerRaw(kind, rawVal, groupLayer);
                                    const fieldErr = rawErr
                                        ? `「全部」视图存在语法错误（${rawErr}），请切回「全部」修正`
                                        : hasActivePending
                                          ? pending.error
                                          : null;

                                    return renderFullWidthTagField({
                                        fieldKey: `${def.key}:${groupLayer}`,
                                        label: def.label,
                                        hint: def.hint,
                                        value: displayVal,
                                        placeholder:
                                            groupLayer === 'common'
                                                ? '填写各状态通用的基础标签（如 fair_skin, long_hair）'
                                                : `仅填写 [${groupLayer}] 专属补充标签（无需输入 | 或 [...]）`,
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
                                                groupLayer,
                                                nextLayerVal
                                            );
                                            if (layerErr) {
                                                setInvalidDrafts((prev) => ({
                                                    ...prev,
                                                    [def.key]: {
                                                        layer: groupLayer,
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
                                                groupLayer,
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
