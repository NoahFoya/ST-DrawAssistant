/**
 * 统一预设管理选项卡无 DOM 状态模型 (PresetsManagerState)。
 *
 * @remarks
 * 聚合插件全部 12 类本地预设的检索、激活切换、重命名、复制、批量删除与合集导入导出，
 * 并在「内置预设库」子页签中复用 `StaticPresetManagerCard` 实现官方预设按需载入/卸载：
 * 1. 纯无 DOM 状态层，文件选择器事件由视图层传入 `File[]` 后交由本状态协调；
 * 2. 自动识别 `st-da-preset-bundle` 与跨分类 `st-da-preset-collection` 合集包携带的 `category` / `provider` 元数据，也支持按当前筛选分类导入单条/数组及原生 ComfyUI 工作流文件；
 * 3. 对角色/服装档案在复制与导入导出时完整保留 `_embeddedAvatarDataUrl` 预览图资产。
 */

import { computed, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type {
    CharacterPresetData,
    DrawingPresetData,
    OutfitPresetData,
    PresetCategory,
    PresetItem,
    PromptChannelId,
    ProviderType,
    WorkflowPresetData,
} from '@types';
import {
    AppValidationError,
    buildPresetBundlePayload,
    buildPresetCollectionPayload,
    formatBatchImportSummary,
    normalizePresetNameKey,
    parseComfyWorkflowBatchData,
    parsePresetBatchData,
    PROVIDER_SELECT_OPTIONS,
    resolveBatchUniquePresetName,
    sanitizeImportedObject,
    stripJsonExtension,
    validatePresetPayloadError,
    type ParsedPresetCandidate,
    type PresetBundlePayload,
} from '../../domain';
import {
    settingsStore,
    type DrawAssistantSettings,
} from '../../store/settings-store';
import { ALL_PROVIDERS } from '../../store/preset-repository';
import {
    attachEmbeddedAvatarToData,
    importEmbeddedAvatarFromData,
    materialImageStorage,
} from '../../store/material-image-storage';
import {
    normalizeCharacterData,
    normalizeOutfitData,
    resolveOutfitIdsFromRefs,
} from '../../pipeline/material-definitions';
import { promptInjector } from '../../pipeline/prompt-injector';
import { downloadJsonFile, readFileAsText } from '../../util/browser-io';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { isPlainObject } from '../../util/object-safety';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { reportRuntimeError } from '../feedback/error-feedback';
import { Toast } from '../feedback/toast';
import { themeService } from '../theme/theme-service';
import type { Disposable, SelectOption } from '../types';
import {
    exportSinglePresetToFile,
    generateUniquePresetId,
    promptCreatePresetName,
    promptRenamePreset,
} from './preset-crud-ops';

export type PresetsManagerSubTab = 'overview' | 'static';

export interface PresetEditTarget {
    readonly tabId: string;
    readonly subTab?: string;
}

export interface UnifiedPresetEntry {
    readonly key: string;
    readonly category: PresetCategory;
    readonly categoryLabel: string;
    readonly provider?: ProviderType;
    readonly providerLabel?: string;
    readonly id: string;
    readonly name: string;
    readonly description?: string;
    readonly updatedAt?: number;
    readonly isActive: boolean;
    readonly activeHint?: string;
    readonly canActivate: boolean;
    readonly target: PresetEditTarget;
}

export interface PresetsManagerStateOptions {
    readonly onNavigateToTarget?: (target: PresetEditTarget, entry?: UnifiedPresetEntry) => void;
}

interface PresetCategoryDescriptor {
    readonly category: PresetCategory;
    readonly label: string;
    readonly supportsProvider: boolean;
    readonly idPrefix: string;
    readonly defaultFallbackName: string;
    readonly targetTabId: (provider?: ProviderType) => string;
    readonly targetSubTab?: string;
}

const PROVIDER_LABEL_MAP: Readonly<Record<ProviderType, string>> = Object.fromEntries(
    PROVIDER_SELECT_OPTIONS.map((opt) => [opt.value as ProviderType, opt.label])
) as Record<ProviderType, string>;

export const PRESET_CATEGORY_DESCRIPTORS: readonly PresetCategoryDescriptor[] = [
    {
        category: 'drawing',
        label: '生图参数',
        supportsProvider: true,
        idPrefix: 'drawing_',
        defaultFallbackName: '导入生图预设',
        targetTabId: (prov) => prov || 'comfyui',
    },
    {
        category: 'prompts',
        label: '生图提示词',
        supportsProvider: true,
        idPrefix: 'prompt_',
        defaultFallbackName: '导入提示词预设',
        targetTabId: (prov) => prov || 'comfyui',
    },
    {
        category: 'workflows',
        label: 'ComfyUI 工作流',
        supportsProvider: false,
        idPrefix: 'workflow_',
        defaultFallbackName: '导入工作流',
        targetTabId: () => 'comfyui',
    },
    {
        category: 'prompt_story',
        label: '故事插画通道',
        supportsProvider: false,
        idPrefix: 'prompt_story_',
        defaultFallbackName: '导入故事插画预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'story',
    },
    {
        category: 'prompt_vocab',
        label: '词汇指导通道',
        supportsProvider: false,
        idPrefix: 'prompt_vocab_',
        defaultFallbackName: '导入词汇指导预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'vocab',
    },
    {
        category: 'prompt_character',
        label: '素材创作通道',
        supportsProvider: false,
        idPrefix: 'prompt_character_',
        defaultFallbackName: '导入素材创作预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'character',
    },
    {
        category: 'prompt_material',
        label: '素材注入通道',
        supportsProvider: false,
        idPrefix: 'prompt_material_',
        defaultFallbackName: '导入素材注入预设',
        targetTabId: () => 'prompts',
        targetSubTab: 'material',
    },
    {
        category: 'characters',
        label: '角色档案',
        supportsProvider: false,
        idPrefix: 'char_',
        defaultFallbackName: '导入角色档案',
        targetTabId: () => 'materials',
        targetSubTab: 'characters',
    },
    {
        category: 'outfits',
        label: '服装档案',
        supportsProvider: false,
        idPrefix: 'outfit_',
        defaultFallbackName: '导入服装档案',
        targetTabId: () => 'materials',
        targetSubTab: 'outfits',
    },
    {
        category: 'material_extractions',
        label: '档案提取规则',
        supportsProvider: false,
        idPrefix: 'mat_ext_',
        defaultFallbackName: '导入提取规则',
        targetTabId: () => 'materials',
        targetSubTab: 'extraction',
    },
    {
        category: 'material_formats',
        label: '变量与宏格式',
        supportsProvider: false,
        idPrefix: 'mat_fmt_',
        defaultFallbackName: '导入格式预设',
        targetTabId: () => 'materials',
        targetSubTab: 'format',
    },
    {
        category: 'themes',
        label: '界面主题',
        supportsProvider: false,
        idPrefix: 'theme_',
        defaultFallbackName: '导入主题预设',
        targetTabId: () => 'theme',
    },
] as const;

const DESCRIPTOR_BY_CATEGORY: ReadonlyMap<PresetCategory, PresetCategoryDescriptor> = new Map(
    PRESET_CATEGORY_DESCRIPTORS.map((d) => [d.category, d])
);

const VALID_CATEGORIES = new Set<string>(PRESET_CATEGORY_DESCRIPTORS.map((d) => d.category));
const VALID_PROVIDERS = new Set<string>(ALL_PROVIDERS);

const PROMPT_CHANNEL_KEY_MAP: Readonly<
    Partial<Record<PresetCategory, PromptChannelId>>
> = {
    prompt_story: 'story',
    prompt_vocab: 'vocab',
    prompt_character: 'character',
    prompt_material: 'material',
};

const MATERIAL_CONFIG_ACTIVE_FIELD_MAP: Readonly<
    Partial<
        Record<
            PresetCategory,
            | 'activeCharacterPresetId'
            | 'activeOutfitPresetId'
            | 'activeExtractionPresetId'
            | 'activeFormatPresetId'
        >
    >
> = {
    characters: 'activeCharacterPresetId',
    outfits: 'activeOutfitPresetId',
    material_extractions: 'activeExtractionPresetId',
    material_formats: 'activeFormatPresetId',
};

export function buildUnifiedPresetKey(
    category: PresetCategory,
    id: string,
    provider?: ProviderType
): string {
    return `${category}:${provider ?? ''}:${id}`;
}

export const PRESET_CATEGORY_FILTER_OPTIONS: readonly SelectOption[] = [
    { value: 'all', label: '全部分类 (12 类)' },
    ...PRESET_CATEGORY_DESCRIPTORS.map((d) => ({ value: d.category, label: d.label })),
];

export const PRESET_PROVIDER_FILTER_OPTIONS: readonly SelectOption[] = [
    { value: 'all', label: '全部生图服务' },
    ...PROVIDER_SELECT_OPTIONS.map((p) => ({ value: p.value, label: p.label })),
];

function isInpaintWorkflowPreset(item: PresetItem<WorkflowPresetData>): boolean {
    const wf = item?.data?.workflow;
    if (!wf) return false;
    try {
        return JSON.stringify(wf).includes('%input_image%');
    } catch {
        return false;
    }
}

function resolveActiveDrawingItem(
    settings: DrawAssistantSettings,
    provider: ProviderType
): PresetItem<DrawingPresetData> | undefined {
    const provCfg = settings.providers[provider] as { activeDrawingPresetId?: string } | undefined;
    const activeDrawingId = (provCfg?.activeDrawingPresetId || '').trim();
    const drawingList = settings.presets.drawing?.[provider] || [];
    return drawingList.find((d) => d.id === activeDrawingId);
}

function collectUnifiedEntries(settings: DrawAssistantSettings): UnifiedPresetEntry[] {
    const entries: UnifiedPresetEntry[] = [];

    for (const desc of PRESET_CATEGORY_DESCRIPTORS) {
        if (desc.supportsProvider) {
            const catMap = (settings.presets[desc.category] || {}) as Record<
                string,
                PresetItem<unknown>[]
            >;
            for (const prov of ALL_PROVIDERS) {
                const list = Array.isArray(catMap[prov]) ? catMap[prov] : [];
                const activeDrawing = resolveActiveDrawingItem(settings, prov);
                const provCfg = settings.providers[prov] as
                    | { activeDrawingPresetId?: string }
                    | undefined;
                const activeDrawingId = (provCfg?.activeDrawingPresetId || '').trim();

                for (const item of list) {
                    if (!item?.id) continue;
                    let isActive = false;
                    let activeHint: string | undefined;
                    let canActivate = true;

                    if (desc.category === 'drawing') {
                        isActive = item.id === activeDrawingId;
                        activeHint = isActive ? '当前使用中' : undefined;
                    } else if (desc.category === 'prompts') {
                        isActive = Boolean(activeDrawing?.data?.promptPresetId === item.id);
                        activeHint = isActive ? '当前绑定' : undefined;
                        canActivate = Boolean(activeDrawing);
                    }

                    entries.push({
                        key: buildUnifiedPresetKey(desc.category, item.id, prov),
                        category: desc.category,
                        categoryLabel: desc.label,
                        provider: prov,
                        providerLabel: PROVIDER_LABEL_MAP[prov] || prov,
                        id: item.id,
                        name: item.name || item.id,
                        description: item.description,
                        updatedAt: item.updatedAt,
                        isActive,
                        activeHint,
                        canActivate,
                        target: {
                            tabId: desc.targetTabId(prov),
                            ...(desc.targetSubTab ? { subTab: desc.targetSubTab } : {}),
                        },
                    });
                }
            }
            continue;
        }

        const list = (settings.presets[desc.category] || []) as PresetItem<unknown>[];
        if (!Array.isArray(list)) continue;

        const comfyActiveDrawing = resolveActiveDrawingItem(settings, 'comfyui');

        for (const item of list) {
            if (!item?.id) continue;
            let isActive = false;
            let activeHint: string | undefined;
            let canActivate = true;

            if (desc.category === 'themes') {
                isActive = item.id === settings.activeThemePresetId;
                activeHint = isActive ? '当前主题' : undefined;
            } else if (desc.category === 'workflows') {
                const isTxt = comfyActiveDrawing?.data?.txt2imgWorkflowId === item.id;
                const isInp = comfyActiveDrawing?.data?.inpaintPresetId === item.id;
                isActive = Boolean(isTxt || isInp);
                activeHint = isTxt ? '当前文生图' : isInp ? '当前局部重绘' : undefined;
                canActivate = Boolean(comfyActiveDrawing);
            } else if (desc.category in PROMPT_CHANNEL_KEY_MAP) {
                const channel = PROMPT_CHANNEL_KEY_MAP[desc.category]!;
                isActive = settings.promptInjection?.[channel]?.activePresetId === item.id;
                activeHint = isActive ? '当前选用' : undefined;
            } else if (desc.category in MATERIAL_CONFIG_ACTIVE_FIELD_MAP) {
                const field = MATERIAL_CONFIG_ACTIVE_FIELD_MAP[desc.category]!;
                isActive = settings.materialConfig?.[field] === item.id;
                activeHint = isActive ? '当前选用' : undefined;
            }

            entries.push({
                key: buildUnifiedPresetKey(desc.category, item.id),
                category: desc.category,
                categoryLabel: desc.label,
                id: item.id,
                name: item.name || item.id,
                description: item.description,
                updatedAt: item.updatedAt,
                isActive,
                activeHint,
                canActivate,
                target: {
                    tabId: desc.targetTabId(),
                    ...(desc.targetSubTab ? { subTab: desc.targetSubTab } : {}),
                },
            });
        }
    }

    return entries;
}

export class PresetsManagerState implements Disposable {
    public readonly subTab: Signal<PresetsManagerSubTab>;
    public readonly selectedCategory: Signal<'all' | PresetCategory>;
    public readonly selectedProvider: Signal<'all' | ProviderType>;
    public readonly searchQuery: Signal<string>;
    public readonly selectedKeys: Signal<Set<string>>;
    public readonly allEntries: Signal<UnifiedPresetEntry[]>;
    public readonly isBusy: Signal<boolean>;

    public readonly filteredEntries: ReadonlySignal<UnifiedPresetEntry[]>;
    public readonly showProviderFilter: ReadonlySignal<boolean>;

    private readonly onNavigateToTarget?: (
        target: PresetEditTarget,
        entry?: UnifiedPresetEntry
    ) => void;
    private unlistenSettings: (() => void) | null = null;
    private disposed = false;

    public constructor(options: PresetsManagerStateOptions = {}) {
        this.onNavigateToTarget = options.onNavigateToTarget;
        this.subTab = signal<PresetsManagerSubTab>('overview');
        this.selectedCategory = signal<'all' | PresetCategory>('all');
        this.selectedProvider = signal<'all' | ProviderType>('all');
        this.searchQuery = signal<string>('');
        this.selectedKeys = signal<Set<string>>(new Set());
        this.allEntries = signal<UnifiedPresetEntry[]>(
            collectUnifiedEntries(settingsStore.getSettings())
        );
        this.isBusy = signal<boolean>(false);

        this.showProviderFilter = computed(() => {
            const cat = this.selectedCategory.value;
            return cat === 'all' || cat === 'drawing' || cat === 'prompts';
        });

        this.filteredEntries = computed(() => {
            const cat = this.selectedCategory.value;
            const prov = this.selectedProvider.value;
            const query = this.searchQuery.value.trim().toLowerCase();
            const showProv = cat === 'all' || cat === 'drawing' || cat === 'prompts';

            return this.allEntries.value.filter((entry) => {
                if (cat !== 'all' && entry.category !== cat) {
                    return false;
                }
                if (showProv && prov !== 'all') {
                    const matchesComfyWorkflow =
                        cat === 'all' && prov === 'comfyui' && entry.category === 'workflows';
                    if (entry.provider !== prov && !matchesComfyWorkflow) {
                        return false;
                    }
                }
                if (query) {
                    const haystack = [
                        entry.name,
                        entry.id,
                        entry.description || '',
                        entry.categoryLabel,
                        entry.providerLabel || '',
                    ]
                        .join('\n')
                        .toLowerCase();
                    if (!haystack.includes(query)) {
                        return false;
                    }
                }
                return true;
            });
        });

        this.unlistenSettings = eventBus.on('settings:updated', () => {
            if (!this.disposed) {
                this.refreshEntries();
            }
        });
    }

    public activate(): void {
        if (this.disposed) return;
        this.refreshEntries();
    }

    public setSubTab(nextTab: PresetsManagerSubTab): void {
        this.subTab.value = nextTab;
    }

    public refreshEntries(): void {
        const nextEntries = collectUnifiedEntries(settingsStore.getSettings());
        this.allEntries.value = nextEntries;

        const validKeys = new Set(nextEntries.map((e) => e.key));
        const currentSelected = this.selectedKeys.peek();
        if (currentSelected.size > 0) {
            const pruned = new Set<string>();
            for (const key of currentSelected) {
                if (validKeys.has(key)) pruned.add(key);
            }
            if (pruned.size !== currentSelected.size) {
                this.selectedKeys.value = pruned;
            }
        }
    }

    public setCategoryFilter(category: 'all' | PresetCategory): void {
        this.selectedCategory.value = category;
        const desc = category !== 'all' ? DESCRIPTOR_BY_CATEGORY.get(category) : undefined;
        if (desc && !desc.supportsProvider) {
            this.selectedProvider.value = 'all';
        }
    }

    public setProviderFilter(provider: 'all' | ProviderType): void {
        this.selectedProvider.value = provider;
    }

    public setSearchQuery(query: string): void {
        this.searchQuery.value = query;
    }

    public toggleSelection(key: string): void {
        const next = new Set(this.selectedKeys.value);
        if (next.has(key)) {
            next.delete(key);
        } else {
            next.add(key);
        }
        this.selectedKeys.value = next;
    }

    public toggleSelectAllFiltered(): void {
        const filtered = this.filteredEntries.value;
        if (filtered.length === 0) return;
        const current = this.selectedKeys.value;
        const allChecked = filtered.every((e) => current.has(e.key));
        const next = new Set(current);
        if (allChecked) {
            for (const item of filtered) {
                next.delete(item.key);
            }
        } else {
            for (const item of filtered) {
                next.add(item.key);
            }
        }
        this.selectedKeys.value = next;
    }

    public clearSelection(): void {
        if (this.selectedKeys.value.size > 0) {
            this.selectedKeys.value = new Set();
        }
    }

    public activatePreset(entry: UnifiedPresetEntry, options?: { silent?: boolean }): boolean {
        const settings = settingsStore.getSettings();
        const showToast = !options?.silent;

        if (entry.category === 'themes') {
            settingsStore.set('activeThemePresetId', entry.id);
            themeService.applyCurrentTheme();
            if (showToast) {
                Toast.show(`已切换主题预设: ${entry.name}`, { level: 'success' });
            }
            return true;
        }

        if (entry.category === 'drawing' && entry.provider) {
            settingsStore.setProviderConfig(entry.provider, {
                activeDrawingPresetId: entry.id,
            });
            if (showToast) {
                Toast.show(`已切换 ${entry.providerLabel} 生图预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category === 'prompts' && entry.provider) {
            const activeDrawing = resolveActiveDrawingItem(settings, entry.provider);
            if (!activeDrawing) {
                if (showToast) {
                    Toast.show(`请先为 ${entry.providerLabel} 选定一套生效的生图参数预设`, {
                        level: 'warning',
                    });
                }
                return false;
            }
            settingsStore.savePreset(
                'drawing',
                {
                    ...activeDrawing,
                    data: {
                        ...activeDrawing.data,
                        promptPresetId: entry.id,
                    },
                    updatedAt: Date.now(),
                },
                entry.provider
            );
            if (showToast) {
                Toast.show(`已将 ${entry.providerLabel} 当前提示词预设切换为: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category === 'workflows') {
            const comfyActive = resolveActiveDrawingItem(settings, 'comfyui');
            const wfPreset = settingsStore.getPreset<WorkflowPresetData>('workflows', entry.id);
            if (!comfyActive || !wfPreset) {
                if (showToast) {
                    Toast.show('请先为 ComfyUI 选定一套生效的生图参数预设', { level: 'warning' });
                }
                return false;
            }
            const field = isInpaintWorkflowPreset(wfPreset)
                ? 'inpaintPresetId'
                : 'txt2imgWorkflowId';
            settingsStore.savePreset(
                'drawing',
                {
                    ...comfyActive,
                    data: {
                        ...comfyActive.data,
                        [field]: entry.id,
                    },
                    updatedAt: Date.now(),
                },
                'comfyui'
            );
            if (showToast) {
                Toast.show(
                    `已将当前 ComfyUI ${field === 'inpaintPresetId' ? '局部重绘' : '文生图'}工作流切换为: ${entry.name}`,
                    { level: 'success' }
                );
            }
            return true;
        }

        if (entry.category in PROMPT_CHANNEL_KEY_MAP) {
            const channel = PROMPT_CHANNEL_KEY_MAP[entry.category]!;
            const curInj = settingsStore.get('promptInjection');
            settingsStore.set('promptInjection', {
                ...curInj,
                [channel]: {
                    ...curInj[channel],
                    activePresetId: entry.id,
                },
            });
            void promptInjector.scheduleSyncToHost();
            if (showToast) {
                Toast.show(`已切换「${entry.categoryLabel}」预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        if (entry.category in MATERIAL_CONFIG_ACTIVE_FIELD_MAP) {
            const field = MATERIAL_CONFIG_ACTIVE_FIELD_MAP[entry.category]!;
            const curMat = settingsStore.get('materialConfig');
            settingsStore.set('materialConfig', {
                ...curMat,
                [field]: entry.id,
            });
            void promptInjector.scheduleSyncToHost();
            if (showToast) {
                Toast.show(`已切换「${entry.categoryLabel}」预设: ${entry.name}`, {
                    level: 'success',
                });
            }
            return true;
        }

        return false;
    }

    public navigateToEdit(entry: UnifiedPresetEntry): void {
        if (entry.category === 'prompts') {
            this.onNavigateToTarget?.(
                { tabId: entry.provider || 'comfyui', subTab: `prompt:${entry.id}` },
                entry
            );
            return;
        }
        if (entry.category === 'workflows') {
            this.onNavigateToTarget?.(
                { tabId: 'comfyui', subTab: `workflow:${entry.id}` },
                entry
            );
            return;
        }
        this.activatePreset(entry, { silent: true });
        this.onNavigateToTarget?.(entry.target, entry);
    }

    public async renamePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const list = settingsStore.getPresets<Record<string, unknown>>(
            entry.category,
            entry.provider
        );
        const current = list.find((p) => p.id === entry.id);
        if (!current) return false;

        const newName = await promptRenamePreset({
            title: '重命名预设',
            message: `请输入「${entry.categoryLabel}」预设的新名称:`,
            current,
            existingPresets: list,
        });
        if (!newName || this.disposed) return false;

        const nextData = structuredClone(current.data);
        if (
            (entry.category === 'characters' || entry.category === 'outfits') &&
            isPlainObject(nextData)
        ) {
            nextData.name = newName;
        }

        try {
            settingsStore.savePreset(
                entry.category,
                {
                    ...current,
                    name: newName,
                    data: nextData,
                    updatedAt: Date.now(),
                },
                entry.provider,
                { autoActivateMaterial: false }
            );
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已重命名预设: ${newName}`, { level: 'success' });
            return true;
        } catch (err: unknown) {
            reportRuntimeError(
                '[PresetsManagerState] 重命名预设失败:',
                '重命名预设失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    public async duplicatePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const list = settingsStore.getPresets<Record<string, unknown>>(
            entry.category,
            entry.provider
        );
        const current = list.find((p) => p.id === entry.id);
        if (!current) return false;

        const targetName = await promptCreatePresetName({
            title: '复制预设',
            message: `请输入新「${entry.categoryLabel}」预设名称:`,
            defaultValue: `${current.name} (副本)`,
            existingPresets: list,
        });
        if (!targetName || this.disposed) return false;

        const desc = DESCRIPTOR_BY_CATEGORY.get(entry.category);
        const idPrefix = entry.provider
            ? `${entry.provider}_${desc?.idPrefix || 'preset_'}`
            : desc?.idPrefix || 'preset_';
        const newId = generateUniquePresetId(
            list.map((p) => p.id),
            idPrefix
        );
        const clonedData = structuredClone(current.data);
        let clonedAvatarId = '';

        if (
            (entry.category === 'characters' || entry.category === 'outfits') &&
            isPlainObject(clonedData)
        ) {
            clonedData.name = targetName;
            const rawAvatarId =
                typeof clonedData.avatarId === 'string' ? clonedData.avatarId.trim() : '';
            if (rawAvatarId) {
                try {
                    const blob = await materialImageStorage.getAvatarBlob(rawAvatarId);
                    if (this.disposed) return false;
                    if (blob) {
                        clonedAvatarId = await materialImageStorage.saveAvatar(blob);
                        if (this.disposed) {
                            if (clonedAvatarId) {
                                void materialImageStorage.deleteAvatar(clonedAvatarId);
                            }
                            return false;
                        }
                        clonedData.avatarId = clonedAvatarId;
                    } else {
                        clonedData.avatarId = '';
                    }
                } catch {
                    clonedData.avatarId = '';
                }
            }
        }

        try {
            settingsStore.savePreset(
                entry.category,
                {
                    id: newId,
                    name: targetName,
                    ...(current.description ? { description: current.description } : {}),
                    data: clonedData,
                    updatedAt: Date.now(),
                },
                entry.provider,
                { autoActivateMaterial: entry.category === 'characters' || entry.category === 'outfits' }
            );
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已复制预设: ${targetName}`, { level: 'success' });
            return true;
        } catch (err: unknown) {
            if (clonedAvatarId) {
                void materialImageStorage.deleteAvatar(clonedAvatarId);
            }
            reportRuntimeError(
                '[PresetsManagerState] 复制预设失败:',
                '复制预设失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }

    private async buildExportablePresetItem(
        entry: UnifiedPresetEntry
    ): Promise<PresetItem<Record<string, unknown>> | null> {
        const item = settingsStore.getPreset<Record<string, unknown>>(
            entry.category,
            entry.id,
            entry.provider
        );
        if (!item) return null;

        const clonedData = structuredClone(item.data);
        if (
            (entry.category === 'characters' || entry.category === 'outfits') &&
            isPlainObject(clonedData)
        ) {
            await attachEmbeddedAvatarToData(clonedData);
        }
        return {
            ...item,
            data: clonedData,
        };
    }

    public async exportSinglePreset(entry: UnifiedPresetEntry): Promise<void> {
        const exportable = await this.buildExportablePresetItem(entry);
        if (!exportable || this.disposed) {
            Toast.show('未找到可导出的预设数据', { level: 'warning' });
            return;
        }
        const prefix = entry.provider
            ? `${entry.category}_${entry.provider}_`
            : `${entry.category}_`;
        exportSinglePresetToFile(exportable, exportable.data, prefix, {
            category: entry.category,
            ...(entry.provider ? { provider: entry.provider } : {}),
        });
        Toast.show(`已导出预设: ${entry.name}`, { level: 'success' });
    }

    public async exportBundle(): Promise<void> {
        const selectedSet = this.selectedKeys.value;
        const sourceEntries =
            selectedSet.size > 0
                ? this.allEntries.value.filter((e) => selectedSet.has(e.key))
                : this.filteredEntries.value;

        if (sourceEntries.length === 0) {
            Toast.show('当前没有可导出的预设条目', { level: 'warning' });
            return;
        }

        const groups = new Map<
            string,
            { category: PresetCategory; provider?: ProviderType; entries: UnifiedPresetEntry[] }
        >();
        for (const entry of sourceEntries) {
            const groupKey = `${entry.category}:${entry.provider || ''}`;
            let group = groups.get(groupKey);
            if (!group) {
                group = { category: entry.category, provider: entry.provider, entries: [] };
                groups.set(groupKey, group);
            }
            group.entries.push(entry);
        }

        this.isBusy.value = true;
        try {
            const bundles: PresetBundlePayload<Record<string, unknown>>[] = [];
            let singleBucketFilename = '';

            for (const group of groups.values()) {
                const payloadItems: PresetItem<Record<string, unknown>>[] = [];
                for (const entry of group.entries) {
                    const item = await this.buildExportablePresetItem(entry);
                    if (this.disposed) return;
                    if (item) payloadItems.push(item);
                }
                if (payloadItems.length === 0) continue;

                bundles.push(
                    buildPresetBundlePayload(group.category, payloadItems, group.provider)
                );
                singleBucketFilename = group.provider
                    ? `st_da_bundle_${group.category}_${group.provider}_${payloadItems.length}.json`
                    : `st_da_bundle_${group.category}_${payloadItems.length}.json`;
            }

            if (bundles.length === 1) {
                const count = bundles[0].presets.length;
                downloadJsonFile(singleBucketFilename, bundles[0]);
                Toast.show(`已导出预设合集（共 ${count} 项）`, { level: 'success' });
            } else if (bundles.length > 1) {
                const totalItems = bundles.reduce((sum, b) => sum + b.presets.length, 0);
                const collection = buildPresetCollectionPayload(bundles);
                downloadJsonFile(`st_da_presets_collection_${totalItems}.json`, collection);
                Toast.show(
                    `已导出跨分类预设合集包（涵盖 ${bundles.length} 个分类分组，共 ${totalItems} 项）`,
                    { level: 'success' }
                );
            }
        } finally {
            this.isBusy.value = false;
        }
    }

    public async deleteSinglePreset(entry: UnifiedPresetEntry): Promise<boolean> {
        const activeWarning = entry.isActive
            ? '\n（注意：该预设当前处于生效状态，删除后将自动切换为同分类下一可用预设或清空引用）'
            : '';
        const confirmed = await ConfirmDialog.confirm({
            title: '删除预设确认',
            message: `确定要删除「${entry.categoryLabel}」预设 "${entry.name}" 吗？此操作无法撤销。${activeWarning}`,
            confirmText: '删除',
            isDanger: true,
        });
        if (!confirmed || this.disposed) return false;

        const ok = settingsStore.deletePreset(entry.category, entry.id, entry.provider);
        if (ok) {
            this.afterPresetsMutated(new Set([entry.category]));
            Toast.show(`已删除预设: ${entry.name}`, { level: 'info' });
        }
        return ok;
    }

    public async deleteSelectedPresets(): Promise<number> {
        const selectedSet = this.selectedKeys.value;
        if (selectedSet.size === 0) return 0;

        const targets = this.allEntries.value.filter((e) => selectedSet.has(e.key));
        if (targets.length === 0) return 0;

        const activeCount = targets.filter((t) => t.isActive).length;
        const activeNote =
            activeCount > 0
                ? `\n其中包含 ${activeCount} 项当前正在使用的预设，删除后将自动回退或清空失效关联。`
                : '';

        const confirmed = await ConfirmDialog.confirm({
            title: '批量删除预设',
            message: `确定要删除已勾选的 ${targets.length} 项预设吗？此操作无法撤销。${activeNote}`,
            confirmText: `删除 ${targets.length} 项`,
            isDanger: true,
        });
        if (!confirmed || this.disposed) return 0;

        const touchedCategories = new Set<PresetCategory>();
        let deletedCount = 0;
        for (const target of targets) {
            if (settingsStore.deletePreset(target.category, target.id, target.provider)) {
                deletedCount += 1;
                touchedCategories.add(target.category);
            }
        }
        this.selectedKeys.value = new Set();
        this.afterPresetsMutated(touchedCategories);
        if (deletedCount > 0) {
            Toast.show(`已批量删除 ${deletedCount} 项预设`, { level: 'info' });
        }
        return deletedCount;
    }

    private async commitBucketCandidates(params: {
        targetCategory: PresetCategory;
        targetProvider?: ProviderType;
        candidates: ReadonlyArray<ParsedPresetCandidate>;
        fallbackBaseName: string;
        existingNamesCache: Map<string, Set<string>>;
        touchedCategories: Set<PresetCategory>;
        importedOutfitIdMap?: Map<string, string>;
    }): Promise<{ importedCount: number; failedCount: number; firstError?: string }> {
        const {
            targetCategory,
            targetProvider,
            candidates,
            fallbackBaseName,
            existingNamesCache,
            touchedCategories,
            importedOutfitIdMap,
        } = params;
        const desc = DESCRIPTOR_BY_CATEGORY.get(targetCategory);
        if (!desc) {
            throw new AppValidationError(`不支持的预设分类: ${targetCategory}`);
        }

        const cacheKey = `${targetCategory}:${targetProvider || ''}`;
        let nameSet = existingNamesCache.get(cacheKey);
        if (!nameSet) {
            const list = settingsStore.getPresets<Record<string, unknown>>(
                targetCategory,
                targetProvider
            );
            nameSet = new Set(list.map((p) => normalizePresetNameKey(p.name)));
            existingNamesCache.set(cacheKey, nameSet);
        }

        const idPrefix = targetProvider ? `${targetProvider}_${desc.idPrefix}` : desc.idPrefix;
        const usedIds = new Set(
            settingsStore
                .getPresets<Record<string, unknown>>(targetCategory, targetProvider)
                .map((p) => p.id)
        );

        let importedCount = 0;
        let failedCount = 0;
        let firstError: string | undefined;

        for (const candidate of candidates) {
            const sanitizedData = sanitizeImportedObject(candidate.data);
            const validationErr = validatePresetPayloadError(targetCategory, sanitizedData);
            if (validationErr) {
                failedCount += 1;
                firstError ??= validationErr.userMessage;
                continue;
            }

            const rawName =
                candidate.name ||
                (typeof sanitizedData.name === 'string' && sanitizedData.name.trim()) ||
                fallbackBaseName ||
                desc.defaultFallbackName;
            const finalName = resolveBatchUniquePresetName(
                rawName,
                nameSet,
                desc.defaultFallbackName
            );
            const newId = generateUniquePresetId(usedIds, idPrefix);
            usedIds.add(newId);

            let finalData: Record<string, unknown> = sanitizedData;
            let importedAvatarId = '';

            if (targetCategory === 'characters' || targetCategory === 'outfits') {
                const avatarRes = await importEmbeddedAvatarFromData(
                    sanitizedData,
                    () => this.disposed
                );
                if (avatarRes.aborted) {
                    return { importedCount, failedCount, firstError };
                }
                importedAvatarId = avatarRes.avatarId;
                if (targetCategory === 'characters') {
                    const baseChar = normalizeCharacterData({
                        ...sanitizedData,
                        name: finalName,
                        avatarId: importedAvatarId,
                    });
                    const remappedRefs = (baseChar.boundOutfitIds || []).map(
                        (ref) => importedOutfitIdMap?.get(ref) ?? ref
                    );
                    const existingOutfits = settingsStore.getPresets<OutfitPresetData>('outfits');
                    const charData: CharacterPresetData = {
                        ...baseChar,
                        boundOutfitIds: resolveOutfitIdsFromRefs(remappedRefs, existingOutfits),
                    };
                    finalData = charData as unknown as Record<string, unknown>;
                } else {
                    const outfitData: OutfitPresetData = normalizeOutfitData({
                        ...sanitizedData,
                        name: finalName,
                        avatarId: importedAvatarId,
                    });
                    finalData = outfitData as unknown as Record<string, unknown>;
                }
            }

            try {
                settingsStore.savePreset(
                    targetCategory,
                    {
                        id: newId,
                        name: finalName,
                        ...(candidate.description
                            ? { description: candidate.description }
                            : typeof finalData.description === 'string' &&
                                finalData.description.trim()
                              ? { description: finalData.description.trim() }
                              : {}),
                        data: finalData,
                        updatedAt: Date.now(),
                    },
                    targetProvider,
                    { autoActivateMaterial: false }
                );
                if (targetCategory === 'outfits' && candidate.sourceId) {
                    importedOutfitIdMap?.set(candidate.sourceId, newId);
                }
                touchedCategories.add(targetCategory);
                importedCount += 1;
            } catch (saveErr: unknown) {
                if (importedAvatarId) {
                    void materialImageStorage.deleteAvatar(importedAvatarId);
                }
                failedCount += 1;
                firstError ??= saveErr instanceof Error ? saveErr.message : String(saveErr);
            }
        }

        return { importedCount, failedCount, firstError };
    }

    private resolveBucketTarget(params: {
        fileName: string;
        category?: unknown;
        provider?: unknown;
        strictTagOnly: boolean;
    }): { targetCategory: PresetCategory; targetProvider?: ProviderType } {
        let targetCategory: PresetCategory | null =
            typeof params.category === 'string' && VALID_CATEGORIES.has(params.category)
                ? (params.category as PresetCategory)
                : null;
        let targetProvider: ProviderType | undefined =
            typeof params.provider === 'string' && VALID_PROVIDERS.has(params.provider)
                ? (params.provider as ProviderType)
                : undefined;

        if (!targetCategory) {
            if (params.strictTagOnly) {
                throw new AppValidationError(`${params.fileName} 合集分组缺少有效分类标识`);
            }
            const filterCat = this.selectedCategory.value;
            if (filterCat === 'all') {
                throw new AppValidationError(
                    `${params.fileName} 未携带分类标记：请先在上方筛选栏选定具体分类后再导入单预设/数组文件`
                );
            }
            targetCategory = filterCat;
        }

        const desc = DESCRIPTOR_BY_CATEGORY.get(targetCategory);
        if (!desc) {
            throw new AppValidationError(`不支持的预设分类: ${targetCategory}`);
        }
        if (desc.supportsProvider && !targetProvider) {
            if (params.strictTagOnly) {
                throw new AppValidationError(
                    `${params.fileName} 中「${desc.label}」分组缺少有效生图服务标识`
                );
            }
            const filterProv = this.selectedProvider.value;
            if (filterProv === 'all') {
                throw new AppValidationError(
                    `${params.fileName} 属于「${desc.label}」但未指定生图服务：请在上方筛选栏选定具体服务后再导入`
                );
            }
            targetProvider = filterProv;
        }

        return { targetCategory, targetProvider };
    }

    public async importPresetFiles(files: readonly File[]): Promise<void> {
        if (this.disposed || files.length === 0) return;

        this.isBusy.value = true;
        let importedCount = 0;
        let failedCount = 0;
        let skippedLegacyBuckets = 0;
        let firstError: string | undefined;
        const touchedCategories = new Set<PresetCategory>();
        const existingNamesCache = new Map<string, Set<string>>();
        const importedOutfitIdMap = new Map<string, string>();
        const pendingBuckets: Array<{
            targetCategory: PresetCategory;
            targetProvider?: ProviderType;
            candidates: ReadonlyArray<ParsedPresetCandidate>;
            fallbackBaseName: string;
        }> = [];

        const parseBucketForTarget = (
            targetCategory: PresetCategory,
            dataObj: unknown,
            fileName: string
        ) => {
            if (targetCategory === 'workflows') {
                try {
                    const parsedStandard = parsePresetBatchData(dataObj, fileName);
                    if (
                        parsedStandard.candidates.length > 0 ||
                        parsedStandard.skippedErrors.length === 0
                    ) {
                        return parsedStandard;
                    }
                } catch {
                    // 非标准 preset 封装格式，回退按原生 ComfyUI API 工作流节点图解析
                }
                return parseComfyWorkflowBatchData(dataObj, fileName);
            }
            return parsePresetBatchData(dataObj, fileName);
        };

        try {
            for (const file of files) {
                try {
                    const rawText = await readFileAsText(file);
                    if (this.disposed) return;

                    let parsedJson: unknown;
                    try {
                        parsedJson = JSON.parse(rawText);
                    } catch (err: unknown) {
                        throw new AppValidationError(
                            `${file.name} 非有效 JSON 格式`,
                            err instanceof Error ? err.message : String(err)
                        );
                    }

                    const fallbackBaseName = stripJsonExtension(file.name);

                    if (
                        isPlainObject(parsedJson) &&
                        parsedJson.kind === 'st-da-preset-collection'
                    ) {
                        const rawBundles = Array.isArray(parsedJson.bundles)
                            ? parsedJson.bundles
                            : [];
                        if (rawBundles.length === 0) {
                            throw new AppValidationError(`${file.name} 跨分类合集包为空`);
                        }

                        for (const subBundle of rawBundles) {
                            if (!isPlainObject(subBundle)) {
                                failedCount += 1;
                                firstError ??= `${file.name} 包含无效合集分组`;
                                continue;
                            }
                            if (subBundle.category === 'material_activations') {
                                skippedLegacyBuckets += 1;
                                continue;
                            }
                            try {
                                const { targetCategory, targetProvider } =
                                    this.resolveBucketTarget({
                                        fileName: file.name,
                                        category: subBundle.category,
                                        provider: subBundle.provider,
                                        strictTagOnly: true,
                                    });
                                const { candidates, skippedErrors } = parseBucketForTarget(
                                    targetCategory,
                                    subBundle,
                                    file.name
                                );
                                if (skippedErrors.length > 0) {
                                    failedCount += skippedErrors.length;
                                    firstError ??= skippedErrors[0].userMessage;
                                }
                                if (candidates.length > 0) {
                                    pendingBuckets.push({
                                        targetCategory,
                                        targetProvider,
                                        candidates,
                                        fallbackBaseName,
                                    });
                                }
                            } catch (subErr: unknown) {
                                failedCount += 1;
                                firstError ??=
                                    subErr instanceof AppValidationError
                                        ? subErr.userMessage
                                        : subErr instanceof Error
                                          ? subErr.message
                                          : String(subErr);
                            }
                        }
                        continue;
                    }

                    const isExplicitBundle =
                        isPlainObject(parsedJson) && parsedJson.kind === 'st-da-preset-bundle';
                    const taggedMeta = isPlainObject(parsedJson)
                        ? {
                              category: parsedJson.category,
                              provider: parsedJson.provider,
                          }
                        : {};

                    const { targetCategory, targetProvider } = this.resolveBucketTarget({
                        fileName: file.name,
                        category: taggedMeta.category,
                        provider: taggedMeta.provider,
                        strictTagOnly: isExplicitBundle,
                    });

                    const { candidates, skippedErrors } = parseBucketForTarget(
                        targetCategory,
                        parsedJson,
                        file.name
                    );
                    if (skippedErrors.length > 0) {
                        failedCount += skippedErrors.length;
                        firstError ??= skippedErrors[0].userMessage;
                    }
                    if (candidates.length === 0 && skippedErrors.length === 0) {
                        throw new AppValidationError(`${file.name} 未包含有效预设`);
                    }
                    if (candidates.length > 0) {
                        pendingBuckets.push({
                            targetCategory,
                            targetProvider,
                            candidates,
                            fallbackBaseName,
                        });
                    }
                } catch (fileErr: unknown) {
                    failedCount += 1;
                    logger.warn(`[PresetsManagerState] 导入文件失败 (${file.name}):`, fileErr);
                    firstError ??=
                        fileErr instanceof AppValidationError
                            ? fileErr.userMessage
                            : fileErr instanceof Error
                              ? fileErr.message
                              : String(fileErr);
                }
            }

            // 按依赖顺序导入：先提交 outfits 再提交 characters，使同批导入的角色可直接解析并重映射关联服装 ID
            const getCategoryPriority = (cat: PresetCategory): number =>
                cat === 'outfits' ? 0 : cat === 'characters' ? 2 : 1;
            pendingBuckets.sort(
                (a, b) =>
                    getCategoryPriority(a.targetCategory) - getCategoryPriority(b.targetCategory)
            );

            for (const bucket of pendingBuckets) {
                const stats = await this.commitBucketCandidates({
                    targetCategory: bucket.targetCategory,
                    targetProvider: bucket.targetProvider,
                    candidates: bucket.candidates,
                    fallbackBaseName: bucket.fallbackBaseName,
                    existingNamesCache,
                    touchedCategories,
                    importedOutfitIdMap,
                });
                importedCount += stats.importedCount;
                failedCount += stats.failedCount;
                firstError ??= stats.firstError;
                if (this.disposed) return;
            }

            if (touchedCategories.size > 0) {
                this.afterPresetsMutated(touchedCategories);
            }

            const legacyNote =
                skippedLegacyBuckets > 0
                    ? `已跳过 ${skippedLegacyBuckets} 组已废弃的「启用设置」合集分类（现已由聊天元数据自动隔离管理）`
                    : '';
            if (importedCount === 0 && failedCount === 0 && skippedLegacyBuckets > 0) {
                Toast.show(legacyNote, { level: 'info' });
                return;
            }
            const summary = formatBatchImportSummary(importedCount, failedCount, firstError);
            const finalMessage = legacyNote ? `${summary}；${legacyNote}` : summary;
            const toastLevel =
                importedCount === 0 ? 'error' : failedCount > 0 ? 'warning' : 'success';
            Toast.show(finalMessage, { level: toastLevel });
        } finally {
            this.isBusy.value = false;
        }
    }

    private afterPresetsMutated(categories: ReadonlySet<PresetCategory>): void {
        if (categories.has('themes')) {
            themeService.applyCurrentTheme();
        }
        for (const cat of categories) {
            if (
                cat === 'characters' ||
                cat === 'outfits' ||
                cat === 'material_extractions' ||
                cat === 'material_formats' ||
                cat in PROMPT_CHANNEL_KEY_MAP
            ) {
                void promptInjector.scheduleSyncToHost();
                break;
            }
        }
        this.refreshEntries();
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
    }
}
