/**
 * 素材管理选项卡无 DOM 状态模型 (MaterialsState)。
 */

import { signal } from '@preact/signals';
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
import {
    PresetController,
    evaluatePresetDataDirty,
} from './preset-controller';
import { resolveUniquePresetName } from './preset-crud-ops';
import {
    buildPresetBundlePayload,
    normalizePresetNameKey,
    parsePresetBatchJson,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
    validatePresetPayloadForCategory,
} from '../../domain';
import { presetTransferService } from '../../pipeline/preset-transfer-service';
import {
    getResolvedSessionMaterials,
    sessionMaterialStore,
    settingsStore,
    type ImportGlobalToSessionResult,
} from '../../store';
import { eventBus } from '../../util/event-bus';
import {
    createBlobObjectUrl,
    downloadJsonFile,
    readFileAsText,
    revokeBlobObjectUrl,
} from '../../util/browser-io';
import {
    attachEmbeddedAvatarToData,
    importEmbeddedAvatarFromData,
    materialImageStorage,
} from '../../store/material-image-storage';
import {
    DEFAULT_MATERIAL_EXTRACTION_CONFIG,
    DEFAULT_MATERIAL_FORMAT_DATA,
    createEmptyCharacterData,
    createEmptyOutfitData,
    normalizeCharacterData,
    normalizeOutfitData,
    validateMacroKey,
    resolveOutfitIdsFromRefs,
    validateMaterialPartsMap,
} from '../../pipeline/material-definitions';
import { promptInjector } from '../../pipeline/prompt-injector';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';

