/**
 * 悬浮球快捷面板 - 素材管理与解析联动页 (`materials`)。
 */

import type { VNode } from 'preact';
import type {
    CharacterPresetData,
    MaterialExtractionPresetData,
    MaterialFormatPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import { DEFAULT_EXTRACTION_CONFIG } from '../../../pipeline/archive-extractor';
import {
    normalizeCharacterData,
    normalizeOutfitData,
} from '../../../pipeline/material-definitions';
import { getResolvedSessionMaterials } from '../../../store';
import { SessionActivationList, SessionImportBar } from '../../composite';
import {
    NumberInputControl,
    SelectControl,
    SwitchControl,
} from '../../framework';
import { QuickSection, QuickFormRow, type QuickPanelSubViewProps } from './quick-shared';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';

const QUICK_MAT_UI = uiCatalog.promptsAndMaterials.materialsTab.quick;

export function QuickMaterialsTab(props: QuickPanelSubViewProps): VNode {
    const { state, settings: s } = props;
    const matCfg = s.materialConfig;
    const hasActiveChat = state.hasActiveChatSignal.value;
    const sessionState = state.sessionMaterialSignal.value;
    const extPresets =
        (s.presets?.material_extractions as
            | Array<{ id: string; name: string; data: MaterialExtractionPresetData }>
            | undefined) || [];
    const fmtPresets =
        (s.presets?.material_formats as
            | Array<{ id: string; name: string; data: MaterialFormatPresetData }>
            | undefined) || [];
    const globalCharacters =
        (s.presets?.characters as Array<PresetItem<CharacterPresetData>> | undefined) || [];
    const globalOutfits =
        (s.presets?.outfits as Array<PresetItem<OutfitPresetData>> | undefined) || [];

    const resolved = hasActiveChat
        ? getResolvedSessionMaterials(sessionState)
        : { characters: [], outfits: [] };

    const activeExtPreset =
        extPresets.find((p) => p.id === matCfg?.activeExtractionPresetId) ||
        extPresets[0];
    const activeExtId = activeExtPreset?.id || '';
    const extData = {
        ...DEFAULT_EXTRACTION_CONFIG,
        ...(activeExtPreset?.data || {}),
    };

    const activeFmtPreset =
        fmtPresets.find((p) => p.id === matCfg?.activeFormatPresetId) ||
        fmtPresets[0];
    const activeFmtId = activeFmtPreset?.id || '';

    return (
        <div className="da-fqp-tab-content" data-tab="materials">
            {!hasActiveChat ? (
                <QuickSection title={QUICK_MAT_UI.sessionSectionTitle}>
                    <div className="da-fqp-empty">
                        {QUICK_MAT_UI.noChatHint}
                    </div>
                </QuickSection>
            ) : (
                <>
                    <QuickSection title={QUICK_MAT_UI.sessionSectionTitle}>
                        <QuickFormRow label={QUICK_MAT_UI.scanDepth.label}>
                            <NumberInputControl
                                value={sessionState.scanDepth ?? 2}
                                min={0}
                                max={100}
                                step={1}
                                onChange={(val) => state.updateSessionMaterialConfig({ scanDepth: val })}
                            />
                        </QuickFormRow>
                        <SessionImportBar<CharacterPresetData>
                            variant="compact"
                            globalPresets={globalCharacters}
                            emptyPlaceholder={QUICK_MAT_UI.charactersList.emptyPlaceholder}
                            selectPlaceholder={QUICK_MAT_UI.charactersList.selectPlaceholder}
                            addButtonLabel={QUICK_MAT_UI.charactersList.addButtonLabel}
                            onImport={(id) => state.importGlobalPresetToSession('character', id)}
                        />
                        <SessionImportBar<OutfitPresetData>
                            variant="compact"
                            globalPresets={globalOutfits}
                            emptyPlaceholder={QUICK_MAT_UI.outfitsList.emptyPlaceholder}
                            selectPlaceholder={QUICK_MAT_UI.outfitsList.selectPlaceholder}
                            addButtonLabel={QUICK_MAT_UI.outfitsList.addButtonLabel}
                            onImport={(id) => state.importGlobalPresetToSession('outfit', id)}
                        />
                    </QuickSection>

                    <QuickSection
                        title={formatUiText(QUICK_MAT_UI.charactersList.titleTemplate, {
                            count: resolved.characters.length,
                        })}
                    >
                        <SessionActivationList<CharacterPresetData>
                            variant="compact"
                            entries={resolved.characters}
                            emptyText={QUICK_MAT_UI.charactersList.emptyText}
                            getDisplayName={(entry) =>
                                normalizeCharacterData(entry.item.data).name || entry.item.name
                            }
                            onUpdateRule={(id, patch) =>
                                state.updateSessionMaterialRule('character', id, patch)
                            }
                        />
                    </QuickSection>

                    <QuickSection
                        title={formatUiText(QUICK_MAT_UI.outfitsList.titleTemplate, {
                            count: resolved.outfits.length,
                        })}
                    >
                        <SessionActivationList<OutfitPresetData>
                            variant="compact"
                            entries={resolved.outfits}
                            emptyText={QUICK_MAT_UI.outfitsList.emptyText}
                            getDisplayName={(entry) =>
                                normalizeOutfitData(entry.item.data).name || entry.item.name
                            }
                            onUpdateRule={(id, patch) =>
                                state.updateSessionMaterialRule('outfit', id, patch)
                            }
                        />
                    </QuickSection>
                </>
            )}

            <QuickSection title={QUICK_MAT_UI.extractionAndFormatSectionTitle}>
                <QuickFormRow label={QUICK_MAT_UI.fields.extractionPreset.label}>
                    <SelectControl
                        value={activeExtId}
                        disabled={extPresets.length === 0}
                        options={
                            extPresets.length === 0
                                ? [{ label: QUICK_MAT_UI.fields.extractionPreset.emptyOption, value: '' }]
                                : extPresets.map((ep) => ({
                                      label: ep.name,
                                      value: ep.id,
                                  }))
                        }
                        onChange={(val) =>
                            state.updateMaterialConfig({ activeExtractionPresetId: val })
                        }
                    />
                </QuickFormRow>
                {activeExtPreset && (
                    <>
                        <QuickFormRow label={QUICK_MAT_UI.fields.extractionEnabled.label}>
                            <SwitchControl
                                value={extData.enabled !== false}
                                onChange={(val) =>
                                    state.updateActiveExtractionData(activeExtPreset, {
                                        enabled: val,
                                    })
                                }
                            />
                        </QuickFormRow>
                        <QuickFormRow label={QUICK_MAT_UI.fields.autoDetect.label}>
                            <SwitchControl
                                value={extData.autoDetect !== false}
                                onChange={(val) =>
                                    state.updateActiveExtractionData(activeExtPreset, {
                                        autoDetect: val,
                                    })
                                }
                            />
                        </QuickFormRow>
                        <QuickFormRow label={QUICK_MAT_UI.fields.collapseFloorText.label}>
                            <SwitchControl
                                value={extData.collapseInFloor !== false}
                                onChange={(val) =>
                                    state.updateActiveExtractionData(activeExtPreset, {
                                        collapseInFloor: val,
                                    })
                                }
                            />
                        </QuickFormRow>
                    </>
                )}
                <QuickFormRow label={QUICK_MAT_UI.fields.formatPreset.label}>
                    <SelectControl
                        value={activeFmtId}
                        disabled={fmtPresets.length === 0}
                        options={
                            fmtPresets.length === 0
                                ? [{ label: QUICK_MAT_UI.fields.formatPreset.emptyOption, value: '' }]
                                : fmtPresets.map((fp) => ({
                                      label: fp.name,
                                      value: fp.id,
                                  }))
                        }
                        onChange={(val) =>
                            state.updateMaterialConfig({ activeFormatPresetId: val })
                        }
                    />
                </QuickFormRow>
            </QuickSection>
        </div>
    );
}
