/**
 * 当前会话角色与服装档案独立编辑弹窗 (SessionMaterialEditorModal)。
 *
 * @remarks
 * 仅供当前聊天会话内部新建或编辑角色/服装副本使用（不直接改动全局预设库），
 * 并在弹窗顶部提供「从全局预设库载入覆盖」与「导出/覆盖至全局预设库」显式同步工具栏。
 */

import { h, render, type VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal, type Signal } from '@preact/signals';
import type {
    CharacterPartKey,
    CharacterPresetData,
    OutfitPartKey,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    CHARACTER_PAINT_TAGS_TOOLTIP,
    CHARACTER_PART_DEFS,
    CHARACTER_TRIGGER_TOOLTIP,
    OUTFIT_PAINT_TAGS_TOOLTIP,
    OUTFIT_PART_DEFS,
    OUTFIT_TRIGGER_TOOLTIP,
    computeCharacterTokenStats,
    computeOutfitTokenStats,
    createEmptyCharacterData,
    createEmptyOutfitData,
    matchesOutfitId,
    normalizeCharacterData,
    normalizeOutfitData,
    validateMaterialPartsMap,
} from '../../pipeline/material-definitions';
import { ICONS, renderIcon } from '../components/icons';
import { bindDelegatedTagAutocomplete } from '../composite/tag-autocomplete';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { ButtonControl, CardView, SelectControl } from '../framework';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import type { Disposable } from '../types';
import {
    AvatarBox,
    CHAR_PART_GROUPS,
    MaterialPartsManager,
    OUTFIT_PART_GROUPS,
} from '../views/materials/material-types';

export interface SessionMaterialEditorModalOptions {
    readonly kind: 'character' | 'outfit';
    readonly mode: 'create' | 'edit';
    readonly initialItem?: PresetItem<CharacterPresetData | OutfitPresetData>;
    readonly sessionOutfits: readonly PresetItem<OutfitPresetData>[];
    readonly globalPresets: readonly PresetItem<CharacterPresetData | OutfitPresetData>[];
    readonly linkedGlobalId?: string;
    readonly avatarUrlsSignal: Signal<Record<string, string>>;
    readonly onEnsureAvatarLoaded: (avatarId: string) => void;
    readonly onUploadAvatar: (file: File) => Promise<string>;
    readonly onReleaseUnusedAvatar: (avatarId: string) => void;
    readonly onSave: (
        item: PresetItem<CharacterPresetData | OutfitPresetData>
    ) => Promise<boolean> | boolean;
    readonly onExportToGlobal?: (
        item: PresetItem<CharacterPresetData | OutfitPresetData>,
        targetGlobalId?: string
    ) => Promise<boolean> | boolean;
    readonly onClose?: () => void;
}

let activeSessionEditor: Disposable | null = null;

function buildInitialData(
    kind: 'character' | 'outfit',
    initialItem?: PresetItem<CharacterPresetData | OutfitPresetData>
): CharacterPresetData | OutfitPresetData {
    if (kind === 'character') {
        const src = initialItem?.data as Partial<CharacterPresetData> | undefined;
        const normalized = normalizeCharacterData(src || createEmptyCharacterData(''));
        if (initialItem?.name && !normalized.name) {
            normalized.name = initialItem.name;
        }
        return normalized;
    }
    const src = initialItem?.data as Partial<OutfitPresetData> | undefined;
    const normalized = normalizeOutfitData(src || createEmptyOutfitData(''));
    if (initialItem?.name && !normalized.name) {
        normalized.name = initialItem.name;
    }
    return normalized;
}

