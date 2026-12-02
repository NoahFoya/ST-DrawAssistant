/**
 * 主题设置专属选项卡视图 (ThemeTab)。
 *
 * @remarks
 * 主题设置面板：
 * 1. 主题预设管理；
 * 2. 重点颜色与渐变配色；
 * 3. 窗口背景、侧边栏背景与卡片背景分层；
 * 4. 边框线与文字颜色对比。
 */

import type { VNode } from 'preact';
import {
    createPreactSettingsView,
    CardView,
    FormFieldView,
    type StatefulSettingsView,
} from '../framework';
import { PresetToolbar } from '../composite';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ThemeState } from '../state';
import { themeService } from '../theme/theme-service';

/** 轻量双模拾色组件：支持点击色块调用原生拾色器与输入框键入十六进制/RGBA */
function ColorPickerInput(props: {
    value?: string;
    placeholder?: string;
    onChange: (val: string) => void;
}): VNode {
    const rawVal = props.value || '';
    // 原生 color input 仅识别合法的 6 位十六进制
    const validHex = /^#[0-9a-fA-F]{6}$/.test(rawVal) ? rawVal : '#cba6f7';

    return (
        <div className="da-color-picker">
            <label
                className="da-color-picker__swatch"
                style={{ backgroundColor: rawVal || 'transparent' }}
                title={uiCatalog.workspaceTools.themeTab.swatchTitle}
            >
                <input
                    type="color"
                    className="da-color-picker__native"
                    value={validHex}
                    onInput={(e) => props.onChange((e.target as HTMLInputElement).value)}
                />
            </label>
            <input
                type="text"
                className="da-input da-color-picker__text"
                value={rawVal}
                placeholder={props.placeholder}
                onInput={(e) => props.onChange((e.target as HTMLInputElement).value)}
            />
        </div>
    );
}

