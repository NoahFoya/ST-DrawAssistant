/**
 * 素材管理 - 当前聊天会话角色/服装启用与编辑面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    MaterialLibraryConfig,
    OutfitPresetData,
    PresetItem,
    SessionMaterialState,
} from '@types';
import {
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
} from '../../framework';
import { SessionActivationList, SessionImportBar } from '../../composite';
import type { MaterialTrackingController, PresetController } from '../../state';
import { MaterialTrackingSection } from './tracking-section';
import { getResolvedSessionMaterials, type ResolvedSessionMaterialItem } from '../../../store';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';

const ACTIVATION_UI = uiCatalog.promptsAndMaterials.materialsTab.activationPanel;

export interface ActivationPanelProps {
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    sessionMaterialSignal: Signal<SessionMaterialState>;
    materialConfigSignal: Signal<MaterialLibraryConfig>;
    trackingController: MaterialTrackingController;
    hasActiveChat: boolean;
    onUpdateSessionConfig: (patch: { scanDepth?: number }) => void;
    onUpdateSessionRule: (
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ) => void;
    onImportGlobalToSession: (kind: 'character' | 'outfit', globalId: string) => Promise<void> | void;
    onOpenSessionEditor: (
        kind: 'character' | 'outfit',
        mode: 'create' | 'edit',
        item?: PresetItem<CharacterPresetData | OutfitPresetData>
    ) => void;
    onExportSessionToGlobal: (kind: 'character' | 'outfit', sessionId: string) => Promise<void> | void;
    onDeleteSessionMaterial: (kind: 'character' | 'outfit', sessionId: string) => Promise<void> | void;
}

interface ActivationListCardProps<T extends CharacterPresetData | OutfitPresetData> {
    kind: 'character' | 'outfit';
    title: string;
    subtitle: string;
    emptyText: string;
    entries: ResolvedSessionMaterialItem<T>[];
    globalPresets: ReadonlyArray<PresetItem<T>>;
    selectPlaceholder: string;
    emptyPresetPlaceholder: string;
    createButtonLabel: string;
    footerHint?: string;
    onUpdateRule: ActivationPanelProps['onUpdateSessionRule'];
    onImportGlobalToSession: ActivationPanelProps['onImportGlobalToSession'];
    onOpenSessionEditor: ActivationPanelProps['onOpenSessionEditor'];
    onExportSessionToGlobal: ActivationPanelProps['onExportSessionToGlobal'];
    onDeleteSessionMaterial: ActivationPanelProps['onDeleteSessionMaterial'];
}

function ActivationListCard<T extends CharacterPresetData | OutfitPresetData>(
    props: ActivationListCardProps<T>
): VNode {
    const {
        kind,
        title,
        subtitle,
        emptyText,
        entries,
        globalPresets,
        selectPlaceholder,
        emptyPresetPlaceholder,
        createButtonLabel,
        footerHint,
        onUpdateRule,
        onImportGlobalToSession,
        onOpenSessionEditor,
        onExportSessionToGlobal,
        onDeleteSessionMaterial,
    } = props;

    return (
        <CardView className="da-card--padded" title={title} subtitle={subtitle}>
            <SessionImportBar<T>
                globalPresets={globalPresets}
                selectPlaceholder={selectPlaceholder}
                emptyPlaceholder={emptyPresetPlaceholder}
                addButtonLabel={ACTIVATION_UI.rowActions.addButtonLabel}
                addButtonTooltip={ACTIVATION_UI.rowActions.addButtonTooltip}
                onImport={(targetId) => onImportGlobalToSession(kind, targetId)}
                extraButtons={
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        label={createButtonLabel}
                        tooltip={ACTIVATION_UI.rowActions.createButtonTooltip}
                        onClick={() => onOpenSessionEditor(kind, 'create')}
                    />
                }
            />

            <SessionActivationList<T>
                entries={entries}
                emptyText={emptyText}
                onUpdateRule={(id, patch) => onUpdateRule(kind, id, patch)}
                renderActions={(entry) => (
                    <>
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label={ACTIVATION_UI.rowActions.editLabel}
                            tooltip={ACTIVATION_UI.rowActions.editTooltip}
                            onClick={() => onOpenSessionEditor(kind, 'edit', entry.item)}
                        />
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label={ACTIVATION_UI.rowActions.exportLabel}
                            tooltip={ACTIVATION_UI.rowActions.exportTooltip}
                            onClick={() => void onExportSessionToGlobal(kind, entry.id)}
                        />
                        <ButtonControl
                            size="sm"
                            variant="danger"
                            label={ACTIVATION_UI.rowActions.removeLabel}
                            tooltip={ACTIVATION_UI.rowActions.removeTooltip}
                            onClick={() => void onDeleteSessionMaterial(kind, entry.id)}
                        />
                    </>
                )}
            />

            {footerHint && <div className="da-activation-bound-hint">{footerHint}</div>}
        </CardView>
    );
}

export function ActivationPanel(props: ActivationPanelProps): VNode {
    const {
        charController,
        outfitController,
        sessionMaterialSignal,
        materialConfigSignal,
        trackingController,
        hasActiveChat,
        onUpdateSessionConfig,
        onUpdateSessionRule,
        onImportGlobalToSession,
        onOpenSessionEditor,
        onExportSessionToGlobal,
        onDeleteSessionMaterial,
    } = props;

    return (
        <div className="da-activation-panel">
            {!hasActiveChat ? (
                <CardView
                    className="da-card--padded"
                    title={ACTIVATION_UI.noSessionCard.title}
                    subtitle={ACTIVATION_UI.noSessionCard.subtitle}
                >
                    <div className="da-empty-hint da-activation-no-chat-hint">
                        {ACTIVATION_UI.noSessionCard.emptyHint}
                    </div>
                </CardView>
            ) : (
                (() => {
                    const globalChars = charController.presets.value;
                    const globalOutfits = outfitController.presets.value;
                    const sessionState = sessionMaterialSignal.value;
                    const resolved = getResolvedSessionMaterials(sessionState);

                    return (
                        <>
                            <CardView
                                className="da-card--padded"
                                title={ACTIVATION_UI.sessionSettingsCard.title}
                                subtitle={ACTIVATION_UI.sessionSettingsCard.subtitle}
                            >
                                <FormFieldView
                                    label={ACTIVATION_UI.sessionSettingsCard.scanDepth.label}
                                    width="w-120"
                                    tooltip={ACTIVATION_UI.sessionSettingsCard.scanDepth.tooltip}
                                >
                                    <NumberInputControl
                                        value={sessionState.scanDepth ?? 2}
                                        min={0}
                                        max={100}
                                        step={1}
                                        onChange={(val) =>
                                            onUpdateSessionConfig({ scanDepth: val })
                                        }
                                    />
                                </FormFieldView>
                            </CardView>

                            <ActivationListCard<CharacterPresetData>
                                kind="character"
                                title={formatUiText(ACTIVATION_UI.charactersList.titleTemplate, {
                                    count: resolved.characters.length,
                                })}
                                subtitle={ACTIVATION_UI.charactersList.subtitle}
                                emptyText={ACTIVATION_UI.charactersList.emptyText}
                                entries={resolved.characters}
                                globalPresets={globalChars}
                                selectPlaceholder={ACTIVATION_UI.charactersList.selectPlaceholder}
                                emptyPresetPlaceholder={
                                    ACTIVATION_UI.charactersList.emptyPresetPlaceholder
                                }
                                createButtonLabel={ACTIVATION_UI.charactersList.createButtonLabel}
                                onUpdateRule={onUpdateSessionRule}
                                onImportGlobalToSession={onImportGlobalToSession}
                                onOpenSessionEditor={onOpenSessionEditor}
                                onExportSessionToGlobal={onExportSessionToGlobal}
                                onDeleteSessionMaterial={onDeleteSessionMaterial}
                            />

                            <ActivationListCard<OutfitPresetData>
                                kind="outfit"
                                title={formatUiText(ACTIVATION_UI.outfitsList.titleTemplate, {
                                    count: resolved.outfits.length,
                                })}
                                subtitle={ACTIVATION_UI.outfitsList.subtitle}
                                emptyText={ACTIVATION_UI.outfitsList.emptyText}
                                entries={resolved.outfits}
                                globalPresets={globalOutfits}
                                selectPlaceholder={ACTIVATION_UI.outfitsList.selectPlaceholder}
                                emptyPresetPlaceholder={
                                    ACTIVATION_UI.outfitsList.emptyPresetPlaceholder
                                }
                                createButtonLabel={ACTIVATION_UI.outfitsList.createButtonLabel}
                                onUpdateRule={onUpdateSessionRule}
                                onImportGlobalToSession={onImportGlobalToSession}
                                onOpenSessionEditor={onOpenSessionEditor}
                                onExportSessionToGlobal={onExportSessionToGlobal}
                                onDeleteSessionMaterial={onDeleteSessionMaterial}
                            />
                        </>
                    );
                })()
            )}

            <MaterialTrackingSection
                materialConfigSignal={materialConfigSignal}
                trackingController={trackingController}
            />
        </div>
    );
}