export type MaterialsSubTab =
    | 'characters'
    | 'outfits'
    | 'activation'
    | 'extraction'
    | 'format';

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
    public readonly avatarUrlsSignal = signal<Record<string, string>>({});
    public readonly charPartSyntaxErrors = signal<Record<string, string>>({});
    public readonly outfitPartSyntaxErrors = signal<Record<string, string>>({});

    private disposed = false;
    private readonly avatarObjectUrls = new Map<string, string>();
    private readonly pendingAvatarLoads = new Set<string>();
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
            evaluateDirtyFields: evaluatePresetDataDirty,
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
            evaluateDirtyFields: evaluatePresetDataDirty,
            onPresetApplied: () => {
                this.syncVisibleAvatars();
                void promptInjector.scheduleSyncToHost();
            },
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
                            message: '存在未输入调用名的宏指令，无法保存预设。请填写调用名或删除该条目',
                        };
                    }
                    for (const r of draft.characterMacros || []) {
                        const val = validateMacroKey(r.name, r.id, draft.characterMacros || [], true);
                        if (!val.valid) {
                            return {
                                allowed: false,
                                message: `角色宏「${r.name || '空'}」校验失败: ${val.error || '非法命名'}`,
                            };
                        }
                    }
                    for (const r of draft.outfitMacros || []) {
                        const val = validateMacroKey(r.name, r.id, draft.outfitMacros || [], false);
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
            this.releaseAvatarIfUnused(unsavedCharAvatar);
        }

        const unsavedOutfitAvatar = this.outfitController.draftConfig.value?.avatarId || '';
        const baseOutfitAvatar = this.outfitController.baselineSnapshot.value?.avatarId || '';
        this.outfitController.discardDraft();
        if (unsavedOutfitAvatar && unsavedOutfitAvatar !== baseOutfitAvatar) {
            this.releaseAvatarIfUnused(unsavedOutfitAvatar);
        }

        this.charPartSyntaxErrors.value = {};
        this.outfitPartSyntaxErrors.value = {};
        this.extractionController.discardDraft();
        this.formatController.discardDraft();
    }

    public dispose(): void {
        if (this.disposed) return;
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
        for (const url of this.avatarObjectUrls.values()) {
            revokeBlobObjectUrl(url);
        }
        this.avatarObjectUrls.clear();
        this.pendingAvatarLoads.clear();
        this.avatarUrlsSignal.value = {};
    }

    public syncVisibleAvatars(): void {
        if (this.disposed) return;
        const ids = new Set<string>();
        const charDraftAvatar = this.charController.draftConfig.value?.avatarId;
        const outfitDraftAvatar = this.outfitController.draftConfig.value?.avatarId;
        if (charDraftAvatar) ids.add(charDraftAvatar);
        if (outfitDraftAvatar) ids.add(outfitDraftAvatar);

        for (const c of this.charController.presets.value) {
            if (c.data?.avatarId) ids.add(c.data.avatarId);
        }
        for (const o of this.outfitController.presets.value) {
            if (o.data?.avatarId) ids.add(o.data.avatarId);
        }
        for (const sessionAvatarId of sessionMaterialStore.collectReferencedAvatarIds()) {
            ids.add(sessionAvatarId);
        }

        for (const id of ids) {
            this.ensureAvatarLoaded(id);
        }
    }

    private hasAvatarReference(cleanId: string): boolean {
        const inCharPresets = settingsStore
            .getPresets<CharacterPresetData>('characters')
            .some((p) => p.data?.avatarId === cleanId);
        const inOutfitPresets = settingsStore
            .getPresets<OutfitPresetData>('outfits')
            .some((p) => p.data?.avatarId === cleanId);
        const inSession = sessionMaterialStore.collectReferencedAvatarIds().has(cleanId);
        const inDrafts =
            this.charController.draftConfig.value?.avatarId === cleanId ||
            this.outfitController.draftConfig.value?.avatarId === cleanId;
        return inCharPresets || inOutfitPresets || inSession || inDrafts;
    }

    public ensureAvatarLoaded(avatarId: string): void {
        const cleanId = (avatarId || '').trim();
        if (
            !cleanId ||
            this.disposed ||
            this.avatarObjectUrls.has(cleanId) ||
            this.pendingAvatarLoads.has(cleanId)
        ) {
            return;
        }
        this.pendingAvatarLoads.add(cleanId);
        void materialImageStorage
            .getAvatarBlob(cleanId)
            .then((blob) => {
                if (this.disposed || !blob || !this.hasAvatarReference(cleanId)) {
                    return;
                }
                if (this.avatarObjectUrls.has(cleanId)) {
                    return;
                }
                const objUrl = createBlobObjectUrl(blob);
                if (!objUrl) {
                    return;
                }
                this.avatarObjectUrls.set(cleanId, objUrl);
                this.avatarUrlsSignal.value = {
                    ...this.avatarUrlsSignal.value,
                    [cleanId]: objUrl,
                };
            })
            .catch(() => undefined)
            .finally(() => {
                this.pendingAvatarLoads.delete(cleanId);
            });
    }

    public releaseUnusedAvatar(avatarId: string): void {
        this.releaseAvatarIfUnused(avatarId);
    }

    public async uploadStandaloneAvatar(file: File): Promise<string> {
        const newAvatarId = await materialImageStorage.saveAvatar(file);
        this.ensureAvatarLoaded(newAvatarId);
        return newAvatarId;
    }

    private releaseAvatarIfUnused(avatarId: string): void {
        const cleanId = (avatarId || '').trim();
        if (!cleanId || this.hasAvatarReference(cleanId)) {
            return;
        }

        const existingUrl = this.avatarObjectUrls.get(cleanId);
        if (existingUrl) {
            revokeBlobObjectUrl(existingUrl);
            this.avatarObjectUrls.delete(cleanId);
            const nextMap = { ...this.avatarUrlsSignal.value };
            delete nextMap[cleanId];
            this.avatarUrlsSignal.value = nextMap;
        }
        void materialImageStorage.deleteAvatar(cleanId);
    }

    public async uploadAvatar(kind: 'character' | 'outfit', file: File): Promise<string> {
        const ctrl = kind === 'character' ? this.charController : this.outfitController;
        const previousDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
        const baselineAvatar = ctrl.baselineSnapshot.value?.avatarId || '';

        const newAvatarId = await materialImageStorage.saveAvatar(file);
        ctrl.updateDraft('avatarId', newAvatarId);
        this.ensureAvatarLoaded(newAvatarId);

        if (previousDraftAvatar && previousDraftAvatar !== baselineAvatar) {
            this.releaseAvatarIfUnused(previousDraftAvatar);
        }
        return newAvatarId;
    }

    public removeDraftAvatar(kind: 'character' | 'outfit'): void {
        const ctrl = kind === 'character' ? this.charController : this.outfitController;
        const previousDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
        const baselineAvatar = ctrl.baselineSnapshot.value?.avatarId || '';

        ctrl.updateDraft('avatarId', '');
        if (previousDraftAvatar && previousDraftAvatar !== baselineAvatar) {
            this.releaseAvatarIfUnused(previousDraftAvatar);
        }
    }

    private generateUniqueMaterialId(kind: 'character' | 'outfit'): string {
        const category = kind === 'character' ? 'characters' : 'outfits';
        const prefix = kind === 'character' ? 'char_' : 'outfit_';
        const existingIds = new Set(settingsStore.getPresets(category).map((p) => p.id));
        const stamp = Date.now().toString(36);
        let candidate = `${prefix}${stamp}`;
        let seq = 1;
        while (existingIds.has(candidate)) {
            candidate = `${prefix}${stamp}_${seq++}`;
        }
        return candidate;
    }

    public hasActiveChatSession(): boolean {
        return sessionMaterialStore.hasHostMetadataBacking();
    }

    public updateSessionMaterialConfig(patch: { scanDepth?: number }): void {
        sessionMaterialStore.updateConfig(patch);
        void promptInjector.scheduleSyncToHost();
    }

    public updateSessionMaterialRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ): void {
        sessionMaterialStore.setRule(kind, materialId, patch);
        void promptInjector.scheduleSyncToHost();
    }

    public async importGlobalPresetToSession(
        kind: 'character' | 'outfit',
        globalId: string
    ): Promise<void> {
        const res = await importGlobalPresetToSessionWithPrompt(kind, globalId);
        if (res && !this.disposed) {
            this.syncVisibleAvatars();
        }
    }

    public async saveSessionMaterialItem(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>
    ): Promise<boolean> {
        const cleanName = (item.name || item.data?.name || '').trim();
        if (!cleanName) {
            Toast.show(kind === 'character' ? '角色名称不能为空' : '服装名称不能为空', {
                level: 'warning',
            });
            return false;
        }

        const cur = sessionMaterialStore.getState();
        const existingMap = kind === 'character' ? cur.sessionCharacters : cur.sessionOutfits;
        const nameKey = normalizePresetNameKey(cleanName);
        const dup = Object.values(existingMap).some(
            (p) =>
                p.id !== item.id &&
                normalizePresetNameKey(p.name || p.data?.name || '') === nameKey
        );
        if (dup) {
            Toast.show(
                kind === 'character' ? '当前会话已存在同名角色' : '当前会话已存在同名服装',
                { level: 'warning' }
            );
            return false;
        }

        const prevAvatarId = (item.id && existingMap[item.id]?.data?.avatarId) || '';
        let preparedItem = item;
        if (kind === 'character') {
            preparedItem = this.ensureSessionBoundOutfitsImported(
                item as PresetItem<CharacterPresetData>
            );
        }

        const saved = sessionMaterialStore.upsertSessionMaterial(kind, preparedItem);
        const nextAvatarId = saved.data?.avatarId || '';
        if (prevAvatarId && prevAvatarId !== nextAvatarId) {
            this.releaseAvatarIfUnused(prevAvatarId);
        }
        if (nextAvatarId) {
            this.ensureAvatarLoaded(nextAvatarId);
        }
        void promptInjector.scheduleSyncToHost();
        Toast.show(
            item.id
                ? `已保存当前会话档案「${saved.name}」`
                : `已在当前会话新建档案「${saved.name}」`,
            { level: 'success' }
        );
        return true;
    }

    private ensureSessionBoundOutfitsImported(
        charItem: PresetItem<CharacterPresetData>
    ): PresetItem<CharacterPresetData> {
        const boundIds = charItem.data?.boundOutfitIds || [];
        if (boundIds.length === 0) {
            return charItem;
        }
        const sessionOutfits = sessionMaterialStore.getState().sessionOutfits;
        const globalOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
        const nextBound: string[] = [];
        for (const rawId of boundIds) {
            const cleanBid = (rawId || '').trim();
            if (!cleanBid) continue;
            if (cleanBid in sessionOutfits) {
                if (!nextBound.includes(cleanBid)) nextBound.push(cleanBid);
                continue;
            }
            if (globalOutfits.some((o) => o.id === cleanBid)) {
                const imported = sessionMaterialStore.importGlobalToSession('outfit', cleanBid, {
                    enable: false,
                });
                if (imported && !nextBound.includes(imported.sessionId)) {
                    nextBound.push(imported.sessionId);
                }
            }
        }
        return {
            ...charItem,
            data: {
                ...charItem.data,
                boundOutfitIds: nextBound,
            },
        };
    }

    public async exportSessionMaterialDraftToGlobal(
        kind: 'character' | 'outfit',
        item: PresetItem<CharacterPresetData | OutfitPresetData>,
        targetGlobalId?: string
    ): Promise<boolean> {
        const savedOk = await this.saveSessionMaterialItem(kind, item);
        if (!savedOk) return false;
        const sessionId =
            item.id ||
            getResolvedSessionMaterials(sessionMaterialStore.getState())[
                kind === 'character' ? 'characters' : 'outfits'
            ].find(
                (entry) =>
                    normalizePresetNameKey(entry.item.name) ===
                    normalizePresetNameKey(item.name)
            )?.id;
        if (!sessionId) return false;

        const res = sessionMaterialStore.exportSessionToGlobal(kind, sessionId, {
            mode: targetGlobalId ? 'overwrite' : 'save_as_new',
            targetGlobalId,
        });
        if (!res) return false;
        this.reloadGlobalControllers();
        Toast.show(
            res.mode === 'updated'
                ? `已覆盖全局预设「${res.name}」`
                : `已另存为全局预设「${res.name}」`,
            { level: 'success' }
        );
        return true;
    }

    public async exportSessionMaterialToGlobal(
        kind: 'character' | 'outfit',
        sessionId: string
    ): Promise<void> {
        const cur = sessionMaterialStore.getState();
        const sessionItem =
            kind === 'character' ? cur.sessionCharacters[sessionId] : cur.sessionOutfits[sessionId];
        if (!sessionItem) return;

        const linkedGlobalId = cur.syncMeta?.[`${kind}:${sessionId}`]?.globalId;
        const globalList =
            kind === 'character'
                ? settingsStore.getPresets<CharacterPresetData>('characters')
                : settingsStore.getPresets<OutfitPresetData>('outfits');
        const linkedGlobal = linkedGlobalId
            ? globalList.find((g) => g.id === linkedGlobalId)
            : undefined;

        let mode: 'overwrite' | 'save_as_new' = 'save_as_new';
        if (linkedGlobal) {
            const choice = await ConfirmDialog.choose({
                title: '导出至全局预设库',
                message: `当前会话档案曾自全局预设「${linkedGlobal.name}」导入，您希望如何保存至全局预设库？`,
                primaryText: `覆盖「${linkedGlobal.name}」`,
                secondaryText: '另存为新预设',
                cancelText: '取消',
            });
            if (choice === null || this.disposed) return;
            mode = choice === 'primary' ? 'overwrite' : 'save_as_new';
        }

        const res = sessionMaterialStore.exportSessionToGlobal(kind, sessionId, { mode });
        if (!res || this.disposed) return;
        this.reloadGlobalControllers();
        Toast.show(
            res.mode === 'updated'
                ? `已覆盖全局预设「${res.name}」`
                : `已导出至全局预设库「${res.name}」`,
            { level: 'success' }
        );
    }

    private reloadGlobalControllers(): void {
        if (!this.charController.isDirty.value) this.charController.reloadFromStore();
        else this.charController.refreshPresets();
        if (!this.outfitController.isDirty.value) this.outfitController.reloadFromStore();
        else this.outfitController.refreshPresets();
    }

    public async deleteSessionOnlyMaterial(
        kind: 'character' | 'outfit',
        sessionId: string
    ): Promise<void> {
        const cur = sessionMaterialStore.getState();
        const entry =
            kind === 'character'
                ? cur.sessionCharacters[sessionId]
                : cur.sessionOutfits[sessionId];
        if (!entry) return;

        const boundOwners =
            kind === 'outfit'
                ? Object.values(cur.sessionCharacters)
                      .filter((c) => (c.data?.boundOutfitIds || []).some((id) => id.trim() === sessionId))
                      .map((c) => c.name)
                : [];
        const boundHint =
            boundOwners.length > 0
                ? `\n同时将解除「${boundOwners.join('、')}」对该服装的绑定。`
                : '';

        const confirmed = await ConfirmDialog.confirm({
            title: kind === 'character' ? '从当前会话移除角色' : '从当前会话移除服装',
            message: `确定从当前聊天会话移除「${entry.name || sessionId}」吗？仅影响当前会话，不影响全局预设库。${boundHint}`,
            confirmText: '移除',
            isDanger: true,
        });
        if (!confirmed || this.disposed) return;

        const removedAvatarId = entry.data?.avatarId || '';
        if (sessionMaterialStore.deleteSessionMaterial(kind, sessionId)) {
            if (removedAvatarId) {
                this.releaseAvatarIfUnused(removedAvatarId);
            }
            void promptInjector.scheduleSyncToHost();
            Toast.show('已从当前会话移除该档案', { level: 'info' });
        }
    }

    public async handleMaterialToolbarAction(
        kind: 'character' | 'outfit',
        action: PresetActionType,
        targetId?: string,
        onExportPayload?: (payload: Record<string, unknown>, filename: string) => void
    ): Promise<boolean> {

        const ctrl = kind === 'character' ? this.charController : this.outfitController;

        if (action === 'export') {
            const cur = ctrl.currentPreset.value;
            if (!cur) return false;
            const exportItem = structuredClone(cur) as unknown as Record<string, unknown>;
            const exportData = await attachEmbeddedAvatarToData(
                structuredClone(ctrl.draftConfig.value) as unknown as Record<string, unknown>
            );
            if (this.disposed) return false;
            exportItem.data = exportData;
            const prefix = kind === 'character' ? 'st-draw-character-' : 'st-draw-outfit-';
            const safeName = (cur.name || cur.id).replace(/\s+/g, '_');
            const filename = `${prefix}${safeName}.json`;

            onExportPayload?.(exportItem, filename);

            downloadJsonFile(filename, exportItem);
            return true;
        }

        if (action === 'exportAll') {
            const list = ctrl.fetchPresetsList();
            if (list.length === 0) {
                Toast.show(`当前没有可导出的${kind === 'character' ? '角色' : '服装'}预设`, {
                    level: 'warning',
                });
                return false;
            }
            const exportedPresets = await Promise.all(
                list.map(async (item) => ({
                    ...item,
                    data: await attachEmbeddedAvatarToData(
                        structuredClone(item.data) as unknown as Record<string, unknown>
                    ),
                }))
            );
            if (this.disposed) return false;
            const category = kind === 'character' ? 'characters' : 'outfits';
            const bundle = buildPresetBundlePayload(category, exportedPresets);
            const prefix = kind === 'character' ? 'st-draw-character-' : 'st-draw-outfit-';
            downloadJsonFile(`${prefix}all_${list.length}.json`, bundle);
            Toast.show(`已批量导出 ${list.length} 项预设`, { level: 'success' });
            return true;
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
            const cur = ctrl.currentPreset.value;
            const list = ctrl.fetchPresetsList();
            const existingNames = new Set(list.map((p) => normalizePresetNameKey(p.name)));
            const targetName = await ConfirmDialog.prompt({
                title: '新建 / 另存为预设',
                message: kind === 'character' ? '请输入角色名称:' : '请输入服装名称:',
                defaultValue: cur
                    ? `${cur.name || '档案'} (副本)`
                    : kind === 'character'
                      ? '新角色档案'
                      : '新服装档案',
                placeholder: '请输入唯一的预设名称',
                validator: (val) =>
                    existingNames.has(normalizePresetNameKey(val))
                        ? '预设名称已存在，请换一个名称'
                        : null,
            });
            if (!targetName || !targetName.trim()) return false;

            const cleanName = targetName.trim();
            const clonedData = structuredClone(ctrl.draftConfig.value);
            clonedData.name = cleanName;

            if (clonedData.avatarId) {
                const blob = await materialImageStorage.getAvatarBlob(clonedData.avatarId);
                if (blob) {
                    clonedData.avatarId = await materialImageStorage.saveAvatar(blob);
                } else {
                    clonedData.avatarId = '';
                }
            }

            try {
                const newId = this.generateUniqueMaterialId(kind);
                if (kind === 'character') {
                    const charData = clonedData as CharacterPresetData;
                    settingsStore.savePreset('characters', {
                        id: newId,
                        name: cleanName,
                        description: charData.description,
                        data: charData,
                        updatedAt: Date.now(),
                    });
                } else {
                    const outfitData = clonedData as OutfitPresetData;
                    settingsStore.savePreset('outfits', {
                        id: newId,
                        name: cleanName,
                        description: outfitData.description,
                        data: outfitData,
                        updatedAt: Date.now(),
                    });
                }
                ctrl.applyActivePreset(newId);
                Toast.show(`已另存预设: ${cleanName}`, { level: 'success' });
                return true;
            } catch (err: unknown) {
                reportRuntimeError(
                    '[MaterialsState] 另存预设失败:',
                    '另存预设失败，请前往「日志与统计」查看详情',
                    err
                );
                return false;
            }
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
                this.releaseAvatarIfUnused(oldBaselineAvatar);
            }
            return true;
        }

        if (action === 'new') {
            const unsavedAvatar = ctrl.draftConfig.value?.avatarId || '';
            const baseAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            const ok = await ctrl.handleAction('new', targetId);
            if (!ok) return false;
            if (unsavedAvatar && unsavedAvatar !== baseAvatar) {
                this.releaseAvatarIfUnused(unsavedAvatar);
            }
            ctrl.reloadFromStore();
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
                this.releaseAvatarIfUnused(unsavedAvatar);
            }
            this.syncVisibleAvatars();
            return true;
        }

        if (action === 'reset') {
            const unsavedAvatar = ctrl.draftConfig.value?.avatarId || '';
            const baseAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
            const ok = await ctrl.handleAction('reset', targetId);
            if (!ok) return false;
            if (unsavedAvatar && unsavedAvatar !== baseAvatar) {
                this.releaseAvatarIfUnused(unsavedAvatar);
            }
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
                this.releaseAvatarIfUnused(deletedAvatar);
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
        if (this.disposed) return;
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(rawJsonText) as Record<string, unknown>;
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            throw new Error(`文件内容非有效 JSON 格式: ${message}`);
        }
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            !parsed.data ||
            typeof parsed.data !== 'object' ||
            Array.isArray(parsed.data)
        ) {
            throw new Error('预设文件格式错误：缺少有效的 data 对象');
        }

        const rawData = sanitizeImportedObject(parsed.data as Record<string, unknown>);
        const validationError = validatePresetPayloadForCategory(
            kind === 'character' ? 'characters' : 'outfits',
            rawData
        );
        if (validationError) {
            throw new Error(validationError);
        }

        const ctrl = kind === 'character' ? this.charController : this.outfitController;
        if (ctrl.isDirty.value) {
            const confirmed = await ConfirmDialog.confirm({
                title: '导入预设确认',
                message:
                    '当前档案存在未保存的修改，导入并切换新档案将放弃当前未保存修改。是否确定继续导入？',
            });
            if (!confirmed || this.disposed) return;
        }

        const list = ctrl.fetchPresetsList();
        const existingNames = new Set(list.map((p) => normalizePresetNameKey(p.name)));
        const cleanFileBase = stripJsonExtension(fallbackFileName);
        const fallbackName = kind === 'character' ? '导入角色' : '导入服装';
        const baseName =
            (typeof parsed.name === 'string' && parsed.name.trim()) ||
            (typeof rawData.name === 'string' && rawData.name.trim()) ||
            cleanFileBase ||
            fallbackName;

        const finalName = await resolveUniquePresetName(baseName, existingNames, fallbackName);
        if (!finalName || this.disposed) return;

        const avatarRes = await importEmbeddedAvatarFromData(rawData, () => this.disposed);
        if (avatarRes.aborted) return;
        const resolvedAvatarId = avatarRes.avatarId;

        const unsavedDraftAvatar = ctrl.draftConfig.value?.avatarId || '';
        const baseDraftAvatar = ctrl.baselineSnapshot.value?.avatarId || '';
        const newId = this.generateUniqueMaterialId(kind);
        try {
            if (kind === 'character') {
                const baseCharData = normalizeCharacterData({
                    ...rawData,
                    name: finalName,
                    avatarId: resolvedAvatarId,
                });
                const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                const charData: CharacterPresetData = {
                    ...baseCharData,
                    boundOutfitIds: resolveOutfitIdsFromRefs(
                        baseCharData.boundOutfitIds,
                        existingOutfits
                    ),
                };
                settingsStore.savePreset('characters', {
                    id: newId,
                    name: finalName,
                    description: charData.description,
                    data: charData,
                    updatedAt: Date.now(),
                });
                this.charController.applyActivePreset(newId);
            } else {
                const outfitData = normalizeOutfitData({
                    ...rawData,
                    name: finalName,
                    avatarId: resolvedAvatarId,
                });
                settingsStore.savePreset('outfits', {
                    id: newId,
                    name: finalName,
                    description: outfitData.description,
                    data: outfitData,
                    updatedAt: Date.now(),
                });
                this.outfitController.applyActivePreset(newId);
            }
        } catch (err: unknown) {
            if (resolvedAvatarId) {
                void materialImageStorage.deleteAvatar(resolvedAvatarId);
            }
            reportRuntimeError(
                '[MaterialsState] 导入预设保存失败:',
                '导入预设保存失败，请前往「日志与统计」查看详情',
                err
            );
            return;
        }

        if (unsavedDraftAvatar && unsavedDraftAvatar !== baseDraftAvatar) {
            this.releaseAvatarIfUnused(unsavedDraftAvatar);
        }
        if (resolvedAvatarId) {
            this.ensureAvatarLoaded(resolvedAvatarId);
        }
        void promptInjector.scheduleSyncToHost();
        Toast.show(`已成功导入预设: ${finalName}`, { level: 'success' });
    }

    public async handleMaterialImportFiles(
        kind: 'character' | 'outfit',
        files: File[]
    ): Promise<void> {
        if (this.disposed || files.length === 0) return;

        if (files.length === 1) {
            try {
                const rawText = await readFileAsText(files[0]);
                if (this.disposed) return;
                const parsed: unknown = JSON.parse(rawText);
                const isBundle =
                    Array.isArray(parsed) ||
                    (Boolean(parsed) &&
                        typeof parsed === 'object' &&
                        Array.isArray((parsed as Record<string, unknown>).presets));
                if (!isBundle) {
                    await this.importMaterialJson(kind, rawText, files[0].name);
                    return;
                }
            } catch (err: unknown) {
                if (this.disposed) return;
                reportRuntimeError(
                    '[MaterialsState] 导入预设解析失败:',
                    '导入解析失败，请检查文件格式或在日志查看详情',
                    err
                );
                return;
            }
        }

        const ctrl = kind === 'character' ? this.charController : this.outfitController;
        const existingNames = new Set(
            ctrl.fetchPresetsList().map((p) => normalizePresetNameKey(p.name))
        );
        const fallbackName = kind === 'character' ? '导入角色' : '导入服装';
        let lastAvatarId = '';

        const result = await presetTransferService.importFiles<Record<string, unknown>>({
            files,
            existingNames,
            fallbackName,
            logTag: '[MaterialsState]',
            isDisposed: () => this.disposed,
            isDirty: () => ctrl.isDirty.value,
            confirmOverwrite: () =>
                ConfirmDialog.confirm({
                    title: '导入预设确认',
                    message:
                        '当前档案存在未保存的修改，导入并切换新档案将放弃当前未保存修改。是否确定继续导入？',
                }),
            parseFile: (rawText, file) => {
                const { candidates, skippedErrors } = parsePresetBatchJson(rawText, file.name);
                return {
                    candidates: candidates.map((candidate) => ({
                        name:
                            candidate.name ||
                            (typeof candidate.data.name === 'string' ? candidate.data.name : '') ||
                            fallbackName,
                        data: candidate.data,
                    })),
                    skippedErrors,
                };
            },
            validateCandidate: (candidate) =>
                validatePresetPayloadError(
                    kind === 'character' ? 'characters' : 'outfits',
                    candidate.data
                ),
            commitItem: async (candidate, finalName) => {
                const rawData = { ...candidate.data };
                const avatarRes = await importEmbeddedAvatarFromData(rawData, () => this.disposed);
                if (avatarRes.aborted) return;
                const resolvedAvatarId = avatarRes.avatarId;

                const newId = this.generateUniqueMaterialId(kind);
                if (kind === 'character') {
                    const baseChar = normalizeCharacterData(rawData);
                    baseChar.name = finalName;
                    baseChar.avatarId = resolvedAvatarId;
                    const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                    const normalized: CharacterPresetData = {
                        ...baseChar,
                        boundOutfitIds: resolveOutfitIdsFromRefs(
                            baseChar.boundOutfitIds,
                            existingOutfits
                        ),
                    };
                    settingsStore.savePreset('characters', {
                        id: newId,
                        name: finalName,
                        description: normalized.description,
                        data: normalized,
                        updatedAt: Date.now(),
                    });
                } else {
                    const normalized = normalizeOutfitData(rawData);
                    normalized.name = finalName;
                    normalized.avatarId = resolvedAvatarId;
                    settingsStore.savePreset('outfits', {
                        id: newId,
                        name: finalName,
                        description: normalized.description,
                        data: normalized,
                        updatedAt: Date.now(),
                    });
                }
                lastAvatarId = resolvedAvatarId;
                return { id: newId, name: finalName };
            },
        });

        if (result.aborted) return;

        if (result.lastImportedId) {
            ctrl.applyActivePreset(result.lastImportedId);
            if (lastAvatarId) {
                this.ensureAvatarLoaded(lastAvatarId);
            }
            void promptInjector.scheduleSyncToHost();
        }
        Toast.show(result.summaryMessage, { level: result.toastLevel });
    }

    public updateMacroRules(kind: 'character' | 'outfit', rules: MaterialMacroRule[]): void {
        this.formatController.patchDraft({
            [kind === 'character' ? 'characterMacros' : 'outfitMacros']: rules,
        });
    }
}

