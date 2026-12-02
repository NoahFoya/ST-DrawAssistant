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
                <QuickSection title="当前会话启用设置">
                    <div className="da-fqp-empty">
                        当前未打开聊天会话。请先进入任意 SillyTavern 聊天记录，再管理当前会话的角色与服装列表。
                    </div>
                </QuickSection>
            ) : (
                <>
                    <QuickSection title="当前会话启用设置">
                        <QuickFormRow label="扫描近 N 层对话">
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
                            emptyPlaceholder="全局角色预设为空"
                            selectPlaceholder="选择角色预设添加到当前会话..."
                            addButtonLabel="添加角色"
                            onImport={(id) => state.importGlobalPresetToSession('character', id)}
                        />
                        <SessionImportBar<OutfitPresetData>
                            variant="compact"
                            globalPresets={globalOutfits}
                            emptyPlaceholder="全局服装预设为空"
                            selectPlaceholder="选择服装预设添加到当前会话..."
                            addButtonLabel="添加服装"
                            onImport={(id) => state.importGlobalPresetToSession('outfit', id)}
                        />
                    </QuickSection>

                    <QuickSection title={`角色启用列表 (${resolved.characters.length})`}>
                        <SessionActivationList<CharacterPresetData>
                            variant="compact"
                            entries={resolved.characters}
                            emptyText="当前会话暂无角色，请从预设库添加或前往启用设置创建"
                            getDisplayName={(entry) =>
                                normalizeCharacterData(entry.item.data).name || entry.item.name
                            }
                            onUpdateRule={(id, patch) =>
                                state.updateSessionMaterialRule('character', id, patch)
                            }
                        />
                    </QuickSection>

                    <QuickSection title={`服装启用列表 (${resolved.outfits.length})`}>
                        <SessionActivationList<OutfitPresetData>
                            variant="compact"
                            entries={resolved.outfits}
                            emptyText="当前会话暂无服装，请从预设库添加或前往启用设置创建"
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

            <QuickSection title="楼层解析与格式预设">
                <QuickFormRow label="档案解析预设">
                    <SelectControl
                        value={activeExtId}
                        disabled={extPresets.length === 0}
                        options={
                            extPresets.length === 0
                                ? [{ label: '暂无解析预设', value: '' }]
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
                        <QuickFormRow label="启用楼层档案提取">
                            <SwitchControl
                                value={extData.enabled !== false}
                                onChange={(val) =>
                                    state.updateActiveExtractionData(activeExtPreset, {
                                        enabled: val,
                                    })
                                }
                            />
                        </QuickFormRow>
                        <QuickFormRow label="AI 回复后自动检测并弹窗确认">
                            <SwitchControl
                                value={extData.autoDetect !== false}
                                onChange={(val) =>
                                    state.updateActiveExtractionData(activeExtPreset, {
                                        autoDetect: val,
                                    })
                                }
                            />
                        </QuickFormRow>
                        <QuickFormRow label="折叠楼层原始文本">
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
                <QuickFormRow label="变量与宏格式预设">
                    <SelectControl
                        value={activeFmtId}
                        disabled={fmtPresets.length === 0}
                        options={
                            fmtPresets.length === 0
                                ? [{ label: '暂无格式预设', value: '' }]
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
