/**
 * 会话级素材启用规则与档案隔离存储服务 (SessionMaterialStore)。
 *
 * @remarks
 * 严格隔离「运行时会话素材」与「全局持久化预设库」：
 * 1. 每个聊天会话从空白起步，仅由本会话独立管理自己的角色/服装档案与启用规则，
 *    全部持久化在 SillyTavern 当前聊天的 `chatMetadata[SESSION_MATERIAL_METADATA_KEY]` 中，随聊天切换或删除自动隔离；
 * 2. 全局 `presets.characters` / `presets.outfits` 仅作为持久化模板库，运行时（提示词注入、`$...$` 宏解析与词库联想）
 *    均只读取当前会话内的素材集合；启用开关 (`enabled`) 仅控制是否注入上下文，不阻碍 `$名称-宏-状态$` 宏调用；
 * 3. 支持从全局预设库显式导入或覆盖到当前会话 (`importGlobalToSession`)，
 *    也支持将当前会话中新增或演进的档案导出或覆盖写回至全局预设库 (`exportSessionToGlobal`)，写回时保留当前会话副本不移除；
 * 4. 宿主未打开聊天（如酒馆欢迎页 `chatId` 为空）或缺少 `chatMetadata` 时，写入不会静默持久化到无效对象，而是按会话告警并暂存页面内存；
 * 5. 在读取解析与状态写入边界一次性完成角色/服装档案数据结构标准化及关联绑定服装统一拷入，并维护只读读取缓存。
 */

import type {
    ActivationTriggerMode,
    CharacterPresetData,
    MaterialItemActivationRule,
    OutfitPresetData,
    PresetItem,
    SessionMaterialState,
    SessionMaterialSyncMeta,
} from '@types';
import { normalizeCharacterData, normalizeOutfitData } from '../domain/material';
import { normalizePresetNameKey } from '../domain/preset/preset-validation';
import {
    getHostActiveChatId,
    getHostChatMetadata,
    isHostContextAvailable,
    saveHostChatMetadata,
} from '../host';
import { eventBus } from '../util/event-bus';
import { logger } from '../util/logger';
import { FORBIDDEN_MERGE_KEYS, isPlainObject } from '../util/object-safety';

/** 持久化在 SillyTavern `chatMetadata` 中的会话素材命名空间键名 */
export const SESSION_MATERIAL_METADATA_KEY = 'st_da_session_materials' as const;

/** 单条当前会话角色/服装视图模型（严格源自当前会话池） */
export interface ResolvedSessionMaterialItem<T> {
    readonly id: string;
    readonly item: PresetItem<T>;
    readonly rule: MaterialItemActivationRule;
    readonly syncMeta?: SessionMaterialSyncMeta;
}

/** 全局预设库读写端口，避免 Store 内部产生循环依赖 */
export interface GlobalMaterialStorePort {
    getCharacters(): PresetItem<CharacterPresetData>[];
    getOutfits(): PresetItem<OutfitPresetData>[];
    saveGlobalCharacter(item: PresetItem<CharacterPresetData>): void;
    saveGlobalOutfit(item: PresetItem<OutfitPresetData>): void;
}

export interface SessionMaterialStoreOptions {
    readonly globalPort?: GlobalMaterialStorePort;
}

export type SessionMaterialCommitReason =
    | 'rule-updated'
    | 'config-updated'
    | 'material-synced'
    | 'session-changed'
    | 'reset'
    | 'ai-tracked'
    | 'ai-reverted';

export interface UpsertSessionMaterialOptions {
    readonly enable?: boolean;
    readonly triggerMode?: ActivationTriggerMode;
    readonly globalSyncId?: string;
    readonly reason?: SessionMaterialCommitReason;
}

export interface ImportGlobalToSessionOptions {
    /** 显式覆盖当前会话中的指定条目 ID；未传时结合 mode 决定新增或按关联/同名覆盖 */
    readonly targetSessionId?: string;
    /** `add` 作为新项添加到会话（默认）；`overwrite` 若存在关联或同名会话项则覆盖更新，否则新增 */
    readonly mode?: 'add' | 'overwrite';
    /** 新增条目时的初始启用状态（覆盖已有条目时仅在显式传入时调整规则） */
    readonly enable?: boolean;
    /** 新增条目时的初始触发模式（覆盖已有条目时仅在显式传入时调整规则） */
    readonly triggerMode?: ActivationTriggerMode;
}

export interface ImportGlobalToSessionResult {
    readonly sessionId: string;
    readonly name: string;
    readonly mode: 'created' | 'overwritten';
    /** 导入角色时顺带随角色拷入当前会话的绑定服装数量 */
    readonly bundledOutfitCount: number;
}

export interface ExportSessionToGlobalOptions {
    readonly mode?: 'overwrite' | 'save_as_new';
    readonly targetGlobalId?: string;
    readonly newName?: string;
}

export interface ExportMaterialToGlobalOptions extends ExportSessionToGlobalOptions {
    /** 可选关联的已存会话条目 ID；仅当该条目存在于当前会话时同步刷新 `syncMeta` */
    readonly linkedSessionId?: string;
}

