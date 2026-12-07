/**
 * 素材管理选项卡无 DOM 状态模型 (MaterialsState)。
 *
 * @remarks
 * 作为总控协调器组合：
 * - `MaterialAvatarService`：参考图 ObjectURL 缓存池与自动引用释放；
 * - `SessionMaterialController`：当前会话档案规则、服装连带拷贝与双向同步；
 * - `material-preset-transfer`：全局角色/服装档案的导入、导出与另存新副本。
 */

import { signal, type Signal } from '@preact/signals';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    OutfitPresetData,
    MaterialLibraryConfig,
    MaterialExtractionPresetData,
    MaterialFormatPresetData,
    MaterialMacroRule,
    PresetItem,
    SessionMaterialState,
} from '@types';
import type { Disposable } from '../types';
import type { PresetActionType } from '../composite';
import { PresetController, evaluatePresetDataDirty } from './preset-controller';
import { normalizePresetNameKey } from '../../domain';
import { sessionMaterialStore, settingsStore } from '../../store';
import { eventBus } from '../../util/event-bus';
import {
    DEFAULT_MATERIAL_EXTRACTION_CONFIG,
    DEFAULT_MATERIAL_FORMAT_DATA,
    createEmptyCharacterData,
    createEmptyOutfitData,
    validateMacroKey,
    validateMaterialPartsMap,
} from '../../pipeline/material-definitions';
import { promptInjector } from '../../pipeline/prompt-injector';
import { Toast } from '../feedback/toast';
import { MaterialAvatarService } from './material-avatar-service';
import { SessionMaterialController } from './session-material-controller';
import {
    exportAllMaterialPresets,
    exportSingleMaterialPreset,
    importMaterialPresetFiles,
    importSingleMaterialJson,
    saveAsMaterialPreset,
    type MaterialTransferDeps,
} from './material-preset-transfer';

export { MaterialAvatarService } from './material-avatar-service';
export {
    SessionMaterialController,
    importGlobalPresetToSessionWithPrompt,
} from './session-material-controller';

export type MaterialsSubTab =
    | 'characters'
    | 'outfits'
    | 'activation'
    | 'extraction'
    | 'format';

/**
 * 比较角色/服装预设草稿与基线快照的字段差异，为 `parts` 内每个修改过的部位输出精确的 `parts.<partKey>` 标识。
 */
export function evaluateMaterialDirtyFields<T extends Record<string, unknown>>(
    draft: T,
    baseline: T
): Set<string> {
    const dirty = new Set<string>();
    const allKeys = new Set([...Object.keys(draft || {}), ...Object.keys(baseline || {})]);

    for (const key of allKeys) {
        if (key === 'parts') {
            const curParts = (draft?.parts as Record<string, unknown> | undefined) || {};
            const baseParts = (baseline?.parts as Record<string, unknown> | undefined) || {};
            const partKeys = new Set([...Object.keys(curParts), ...Object.keys(baseParts)]);
            for (const partKey of partKeys) {
                const curPart = curParts[partKey];
                const basePart = baseParts[partKey];
                if (curPart === basePart) continue;
                if (
                    (curPart === undefined || curPart === '') &&
                    (basePart === undefined || basePart === '')
                ) {
                    continue;
                }
                if (!PresetController.isCanonicalEqual(curPart, basePart)) {
                    dirty.add(`parts.${partKey}`);
                }
            }
            continue;
        }

        const curVal = draft?.[key];
        const baseVal = baseline?.[key];
        if (curVal === baseVal) continue;
        if ((curVal === undefined || curVal === '') && (baseVal === undefined || baseVal === '')) {
            continue;
        }
        if (!PresetController.isCanonicalEqual(curVal, baseVal)) {
            dirty.add(key);
        }
    }

    return dirty;
}

