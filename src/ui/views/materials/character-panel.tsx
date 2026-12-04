/**
 * 素材管理 - 角色管理子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type {
    CharacterPresetData,
    OutfitPresetData,
    CharacterPartKey,
} from '@types';
import { PresetToolbar, type PresetActionType } from '../../composite';
import { ICONS } from '../../components/icons';
import { ButtonControl } from '../../framework';
import { openAiVisionArchiveModal } from '../../modal/ai-vision-archive-modal';
import { openArchiveConfirmModal } from '../../modal/archive-confirm-modal';
import type { PresetController } from '../../state';
import { normalizeCharacterData } from '../../../pipeline/material-definitions';
import {
    BoundOutfitsSelectorCard,
    MaterialProfileEditor,
} from './material-profile-editor';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';

const BOUND_OUTFITS_UI = uiCatalog.promptsAndMaterials.materialsTab.profileEditor.boundOutfitsCard;

export interface CharacterPanelProps {
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    avatarUrlsSignal: Signal<Record<string, string>>;
    charGroupExpanded: Signal<Record<string, boolean>>;
    selectedOutfitToBind: Signal<string>;
    onAction: (action: PresetActionType, id?: string) => Promise<boolean>;
    onImportFiles?: (files: File[]) => void;
    onUploadAvatar: (file: File) => Promise<string>;
    onRemoveAvatar: () => void;
    onEnsureAvatarLoaded: (avatarId: string) => void;
    onPartsValidationChange?: (errors: Record<string, string>) => void;
}

export function CharacterPanel(props: CharacterPanelProps): VNode {
    const {
        charController,
        outfitController,
        avatarUrlsSignal,
        charGroupExpanded,
        selectedOutfitToBind,
        onAction,
        onImportFiles,
        onUploadAvatar,
        onRemoveAvatar,
        onEnsureAvatarLoaded,
        onPartsValidationChange,
    } = props;

    const activeId = charController.activePresetId.value;
    const rawDraft = charController.draftConfig.value;
    const draft = normalizeCharacterData(rawDraft);
    const isDirty = charController.isDirty.value;
    const dirtySet = charController.dirtyFields.value;

    const allOutfits = outfitController.presets.value;
    const boundIds = draft.boundOutfitIds;

    const handleAddBoundOutfit = (targetId: string) => {
        if (!targetId || boundIds.includes(targetId)) return;
        charController.updateDraft('boundOutfitIds', [...boundIds, targetId]);
        selectedOutfitToBind.value = '';
    };

    const handleRemoveBoundOutfit = (refToRemove: string) => {
        charController.updateDraft(
            'boundOutfitIds',
            boundIds.filter((id) => id !== refToRemove)
        );
    };

    const handleCleanInvalidBoundOutfits = () => {
        const validBoundIds = boundIds.filter((refId) =>
            allOutfits.some((o) => o.id === refId.trim())
        );
        charController.updateDraft('boundOutfitIds', validBoundIds);
    };

    const handleOpenVisionExtract = () => {
        openAiVisionArchiveModal({
            mode: 'extract',
            defaultScope: 'character',
            allowScopeSwitch: true,
            sourceAvatarId: draft.avatarId || undefined,
            onConfirmExtract: (payload) => openArchiveConfirmModal(payload),
        });
    };

    const handleOpenVisionRefine = () => {
        openAiVisionArchiveModal({
            mode: 'refine',
            defaultScope: 'character',
            allowScopeSwitch: false,
            sourceAvatarId: draft.avatarId || undefined,
            existingArchive: { character: draft },
            onRefinedDraft: ({ character }) => {
                if (!character) return;
                if (!draft.name.trim() && character.name) {
                    charController.updateDraft('name', character.name);
                }
                charController.updateDraft('aliases', character.aliases);
                charController.updateDraft('description', character.description);
                charController.updateDraft('trigger', character.trigger);
                charController.updateDraft('parts', { ...character.parts });
            },
        });
    };

    return (
        <div className="da-material-subpanel">
            <div className="da-material-preset-bar">
                <PresetToolbar
                    presets={charController.toolbarItems.value}
                    activePresetId={activeId}
                    dirty={isDirty}
                    onAction={(action, id) => onAction(action, id)}
                    onImportFiles={onImportFiles}
                />
            </div>

            <div className="da-ai-material-vision-bar">
                <ButtonControl
                    size="sm"
                    variant="secondary"
                    icon={ICONS.sparkles}
                    label="AI 识图建档"
                    onClick={handleOpenVisionExtract}
                />
                <ButtonControl
                    size="sm"
                    variant="secondary"
                    icon={ICONS.image}
                    label="AI 对照修正"
                    onClick={handleOpenVisionRefine}
                />
            </div>

            <MaterialProfileEditor
                kind="character"
                draft={draft}
                dirtySet={dirtySet}
                nameInputClassName="da-char-name-input"
                aliasesInputClassName="da-char-aliases-input"
                triggerInputClassName="da-char-trigger-input"
                groupExpandedSignal={charGroupExpanded}
                avatar={{
                    avatarId: draft.avatarId,
                    displayTitle: draft.name,
                    avatarUrl: draft.avatarId ? avatarUrlsSignal.value[draft.avatarId] || '' : '',
                    onUploadAvatar,
                    onRemoveAvatar,
                    onEnsureAvatarLoaded,
                }}
                onChangeField={(field, val) => charController.updateDraft(field, val)}
                onChangePart={(partKey, val) => {
                    charController.updateDraft('parts', {
                        ...draft.parts,
                        [partKey as CharacterPartKey]: val,
                    });
                }}
                onPartsValidationChange={onPartsValidationChange}
                boundOutfitsCard={
                    <BoundOutfitsSelectorCard
                        title={formatUiText(BOUND_OUTFITS_UI.titleTemplate, { count: boundIds.length })}
                        subtitle={BOUND_OUTFITS_UI.subtitle}
                        selectLabel={BOUND_OUTFITS_UI.selectLabel}
                        emptySelectLabel={BOUND_OUTFITS_UI.emptySelectLabel}
                        allBoundSelectLabel={BOUND_OUTFITS_UI.allBoundSelectLabel}
                        emptyListHint={BOUND_OUTFITS_UI.emptyListHint}
                        invalidBadgeText={BOUND_OUTFITS_UI.invalidBadgeText}
                        invalidBadgeTitle={BOUND_OUTFITS_UI.invalidBadgeTitle}
                        boundIds={boundIds}
                        availableOutfits={allOutfits}
                        selectedOutfitId={selectedOutfitToBind.value}
                        dirty={dirtySet.has('boundOutfitIds')}
                        onSelectOutfit={(val) => {
                            selectedOutfitToBind.value = val;
                        }}
                        onAddOutfit={handleAddBoundOutfit}
                        onRemoveOutfit={handleRemoveBoundOutfit}
                        onCleanInvalidOutfits={handleCleanInvalidBoundOutfits}
                    />
                }
            />
        </div>
    );
}