export interface ExportSessionToGlobalResult {
    readonly globalId: string;
    readonly name: string;
    readonly mode: 'created' | 'updated';
    /** 导出角色至全局时被剔除的仅会话本地服装绑定数量 */
    readonly droppedLocalOutfitCount?: number;
}

const DEFAULT_FALLBACK_CHAT_KEY = '__default_session__';

/** 创建空白会话级素材状态 */
export function createEmptySessionMaterialState(): SessionMaterialState {
    return {
        version: 1,
        scanDepth: 2,
        characterRules: {},
        outfitRules: {},
        sessionCharacters: {},
        sessionOutfits: {},
        syncMeta: {},
    };
}

function normalizeRuleEntry(raw: unknown): MaterialItemActivationRule | undefined {
    if (!isPlainObject(raw)) {
        return undefined;
    }
    return {
        enabled: Boolean(raw.enabled),
        triggerMode: raw.triggerMode === 'always' ? 'always' : 'keyword',
    };
}

function normalizeRulesDict(
    raw: unknown,
    validEntityIds: ReadonlySet<string>
): Record<string, MaterialItemActivationRule> {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: Record<string, MaterialItemActivationRule> = {};
    for (const [key, val] of Object.entries(raw)) {
        const cleanKey = key.trim();
        if (FORBIDDEN_MERGE_KEYS.has(key) || !cleanKey || !validEntityIds.has(cleanKey)) {
            continue;
        }
        const rule = normalizeRuleEntry(val);
        if (rule) {
            out[cleanKey] = rule;
        }
    }
    return out;
}

function normalizePresetDict<T>(
    raw: unknown,
    normalizeData: (rawData: Record<string, unknown>) => T
): Record<string, PresetItem<T>> {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: Record<string, PresetItem<T>> = {};
    for (const [key, val] of Object.entries(raw)) {
        if (FORBIDDEN_MERGE_KEYS.has(key) || !key.trim()) continue;
        if (!isPlainObject(val) || !isPlainObject(val.data)) continue;
        const id = typeof val.id === 'string' && val.id.trim() ? val.id.trim() : key.trim();
        const name = typeof val.name === 'string' ? val.name : '';
        const cloned = structuredClone(val) as Record<string, unknown>;
        out[id] = {
            ...(cloned as unknown as PresetItem<T>),
            id,
            name,
            data: normalizeData(cloned.data as Record<string, unknown>),
        };
    }
    return out;
}

function normalizeSyncMetaDict(raw: unknown): Record<string, SessionMaterialSyncMeta> {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: Record<string, SessionMaterialSyncMeta> = {};
    for (const [key, val] of Object.entries(raw)) {
        if (FORBIDDEN_MERGE_KEYS.has(key) || !key.trim() || !isPlainObject(val)) continue;
        const syncedAt =
            typeof val.syncedAt === 'number' && Number.isFinite(val.syncedAt) ? val.syncedAt : 0;
        const globalId =
            typeof val.globalId === 'string' && val.globalId.trim()
                ? val.globalId.trim()
                : undefined;
        out[key] = {
            ...(globalId ? { globalId } : {}),
            syncedAt,
        };
    }
    return out;
}

/** 将外部反序列化的会话素材对象规范化为完整的 `SessionMaterialState`（自动清洗悬空规则与历史废弃字段） */
export function normalizeSessionMaterialState(raw: unknown): SessionMaterialState {
    const empty = createEmptySessionMaterialState();
    if (!isPlainObject(raw)) {
        return empty;
    }

    const scanDepthRaw = raw.scanDepth;
    const scanDepth =
        typeof scanDepthRaw === 'number' && Number.isFinite(scanDepthRaw) && scanDepthRaw >= 0
            ? Math.floor(scanDepthRaw)
            : empty.scanDepth;

    const sessionCharacters = normalizePresetDict<CharacterPresetData>(
        raw.sessionCharacters,
        normalizeCharacterData
    );
    const sessionOutfits = normalizePresetDict<OutfitPresetData>(
        raw.sessionOutfits,
        normalizeOutfitData
    );

    return {
        version: 1,
        scanDepth,
        characterRules: normalizeRulesDict(raw.characterRules, new Set(Object.keys(sessionCharacters))),
        outfitRules: normalizeRulesDict(raw.outfitRules, new Set(Object.keys(sessionOutfits))),
        sessionCharacters,
        sessionOutfits,
        syncMeta: normalizeSyncMetaDict(raw.syncMeta),
    };
}

function resolveSessionBucket<T>(
    kind: 'character' | 'outfit',
    sessionDict: Readonly<Record<string, PresetItem<T>>>,
    rulesDict: Readonly<Record<string, MaterialItemActivationRule>>,
    syncMetaDict?: Readonly<Record<string, SessionMaterialSyncMeta>>
): ResolvedSessionMaterialItem<T>[] {
    const result: ResolvedSessionMaterialItem<T>[] = [];
    for (const [id, sessionItem] of Object.entries(sessionDict)) {
        if (!sessionItem) continue;
        const metaKey = buildSyncMetaKey(kind, id);
        const existingRule = rulesDict[id];
        result.push({
            id,
            item: structuredClone(sessionItem),
            rule: existingRule
                ? { ...existingRule }
                : { enabled: true, triggerMode: 'keyword' },
            syncMeta: syncMetaDict?.[metaKey],
        });
    }
    return result;
}