function SessionMaterialEditorView(props: {
    options: SessionMaterialEditorModalOptions;
    onRequestClose: () => void;
    onForceDispose: () => void;
}): VNode {
    const { options, onRequestClose, onForceDispose } = props;
    const {
        kind,
        mode,
        initialItem,
        sessionOutfits,
        globalPresets,
        linkedGlobalId,
        avatarUrlsSignal,
        onEnsureAvatarLoaded,
        onUploadAvatar,
        onReleaseUnusedAvatar,
        onSave,
        onExportToGlobal,
    } = options;

    const isChar = kind === 'character';
    const initialSnapshot = useMemo(
        () => buildInitialData(kind, initialItem),
        [kind, initialItem]
    );
    const [draft, setDraft] = useState<CharacterPresetData | OutfitPresetData>(() =>
        structuredClone(initialSnapshot)
    );
    const [selectedOutfitToBind, setSelectedOutfitToBind] = useState('');
    const [selectedGlobalImportId, setSelectedGlobalImportId] = useState<string>(
        () =>
            (linkedGlobalId && globalPresets.some((g) => g.id === linkedGlobalId)
                ? linkedGlobalId
                : globalPresets[0]?.id) || ''
    );
    const [selectedGlobalExportTarget, setSelectedGlobalExportTarget] = useState<string>(() =>
        linkedGlobalId && globalPresets.some((g) => g.id === linkedGlobalId)
            ? linkedGlobalId
            : '__new__'
    );
    const [isSaving, setIsSaving] = useState(false);
    const [partsErrors, setPartsErrors] = useState<Record<string, string>>({});

    const groupExpandedSignal = useMemo(
        () =>
            signal<Record<string, boolean>>(
                isChar
                    ? { head_appearance: true, upper_body: false, lower_body: false }
                    : { main_clothing: true, inner_footwear_acc: false }
            ),
        [isChar]
    );

    const dirtySet = useMemo(() => {
        const set = new Set<string>();
        const a = initialSnapshot as unknown as Record<string, unknown>;
        const b = draft as unknown as Record<string, unknown>;
        for (const k of Object.keys(b)) {
            if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
                set.add(k);
            }
        }
        return set;
    }, [initialSnapshot, draft]);
    const isDirty = dirtySet.size > 0;

    const bodyRef = useRef<HTMLDivElement | null>(null);
    useLayoutEffect(() => {
        const el = bodyRef.current;
        if (!el) return;
        const delegation = bindDelegatedTagAutocomplete(
            el,
            '.da-material-tag-textarea, .da-material-tag-input',
            { mode: 'lexicon-only' }
        );
        return () => {
            delegation.dispose();
        };
    }, []);

    const draftAvatarRef = useRef(draft.avatarId || '');
    draftAvatarRef.current = draft.avatarId || '';
    const initialAvatarId = initialSnapshot.avatarId || '';
    const savedSuccessRef = useRef(false);

    useEffect(() => {
        return () => {
            if (
                !savedSuccessRef.current &&
                draftAvatarRef.current &&
                draftAvatarRef.current !== initialAvatarId
            ) {
                onReleaseUnusedAvatar(draftAvatarRef.current);
            }
        };
    }, [initialAvatarId, onReleaseUnusedAvatar]);

    useEffect(() => {
        if (draft.avatarId) {
            onEnsureAvatarLoaded(draft.avatarId);
        }
    }, [draft.avatarId, onEnsureAvatarLoaded]);

    const charDraft = isChar ? (draft as CharacterPresetData) : null;
    const outfitDraft = !isChar ? (draft as OutfitPresetData) : null;

    const charTokenStats = useMemo(
        () => (charDraft ? computeCharacterTokenStats(charDraft) : null),
        [charDraft]
    );
    const outfitTokenStats = useMemo(
        () => (outfitDraft ? computeOutfitTokenStats(outfitDraft) : null),
        [outfitDraft]
    );

    const boundIds = charDraft?.boundOutfitIds || [];
    const unboundOutfits = sessionOutfits.filter((o) => !matchesOutfitId(boundIds, o.id));
    const effectiveOutfitToAdd = unboundOutfits.some((o) => o.id === selectedOutfitToBind)
        ? selectedOutfitToBind
        : unboundOutfits[0]?.id || '';

    const handleUploadDraftAvatar = async (file: File): Promise<string> => {
        const prevAvatar = draftAvatarRef.current;
        const newId = await onUploadAvatar(file);
        setDraft((prev) => ({ ...prev, avatarId: newId }));
        if (prevAvatar && prevAvatar !== initialAvatarId && prevAvatar !== newId) {
            onReleaseUnusedAvatar(prevAvatar);
        }
        return newId;
    };

    const handleRemoveDraftAvatar = () => {
        const prevAvatar = draftAvatarRef.current;
        setDraft((prev) => ({ ...prev, avatarId: '' }));
        if (prevAvatar && prevAvatar !== initialAvatarId) {
            onReleaseUnusedAvatar(prevAvatar);
        }
    };

    const handleLoadFromGlobalPreset = async () => {
        const preset = globalPresets.find((g) => g.id === selectedGlobalImportId);
        if (!preset) return;
        if (isDirty) {
            const confirmed = await ConfirmDialog.confirm({
                title: '覆盖当前编辑内容',
                message: `确定使用预设「${preset.name}」的内容替换当前编辑中的会话档案字段吗？`,
                confirmText: '替换内容',
            });
            if (!confirmed) return;
        }
        const prevUnsavedAvatar = draftAvatarRef.current;
        const importedData = buildInitialData(kind, preset);
        setDraft(structuredClone(importedData));
        if (
            prevUnsavedAvatar &&
            prevUnsavedAvatar !== initialAvatarId &&
            prevUnsavedAvatar !== importedData.avatarId
        ) {
            onReleaseUnusedAvatar(prevUnsavedAvatar);
        }
        Toast.show(`已载入预设「${preset.name}」数据，点击下方保存生效`, { level: 'info' });
    };

    const buildSubmitItem = (): PresetItem<CharacterPresetData | OutfitPresetData> => {
        const cleanName = (draft.name || '').trim();
        return {
            id: initialItem?.id || '',
            name: cleanName,
            description: (draft.description || '').trim(),
            data: isChar
                ? normalizeCharacterData({ ...draft, name: cleanName })
                : normalizeOutfitData({ ...draft, name: cleanName }),
            updatedAt: Date.now(),
        };
    };

    const hasInvalidParts = () => {
        if (Object.keys(partsErrors).length > 0) return true;
        return (
            Object.keys(
                validateMaterialPartsMap(kind, (draft.parts || {}) as Record<string, string>)
            ).length > 0
        );
    };

    const handleExportGlobal = async () => {
        if (!onExportToGlobal || isSaving) return;
        const cleanName = (draft.name || '').trim();
        if (!cleanName) {
            Toast.show(isChar ? '请先填写角色名称后再导出预设' : '请先填写服装名称后再导出预设', {
                level: 'warning',
            });
            return;
        }
        if (hasInvalidParts()) {
            Toast.show('存在部位标签语法错误，请先修正红色高亮字段后再导出', {
                level: 'warning',
            });
            return;
        }
        const targetId =
            selectedGlobalExportTarget === '__new__' ? undefined : selectedGlobalExportTarget;
        if (targetId) {
            const targetPreset = globalPresets.find((g) => g.id === targetId);
            const confirmed = await ConfirmDialog.confirm({
                title: '覆盖全局预设确认',
                message: `确定使用当前内容（并同步保存本会话修改）覆盖全局预设「${targetPreset?.name || targetId}」吗？`,
                confirmText: '确认覆盖',
            });
            if (!confirmed) return;
        }
        setIsSaving(true);
        try {
            const itemToExport = buildSubmitItem();
            await onExportToGlobal(itemToExport, targetId);
        } finally {
            setIsSaving(false);
        }
    };

    const handleSubmitSave = async () => {
        if (isSaving) return;
        if (hasInvalidParts()) {
            Toast.show('存在部位标签语法错误，请先修正红色高亮字段后再保存', {
                level: 'warning',
            });
            return;
        }
        setIsSaving(true);
        try {
            const ok = await onSave(buildSubmitItem());
            if (ok) {
                savedSuccessRef.current = true;
                if (initialAvatarId && initialAvatarId !== draftAvatarRef.current) {
                    onReleaseUnusedAvatar(initialAvatarId);
                }
                onForceDispose();
            }
        } finally {
            setIsSaving(false);
        }
    };

    const titleText =
        mode === 'create'
            ? isChar
                ? '新建会话角色档案'
                : '新建会话服装档案'
            : isChar
              ? `编辑会话角色 · ${initialItem?.name || draft.name || '未命名'}`
              : `编辑会话服装 · ${initialItem?.name || draft.name || '未命名'}`;

    return (
        <div
            className="da-modal-shell da-archive-confirm-panel da-session-editor-panel"
            role="dialog"
            aria-modal="true"
            aria-label={titleText}
        >
            <div className="da-archive-confirm-header">
                <div className="da-archive-confirm-title-group">
                    <h3 className="da-archive-confirm-title">{titleText}</h3>
                    <p className="da-archive-confirm-subtitle">
                        仅修改当前聊天会话内的独立档案副本；如需同步全局预设，可通过下方导入/导出条操作。
                    </p>
                </div>
                <button
                    type="button"
                    className="da-archive-confirm-close"
                    aria-label="关闭弹窗"
                    onClick={onRequestClose}
                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 16) }}
                />
            </div>

            <div ref={bodyRef} className="da-archive-confirm-body da-material-subpanel">
                {/* 预设同步辅助条：载入全局预设覆盖 / 导出写回全局预设 */}
                <div className="da-session-editor-sync-bar">
                    <div className="da-session-editor-sync-group">
                        <span className="da-session-editor-sync-label">从全局预设载入：</span>
                        <SelectControl
                            className="da-session-editor-sync-select"
                            disabled={globalPresets.length === 0}
                            value={selectedGlobalImportId}
                            options={
                                globalPresets.length === 0
                                    ? [{ value: '', label: '暂无全局预设' }]
                                    : globalPresets.map((p) => ({
                                          value: p.id,
                                          label: p.name,
                                      }))
                            }
                            onChange={(val) => setSelectedGlobalImportId(val)}
                        />
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label="载入覆盖"
                            disabled={!selectedGlobalImportId}
                            onClick={() => void handleLoadFromGlobalPreset()}
                        />
                    </div>

                    {onExportToGlobal && (
                        <div className="da-session-editor-sync-group">
                            <span className="da-session-editor-sync-label">导出至全局库：</span>
                            <SelectControl
                                className="da-session-editor-sync-select"
                                value={selectedGlobalExportTarget}
                                options={[
                                    { value: '__new__', label: '另存为新全局预设' },
                                    ...globalPresets.map((p) => ({
                                        value: p.id,
                                        label: `覆盖: ${p.name}`,
                                    })),
                                ]}
                                onChange={(val) => setSelectedGlobalExportTarget(val)}
                            />
                            <ButtonControl
                                size="sm"
                                variant="secondary"
                                label="导出预设"
                                disabled={isSaving}
                                onClick={() => void handleExportGlobal()}
                            />
                        </div>
                    )}
                </div>

                {/* 1. 基本属性卡片 */}
                <CardView title="基本属性" dirty={isDirty}>
                    <div className="da-material-identity-layout">
                        <div className="da-material-avatar-center-wrap">
                            <AvatarBox
                                kind={kind}
                                avatarId={draft.avatarId || ''}
                                displayTitle={draft.name}
                                avatarUrl={
                                    draft.avatarId
                                        ? avatarUrlsSignal.value[draft.avatarId] || ''
                                        : ''
                                }
                                onUploadAvatar={handleUploadDraftAvatar}
                                onRemoveAvatar={handleRemoveDraftAvatar}
                                onEnsureAvatarLoaded={onEnsureAvatarLoaded}
                            />
                        </div>

                        <div className="da-material-identity-row-2">
                            <div className="da-material-single-field">
                                <label className="da-material-compact-label">
                                    名称 <span className="da-required-mark">*</span>
                                </label>
                                <input
                                    type="text"
                                    className="da-input da-material-title-input"
                                    value={draft.name}
                                    placeholder={isChar ? '例如: 爱丽丝' : '例如: 学院制服'}
                                    onInput={(e) => {
                                        const val = (e.currentTarget as HTMLInputElement).value;
                                        setDraft((prev) => ({ ...prev, name: val }));
                                    }}
                                />
                            </div>

                            <div className="da-material-single-field">
                                <label className="da-material-compact-label">别名（以 | 分隔）</label>
                                <input
                                    type="text"
                                    className="da-input da-material-title-input"
                                    value={draft.aliases}
                                    placeholder={
                                        isChar
                                            ? '以 | 分隔，例如: alice|爱丽丝'
                                            : '以 | 分隔，例如: school_uniform|制服'
                                    }
                                    onInput={(e) => {
                                        const val = (e.currentTarget as HTMLInputElement).value;
                                        setDraft((prev) => ({ ...prev, aliases: val }));
                                    }}
                                />
                            </div>
                        </div>

                        <div className="da-material-single-field">
                            <label className="da-material-compact-label">
                                {isChar ? '角色描述' : '服装描述'}
                            </label>
                            <textarea
                                className="da-char-description-textarea"
                                value={draft.description}
                                placeholder={
                                    isChar
                                        ? '填写角色性格背景、外貌气质与剧情定位，启用时随素材通道发给 AI 参考...'
                                        : '填写服装样式、配色材质与穿搭说明，启用时随素材通道发给 AI 参考...'
                                }
                                onInput={(e) => {
                                    const val = (e.currentTarget as HTMLTextAreaElement).value;
                                    setDraft((prev) => ({ ...prev, description: val }));
                                }}
                            />
                        </div>
                    </div>
                </CardView>

                {/* 2. 绘画标签卡片 */}
                <CardView
                    title="绘画标签"
                    tooltip={
                        isChar ? CHARACTER_PAINT_TAGS_TOOLTIP : OUTFIT_PAINT_TAGS_TOOLTIP
                    }
                    actions={
                        <div className="da-card-header-stats">
                            <span className="da-token-stat-pill">
                                触发词: ~
                                {(charTokenStats ?? outfitTokenStats)?.trigger ?? 0}
                            </span>
                            <span className="da-token-stat-pill">
                                总体: ~
                                {(charTokenStats ?? outfitTokenStats)?.total ?? 0}
                            </span>
                        </div>
                    }
                >
                    <div className="da-material-tags-stack">
                        <div className="da-material-single-field">
                            <div className="da-material-compact-label-row">
                                <label className="da-material-compact-label">
                                    {isChar ? '角色触发词' : '服装触发词'}
                                </label>
                                <span
                                    className="da-help-icon"
                                    data-tooltip={
                                        isChar
                                            ? CHARACTER_TRIGGER_TOOLTIP
                                            : OUTFIT_TRIGGER_TOOLTIP
                                    }
                                    role="button"
                                    tabIndex={0}
                                    aria-label={
                                        isChar
                                            ? '查看角色触发词填写规范'
                                            : '查看服装触发词填写规范'
                                    }
                                >
                                    ?
                                </span>
                            </div>
                            <input
                                type="text"
                                className="da-input da-material-title-input da-material-tag-input"
                                value={draft.trigger || ''}
                                placeholder={
                                    isChar
                                        ? '例如: hatsune_miku, vocaloid（原创角色留空即可）'
                                        : '例如: school_uniform（通用/无专属触发词可留空）'
                                }
                                onInput={(e) => {
                                    const val = (e.currentTarget as HTMLInputElement).value;
                                    setDraft((prev) => ({ ...prev, trigger: val }));
                                }}
                            />
                        </div>

                        {isChar ? (
                            <MaterialPartsManager
                                kind="character"
                                groups={CHAR_PART_GROUPS}
                                defs={CHARACTER_PART_DEFS}
                                parts={(draft as CharacterPresetData).parts}
                                expandedSignal={groupExpandedSignal}
                                dirtySet={dirtySet}
                                onChangePart={(partKey: CharacterPartKey, val: string) =>
                                    setDraft((prev) => ({
                                        ...(prev as CharacterPresetData),
                                        parts: {
                                            ...(prev as CharacterPresetData).parts,
                                            [partKey]: val,
                                        },
                                    }))
                                }
                                onValidationChange={setPartsErrors}
                            />
                        ) : (
                            <MaterialPartsManager
                                kind="outfit"
                                groups={OUTFIT_PART_GROUPS}
                                defs={OUTFIT_PART_DEFS}
                                parts={(draft as OutfitPresetData).parts}
                                expandedSignal={groupExpandedSignal}
                                dirtySet={dirtySet}
                                onChangePart={(partKey: OutfitPartKey, val: string) =>
                                    setDraft((prev) => ({
                                        ...(prev as OutfitPresetData),
                                        parts: {
                                            ...(prev as OutfitPresetData).parts,
                                            [partKey]: val,
                                        },
                                    }))
                                }
                                onValidationChange={setPartsErrors}
                            />
                        )}
                    </div>
                </CardView>

                {/* 3. 角色专属服装列表（引用当前会话服装，随角色注入一并展开，不受服装列表开关限制） */}
                {isChar && charDraft && (
                    <CardView
                        title={`角色绑定服装 (${boundIds.length} 套)`}
                        subtitle="从当前会话选择服装；所绑服装随本角色一并注入。"
                    >
                        <div className="da-character-outfits-section">
                            <div className="da-char-outfit-toolbar">
                                <div className="da-char-outfit-toolbar__left">
                                    <label className="da-char-outfit-toolbar__label">
                                        会话服装：
                                    </label>
                                    <SelectControl
                                        className="da-char-outfit-select"
                                        disabled={unboundOutfits.length === 0}
                                        isPlaceholder={unboundOutfits.length === 0}
                                        value={effectiveOutfitToAdd}
                                        onChange={(val) => setSelectedOutfitToBind(val)}
                                        options={
                                            unboundOutfits.length === 0
                                                ? [
                                                      {
                                                          value: '',
                                                          label:
                                                              sessionOutfits.length === 0
                                                                  ? '当前会话暂无服装'
                                                                  : '已添加当前会话全部服装',
                                                      },
                                                  ]
                                                : unboundOutfits.map((o) => ({
                                                      value: o.id,
                                                      label: o.data?.name || o.name,
                                                  }))
                                        }
                                    />
                                </div>
                                <div className="da-char-outfit-toolbar__actions">
                                    <ButtonControl
                                        label="添加服装"
                                        variant="secondary"
                                        size="sm"
                                        disabled={!effectiveOutfitToAdd}
                                        onClick={() => {
                                            if (
                                                !effectiveOutfitToAdd ||
                                                boundIds.includes(effectiveOutfitToAdd)
                                            ) {
                                                return;
                                            }
                                            setDraft((prev) => ({
                                                ...(prev as CharacterPresetData),
                                                boundOutfitIds: [
                                                    ...((prev as CharacterPresetData)
                                                        .boundOutfitIds || []),
                                                    effectiveOutfitToAdd,
                                                ],
                                            }));
                                            setSelectedOutfitToBind('');
                                        }}
                                    />
                                </div>
                            </div>

                            <div className="da-char-outfit-list">
                                {boundIds.length === 0 ? (
                                    <div className="da-empty-hint">暂未绑定服装</div>
                                ) : (
                                    boundIds.map((refId) => {
                                        const outfit = sessionOutfits.find(
                                            (o) => o.id === refId.trim()
                                        );
                                        const isValid = Boolean(outfit);
                                        return (
                                            <div
                                                key={refId}
                                                className={`da-char-outfit-card ${
                                                    isValid ? 'is-valid' : 'is-invalid'
                                                }`}
                                            >
                                                <div className="da-char-outfit-card__info">
                                                    <span className="da-char-outfit-card__name">
                                                        {outfit
                                                            ? outfit.data?.name || outfit.name
                                                            : refId}
                                                    </span>
                                                    {!isValid && (
                                                        <span className="da-status-badge da-status-badge--invalid">
                                                            当前会话无此服装
                                                        </span>
                                                    )}
                                                    {outfit?.data?.description && (
                                                        <span className="da-char-outfit-card__description">
                                                            {outfit.data.description}
                                                        </span>
                                                    )}
                                                </div>
                                                <button
                                                    type="button"
                                                    className="da-wi-icon-btn da-wi-icon-btn--danger"
                                                    title="移除此绑定服装"
                                                    onClick={() =>
                                                        setDraft((prev) => ({
                                                            ...(prev as CharacterPresetData),
                                                            boundOutfitIds: (
                                                                (prev as CharacterPresetData)
                                                                    .boundOutfitIds || []
                                                            ).filter((id) => id !== refId),
                                                        }))
                                                    }
                                                    dangerouslySetInnerHTML={{
                                                        __html: ICONS.trash,
                                                    }}
                                                />
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        </div>
                    </CardView>
                )}
            </div>

            <div className="da-archive-confirm-footer">
                <div className="da-archive-footer-left">
                    <span className="da-archive-summary-text">
                        {isDirty ? '存在尚未保存的会话修改' : '当前内容已同步'}
                    </span>
                </div>
                <div className="da-archive-footer-right">
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label="取消"
                        onClick={onRequestClose}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        label="保存至会话"
                        disabled={isSaving}
                        onClick={() => void handleSubmitSave()}
                    />
                </div>
            </div>
        </div>
    );
}

/**
 * 打开当前会话角色/服装独立编辑模态弹窗。
 */
export function openSessionMaterialEditorModal(
    options: SessionMaterialEditorModalOptions
): Disposable {
    if (typeof document === 'undefined') {
        return { dispose: () => {} };
    }

    if (activeSessionEditor) {
        activeSessionEditor.dispose();
        activeSessionEditor = null;
    }

    let isDisposed = false;
    const backdrop = document.createElement('div');
    backdrop.className = 'da-modal-backdrop st-da-root da-archive-confirm-backdrop';

    let unbindBackdrop = () => {};
    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        unbindBackdrop();
        overlayStack.remove('session-material-editor-modal');
        render(null, backdrop);
        backdrop.remove();
        if (activeSessionEditor?.dispose === dispose) {
            activeSessionEditor = null;
        }
        options.onClose?.();
    };

    const requestClose = () => {
        dispose();
    };

    overlayStack.push('session-material-editor-modal', requestClose, dispose);
    unbindBackdrop = bindBackdropDismiss(backdrop, requestClose);

    render(
        h(SessionMaterialEditorView, {
            options,
            onRequestClose: requestClose,
            onForceDispose: dispose,
        }),
        backdrop
    );
    document.body.appendChild(backdrop);

    const handle: Disposable = { dispose };
    activeSessionEditor = handle;
    return handle;
}