export const DEFAULT_SANDBOX_SAMPLE = `<character>
NAME: 爱丽丝
ALIASES: alice
TRIGGER:
DESCRIPTION: 金发蓝眼的见习魔法使，性格温顺文雅
OUTFITS: 学院制服
APPEARANCE: fair_skin, slender, petite
HAIR: blonde_hair, long_hair
FACE: blue_eyes, delicate_face
FEATURES:
ACCESSORIES: hair_ribbon, gold_pendant
NECK_SHOULDERS: |[covered]collarbone|[nude]bare_shoulders, collarbone
BREASTS: medium_breasts|[exposed]cleavage, nipples|[nude]nipples, areolae
ABDOMEN: |[exposed]midriff, navel|[nude]narrow_waist, navel
ARMS: slender_arms|[nude]bare_arms
HIPS: |[exposed]gentle_hips|[nude]gentle_hips
HANDS: slender_fingers
LEGS: slender_legs|[nude]bare_legs, slender_thighs
FEET: |[exposed]barefoot, slender_ankles, toes|[nude]barefoot, slender_ankles, toes
GENITALS: |[nude]pussy, trimmed_pubic_hair
</character>`;

export class MaterialsState implements Disposable {
    public readonly subTab = signal<MaterialsSubTab>('characters');
    public readonly charController: PresetController<CharacterPresetData>;
    public readonly outfitController: PresetController<OutfitPresetData>;
    public readonly extractionController: PresetController<MaterialExtractionPresetData>;
    public readonly formatController: PresetController<MaterialFormatPresetData>;
    public readonly materialConfigSignal = signal<MaterialLibraryConfig>(
        settingsStore.get('materialConfig')
    );
    public readonly sessionMaterialSignal = signal<SessionMaterialState>(
        sessionMaterialStore.getState()
    );
    public readonly hasActiveChatSignal = signal<boolean>(
        sessionMaterialStore.hasHostMetadataBacking()
    );
    public readonly sandboxText = signal<string>(DEFAULT_SANDBOX_SAMPLE);

    public readonly charGroupExpanded = signal<Record<string, boolean>>({
        head_appearance: true,
        upper_body: false,
        lower_body: false,
    });
    public readonly outfitGroupExpanded = signal<Record<string, boolean>>({
        main_clothing: true,
        inner_footwear_acc: false,
    });
    public readonly expandedMacroRuleIds = signal<Record<string, boolean>>({});
    public readonly activeMacroRuleKind = signal<'character' | 'outfit'>('character');
    public readonly activeTemplateKind = signal<'character' | 'outfit' | 'macro'>('character');
    public readonly isVariablesDrawerOpen = signal<boolean>(false);
    public readonly selectedOutfitToBind = signal<string>('');
    public readonly avatarUrlsSignal: Signal<Record<string, string>>;
    public readonly charPartSyntaxErrors = signal<Record<string, string>>({});
    public readonly outfitPartSyntaxErrors = signal<Record<string, string>>({});

    public readonly avatarService: MaterialAvatarService;
    public readonly sessionController: SessionMaterialController;

    private disposed = false;
    private unlistenSettings: (() => void) | null = null;
    private unlistenSessionMaterials: (() => void) | null = null;