/**
 * 纯函数：读取当前会话内部严格隔离的角色与服装清单（不混入全局预设库条目）。
 */
export function getResolvedSessionMaterials(sessionState?: SessionMaterialState | null): {
    readonly characters: ResolvedSessionMaterialItem<CharacterPresetData>[];
    readonly outfits: ResolvedSessionMaterialItem<OutfitPresetData>[];
} {
    const session = sessionState ?? createEmptySessionMaterialState();
    return {
        characters: resolveSessionBucket(
            'character',
            session.sessionCharacters,
            session.characterRules,
            session.syncMeta
        ),
        outfits: resolveSessionBucket(
            'outfit',
            session.sessionOutfits,
            session.outfitRules,
            session.syncMeta
        ),
    };
}

function buildSyncMetaKey(kind: 'character' | 'outfit', id: string): string {
    return `${kind}:${id}`;
}

function buildUniqueSessionId(
    kind: 'character' | 'outfit',
    baseName: string,
    usedIds: ReadonlySet<string>
): string {
    const prefix = kind === 'character' ? 'char_' : 'outfit_';
    const slug = baseName.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 20);
    const stamp = Date.now().toString(36);
    let candidate = `${prefix}${slug ? `${slug}_` : ''}${stamp}`;
    let seq = 1;
    while (usedIds.has(candidate)) {
        candidate = `${prefix}${slug ? `${slug}_` : ''}${stamp}_${seq++}`;
    }
    return candidate;
}

function resolveUniquePresetCopyName(
    desiredName: string,
    existingList: ReadonlyArray<{ id: string; name: string }>,
    excludeId?: string
): string {
    const base = desiredName.trim() || '未命名档案';
    const takenKeys = new Set(
        existingList
            .filter((p) => p.id !== excludeId)
            .map((p) => normalizePresetNameKey(p.name))
            .filter(Boolean)
    );
    if (!takenKeys.has(normalizePresetNameKey(base))) {
        return base;
    }
    let idx = 2;
    while (idx < 10000) {
        const candidate = `${base} (${idx})`;
        if (!takenKeys.has(normalizePresetNameKey(candidate))) {
            return candidate;
        }
        idx += 1;
    }
    return `${base} (${Date.now()})`;
}

function pruneOutfitRefFromSessionChars(
    sessionCharacters: Record<string, PresetItem<CharacterPresetData>>,
    outfitIdToRemove: string
): Record<string, PresetItem<CharacterPresetData>> {
    let anyChanged = false;
    const nextChars: Record<string, PresetItem<CharacterPresetData>> = {};
    for (const [cid, cItem] of Object.entries(sessionCharacters)) {
        const bound = cItem.data?.boundOutfitIds || [];
        if (bound.some((bid) => bid.trim() === outfitIdToRemove)) {
            anyChanged = true;
            nextChars[cid] = {
                ...cItem,
                data: {
                    ...cItem.data,
                    boundOutfitIds: bound.filter((bid) => bid.trim() !== outfitIdToRemove),
                },
            };
        } else {
            nextChars[cid] = cItem;
        }
    }
    return anyChanged ? nextChars : sessionCharacters;
}

/** 会话素材只读缓存快照 */
interface SessionMaterialReadCache {
    readonly chatId: string | undefined;
    readonly fallbackKey: string;
    readonly hostMetaRef: Record<string, unknown> | undefined;
    readonly rawRef: unknown;
    readonly version: number;
    readonly state: SessionMaterialState;
    readonly resolved: {
        readonly characters: ResolvedSessionMaterialItem<CharacterPresetData>[];
        readonly outfits: ResolvedSessionMaterialItem<OutfitPresetData>[];
    };
}

/**
 * 当前聊天会话素材启用规则与档案隔离存储管理器。
 */
export class SessionMaterialStore {
    private globalPort?: GlobalMaterialStorePort;
    private readonly fallbackSessions = new Map<string, SessionMaterialState>();
    private lastWarnedMissingHostKey: string | null = null;
    private cacheVersion = 0;
    private readCache: SessionMaterialReadCache | null = null;

    public constructor(options: SessionMaterialStoreOptions = {}) {
        this.globalPort = options.globalPort;
    }

    public setGlobalPort(port: GlobalMaterialStorePort): void {
        this.globalPort = port;
    }

    public hasHostMetadataBacking(): boolean {
        return Boolean(getHostChatMetadata());
    }

    public getActiveChatId(): string | undefined {
        return getHostActiveChatId();
    }

    private getFallbackKey(): string {
        return getHostActiveChatId() || DEFAULT_FALLBACK_CHAT_KEY;
    }

    private warnMissingHostMetadataIfNeeded(): void {
        if (!isHostContextAvailable()) {
            return;
        }
        const activeChatId = getHostActiveChatId();
        const warnKey = activeChatId || '__no_active_chat__';
        if (this.lastWarnedMissingHostKey === warnKey) {
            return;
        }
        this.lastWarnedMissingHostKey = warnKey;
        if (activeChatId) {
            logger.warn(
                `[SessionMaterialStore] 检测到 SillyTavern 宿主上下文缺少有效 chatMetadata (chatId: ${activeChatId})，当前会话素材修改仅暂存于内存回退区，刷新页面后将丢失`
            );
        } else {
            logger.warn(
                '[SessionMaterialStore] 当前未打开任何 SillyTavern 聊天会话（chatId 为空），会话素材修改仅暂存于页面内存，不会随聊天文件持久化'
            );
        }
    }