export function ThemeTab(props: { state: ThemeState }): VNode {
    const { presetController } = props.state;
    const activeThemeId = presetController.activePresetId.value || themeService.getActiveThemeId();
    const draft = presetController.draftConfig.value;
    const isDirty = presetController.isDirty.value;
    const dirtyFields = presetController.dirtyFields.value;

    const themeCopy = uiCatalog.workspaceTools.themeTab.cards;

    return (
        <div className="da-settings-stack">
            {/* 1. 主题预设管理 */}
            <CardView title={themeCopy.presets.title} subtitle={themeCopy.presets.subtitle}>
                <PresetToolbar
                    presets={presetController.toolbarItems.value}
                    activePresetId={activeThemeId}
                    dirty={isDirty}
                    onAction={(action, id) => presetController.handleAction(action, id)}
                    onImportFiles={(files) => void presetController.handleImportFiles(files)}
                />
            </CardView>

            {/* 2. 重点颜色 */}
            <CardView title={themeCopy.accent.title} subtitle={themeCopy.accent.subtitle}>
                <FormFieldView
                    label={themeCopy.accent.fields.accent.label}
                    tooltip={themeCopy.accent.fields.accent.tooltip}
                    width="w-240"
                    dirty={dirtyFields.has('accent')}
                >
                    <ColorPickerInput
                        value={draft.accent}
                        placeholder={themeCopy.accent.fields.accent.placeholder}
                        onChange={(val) => presetController.updateDraft('accent', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.accent.fields.accentSecondary.label}
                    tooltip={themeCopy.accent.fields.accentSecondary.tooltip}
                    width="w-240"
                    dirty={dirtyFields.has('accentSecondary')}
                >
                    <ColorPickerInput
                        value={draft.accentSecondary}
                        placeholder={themeCopy.accent.fields.accentSecondary.placeholder}
                        onChange={(val) => presetController.updateDraft('accentSecondary', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.accent.fields.textOnAccent.label}
                    tooltip={themeCopy.accent.fields.textOnAccent.tooltip}
                    width="w-240"
                    dirty={dirtyFields.has('textOnAccent')}
                >
                    <ColorPickerInput
                        value={draft.textOnAccent}
                        placeholder={themeCopy.accent.fields.textOnAccent.placeholder}
                        onChange={(val) => presetController.updateDraft('textOnAccent', val)}
                    />
                </FormFieldView>
            </CardView>

            {/* 3. 背景颜色 */}
            <CardView title={themeCopy.background.title} subtitle={themeCopy.background.subtitle}>
                <FormFieldView
                    label={themeCopy.background.fields.bgPrimary.label}
                    width="w-240"
                    dirty={dirtyFields.has('bgPrimary')}
                >
                    <ColorPickerInput
                        value={draft.bgPrimary}
                        placeholder={themeCopy.background.fields.bgPrimary.placeholder}
                        onChange={(val) => presetController.updateDraft('bgPrimary', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.background.fields.bgSecondary.label}
                    width="w-240"
                    dirty={dirtyFields.has('bgSecondary')}
                >
                    <ColorPickerInput
                        value={draft.bgSecondary}
                        placeholder={themeCopy.background.fields.bgSecondary.placeholder}
                        onChange={(val) => presetController.updateDraft('bgSecondary', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.background.fields.bgCard.label}
                    width="w-240"
                    dirty={dirtyFields.has('bgCard')}
                >
                    <ColorPickerInput
                        value={draft.bgCard}
                        placeholder={themeCopy.background.fields.bgCard.placeholder}
                        onChange={(val) => presetController.updateDraft('bgCard', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.background.fields.bgCardHover.label}
                    width="w-240"
                    dirty={dirtyFields.has('bgCardHover')}
                >
                    <ColorPickerInput
                        value={draft.bgCardHover}
                        placeholder={themeCopy.background.fields.bgCardHover.placeholder}
                        onChange={(val) => presetController.updateDraft('bgCardHover', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.background.fields.bgInput.label}
                    width="w-240"
                    dirty={dirtyFields.has('bgInput')}
                >
                    <ColorPickerInput
                        value={draft.bgInput}
                        placeholder={themeCopy.background.fields.bgInput.placeholder}
                        onChange={(val) => presetController.updateDraft('bgInput', val)}
                    />
                </FormFieldView>
            </CardView>

            {/* 4. 边框与文字颜色 */}
            <CardView
                title={themeCopy.borderAndText.title}
                subtitle={themeCopy.borderAndText.subtitle}
            >
                <FormFieldView
                    label={themeCopy.borderAndText.fields.borderColor.label}
                    width="w-240"
                    dirty={dirtyFields.has('borderColor')}
                >
                    <ColorPickerInput
                        value={draft.borderColor}
                        placeholder={themeCopy.borderAndText.fields.borderColor.placeholder}
                        onChange={(val) => presetController.updateDraft('borderColor', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.borderAndText.fields.borderHighlight.label}
                    tooltip={themeCopy.borderAndText.fields.borderHighlight.tooltip}
                    width="w-240"
                    dirty={dirtyFields.has('borderHighlight')}
                >
                    <ColorPickerInput
                        value={draft.borderHighlight}
                        placeholder={themeCopy.borderAndText.fields.borderHighlight.placeholder}
                        onChange={(val) => presetController.updateDraft('borderHighlight', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.borderAndText.fields.textPrimary.label}
                    width="w-240"
                    dirty={dirtyFields.has('textPrimary')}
                >
                    <ColorPickerInput
                        value={draft.textPrimary}
                        placeholder={themeCopy.borderAndText.fields.textPrimary.placeholder}
                        onChange={(val) => presetController.updateDraft('textPrimary', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.borderAndText.fields.textSecondary.label}
                    width="w-240"
                    dirty={dirtyFields.has('textSecondary')}
                >
                    <ColorPickerInput
                        value={draft.textSecondary}
                        placeholder={themeCopy.borderAndText.fields.textSecondary.placeholder}
                        onChange={(val) => presetController.updateDraft('textSecondary', val)}
                    />
                </FormFieldView>

                <FormFieldView
                    label={themeCopy.borderAndText.fields.textMuted.label}
                    width="w-240"
                    dirty={dirtyFields.has('textMuted')}
                >
                    <ColorPickerInput
                        value={draft.textMuted}
                        placeholder={themeCopy.borderAndText.fields.textMuted.placeholder}
                        onChange={(val) => presetController.updateDraft('textMuted', val)}
                    />
                </FormFieldView>
            </CardView>
        </div>
    );
}

export function createThemeTabView(): StatefulSettingsView<ThemeState> {
    const state = new ThemeState();
    return createPreactSettingsView<ThemeState>({
        id: 'theme',
        title: getTabDisplayTitle('theme'),
        className: 'da-tab-pane da-view-theme',
        state,
        render: () => <ThemeTab state={state} />,
        onActivate: () => state.activate(),
        onDeactivate: () => state.deactivate(),
        onDispose: () => state.dispose(),
        hasUnsavedChanges: () => state.hasUnsavedChanges(),
        saveUnsavedChanges: () => state.saveUnsavedChanges(),
        discardUnsavedChanges: () => state.discardUnsavedChanges(),
    });
}