    public constructor() {
        this.charController = new PresetController<CharacterPresetData>({
            category: 'characters',
            idPrefix: 'char_',
            promptMessageForNew: '请输入新角色名称:',
            defaultNewName: '新角色',
            promptMessageForSaveAs: '请输入角色另存名称:',
            promptMessageForRename: '请输入新的角色名称:',
            defaultImportName: '导入角色',
            exportFilenamePrefix: 'st-draw-character-',
            minRemainingOnDelete: 0,
            showToast: true,
            defaultTemplate: () => createEmptyCharacterData(''),
            getActiveId: () =>
                settingsStore.get('materialConfig')?.activeCharacterPresetId || '',
            setActiveId: (id) => {
                const cur = settingsStore.get('materialConfig');
                settingsStore.set('materialConfig', {
                    ...cur,
                    activeCharacterPresetId: id,
                });
            },
            evaluateDirtyFields: evaluateMaterialDirtyFields,
            onPresetApplied: () => {
                this.syncVisibleAvatars();
                void promptInjector.scheduleSyncToHost();
            },
        });

        this.outfitController = new PresetController<OutfitPresetData>({
            category: 'outfits',
            idPrefix: 'outfit_',
            promptMessageForNew: '请输入新服装名称:',
            defaultNewName: '新服装',
            promptMessageForSaveAs: '请输入服装另存名称:',
            promptMessageForRename: '请输入新的服装名称:',
            defaultImportName: '导入服装',
            exportFilenamePrefix: 'st-draw-outfit-',
            minRemainingOnDelete: 0,
            showToast: true,
            defaultTemplate: () => createEmptyOutfitData(''),
            getActiveId: () =>
                settingsStore.get('materialConfig')?.activeOutfitPresetId || '',
            setActiveId: (id) => {
                const cur = settingsStore.get('materialConfig');
                settingsStore.set('materialConfig', {
                    ...cur,
                    activeOutfitPresetId: id,
                });
            },
            evaluateDirtyFields: evaluateMaterialDirtyFields,
            onPresetApplied: () => {
                this.syncVisibleAvatars();
                void promptInjector.scheduleSyncToHost();
            },
        });

        this.avatarService = new MaterialAvatarService({
            charController: this.charController,
            outfitController: this.outfitController,
        });
        this.avatarUrlsSignal = this.avatarService.avatarUrlsSignal;

        this.sessionController = new SessionMaterialController({
            isDisposed: () => this.disposed,
            ensureAvatarLoaded: (avatarId) => this.avatarService.ensureAvatarLoaded(avatarId),
            pruneAvatarPoolIfUnused: (avatarId) =>
                this.avatarService.pruneAvatarPoolIfUnused(avatarId),
            releaseAvatarIfUnused: (avatarId) =>
                this.avatarService.releaseAvatarIfUnused(avatarId),
            syncVisibleAvatars: () => this.avatarService.syncVisibleAvatars(),
            reloadGlobalControllers: () => this.reloadGlobalControllers(),
        });

        this.extractionController = new PresetController<MaterialExtractionPresetData>({
            category: 'material_extractions',
            idPrefix: 'ext_',
            promptMessageForNew: '请输入新解析预设名称:',
            defaultNewName: '新解析预设',
            promptMessageForSaveAs: '请输入解析预设另存名称:',
            promptMessageForRename: '请输入新的解析预设名称:',
            defaultImportName: '导入解析预设',
            exportFilenamePrefix: 'st-draw-extraction-',
            minRemainingOnDelete: 1,
            showToast: true,
            defaultTemplate: () => structuredClone(DEFAULT_MATERIAL_EXTRACTION_CONFIG),
            getActiveId: () =>
                settingsStore.get('materialConfig')?.activeExtractionPresetId ||
                'material_extraction_default',
            setActiveId: (id) => {
                const cur = settingsStore.get('materialConfig');
                const next: MaterialLibraryConfig = {
                    ...cur,
                    activeExtractionPresetId: id,
                };
                settingsStore.set('materialConfig', next);
                this.materialConfigSignal.value = next;
            },
            evaluateDirtyFields: evaluatePresetDataDirty,
            onPresetApplied: () => {
                const cur = settingsStore.get('materialConfig');
                const active = this.extractionController.currentPreset.value;
                if (active && cur.activeExtractionPresetId !== active.id) {
                    const next: MaterialLibraryConfig = {
                        ...cur,
                        activeExtractionPresetId: active.id,
                    };
                    settingsStore.set('materialConfig', next);
                    this.materialConfigSignal.value = next;
                }
            },
        });

        this.formatController = new PresetController<MaterialFormatPresetData>({
            category: 'material_formats',
            idPrefix: 'fmt_',
            promptMessageForNew: '请输入新变量与宏预设名称:',
            defaultNewName: '新变量与宏预设',
            promptMessageForSaveAs: '请输入变量与宏预设另存名称:',
            promptMessageForRename: '请输入新变量与宏预设名称:',
            defaultImportName: '导入变量与宏预设',
            exportFilenamePrefix: 'st-draw-format-macro-',
            minRemainingOnDelete: 1,
            showToast: true,
            defaultTemplate: () => ({
                characterTemplate: DEFAULT_MATERIAL_FORMAT_DATA.characterTemplate,
                outfitTemplate: DEFAULT_MATERIAL_FORMAT_DATA.outfitTemplate,
                macroTemplate: DEFAULT_MATERIAL_FORMAT_DATA.macroTemplate,
                characterMacros: [],
                outfitMacros: [],
            }),
            getActiveId: () =>
                settingsStore.get('materialConfig')?.activeFormatPresetId ||
                'material_format_default',
            setActiveId: (id) => {
                const cur = settingsStore.get('materialConfig');
                const next: MaterialLibraryConfig = {
                    ...cur,
                    activeFormatPresetId: id,
                };
                settingsStore.set('materialConfig', next);
                this.materialConfigSignal.value = next;
                void promptInjector.scheduleSyncToHost();
            },
            canPerformAction: (action, draft) => {
                if (action === 'save' || action === 'saveAs') {
                    const allRules = [
                        ...(draft.characterMacros || []),
                        ...(draft.outfitMacros || []),
                    ];
                    const emptyRule = allRules.find((r) => !r.name || !r.name.trim());
                    if (emptyRule) {
                        return {
                            allowed: false,
                            message:
                                '存在未输入调用名的宏指令，无法保存预设。请填写调用名或删除该条目',
                        };
                    }
                    for (const r of draft.characterMacros || []) {
                        const val = validateMacroKey(
                            r.name,
                            r.id,
                            draft.characterMacros || [],
                            true
                        );
                        if (!val.valid) {
                            return {
                                allowed: false,
                                message: `角色宏「${r.name || '空'}」校验失败: ${val.error || '非法命名'}`,
                            };
                        }
                    }
                    for (const r of draft.outfitMacros || []) {
                        const val = validateMacroKey(
                            r.name,
                            r.id,
                            draft.outfitMacros || [],
                            false
                        );
                        if (!val.valid) {
                            return {
                                allowed: false,
                                message: `服装宏「${r.name || '空'}」校验失败: ${val.error || '非法命名'}`,
                            };
                        }
                    }
                }
                return { allowed: true };
            },
            evaluateDirtyFields: evaluatePresetDataDirty,
            onPresetApplied: () => {
                const cur = settingsStore.get('materialConfig');
                const active = this.formatController.currentPreset.value;
                if (active && cur.activeFormatPresetId !== active.id) {
                    const next: MaterialLibraryConfig = {
                        ...cur,
                        activeFormatPresetId: active.id,
                    };
                    settingsStore.set('materialConfig', next);
                    this.materialConfigSignal.value = next;
                }
                void promptInjector.scheduleSyncToHost();
            },
        });

        this.unlistenSettings = eventBus.on('settings:updated', (data) => {
            if (this.disposed) return;
            if (
                !data.key ||
                data.isReset ||
                data.key === 'materialConfig' ||
                data.keys?.includes('materialConfig')
            ) {
                this.materialConfigSignal.value = settingsStore.get('materialConfig');
            }
            if (!data.key || data.isReset || data.keys?.includes('presets')) {
                for (const ctrl of [
                    this.charController,
                    this.outfitController,
                    this.extractionController,
                    this.formatController,
                ]) {
                    if (!ctrl.isDirty.value) {
                        ctrl.reloadFromStore();
                    }
                }
                this.syncVisibleAvatars();
            } else if (data.key) {
                const ctrlMap: Record<
                    string,
                    | typeof this.charController
                    | typeof this.outfitController
                    | typeof this.extractionController
                    | typeof this.formatController
                > = {
                    'presets.characters': this.charController,
                    'presets.outfits': this.outfitController,
                    'presets.material_extractions': this.extractionController,
                    'presets.material_formats': this.formatController,
                };
                const targetCtrl = ctrlMap[data.key];
                if (targetCtrl) {
                    if (!targetCtrl.isDirty.value) {
                        targetCtrl.reloadFromStore();
                    } else {
                        targetCtrl.refreshPresets();
                    }
                    if (data.key === 'presets.characters' || data.key === 'presets.outfits') {
                        this.syncVisibleAvatars();
                    }
                }
            }
        });

        this.unlistenSessionMaterials = eventBus.on('session-materials:updated', () => {
            if (this.disposed) return;
            this.sessionMaterialSignal.value = sessionMaterialStore.getState();
            this.hasActiveChatSignal.value = sessionMaterialStore.hasHostMetadataBacking();
            this.syncVisibleAvatars();
        });

        this.syncVisibleAvatars();
    }