    private readCachedEntry(): SessionMaterialReadCache {
        const chatId = getHostActiveChatId();
        const fallbackKey = chatId || DEFAULT_FALLBACK_CHAT_KEY;
        const hostMetaRef = getHostChatMetadata();
        const rawRef = hostMetaRef
            ? hostMetaRef[SESSION_MATERIAL_METADATA_KEY]
            : this.fallbackSessions.get(fallbackKey);
        const version = this.cacheVersion;

        if (
            this.readCache &&
            this.readCache.chatId === chatId &&
            this.readCache.fallbackKey === fallbackKey &&
            this.readCache.hostMetaRef === hostMetaRef &&
            this.readCache.rawRef === rawRef &&
            this.readCache.version === version
        ) {
            return this.readCache;
        }

        const state = normalizeSessionMaterialState(rawRef);
        const resolved = getResolvedSessionMaterials(state);
        this.readCache = {
            chatId,
            fallbackKey,
            hostMetaRef,
            rawRef,
            version,
            state,
            resolved,
        };
        return this.readCache;
    }

    /** 读取当前会话素材状态只读缓存快照 */
    public getState(): SessionMaterialState {
        return this.readCachedEntry().state;
    }

    /** 读取当前会话已解析的角色与服装视图模型只读缓存列表 */
    public getResolvedMaterials(): {
        readonly characters: ResolvedSessionMaterialItem<CharacterPresetData>[];
        readonly outfits: ResolvedSessionMaterialItem<OutfitPresetData>[];
    } {
        return this.readCachedEntry().resolved;
    }

    private commitState(
        nextState: SessionMaterialState,
        reason: SessionMaterialCommitReason,
        options?: { readonly alreadyNormalized?: boolean }
    ): SessionMaterialState {
        const normalized = options?.alreadyNormalized
            ? nextState
            : normalizeSessionMaterialState(nextState);
        const stored = structuredClone(normalized);
        const chatId = getHostActiveChatId();
        const fallbackKey = chatId || DEFAULT_FALLBACK_CHAT_KEY;
        const hostMeta = getHostChatMetadata();

        if (hostMeta) {
            this.lastWarnedMissingHostKey = null;
            hostMeta[SESSION_MATERIAL_METADATA_KEY] = stored;
            saveHostChatMetadata();
        } else {
            this.warnMissingHostMetadataIfNeeded();
            this.fallbackSessions.set(fallbackKey, stored);
        }

        this.cacheVersion += 1;
        this.readCache = {
            chatId,
            fallbackKey,
            hostMetaRef: hostMeta,
            rawRef: stored,
            version: this.cacheVersion,
            state: normalized,
            resolved: getResolvedSessionMaterials(normalized),
        };

        eventBus.emit('session-materials:updated', {
            chatId,
            reason,
        });
        return normalized;
    }

    /** 更新当前会话通用设置 (`scanDepth`) */
    public updateConfig(patch: { scanDepth?: number }): SessionMaterialState {
        const cur = this.getState();
        const nextScanDepth =
            typeof patch.scanDepth === 'number' && Number.isFinite(patch.scanDepth)
                ? Math.max(0, Math.floor(patch.scanDepth))
                : cur.scanDepth;

        return this.commitState(
            {
                ...cur,
                scanDepth: nextScanDepth,
            },
            'config-updated',
            { alreadyNormalized: true }
        );
    }

