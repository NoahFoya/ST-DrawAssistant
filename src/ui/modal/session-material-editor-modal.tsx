/**
 * 当前会话角色与服装档案独立编辑弹窗 (SessionMaterialEditorModal)。
 *
 * @remarks
 * 仅供当前聊天会话内部新建或编辑角色/服装副本使用（不直接改动全局预设库），
 * 基于 `ModalShell` + 共享 `MaterialProfileEditor` 实现：
 * 1. 顶部提供「从全局预设库载入覆盖」与「导出/覆盖至全局预设库」显式同步工具栏；
 * 2. 通过 `ModalShell.onBeforeClose` 在未保存状态下点击关闭按钮、遮罩或按 Esc 时确认保存或放弃；
 * 3. 名称为空保存时自动标记 `.is-invalid` 并聚焦输入框，部位语法校验沿用统一错误提示。
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal, type Signal } from '@preact/signals';
import type {
    CharacterPartKey,
    CharacterPresetData,
    OutfitPartKey,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    createEmptyCharacterData,
    createEmptyOutfitData,
    normalizeCharacterData,
    normalizeOutfitData,
    validateMaterialPartsMap,
} from '../../pipeline/material-definitions';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { ICONS } from '../components/icons';
import { openAiVisionArchiveModal } from './ai-vision-archive-modal';
import {
    ButtonControl,
    ModalShell,
    SelectControl,
    mountModalPortal,
    type ModalShellController,
} from '../framework';
import { settingsStore } from '../../store';
import { eventBus } from '../../util/event-bus';
import {
    acquireAvatarDraftHold,
    pruneMaterialAvatarPoolIfUnused,
    releaseAvatarDraftHold,
} from '../state/material-avatar-service';
import { evaluateMaterialDirtyFields } from '../state/materials-state';
import type { Disposable } from '../types';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const SESSION_EDITOR_UI = uiCatalog.modals.sessionMaterialEditor;
import {
    BoundOutfitsSelectorCard,
    MaterialProfileEditor,
} from '../views/materials/material-profile-editor';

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
    readonly onPruneAvatarPool?: (avatarId: string) => void;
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
    onClose: () => void;
}): VNode {
    const { options, onClose } = props;
    const {
        kind,
        mode,
        initialItem,
        sessionOutfits,
        globalPresets: initialGlobalPresets,
        linkedGlobalId,
        avatarUrlsSignal,
        onEnsureAvatarLoaded,
        onUploadAvatar,
        onPruneAvatarPool,
        onReleaseUnusedAvatar,
        onSave,
        onExportToGlobal,
    } = options;

    const isChar = kind === 'character';
    const [globalPresets, setGlobalPresets] = useState(initialGlobalPresets);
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
            (linkedGlobalId && initialGlobalPresets.some((g) => g.id === linkedGlobalId)
                ? linkedGlobalId
                : initialGlobalPresets[0]?.id) || ''
    );
    const [selectedGlobalExportTarget, setSelectedGlobalExportTarget] = useState<string>(() =>
        linkedGlobalId && initialGlobalPresets.some((g) => g.id === linkedGlobalId)
            ? linkedGlobalId
            : '__new__'
    );
    const [isSaving, setIsSaving] = useState(false);
    const [nameInvalid, setNameInvalid] = useState(false);
    const [partsErrors, setPartsErrors] = useState<Record<string, string>>({});

    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const nameInputRef = useRef<HTMLInputElement | null>(null);
    const avatarHoldTokenRef = useRef(Symbol('session-material-editor-avatar'));

    useEffect(() => {
        const targetCategory = isChar ? 'characters' : 'outfits';
        const targetKey = `presets.${targetCategory}`;
        return eventBus.on('settings:updated', (data) => {
            if (!data.key || data.isReset || data.key === targetKey || data.keys?.includes('presets')) {
                setGlobalPresets(
                    settingsStore.getPresets(targetCategory) as ReadonlyArray<
                        PresetItem<CharacterPresetData | OutfitPresetData>
                    >
                );
            }
        });
    }, [isChar]);

    const groupExpandedSignal = useMemo(
        () =>
            signal<Record<string, boolean>>(
                isChar
                    ? { head_appearance: true, upper_body: false, lower_body: false }
                    : { main_clothing: true, inner_footwear_acc: false }
            ),
        [isChar]
    );

    const dirtySet = useMemo(
        () =>
            evaluateMaterialDirtyFields(
                draft as unknown as Record<string, unknown>,
                initialSnapshot as unknown as Record<string, unknown>
            ),
        [initialSnapshot, draft]
    );
    const isDirty = dirtySet.size > 0;
    const isDirtyRef = useRef(isDirty);
    isDirtyRef.current = isDirty;

    const draftAvatarRef = useRef(draft.avatarId || '');
    draftAvatarRef.current = draft.avatarId || '';
    const initialAvatarId = initialSnapshot.avatarId || '';
    const savedSuccessRef = useRef(false);
    const uploadedAvatarIdsRef = useRef<Set<string>>(new Set());

    const pruneAvatarPool = useCallback(
        (cleanId: string) => {
            if (onPruneAvatarPool) {
                onPruneAvatarPool(cleanId);
            } else {
                pruneMaterialAvatarPoolIfUnused(cleanId);
            }
        },
        [onPruneAvatarPool]
    );

    const releaseOrPruneAvatar = useCallback(
        (avatarId: string) => {
            const cleanId = (avatarId || '').trim();
            if (!cleanId) return;
            if (uploadedAvatarIdsRef.current.has(cleanId)) {
                onReleaseUnusedAvatar(cleanId);
            } else {
                pruneAvatarPool(cleanId);
            }
        },
        [onReleaseUnusedAvatar, pruneAvatarPool]
    );

    useEffect(() => {
        acquireAvatarDraftHold(avatarHoldTokenRef.current, draft.avatarId || '');
    }, [draft.avatarId]);

    useEffect(() => {
        const token = avatarHoldTokenRef.current;
        return () => {
            releaseAvatarDraftHold(token);
            if (
                !savedSuccessRef.current &&
                draftAvatarRef.current &&
                draftAvatarRef.current !== initialAvatarId
            ) {
                releaseOrPruneAvatar(draftAvatarRef.current);
            }
        };
    }, [initialAvatarId, releaseOrPruneAvatar]);

    useEffect(() => {
        if (draft.avatarId) {
            onEnsureAvatarLoaded(draft.avatarId);
        }
    }, [draft.avatarId, onEnsureAvatarLoaded]);

    const charDraft = isChar ? (draft as CharacterPresetData) : null;
    const boundIds = charDraft?.boundOutfitIds || [];

    const handleUploadDraftAvatar = async (file: File): Promise<string> => {
        const prevAvatar = draftAvatarRef.current;
        const uploadedAvatarId = await onUploadAvatar(file);
        if (uploadedAvatarId) {
            uploadedAvatarIdsRef.current.add(uploadedAvatarId);
        }
        acquireAvatarDraftHold(avatarHoldTokenRef.current, uploadedAvatarId);
        setDraft((prev) => ({ ...prev, avatarId: uploadedAvatarId }));
        if (prevAvatar && prevAvatar !== initialAvatarId && prevAvatar !== uploadedAvatarId) {
            releaseOrPruneAvatar(prevAvatar);
        }
        return uploadedAvatarId;
    };

    const handleRemoveDraftAvatar = () => {
        const prevAvatar = draftAvatarRef.current;
        releaseAvatarDraftHold(avatarHoldTokenRef.current);
        setDraft((prev) => ({ ...prev, avatarId: '' }));
        if (prevAvatar && prevAvatar !== initialAvatarId) {
            releaseOrPruneAvatar(prevAvatar);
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
        acquireAvatarDraftHold(avatarHoldTokenRef.current, importedData.avatarId || '');
        setNameInvalid(false);
        setDraft(structuredClone(importedData));
        if (
            prevUnsavedAvatar &&
            prevUnsavedAvatar !== initialAvatarId &&
            prevUnsavedAvatar !== importedData.avatarId
        ) {
            releaseOrPruneAvatar(prevUnsavedAvatar);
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

    const validateNameNonEmpty = (warningMsg: string): boolean => {
        if ((draft.name || '').trim()) {
            return true;
        }
        setNameInvalid(true);
        nameInputRef.current?.focus();
        Toast.show(warningMsg, { level: 'warning' });
        return false;
    };

    const handleExportGlobal = async () => {
        if (!onExportToGlobal || isSaving) return;
        if (
            !validateNameNonEmpty(
                isChar ? '请先填写角色名称后再导出预设' : '请先填写服装名称后再导出预设'
            )
        ) {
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
                message: `确定使用当前内容覆盖全局预设「${targetPreset?.name || targetId}」吗？`,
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

    const performSave = async (closeAfterSave: boolean): Promise<boolean> => {
        if (isSaving) return false;
        if (
            !validateNameNonEmpty(isChar ? '角色名称不能为空' : '服装名称不能为空')
        ) {
            return false;
        }
        if (hasInvalidParts()) {
            Toast.show('存在部位标签语法错误，请先修正红色高亮字段后再保存', {
                level: 'warning',
            });
            return false;
        }
        setIsSaving(true);
        try {
            const ok = await onSave(buildSubmitItem());
            if (ok) {
                savedSuccessRef.current = true;
                uploadedAvatarIdsRef.current.delete(draftAvatarRef.current);
                if (initialAvatarId && initialAvatarId !== draftAvatarRef.current) {
                    pruneAvatarPool(initialAvatarId);
                }
                if (closeAfterSave) {
                    modalCtrlRef.current?.forceClose();
                }
            }
            return ok;
        } finally {
            setIsSaving(false);
        }
    };

    const performSaveRef = useRef(performSave);
    performSaveRef.current = performSave;

    const handleBeforeClose = useCallback(async (): Promise<boolean> => {
        if (!isDirtyRef.current) {
            return true;
        }
        const choice = await ConfirmDialog.choose({
            title: '存在未保存的会话修改',
            message: '当前会话档案有未保存的编辑内容，是否在关闭前保存？',
            primaryText: '保存并关闭',
            secondaryText: '放弃修改',
            cancelText: '继续编辑',
            isSecondaryDanger: true,
        });
        if (choice === 'primary') {
            return await performSaveRef.current(false);
        }
        return choice === 'secondary';
    }, []);

    const titleText =
        mode === 'create'
            ? isChar
                ? SESSION_EDITOR_UI.createCharacterTitle
                : SESSION_EDITOR_UI.createOutfitTitle
            : formatUiText(
                  isChar
                      ? SESSION_EDITOR_UI.editCharacterTitleTemplate
                      : SESSION_EDITOR_UI.editOutfitTitleTemplate,
                  { name: initialItem?.name || draft.name || SESSION_EDITOR_UI.unnamedFallback }
              );

    return (
        <ModalShell
            id="session-material-editor-modal"
            title={titleText}
            subtitle={SESSION_EDITOR_UI.subtitle}
            size="xl"
            backdropClassName="da-archive-confirm-backdrop"
            panelClassName="da-session-editor-panel"
            bodyClassName="da-material-subpanel"
            ariaLabel={titleText}
            controllerRef={modalCtrlRef}
            onBeforeClose={handleBeforeClose}
            onClose={onClose}
            footerLeft={
                <span className="da-archive-summary-text">
                    {isDirty ? SESSION_EDITOR_UI.dirtyStatusText : SESSION_EDITOR_UI.syncedStatusText}
                </span>
            }
            footerRight={
                <>
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label={SESSION_EDITOR_UI.cancelBtn}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        label={SESSION_EDITOR_UI.saveBtn}
                        disabled={isSaving}
                        onClick={() => void performSave(true)}
                    />
                </>
            }
        >
            {/* 预设同步辅助条：载入全局预设覆盖 / 导出写回全局预设 */}
            <div className="da-session-editor-sync-bar">
                <div className="da-session-editor-sync-group">
                    <span className="da-session-editor-sync-label">
                        {SESSION_EDITOR_UI.loadGlobalLabel}
                    </span>
                    <SelectControl
                        className="da-session-editor-sync-select"
                        disabled={globalPresets.length === 0}
                        value={selectedGlobalImportId}
                        options={
                            globalPresets.length === 0
                                ? [{ value: '', label: SESSION_EDITOR_UI.emptyGlobalOption }]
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
                        label={SESSION_EDITOR_UI.loadOverwriteBtn}
                        disabled={!selectedGlobalImportId}
                        onClick={() => void handleLoadFromGlobalPreset()}
                    />
                </div>

                {onExportToGlobal && (
                    <div className="da-session-editor-sync-group">
                        <span className="da-session-editor-sync-label">
                            {SESSION_EDITOR_UI.exportGlobalLabel}
                        </span>
                        <SelectControl
                            className="da-session-editor-sync-select"
                            value={selectedGlobalExportTarget}
                            options={[
                                { value: '__new__', label: SESSION_EDITOR_UI.saveNewGlobalOption },
                                ...globalPresets.map((p) => ({
                                    value: p.id,
                                    label: formatUiText(SESSION_EDITOR_UI.overwriteGlobalTemplate, {
                                        name: p.name,
                                    }),
                                })),
                            ]}
                            onChange={(val) => setSelectedGlobalExportTarget(val)}
                        />
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label={SESSION_EDITOR_UI.exportBtn}
                            disabled={isSaving}
                            onClick={() => void handleExportGlobal()}
                        />
                    </div>
                )}

                <ButtonControl
                    size="sm"
                    variant="secondary"
                    icon={ICONS.sparkles}
                    label="AI 对照修正"
                    disabled={isSaving}
                    onClick={() => {
                        openAiVisionArchiveModal({
                            mode: 'refine',
                            defaultScope: isChar ? 'character' : 'outfit',
                            allowScopeSwitch: false,
                            sourceAvatarId: draft.avatarId || undefined,
                            existingArchive: isChar
                                ? { character: draft as CharacterPresetData }
                                : { outfit: draft as OutfitPresetData },
                            onRefinedDraft: ({ character, outfit }) => {
                                if (isChar && character) {
                                    setDraft((prev) => ({
                                        ...(prev as CharacterPresetData),
                                        name: prev.name.trim() ? prev.name : character.name,
                                        aliases: character.aliases,
                                        description: character.description,
                                        trigger: character.trigger,
                                        parts: { ...character.parts },
                                    }));
                                    return;
                                }
                                if (!isChar && outfit) {
                                    setDraft((prev) => ({
                                        ...(prev as OutfitPresetData),
                                        name: prev.name.trim() ? prev.name : outfit.name,
                                        aliases: outfit.aliases,
                                        description: outfit.description,
                                        trigger: outfit.trigger,
                                        parts: { ...outfit.parts },
                                    }));
                                }
                            },
                        });
                    }}
                />
            </div>

            <MaterialProfileEditor
                kind={kind}
                draft={draft}
                dirtySet={dirtySet}
                nameInvalid={nameInvalid}
                nameInputRef={nameInputRef}
                groupExpandedSignal={groupExpandedSignal}
                avatar={{
                    avatarId: draft.avatarId || '',
                    displayTitle: draft.name,
                    avatarUrl: draft.avatarId
                        ? avatarUrlsSignal.value[draft.avatarId] || ''
                        : '',
                    onUploadAvatar: handleUploadDraftAvatar,
                    onRemoveAvatar: handleRemoveDraftAvatar,
                    onEnsureAvatarLoaded,
                }}
                onChangeField={(field, val) => {
                    if (field === 'name' && val.trim()) {
                        setNameInvalid(false);
                    }
                    setDraft((prev) => ({ ...prev, [field]: val }));
                }}
                onChangePart={(partKey, val) => {
                    if (isChar) {
                        setDraft((prev) => ({
                            ...(prev as CharacterPresetData),
                            parts: {
                                ...(prev as CharacterPresetData).parts,
                                [partKey as CharacterPartKey]: val,
                            },
                        }));
                    } else {
                        setDraft((prev) => ({
                            ...(prev as OutfitPresetData),
                            parts: {
                                ...(prev as OutfitPresetData).parts,
                                [partKey as OutfitPartKey]: val,
                            },
                        }));
                    }
                }}
                onPartsValidationChange={setPartsErrors}
                boundOutfitsCard={
                    isChar && charDraft ? (
                        <BoundOutfitsSelectorCard
                            title={formatUiText(SESSION_EDITOR_UI.boundOutfitsCard.titleTemplate, {
                                count: boundIds.length,
                            })}
                            subtitle={SESSION_EDITOR_UI.boundOutfitsCard.subtitle}
                            selectLabel={SESSION_EDITOR_UI.boundOutfitsCard.selectLabel}
                            emptySelectLabel={SESSION_EDITOR_UI.boundOutfitsCard.emptySelectLabel}
                            allBoundSelectLabel={SESSION_EDITOR_UI.boundOutfitsCard.allBoundSelectLabel}
                            emptyListHint={SESSION_EDITOR_UI.boundOutfitsCard.emptyListHint}
                            invalidBadgeText={SESSION_EDITOR_UI.boundOutfitsCard.invalidBadgeText}
                            boundIds={boundIds}
                            availableOutfits={sessionOutfits}
                            selectedOutfitId={selectedOutfitToBind}
                            dirty={dirtySet.has('boundOutfitIds')}
                            onSelectOutfit={setSelectedOutfitToBind}
                            onAddOutfit={(targetId) => {
                                if (!targetId || boundIds.includes(targetId)) return;
                                setDraft((prev) => ({
                                    ...(prev as CharacterPresetData),
                                    boundOutfitIds: [
                                        ...((prev as CharacterPresetData).boundOutfitIds || []),
                                        targetId,
                                    ],
                                }));
                                setSelectedOutfitToBind('');
                            }}
                            onRemoveOutfit={(refId) => {
                                setDraft((prev) => ({
                                    ...(prev as CharacterPresetData),
                                    boundOutfitIds: (
                                        (prev as CharacterPresetData).boundOutfitIds || []
                                    ).filter((id) => id !== refId),
                                }));
                            }}
                            onCleanInvalidOutfits={() => {
                                setDraft((prev) => ({
                                    ...(prev as CharacterPresetData),
                                    boundOutfitIds: (
                                        (prev as CharacterPresetData).boundOutfitIds || []
                                    ).filter((refId) =>
                                        sessionOutfits.some((o) => o.id === refId.trim())
                                    ),
                                }));
                            }}
                        />
                    ) : undefined
                }
            />
        </ModalShell>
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
    let portalDispose = () => {};

    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        portalDispose();
        if (activeSessionEditor?.dispose === dispose) {
            activeSessionEditor = null;
        }
        options.onClose?.();
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return (
            <SessionMaterialEditorView
                options={options}
                onClose={dispose}
            />
        );
    });
    portalDispose = portal.dispose;

    const handle: Disposable = { dispose };
    activeSessionEditor = handle;
    return handle;
}
