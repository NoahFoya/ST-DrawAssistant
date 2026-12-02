/**
 * 悬浮球快捷面板 - 素材管理与解析联动页 (`materials`)。
 */

import type { VNode } from 'preact';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    MaterialExtractionPresetData,
    MaterialFormatPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import { DEFAULT_EXTRACTION_CONFIG } from '../../../pipeline/archive-extractor';
import {
    matchesOutfitId,
    normalizeCharacterData,
    normalizeOutfitData,
} from '../../../pipeline/material-definitions';
import { resolveEffectiveSessionMaterials } from '../../../store';
import {
    BadgeView,
    ButtonControl,
    NumberInputControl,
    SelectControl,
    SegmentedControlView,
    SwitchControl,
} from '../../framework';
import { QuickSection, QuickFormRow, type QuickPanelSubViewProps } from './quick-shared';

export function QuickMaterialsTab(props: QuickPanelSubViewProps): VNode {
    const { state, settings: s } = props;
    const matCfg = s.materialConfig;
    const sessionState = state.sessionMaterialSignal.value;
    const extPresets =
        (s.presets?.material_extractions as
            | Array<{ id: string; name: string; data: MaterialExtractionPresetData }>
            | undefined) || [];
    const fmtPresets =
        (s.presets?.material_formats as
            | Array<{ id: string; name: string; data: MaterialFormatPresetData }>
            | undefined) || [];
    const characters =
        (s.presets?.characters as Array<PresetItem<CharacterPresetData>> | undefined) || [];
    const outfits =
        (s.presets?.outfits as Array<PresetItem<OutfitPresetData>> | undefined) || [];

    const resolved = resolveEffectiveSessionMaterials({
        globalCharacters: characters,
        globalOutfits: outfits,
        sessionState,
    });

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

    const includeBoundOutfits = sessionState.includeBoundOutfits !== false;
    const allBoundOutfitIds: string[] = [];
    for (const c of resolved.characters) {
        const boundIds = c.item.data?.boundOutfitIds || [];
        for (const b of boundIds) {
            if (b && b.trim()) {
                allBoundOutfitIds.push(b.trim());
            }
        }
    }
    const visibleOutfits = includeBoundOutfits
        ? resolved.outfits.filter((o) => !matchesOutfitId(allBoundOutfitIds, o.id))
        : resolved.outfits;

    return (
        <div className="da-fqp-tab-content" data-tab="materials">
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
                <QuickFormRow label="角色关联服装同生共启">
                    <SwitchControl
                        value={includeBoundOutfits}
                        onChange={(val) =>
                            state.updateSessionMaterialConfig({ includeBoundOutfits: val })
                        }
                    />
                </QuickFormRow>
                <QuickFormRow label="从全局库补充新增">
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label="同步全局新增"
                        onClick={() => state.syncAllGlobalsToCurrentSession()}
                    />
                </QuickFormRow>
            </QuickSection>

            <QuickSection title={`角色启用列表 (${resolved.characters.length})`}>
                {resolved.characters.length === 0 ? (
                    <div className="da-fqp-empty">暂无角色档案</div>
                ) : (
                    resolved.characters.map((entry) => {
                        const data = normalizeCharacterData(entry.item.data);
                        const displayName = data.name || entry.item.name;
                        const rule = entry.rule;
                        const triggerMode: ActivationTriggerMode =
                            rule?.triggerMode === 'always' ? 'always' : 'keyword';
                        return (
                            <div key={`${entry.origin}:${entry.id}`} className="da-fqp-item-row">
                                <div className="da-fqp-item-row__left">
                                    <SwitchControl
                                        value={Boolean(rule?.enabled)}
                                        onChange={(val) =>
                                            state.updateSessionMaterialRule('character', entry.id, {
                                                enabled: val,
                                                triggerMode,
                                            })
                                        }
                                    />
                                    <span
                                        className="da-fqp-item-row__name"
                                        title={displayName}
                                    >
                                        {displayName}
                                    </span>
                                    {entry.origin === 'override' && (
                                        <BadgeView variant="info" text="已改" />
                                    )}
                                    {entry.origin === 'session' && (
                                        <BadgeView variant="primary" text="独占" />
                                    )}
                                </div>
                                <div className="da-fqp-item-row__right">
                                    <SegmentedControlView
                                        value={triggerMode}
                                        options={[
                                            { label: '关键词', value: 'keyword' },
                                            { label: '常驻', value: 'always' },
                                        ]}
                                        onChange={(val) =>
                                            state.updateSessionMaterialRule('character', entry.id, {
                                                triggerMode: val as ActivationTriggerMode,
                                            })
                                        }
                                    />
                                </div>
                            </div>
                        );
                    })
                )}
            </QuickSection>

            <QuickSection
                title={`${includeBoundOutfits ? '通用服装' : '全部服装'}启用列表 (${visibleOutfits.length})`}
            >
                {visibleOutfits.length === 0 ? (
                    <div className="da-fqp-empty">
                        {resolved.outfits.length === 0 ? '暂无服装档案' : '暂无独立通用服装'}
                    </div>
                ) : (
                    visibleOutfits.map((entry) => {
                        const data = normalizeOutfitData(entry.item.data);
                        const displayName = data.name || entry.item.name;
                        const rule = entry.rule;
                        const triggerMode: ActivationTriggerMode =
                            rule?.triggerMode === 'always' ? 'always' : 'keyword';
                        return (
                            <div key={`${entry.origin}:${entry.id}`} className="da-fqp-item-row">
                                <div className="da-fqp-item-row__left">
                                    <SwitchControl
                                        value={Boolean(rule?.enabled)}
                                        onChange={(val) =>
                                            state.updateSessionMaterialRule('outfit', entry.id, {
                                                enabled: val,
                                                triggerMode,
                                            })
                                        }
                                    />
                                    <span
                                        className="da-fqp-item-row__name"
                                        title={displayName}
                                    >
                                        {displayName}
                                    </span>
                                    {entry.origin === 'override' && (
                                        <BadgeView variant="info" text="已改" />
                                    )}
                                    {entry.origin === 'session' && (
                                        <BadgeView variant="primary" text="独占" />
                                    )}
                                </div>
                                <div className="da-fqp-item-row__right">
                                    <SegmentedControlView
                                        value={triggerMode}
                                        options={[
                                            { label: '关键词', value: 'keyword' },
                                            { label: '常驻', value: 'always' },
                                        ]}
                                        onChange={(val) =>
                                            state.updateSessionMaterialRule('outfit', entry.id, {
                                                triggerMode: val as ActivationTriggerMode,
                                            })
                                        }
                                    />
                                </div>
                            </div>
                        );
                    })
                )}
            </QuickSection>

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