/**
 * 交互式从全局预设库导入或覆盖到当前会话（若会话内存在同源或同名条目则确认覆盖或另存副本）。
 */
export async function importGlobalPresetToSessionWithPrompt(
    kind: 'character' | 'outfit',
    globalId: string
): Promise<ImportGlobalToSessionResult | null> {
    const cleanId = (globalId || '').trim();
    if (!cleanId) return null;

    const globalItem =
        kind === 'character'
            ? settingsStore.getPreset<CharacterPresetData>('characters', cleanId)
            : settingsStore.getPreset<OutfitPresetData>('outfits', cleanId);
    if (!globalItem) return null;

    const cur = sessionMaterialStore.getState();
    const sessionMap = kind === 'character' ? cur.sessionCharacters : cur.sessionOutfits;
    const nameKey = normalizePresetNameKey(globalItem.name || globalItem.data?.name || '');

    const linkedEntry = Object.entries(cur.syncMeta || {}).find(
        ([k, meta]) =>
            k.startsWith(`${kind}:`) &&
            meta.globalId === cleanId &&
            k.slice(kind.length + 1) in sessionMap
    );
    const existingMatch =
        (linkedEntry ? sessionMap[linkedEntry[0].slice(kind.length + 1)] : undefined) ||
        sessionMap[cleanId] ||
        Object.values(sessionMap).find(
            (item) => normalizePresetNameKey(item.name || item.data?.name || '') === nameKey
        );

    let mode: 'add' | 'overwrite' = 'add';
    let targetSessionId: string | undefined;
    if (existingMatch) {
        const choice = await ConfirmDialog.choose({
            title: kind === 'character' ? '导入角色到当前会话' : '导入服装到当前会话',
            message: `当前会话已存在「${existingMatch.name}」，是否用全局预设「${globalItem.name}」覆盖更新，或添加为新副本？`,
            primaryText: '覆盖已有',
            secondaryText: '添加副本',
            cancelText: '取消',
        });
        if (choice === null) return null;
        if (choice === 'primary') {
            mode = 'overwrite';
            targetSessionId = existingMatch.id;
        }
    }

    const res = sessionMaterialStore.importGlobalToSession(kind, cleanId, {
        mode,
        targetSessionId,
    });
    if (!res) return null;

    void promptInjector.scheduleSyncToHost();
    const bundledHint =
        res.bundledOutfitCount > 0
            ? `（已附带拷入 ${res.bundledOutfitCount} 套绑定服装）`
            : '';
    Toast.show(
        res.mode === 'overwritten'
            ? `已用预设覆盖当前会话「${res.name}」${bundledHint}`
            : `已将「${res.name}」添加到当前会话${bundledHint}`,
        { level: 'success' }
    );
    return res;
}