    public activate(): void {
        if (this.disposed) return;
        for (const ctrl of [
            this.charController,
            this.outfitController,
            this.extractionController,
            this.formatController,
        ]) {
            if (!ctrl.isDirty.value) {
                ctrl.reloadFromStore();
            }
        }
        this.materialConfigSignal.value = settingsStore.get('materialConfig');
        this.sessionMaterialSignal.value = sessionMaterialStore.getState();
        this.hasActiveChatSignal.value = sessionMaterialStore.hasHostMetadataBacking();
        this.syncVisibleAvatars();
    }

    public hasUnsavedChanges(): boolean {
        return (
            this.charController.isDirty.value ||
            this.outfitController.isDirty.value ||
            this.extractionController.isDirty.value ||
            this.formatController.isDirty.value
        );
    }

    public async saveUnsavedChanges(): Promise<boolean> {
        const controllers = [
            this.charController,
            this.outfitController,
            this.extractionController,
            this.formatController,
        ];
        for (const ctrl of controllers) {
            if (ctrl.isDirty.value) {
                let ok = true;
                if (ctrl === this.charController) {
                    ok = await this.handleMaterialToolbarAction('character', 'save');
                } else if (ctrl === this.outfitController) {
                    ok = await this.handleMaterialToolbarAction('outfit', 'save');
                } else {
                    ok = await ctrl.handleAction('save');
                }
                if (!ok) return false;
            }
        }
        this.materialConfigSignal.value = { ...settingsStore.get('materialConfig') };
        void promptInjector.scheduleSyncToHost();
        return true;
    }

