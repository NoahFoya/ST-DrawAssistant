/**
 * 素材管理 - 服装管理子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type { OutfitPresetData, OutfitPartKey } from '@types';
import { PresetToolbar, type PresetActionType } from '../../composite';
import { openAiVisionArchiveModal } from '../../modal/ai-vision-archive-modal';
import { openArchiveConfirmModal } from '../../modal/archive-confirm-modal';
import type { PresetController } from '../../state';
import { normalizeOutfitData } from '../../../domain';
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

    const handleOpenVisionGenerate = () => {
        openAiVisionArchiveModal({
            defaultScope: 'outfit',
            sourceAvatarId: draft.avatarId || undefined,
            existingArchive: { outfit: draft },
            defaultAlsoExportGlobal: true,
            onUploadAvatar,
            onOpenArchiveConfirm: (payload) => openArchiveConfirmModal(payload),
            onArchiveConfirmed: (savedCount, meta) => {
                if (savedCount > 0 && meta?.savedToGlobal !== false && !outfitController.isDirty.peek()) {
                    outfitController.reloadFromStore();
                }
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
                    onVisionGenerate: handleOpenVisionGenerate,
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