    /** 设置当前会话中指定角色或服装的启用注入规则（仅对存在于当前会话池中的条目生效） */
    public setRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: Partial<MaterialItemActivationRule>
    ): SessionMaterialState {
        const cleanId = (materialId || '').trim();
        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        if (!cleanId || !(cleanId in cur[storeKey])) {
            return cur;
        }
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const rules = cur[ruleGroup];
        const prev = rules[cleanId];
        const nextMode: ActivationTriggerMode =
            patch.triggerMode !== undefined
                ? patch.triggerMode === 'always'
                    ? 'always'
                    : 'keyword'
                : (prev?.triggerMode ?? 'keyword');
        // 切换为常驻模式时自动启用开关，保持直观交互语义
        const nextEnabled =
            patch.enabled !== undefined
                ? Boolean(patch.enabled)
                : patch.triggerMode === 'always'
                  ? true
                  : (prev?.enabled ?? true);

        return this.commitState(
            {
                ...cur,
                [ruleGroup]: {
                    ...rules,
                    [cleanId]: {
                        enabled: nextEnabled,
                        triggerMode: nextMode,
                    },
                },
            },
            'rule-updated',
            { alreadyNormalized: true }
        );
    }

    /**
     * 在当前提交草稿中解析并统一拷入角色 `boundOutfitIds` 尚未收录到会话的全局绑定服装：
     * 已存在于当前会话（含命中 `syncMeta.globalId`）时直接复用其会话 ID 并跳过重复写入。
     */
    private resolveOrImportBoundOutfits(
        rawBoundIds: readonly string[],
        nextSessionOutfits: Record<string, PresetItem<OutfitPresetData>>,
        nextOutfitRules: Record<string, MaterialItemActivationRule>,
        nextSyncMeta: Record<string, SessionMaterialSyncMeta>,
        now: number,
        options: { readonly dropUnresolved: boolean }
    ): { readonly remappedBoundIds: string[]; readonly bundledOutfitCount: number } {
        if (rawBoundIds.length === 0) {
            return { remappedBoundIds: [], bundledOutfitCount: 0 };
        }

        const remappedBoundIds: string[] = [];
        let bundledOutfitCount = 0;
        let cachedGlobalOutfits: PresetItem<OutfitPresetData>[] | null = null;

        const pushUniqueId = (id: string) => {
            if (id && !remappedBoundIds.includes(id)) {
                remappedBoundIds.push(id);
            }
        };

        for (const rawBid of rawBoundIds) {
            const cleanBid = (rawBid || '').trim();
            if (!cleanBid) continue;

            if (cleanBid in nextSessionOutfits) {
                pushUniqueId(cleanBid);
                continue;
            }

            const linkedEntry = Object.entries(nextSyncMeta).find(
                ([k, meta]) =>
                    k.startsWith('outfit:') &&
                    meta.globalId === cleanBid &&
                    k.slice('outfit:'.length) in nextSessionOutfits
            );
            if (linkedEntry) {
                pushUniqueId(linkedEntry[0].slice('outfit:'.length));
                continue;
            }

            if (cachedGlobalOutfits === null) {
                cachedGlobalOutfits = this.globalPort ? this.globalPort.getOutfits() : [];
            }
            const globalOutfit = cachedGlobalOutfits.find((o) => o.id === cleanBid);
            if (!globalOutfit) {
                if (!options.dropUnresolved) {
                    pushUniqueId(cleanBid);
                }
                continue;
            }

            const usedOutfitIds = new Set(Object.keys(nextSessionOutfits));
            const sessionOutfitId = !usedOutfitIds.has(cleanBid)
                ? cleanBid
                : buildUniqueSessionId('outfit', globalOutfit.name || 'outfit', usedOutfitIds);
            const outfitName = resolveUniquePresetCopyName(
                (globalOutfit.name || globalOutfit.data?.name || '专属服装').trim(),
                Object.values(nextSessionOutfits)
            );
            const normalizedOutfitData = normalizeOutfitData(globalOutfit.data);
            normalizedOutfitData.name = outfitName;
            const clonedOutfit: PresetItem<OutfitPresetData> = {
                ...structuredClone(globalOutfit),
                id: sessionOutfitId,
                name: outfitName,
                data: normalizedOutfitData,
                updatedAt: now,
            };

            nextSessionOutfits[sessionOutfitId] = clonedOutfit;
            nextOutfitRules[sessionOutfitId] = {
                enabled: false,
                triggerMode: 'keyword',
            };
            nextSyncMeta[buildSyncMetaKey('outfit', sessionOutfitId)] = {
                globalId: globalOutfit.id,
                syncedAt: now,
            };
            bundledOutfitCount += 1;
            pushUniqueId(sessionOutfitId);
        }

        return { remappedBoundIds, bundledOutfitCount };
    }

    /**
     * 向当前会话新增或保存更新一条角色/服装档案（写入边界完成标准化并随同导入关联全局服装）。
     */
    public upsertSessionMaterial<T extends CharacterPresetData | OutfitPresetData>(
        kind: 'character' | 'outfit',
        item: PresetItem<T>,
        options?: UpsertSessionMaterialOptions
    ): PresetItem<T> {
        const cleanId = (item.id || '').trim();
        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const existingMap = cur[storeKey] as Record<string, PresetItem<T>>;
        const usedIds = new Set(Object.keys(existingMap));
        const targetId = cleanId || buildUniqueSessionId(kind, item.name || 'session', usedIds);

        const now = Date.now();
        const normalizedData =
            kind === 'character'
                ? normalizeCharacterData(item.data as unknown as Record<string, unknown>)
                : normalizeOutfitData(item.data as unknown as Record<string, unknown>);
        const trimmedName = (item.name || normalizedData.name || '').trim();
        if (trimmedName) {
            normalizedData.name = trimmedName;
        }

        const nextSessionOutfits = { ...cur.sessionOutfits };
        const nextOutfitRules = { ...cur.outfitRules };
        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        if (kind === 'character') {
            const charData = normalizedData as CharacterPresetData;
            if (charData.boundOutfitIds.length > 0) {
                const { remappedBoundIds } = this.resolveOrImportBoundOutfits(
                    charData.boundOutfitIds,
                    nextSessionOutfits,
                    nextOutfitRules,
                    nextSyncMeta,
                    now,
                    { dropUnresolved: false }
                );
                charData.boundOutfitIds = remappedBoundIds;
            }
        }

        const savedItem: PresetItem<T> = {
            ...structuredClone(item),
            id: targetId,
            name: trimmedName || item.name || targetId,
            data: normalizedData as T,
            updatedAt: item.updatedAt || now,
        };

        if (options?.globalSyncId) {
            nextSyncMeta[buildSyncMetaKey(kind, targetId)] = {
                globalId: options.globalSyncId,
                syncedAt: now,
            };
        }

        const nextRules =
            kind === 'outfit' ? nextOutfitRules : { ...cur[ruleGroup] };
        const prevRule = nextRules[targetId];
        if (!prevRule || options?.enable !== undefined || options?.triggerMode !== undefined) {
            nextRules[targetId] = {
                enabled: options?.enable ?? prevRule?.enabled ?? true,
                triggerMode: options?.triggerMode ?? prevRule?.triggerMode ?? 'keyword',
            };
        }

        this.commitState(
            {
                ...cur,
                sessionOutfits:
                    kind === 'outfit'
                        ? {
                              ...nextSessionOutfits,
                              [targetId]: savedItem as unknown as PresetItem<OutfitPresetData>,
                          }
                        : nextSessionOutfits,
                sessionCharacters:
                    kind === 'character'
                        ? {
                              ...cur.sessionCharacters,
                              [targetId]: savedItem as unknown as PresetItem<CharacterPresetData>,
                          }
                        : cur.sessionCharacters,
                outfitRules: kind === 'outfit' ? nextRules : nextOutfitRules,
                characterRules: kind === 'character' ? nextRules : cur.characterRules,
                syncMeta: nextSyncMeta,
            },
            options?.reason ?? 'material-synced',
            { alreadyNormalized: true }
        );
        return savedItem;
    }

    /**
     * 从当前会话中移除一条角色或服装档案（不影响全局预设库；移除服装时同步清理会话角色上的对应引用）。
     */
    public deleteSessionMaterial(
        kind: 'character' | 'outfit',
        materialId: string,
        reason: SessionMaterialCommitReason = 'material-synced'
    ): boolean {
        const cleanId = (materialId || '').trim();
        if (!cleanId) return false;
        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const existingMap = cur[storeKey];
        if (!(cleanId in existingMap)) {
            return false;
        }

        const nextStoreMap = { ...existingMap };
        delete nextStoreMap[cleanId];

        const nextRules = { ...cur[ruleGroup] };
        delete nextRules[cleanId];

        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        delete nextSyncMeta[buildSyncMetaKey(kind, cleanId)];

        const nextSessionChars =
            kind === 'outfit'
                ? pruneOutfitRefFromSessionChars(cur.sessionCharacters, cleanId)
                : cur.sessionCharacters;

        this.commitState(
            {
                ...cur,
                ...(kind === 'outfit' ? { sessionCharacters: nextSessionChars } : {}),
                [storeKey]: nextStoreMap,
                [ruleGroup]: nextRules,
                syncMeta: nextSyncMeta,
            },
            reason,
            { alreadyNormalized: true }
        );
        return true;
    }

    /**
     * 全局预设库 ➔ 当前会话：导入或覆盖更新指定全局角色/服装预设到当前会话。
     * 导入角色时若其 `boundOutfitIds` 包含当前会话尚未收录的全局服装，将一并拷入 `sessionOutfits`
     *（其独立启用规则默认保持关闭，确保角色与所属服装随时可自足注入而不污染独立服装列表）。
     */
    public importGlobalToSession(
        kind: 'character' | 'outfit',
        globalId: string,
        options: ImportGlobalToSessionOptions = {}
    ): ImportGlobalToSessionResult | null {
        const cleanGlobalId = (globalId || '').trim();
        if (!cleanGlobalId || !this.globalPort) return null;

        const globalItem =
            kind === 'character'
                ? this.globalPort.getCharacters().find((g) => g.id === cleanGlobalId)
                : this.globalPort.getOutfits().find((g) => g.id === cleanGlobalId);
        if (!globalItem) return null;

        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const existingMap = cur[storeKey] as Record<string, PresetItem<CharacterPresetData | OutfitPresetData>>;
        const existingList = Object.values(existingMap);
        const now = Date.now();

        let targetSessionId: string | undefined;
        const explicitTargetId = options.targetSessionId?.trim();
        if (explicitTargetId && explicitTargetId in existingMap) {
            targetSessionId = explicitTargetId;
        } else if (options.mode === 'overwrite') {
            const matchedByLink = Object.entries(cur.syncMeta || {}).find(
                ([k, meta]) => k.startsWith(`${kind}:`) && meta.globalId === cleanGlobalId
            );
            const linkedId = matchedByLink?.[0].slice(kind.length + 1);
            if (linkedId && linkedId in existingMap) {
                targetSessionId = linkedId;
            } else if (cleanGlobalId in existingMap) {
                targetSessionId = cleanGlobalId;
            } else {
                const nameKey = normalizePresetNameKey(globalItem.name || globalItem.data?.name || '');
                const matchedByName = existingList.find(
                    (item) => normalizePresetNameKey(item.name || item.data?.name || '') === nameKey
                );
                targetSessionId = matchedByName?.id;
            }
        }

        const isOverwrite = Boolean(targetSessionId);
        const usedIds = new Set(Object.keys(existingMap));
        const finalSessionId = targetSessionId
            ? targetSessionId
            : !usedIds.has(cleanGlobalId)
              ? cleanGlobalId
              : buildUniqueSessionId(kind, globalItem.name || 'imported', usedIds);

        const desiredName = (globalItem.name || globalItem.data?.name || '导入档案').trim();
        const finalName = resolveUniquePresetCopyName(
            desiredName,
            existingList,
            isOverwrite ? finalSessionId : undefined
        );

        const nextSessionChars = { ...cur.sessionCharacters };
        const nextSessionOutfits = { ...cur.sessionOutfits };
        const nextCharRules = { ...cur.characterRules };
        const nextOutfitRules = { ...cur.outfitRules };
        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        let bundledOutfitCount = 0;

        const normalizedGlobalData =
            kind === 'character'
                ? normalizeCharacterData(globalItem.data as unknown as Record<string, unknown>)
                : normalizeOutfitData(globalItem.data as unknown as Record<string, unknown>);
        normalizedGlobalData.name = finalName;
        const clonedGlobal: PresetItem<CharacterPresetData | OutfitPresetData> = {
            ...structuredClone(globalItem),
            id: finalSessionId,
            name: finalName,
            data: normalizedGlobalData,
            updatedAt: now,
        };

        if (kind === 'character') {
            const charItem = clonedGlobal as PresetItem<CharacterPresetData>;
            const rawBoundIds = charItem.data.boundOutfitIds || [];
            if (rawBoundIds.length > 0) {
                const resolvedOutfits = this.resolveOrImportBoundOutfits(
                    rawBoundIds,
                    nextSessionOutfits,
                    nextOutfitRules,
                    nextSyncMeta,
                    now,
                    { dropUnresolved: true }
                );
                charItem.data.boundOutfitIds = resolvedOutfits.remappedBoundIds;
                bundledOutfitCount = resolvedOutfits.bundledOutfitCount;
            }
            nextSessionChars[finalSessionId] = charItem;
            const prevRule = nextCharRules[finalSessionId];
            if (!isOverwrite || options.enable !== undefined || options.triggerMode !== undefined || !prevRule) {
                nextCharRules[finalSessionId] = {
                    enabled: options.enable ?? prevRule?.enabled ?? true,
                    triggerMode: options.triggerMode ?? prevRule?.triggerMode ?? 'keyword',
                };
            }
        } else {
            nextSessionOutfits[finalSessionId] = clonedGlobal as PresetItem<OutfitPresetData>;
            const prevRule = nextOutfitRules[finalSessionId];
            if (!isOverwrite || options.enable !== undefined || options.triggerMode !== undefined || !prevRule) {
                nextOutfitRules[finalSessionId] = {
                    enabled: options.enable ?? prevRule?.enabled ?? true,
                    triggerMode: options.triggerMode ?? prevRule?.triggerMode ?? 'keyword',
                };
            }
        }

        nextSyncMeta[buildSyncMetaKey(kind, finalSessionId)] = {
            globalId: cleanGlobalId,
            syncedAt: now,
        };

        this.commitState(
            {
                ...cur,
                characterRules: nextCharRules,
                outfitRules: nextOutfitRules,
                sessionCharacters: nextSessionChars,
                sessionOutfits: nextSessionOutfits,
                syncMeta: nextSyncMeta,
            },
            'material-synced',
            { alreadyNormalized: true }
        );

        return {
            sessionId: finalSessionId,
            name: finalName,
            mode: isOverwrite ? 'overwritten' : 'created',
            bundledOutfitCount,
        };
    }

    /**
     * 当前会话 / 编辑草稿 ➔ 全局预设库：将指定档案条目导出为新全局预设，或覆盖写回至指定全局预设。
     * 不改写当前会话内档案本体；仅当 `options.linkedSessionId` 指向当前会话已存档案时更新 `syncMeta`。
     */
    public exportMaterialItemToGlobal(
        kind: 'character' | 'outfit',
        sourceItem: PresetItem<CharacterPresetData | OutfitPresetData>,
        options: ExportMaterialToGlobalOptions = {}
    ): ExportSessionToGlobalResult | null {
        if (!this.globalPort) return null;

        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const cleanSessionId = (options.linkedSessionId || sourceItem.id || '').trim();
        const hasPersistedSession = Boolean(cleanSessionId && cleanSessionId in cur[storeKey]);

        const globalList =
            kind === 'character' ? this.globalPort.getCharacters() : this.globalPort.getOutfits();
        const metaKey = cleanSessionId ? buildSyncMetaKey(kind, cleanSessionId) : '';
        const targetLookupId =
            (options.targetGlobalId || '').trim() ||
            (metaKey ? cur.syncMeta?.[metaKey]?.globalId : undefined) ||
            cleanSessionId;
        const existingGlobalById = targetLookupId
            ? globalList.find((g) => g.id === targetLookupId)
            : undefined;

        const mode = options.mode ?? (existingGlobalById ? 'overwrite' : 'save_as_new');
        const targetExisting = mode === 'overwrite' ? existingGlobalById : undefined;
        const desiredRawName = (
            options.newName ||
            sourceItem.name ||
            sourceItem.data?.name ||
            targetExisting?.name ||
            ''
        ).trim();
        const now = Date.now();

        let targetGlobalId: string;
        let finalName: string;
        let resultMode: 'created' | 'updated';
        if (targetExisting) {
            targetGlobalId = targetExisting.id;
            finalName = resolveUniquePresetCopyName(
                desiredRawName || targetExisting.name,
                globalList,
                targetExisting.id
            );
            resultMode = 'updated';
        } else {
            const usedGlobalIds = new Set(globalList.map((g) => g.id));
            targetGlobalId =
                cleanSessionId && !usedGlobalIds.has(cleanSessionId)
                    ? cleanSessionId
                    : buildUniqueSessionId(kind, desiredRawName || 'synced', usedGlobalIds);
            finalName = resolveUniquePresetCopyName(desiredRawName, globalList);
            resultMode = 'created';
        }

        const clonedData = structuredClone(sourceItem.data);
        clonedData.name = finalName;

        let droppedLocalOutfitCount = 0;
        if (kind === 'character') {
            const charData = clonedData as CharacterPresetData;
            if (Array.isArray(charData.boundOutfitIds) && charData.boundOutfitIds.length > 0) {
                const validGlobalOutfitIds = new Set(this.globalPort.getOutfits().map((o) => o.id));
                const mappedOutfits: string[] = [];
                for (const rawBid of charData.boundOutfitIds) {
                    const bid = (rawBid || '').trim();
                    if (!bid) continue;
                    const linkedGlobalOutfitId = cur.syncMeta?.[buildSyncMetaKey('outfit', bid)]?.globalId;
                    const resolved =
                        linkedGlobalOutfitId && validGlobalOutfitIds.has(linkedGlobalOutfitId)
                            ? linkedGlobalOutfitId
                            : validGlobalOutfitIds.has(bid)
                              ? bid
                              : '';
                    if (!resolved) {
                        droppedLocalOutfitCount += 1;
                        continue;
                    }
                    if (!mappedOutfits.includes(resolved)) {
                        mappedOutfits.push(resolved);
                    }
                }
                charData.boundOutfitIds = mappedOutfits;
            }
        }

        const persistedItem = {
            ...structuredClone(sourceItem),
            id: targetGlobalId,
            name: finalName,
            data: clonedData,
            updatedAt: now,
        };
        if (kind === 'character') {
            this.globalPort.saveGlobalCharacter(persistedItem as PresetItem<CharacterPresetData>);
        } else {
            this.globalPort.saveGlobalOutfit(persistedItem as PresetItem<OutfitPresetData>);
        }

        if (hasPersistedSession && metaKey) {
            const nextSyncMeta = { ...(cur.syncMeta || {}) };
            nextSyncMeta[metaKey] = {
                globalId: targetGlobalId,
                syncedAt: now,
            };

            this.commitState(
                {
                    ...cur,
                    syncMeta: nextSyncMeta,
                },
                'material-synced'
            );
        }

        return {
            globalId: targetGlobalId,
            name: finalName,
            mode: resultMode,
            ...(droppedLocalOutfitCount > 0 ? { droppedLocalOutfitCount } : {}),
        };
    }

    /**
     * 当前会话 ➔ 全局预设库：将当前会话中的角色/服装档案导出为新全局预设，或覆盖写回至指定全局预设。
     * 写回后保留当前会话中的档案副本与启用规则不删除，仅更新双向关联索引 `syncMeta`。
     */
    public exportSessionToGlobal(
        kind: 'character' | 'outfit',
        sessionId: string,
        options: ExportSessionToGlobalOptions = {}
    ): ExportSessionToGlobalResult | null {
        const cleanId = (sessionId || '').trim();
        if (!cleanId) return null;

        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const sessionItem = cur[storeKey][cleanId];
        if (!sessionItem) return null;

        return this.exportMaterialItemToGlobal(kind, sessionItem, {
            ...options,
            linkedSessionId: cleanId,
        });
    }

    /** 收集当前会话档案中引用的头像 ID（防止全局库回收仍被会话使用的头像） */
    public collectReferencedAvatarIds(): Set<string> {
        const ids = new Set<string>();
        const cur = this.getState();
        for (const item of Object.values(cur.sessionCharacters)) {
            const avatarId = item?.data?.avatarId?.trim();
            if (avatarId) ids.add(avatarId);
        }
        for (const item of Object.values(cur.sessionOutfits)) {
            const avatarId = item?.data?.avatarId?.trim();
            if (avatarId) ids.add(avatarId);
        }
        return ids;
    }

    /** 当宿主聊天切换或载入完成时广播通知 UI 与提示词注入刷新 */
    public notifyChatChanged(): void {
        this.lastWarnedMissingHostKey = null;
        this.cacheVersion += 1;
        this.readCache = null;
        eventBus.emit('session-materials:updated', {
            chatId: getHostActiveChatId(),
            reason: 'session-changed',
        });
    }

    /** 清空当前会话的启用规则与档案集合 */
    public resetCurrentSession(): void {
        const hostMeta = getHostChatMetadata();
        if (hostMeta) {
            this.lastWarnedMissingHostKey = null;
            delete hostMeta[SESSION_MATERIAL_METADATA_KEY];
            saveHostChatMetadata();
        } else {
            this.warnMissingHostMetadataIfNeeded();
            this.fallbackSessions.delete(this.getFallbackKey());
        }
        this.cacheVersion += 1;
        this.readCache = null;
        eventBus.emit('session-materials:updated', {
            chatId: getHostActiveChatId(),
            reason: 'reset',
        });
    }

    /** 清空所有内存回退会话（供单测清理使用） */
    public clearFallbackSessions(): void {
        this.fallbackSessions.clear();
        this.cacheVersion += 1;
        this.readCache = null;
    }
}
