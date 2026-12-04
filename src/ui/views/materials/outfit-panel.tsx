/**
 * 素材管理 - 服装管理子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type { OutfitPresetData, OutfitPartKey } from '@types';
import { PresetToolbar, type PresetActionType } from '../../composite';
import { ICONS } from '../../components/icons';
import { ButtonControl } from '../../framework';
import { openAiVisionArchiveModal } from '../../modal/ai-vision-archive-modal';
import { openArchiveConfirmModal } from '../../modal/archive-confirm-modal';
import type { PresetController } from '../../state';
import { normalizeOutfitData } from '../../../pipeline/material-definitions';
import { MaterialProfileEditor } from './material-profile-editor';

export interface OutfitPanelProps {
    outfitController: PresetController<OutfitPresetData>;
    avatarUrlsSignal: Signal<Record<string, string>>;
    outfitGroupExpanded: Signal<Record<string, boolean>>;
    onAction: (action: PresetActionType, id?: string) => Promise<boolean>;
    onImportFiles?: (files: File[]) => void;
    onUploadAvatar: (file: File) => Promise<string>;
    onRemoveAvatar: () => void;
    onEnsureAvatarLoaded: (avatarId: string) => void;
    onPartsValidationChange?: (errors: Record<string, string>) => void;
}

export function OutfitPanel(props: OutfitPanelProps): VNode {
    const {
        outfitController,
        avatarUrlsSignal,
        outfitGroupExpanded,
        onAction,
        onImportFiles,
        onUploadAvatar,
        onRemoveAvatar,
        onEnsureAvatarLoaded,
        onPartsValidationChange,
    } = props;

    const activeId = outfitController.activePresetId.value;
    const rawDraft = outfitController.draftConfig.value;
    const draft = normalizeOutfitData(rawDraft);
    const isDirty = outfitController.isDirty.value;
    const dirtySet = outfitController.dirtyFields.value;

    const handleOpenVisionExtract = () => {
        openAiVisionArchiveModal({
            mode: 'extract',
            defaultScope: 'outfit',
            allowScopeSwitch: true,
            sourceAvatarId: draft.avatarId || undefined,
            onConfirmExtract: (payload) => openArchiveConfirmModal(payload),
        });
    };

    const handleOpenVisionRefine = () => {
        openAiVisionArchiveModal({
            mode: 'refine',
            defaultScope: 'outfit',
            allowScopeSwitch: false,
            sourceAvatarId: draft.avatarId || undefined,
            existingArchive: { outfit: draft },
            onRefinedDraft: ({ outfit }) => {
                if (!outfit) return;
                if (!draft.name.trim() && outfit.name) {
                    outfitController.updateDraft('name', outfit.name);
                }
                outfitController.updateDraft('aliases', outfit.aliases);
                outfitController.updateDraft('description', outfit.description);
                outfitController.updateDraft('trigger', outfit.trigger);
                outfitController.updateDraft('parts', { ...outfit.parts });
            },
        });
    };

    return (
        <div className="da-material-subpanel">
            <div className="da-material-preset-bar">
                <PresetToolbar
                    presets={outfitController.toolbarItems.value}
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
                kind="outfit"
                draft={draft}
                dirtySet={dirtySet}
                nameInputClassName="da-outfit-name-input"
                aliasesInputClassName="da-outfit-aliases-input"
                descTextareaClassName="da-outfit-description-textarea"
                triggerInputClassName="da-outfit-trigger-input"
                groupExpandedSignal={outfitGroupExpanded}
                avatar={{
                    avatarId: draft.avatarId,
                    displayTitle: draft.name,
                    avatarUrl: draft.avatarId ? avatarUrlsSignal.value[draft.avatarId] || '' : '',
                    onUploadAvatar,
                    onRemoveAvatar,
                    onEnsureAvatarLoaded,
                }}
                onChangeField={(field, val) => outfitController.updateDraft(field, val)}
                onChangePart={(partKey, val) => {
                    outfitController.updateDraft('parts', {
                        ...draft.parts,
                        [partKey as OutfitPartKey]: val,
                    });
                }}
                onPartsValidationChange={onPartsValidationChange}
            />
        </div>
    );
}
