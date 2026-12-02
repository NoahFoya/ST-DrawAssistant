/**
 * 素材管理 - 解析设置子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type {
    CharacterPresetData,
    OutfitPresetData,
    MaterialExtractionPresetData,
    CharacterExtractionConfig,
} from '@types';
import {
    CardView,
    FormFieldView,
    SwitchControl,
    ButtonControl,
    BadgeView,
    TextInputControl,
    TextareaControl,
} from '../../framework';
import { PresetToolbar } from '../../composite';
import type { PresetController } from '../../state';
import {
    extractArchivesFromText,
    DEFAULT_EXTRACTION_CONFIG,
} from '../../../pipeline/archive-extractor';
import { openArchiveConfirmModal } from '../../modal/archive-confirm-modal';
import { DEFAULT_SANDBOX_SAMPLE } from './material-types';
import { uiCatalog } from '../../../config/ui-catalog';

const EXTRACTION_UI = uiCatalog.promptsAndMaterials.materialsTab.extractionPanel;

export interface ExtractionPanelProps {
    extractionController: PresetController<MaterialExtractionPresetData>;
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    sandboxText: Signal<string>;
    onArchivesApplied?: () => void;
}

export function ExtractionPanel(props: ExtractionPanelProps): VNode {
    const {
        extractionController,
        charController,
        outfitController,
        sandboxText,
        onArchivesApplied,
    } = props;

    const ext = {
        ...DEFAULT_EXTRACTION_CONFIG,
        ...(extractionController.draftConfig.value || {}),
    };
    const previewItems = extractArchivesFromText(sandboxText.value, ext);

    const updateExtractionConfig = (patch: Partial<CharacterExtractionConfig>) => {
        extractionController.patchDraft(patch);
    };

    return (
        <div className="da-material-subpanel">
            <PresetToolbar
                presets={extractionController.toolbarItems.value}
                activePresetId={extractionController.activePresetId.value}
                dirty={extractionController.isDirty.value}
                onAction={(action, id) => extractionController.handleAction(action, id)}
                onImportFiles={(files) => void extractionController.handleImportFiles(files)}
            />

            {/* 卡片 1: 楼层档案提取设置 */}
            <CardView
                title={EXTRACTION_UI.cards.settings.title}
                subtitle={EXTRACTION_UI.cards.settings.subtitle}
                tooltip={EXTRACTION_UI.cards.settings.tooltip}
                className="da-card--padded"
            >
                <FormFieldView
                    label={EXTRACTION_UI.cards.settings.fields.enabled.label}
                    tooltip={EXTRACTION_UI.cards.settings.fields.enabled.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={ext.enabled !== false}
                        onChange={(checked) =>
                            updateExtractionConfig({ enabled: checked })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={EXTRACTION_UI.cards.settings.fields.autoDetect.label}
                    tooltip={EXTRACTION_UI.cards.settings.fields.autoDetect.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={ext.autoDetect !== false}
                        onChange={(checked) =>
                            updateExtractionConfig({ autoDetect: checked })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={EXTRACTION_UI.cards.settings.fields.collapseFloorText.label}
                    tooltip={EXTRACTION_UI.cards.settings.fields.collapseFloorText.tooltip}
                    width="w-toggle"
                >
                    <SwitchControl
                        value={ext.collapseInFloor !== false}
                        onChange={(checked) =>
                            updateExtractionConfig({ collapseInFloor: checked })
                        }
                    />
                </FormFieldView>

                <FormFieldView
                    label={EXTRACTION_UI.cards.settings.fields.characterTags.label}
                    tooltip={EXTRACTION_UI.cards.settings.fields.characterTags.tooltip}
                    width="auto"
                >
                    <div className="da-tag-affix-group">
                        <div className="da-tag-affix-item">
                            <span className="da-tag-affix-label">{EXTRACTION_UI.cards.settings.startTagLabel}</span>
                            <TextInputControl
                                value={ext.charStartTag}
                                placeholder={EXTRACTION_UI.cards.settings.fields.characterTags.startPlaceholder}
                                inputClassName="da-input--sm da-tag-affix-input"
                                onChange={(val) => updateExtractionConfig({ charStartTag: val })}
                            />
                        </div>
                        <div className="da-tag-affix-item">
                            <span className="da-tag-affix-label">{EXTRACTION_UI.cards.settings.endTagLabel}</span>
                            <TextInputControl
                                value={ext.charEndTag}
                                placeholder={EXTRACTION_UI.cards.settings.fields.characterTags.endPlaceholder}
                                inputClassName="da-input--sm da-tag-affix-input"
                                onChange={(val) => updateExtractionConfig({ charEndTag: val })}
                            />
                        </div>
                    </div>
                </FormFieldView>

                <FormFieldView
                    label={EXTRACTION_UI.cards.settings.fields.outfitTags.label}
                    tooltip={EXTRACTION_UI.cards.settings.fields.outfitTags.tooltip}
                    width="auto"
                >
                    <div className="da-tag-affix-group">
                        <div className="da-tag-affix-item">
                            <span className="da-tag-affix-label">{EXTRACTION_UI.cards.settings.startTagLabel}</span>
                            <TextInputControl
                                value={ext.outfitStartTag}
                                placeholder={EXTRACTION_UI.cards.settings.fields.outfitTags.startPlaceholder}
                                inputClassName="da-input--sm da-tag-affix-input"
                                onChange={(val) => updateExtractionConfig({ outfitStartTag: val })}
                            />
                        </div>
                        <div className="da-tag-affix-item">
                            <span className="da-tag-affix-label">{EXTRACTION_UI.cards.settings.endTagLabel}</span>
                            <TextInputControl
                                value={ext.outfitEndTag}
                                placeholder={EXTRACTION_UI.cards.settings.fields.outfitTags.endPlaceholder}
                                inputClassName="da-input--sm da-tag-affix-input"
                                onChange={(val) => updateExtractionConfig({ outfitEndTag: val })}
                            />
                        </div>
                    </div>
                </FormFieldView>
            </CardView>

            {/* 卡片 2: 档案提取测试 */}
            <CardView
                title={EXTRACTION_UI.cards.tester.title}
                subtitle={EXTRACTION_UI.cards.tester.subtitle}
                tooltip={EXTRACTION_UI.cards.tester.tooltip}
                className="da-card--padded"
                actions={
                    <div className="da-sandbox-actions">
                        <ButtonControl
                            label={EXTRACTION_UI.cards.tester.loadSampleBtn}
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                                sandboxText.value = DEFAULT_SANDBOX_SAMPLE;
                            }}
                        />
                        <ButtonControl
                            label={EXTRACTION_UI.cards.tester.clearBtn}
                            variant="secondary"
                            size="sm"
                            disabled={!sandboxText.value}
                            onClick={() => {
                                sandboxText.value = '';
                            }}
                        />
                        <ButtonControl
                            label={EXTRACTION_UI.cards.tester.runBtn}
                            variant="secondary"
                            size="sm"
                            disabled={previewItems.length === 0}
                            onClick={() => {
                                openArchiveConfirmModal({
                                    items: previewItems,
                                    onConfirmed: () => {
                                        if (!charController.isDirty.value) {
                                            charController.reloadFromStore();
                                        } else {
                                            charController.refreshPresets();
                                        }
                                        if (!outfitController.isDirty.value) {
                                            outfitController.reloadFromStore();
                                        } else {
                                            outfitController.refreshPresets();
                                        }
                                        onArchivesApplied?.();
                                    },
                                });
                            }}
                        />
                    </div>
                }
            >
                <TextareaControl
                    className="da-sandbox-textarea"
                    rows={4}
                    value={sandboxText.value}
                    placeholder={EXTRACTION_UI.cards.tester.placeholder}
                    onChange={(val) => {
                        sandboxText.value = val;
                    }}
                />

                <div className="da-sandbox-preview">
                    {previewItems.length === 0 ? (
                        <div className="da-empty-hint da-empty-hint--compact">
                            {EXTRACTION_UI.cards.tester.emptyPreviewHint}
                        </div>
                    ) : (
                        previewItems.map((item, i) => {
                            const isCharItem = item.kind === 'character';
                            const nonEmpties = Object.entries(item.parts).filter(
                                ([, v]) => Boolean(v?.trim())
                            );
                            const partSummary = nonEmpties
                                .map(([k, val]) => `${k}: ${val}`)
                                .join(' ； ');

                            return (
                                <div key={i} className="da-sandbox-item">
                                    <div className="da-sandbox-item__header">
                                        <BadgeView
                                            text={isCharItem ? '角色档案' : '服装档案'}
                                            variant={isCharItem ? 'info' : 'neutral'}
                                        />
                                        <span className="da-sandbox-item__name">
                                            {item.name}
                                        </span>
                                        {item.aliases && (
                                            <span className="da-sandbox-item__aliases">
                                                ({item.aliases})
                                            </span>
                                        )}
                                        <span className="da-badge da-badge--subtle">
                                            {nonEmpties.length} 个部位
                                        </span>
                                    </div>
                                    <div className="da-sandbox-item__body">
                                        {item.trigger && (
                                            <div className="da-sandbox-item__line">
                                                <span className="da-sandbox-item__label">触发词:</span>
                                                <span>{item.trigger}</span>
                                            </div>
                                        )}
                                        {isCharItem && item.boundOutfitIds.length > 0 && (
                                            <div className="da-sandbox-item__line">
                                                <span className="da-sandbox-item__label">绑定服装:</span>
                                                <span>{item.boundOutfitIds.join(' | ')}</span>
                                            </div>
                                        )}
                                        {partSummary && (
                                            <div className="da-sandbox-item__line">
                                                <span className="da-sandbox-item__label">部位标签:</span>
                                                <span>{partSummary}</span>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            );
                        })
                    )}
                </div>
            </CardView>
        </div>
    );
}