    public discardUnsavedChanges(): void {
        const unsavedCharAvatar = this.charController.draftConfig.value?.avatarId || '';
        const baseCharAvatar = this.charController.baselineSnapshot.value?.avatarId || '';
        this.charController.discardDraft();
        if (unsavedCharAvatar && unsavedCharAvatar !== baseCharAvatar) {
            this.avatarService.releaseAvatarIfUnused(unsavedCharAvatar);
        }

        const unsavedOutfitAvatar = this.outfitController.draftConfig.value?.avatarId || '';
        const baseOutfitAvatar = this.outfitController.baselineSnapshot.value?.avatarId || '';
        this.outfitController.discardDraft();
        if (unsavedOutfitAvatar && unsavedOutfitAvatar !== baseOutfitAvatar) {
            this.avatarService.releaseAvatarIfUnused(unsavedOutfitAvatar);
        }

        this.charPartSyntaxErrors.value = {};
        this.outfitPartSyntaxErrors.value = {};
        this.extractionController.discardDraft();
        this.formatController.discardDraft();
    }

    public dispose(): void {
        if (this.disposed) return;
        this.discardUnsavedChanges();
        this.disposed = true;
        this.charController.dispose();
        this.outfitController.dispose();
        this.extractionController.dispose();
        this.formatController.dispose();
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.unlistenSessionMaterials) {
            this.unlistenSessionMaterials();
            this.unlistenSessionMaterials = null;
        }
        this.avatarService.dispose();
    }

    // 参考图管理委托
    public syncVisibleAvatars(): void {
        this.avatarService.syncVisibleAvatars();
    }

    public ensureAvatarLoaded(avatarId: string): void {
        this.avatarService.ensureAvatarLoaded(avatarId);
    }

    public pruneAvatarPool(avatarId: string): void {
        this.avatarService.pruneAvatarPoolIfUnused(avatarId);
    }

    public releaseUnusedAvatar(avatarId: string): void {
        this.avatarService.releaseAvatarIfUnused(avatarId);
    }

    public async uploadStandaloneAvatar(file: File): Promise<string> {
        return this.avatarService.uploadStandaloneAvatar(file);
    }

    public async uploadAvatar(kind: 'character' | 'outfit', file: File): Promise<string> {
        return this.avatarService.uploadDraftAvatar(kind, file);
    }

    public removeDraftAvatar(kind: 'character' | 'outfit'): void {
        this.avatarService.removeDraftAvatar(kind);
    }

    // 会话素材管理委托
    public hasActiveChatSession(): boolean {
        return this.sessionController.hasActiveChatSession();
    }

    public updateSessionMaterialConfig(patch: { scanDepth?: number }): void {
        this.sessionController.updateConfig(patch);
    }

    public updateSessionMaterialRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ): void {
        this.sessionController.updateRule(kind, materialId, patch);
    }

    public async importGlobalPresetToSession(
        kind: 'character' | 'outfit',
        globalId: string
    ): Promise<void> {
        await this.sessionController.importGlobalPreset(kind, globalId);
    }

    public async saveSessionMaterialItem(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>
    ): Promise<boolean> {
        return this.sessionController.saveItem(kind, item);
    }

    public async exportSessionMaterialDraftToGlobal(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>,
        targetGlobalId?: string
    ): Promise<boolean> {
        return this.sessionController.exportDraftToGlobal(kind, item, targetGlobalId);
    }

    public async exportSessionMaterialToGlobal(
        kind: 'character' | 'outfit',
        sessionId: string
    ): Promise<void> {
        await this.sessionController.exportToGlobal(kind, sessionId);
    }

    public async deleteSessionOnlyMaterial(
        kind: 'character' | 'outfit',
        sessionId: string
    ): Promise<void> {
        await this.sessionController.deleteSessionOnly(kind, sessionId);
    }

    private reloadGlobalControllers(): void {
        if (!this.charController.isDirty.value) this.charController.reloadFromStore();
        else this.charController.refreshPresets();
        if (!this.outfitController.isDirty.value) this.outfitController.reloadFromStore();
        else this.outfitController.refreshPresets();
    }

    private createTransferDeps(): MaterialTransferDeps {
        return {
            charController: this.charController,
            outfitController: this.outfitController,
            isDisposed: () => this.disposed,
            ensureAvatarLoaded: (avatarId) => this.avatarService.ensureAvatarLoaded(avatarId),
            releaseAvatarIfUnused: (avatarId) =>
                this.avatarService.releaseAvatarIfUnused(avatarId),
        };
    }

    public async handleMaterialToolbarAction(
        kind: 'character' | 'outfit',
        action: PresetActionType,
        targetId?: string,
        onExportPayload?: (payload: Record<string, unknown>, filename: string) => void
    ): Promise<boolean> {
        const ctrl = kind === 'character' ? this.charController : this.outfitController;
        const transferDeps = this.createTransferDeps();

        if (action === 'export') {
            return exportSingleMaterialPreset(transferDeps, kind, onExportPayload);
        }

        if (action === 'exportAll') {
            return exportAllMaterialPresets(transferDeps, kind);
        }

        if (action === 'save' || action === 'saveAs') {
            const liveErrs =
                kind === 'character'
                    ? this.charPartSyntaxErrors.value
                    : this.outfitPartSyntaxErrors.value;
            const rawErrs = validateMaterialPartsMap(
                kind,
                (ctrl.draftConfig.value?.parts || {}) as Record<string, string>
            );
            if (Object.keys(liveErrs).length > 0 || Object.keys(rawErrs).length > 0) {
                Toast.show('存在部位标签格式错误，请先修正红色高亮字段后保存', {
                    level: 'warning',
                });
                return false;
            }
        }

        if (action === 'saveAs') {
            return saveAsMaterialPreset(transferDeps, kind);
        }

        if (action === 'save') {
            const oldBaselineAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            const prevCurrentPreset = ctrl.currentPreset.value;
            const trimmedDraftName = (ctrl.draftConfig.value?.name || '').trim();
            if (!trimmedDraftName) {
                Toast.show(
                    kind === 'character' ? '角色名称不能为空' : '服装名称不能为空',
                    { level: 'warning' }
                );
                return false;
            }
            const activeId = targetId || ctrl.activePresetId.value;
            const duplicate = ctrl
                .fetchPresetsList()
                .some(
                    (p) =>
                        p.id !== activeId &&
                        normalizePresetNameKey(p.name) === normalizePresetNameKey(trimmedDraftName)
                );
            if (duplicate) {
                Toast.show('预设名称已存在，请修改名称后再保存', { level: 'warning' });
                return false;
            }
            if (prevCurrentPreset) {
                ctrl.currentPreset.value = {
                    ...prevCurrentPreset,
                    name: trimmedDraftName,
                };
            }
            const ok = await ctrl.handleAction('save', targetId);
            if (!ok) {
                ctrl.currentPreset.value = prevCurrentPreset;
                return false;
            }
            const currentAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            if (oldBaselineAvatar && oldBaselineAvatar !== currentAvatar) {
                this.avatarService.pruneAvatarPoolIfUnused(oldBaselineAvatar);
            }
            return true;
        }

        if (action === 'new' || action === 'reset') {
            const unsavedAvatar = ctrl.draftConfig.value?.avatarId || '';
            const baseAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            const ok = await ctrl.handleAction(action, targetId);
            if (!ok) return false;
            if (unsavedAvatar && unsavedAvatar !== baseAvatar) {
                this.avatarService.releaseAvatarIfUnused(unsavedAvatar);
            }
            if (action === 'new') {
                ctrl.reloadFromStore();
            }
            return true;
        }

        if (action === 'rename') {
            const wasDirty = ctrl.isDirty.value;
            const ok = await ctrl.handleAction('rename', targetId);
            if (!ok) return false;
            const renamed = ctrl.currentPreset.value;
            if (renamed) {
                if (wasDirty) {
                    ctrl.baselineSnapshot.value = {
                        ...ctrl.baselineSnapshot.value,
                        name: renamed.name,
                    };
                    ctrl.draftConfig.value = {
                        ...ctrl.draftConfig.value,
                        name: renamed.name,
                    };
                } else {
                    ctrl.reloadFromStore();
                }
            }
            return true;
        }

        if (action === 'select') {
            const unsavedAvatar = ctrl.draftConfig.value?.avatarId || '';
            const baseAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            const ok = await ctrl.handleAction('select', targetId);
            if (!ok) return false;
            if (unsavedAvatar && unsavedAvatar !== baseAvatar) {
                this.avatarService.releaseAvatarIfUnused(unsavedAvatar);
            }
            this.syncVisibleAvatars();
            return true;
        }

        if (action === 'delete') {
            const cur = ctrl.currentPreset.value;
            const targetPreset = targetId
                ? ctrl.fetchPresetsList().find((p) => p.id === targetId) ?? cur
                : cur;
            const deletedAvatar = targetPreset?.data?.avatarId || '';
            const ok = await ctrl.handleAction('delete', targetId);
            if (!ok) return false;
            if (deletedAvatar) {
                this.avatarService.pruneAvatarPoolIfUnused(deletedAvatar);
            }
            void promptInjector.scheduleSyncToHost();
            return true;
        }

        return await ctrl.handleAction(action, targetId);
    }

    public async importMaterialJson(
        kind: 'character' | 'outfit',
        rawJsonText: string,
        fallbackFileName?: string
    ): Promise<void> {
        await importSingleMaterialJson(
            this.createTransferDeps(),
            kind,
            rawJsonText,
            fallbackFileName
        );
    }

    public async handleMaterialImportFiles(
        kind: 'character' | 'outfit',
        files: File[]
    ): Promise<void> {
        await importMaterialPresetFiles(this.createTransferDeps(), kind, files);
    }

    public updateMacroRules(kind: 'character' | 'outfit', rules: MaterialMacroRule[]): void {
        this.formatController.patchDraft({
            [kind === 'character' ? 'characterMacros' : 'outfitMacros']: rules,
        });
    }
}
