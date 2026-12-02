/**
 * 会话级素材启用规则与动态档案隔离存储服务 (SessionMaterialStore)。
 *
 * @remarks
 * 取代旧版全局「启用预设 (`material_activations`)」，实现双层分离：
 * 1. 会话隔离存储：启用规则、扫描深度、随角色附带服装开关，以及会话专属/演进后的角色与服装档案，
 *    均持久化在 SillyTavern 当前聊天的 `chatMetadata[SESSION_MATERIAL_METADATA_KEY]` 中，随聊天记录同生共死；
 * 2. 双向手动同步：支持从全局素材库同步或刷新到当前会话 (`pullGlobalToSession` / `syncAllGlobalsToSession`)，
 *    也支持将当前会话中新增或演进的档案写回/另存至全局素材库 (`pushSessionToGlobal`)；
 * 3. 无宿主/无元数据回退：在脱离酒馆的预览舞台或单测环境下提供按实例隔离的内存会话状态，避免报错。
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

/** 会话素材来源状态：global(跟随全局基线) | override(源自全局但在当前会话有覆盖演进) | session(仅存在于当前会话) */
export type SessionMaterialOrigin = 'global' | 'override' | 'session';

/** 合并后的单条有效角色/服装视图模型 */
export interface ResolvedSessionMaterialItem<T> {
    readonly id: string;
    readonly item: PresetItem<T>;
    readonly origin: SessionMaterialOrigin;
    readonly globalItem?: PresetItem<T>;
    readonly rule?: MaterialItemActivationRule;
    readonly syncMeta?: SessionMaterialSyncMeta;
}

/** 全局素材仓储注入端口，避免 Store 内部产生循环依赖 */
export interface GlobalMaterialStorePort {
    getCharacters(): PresetItem<CharacterPresetData>[];
    getOutfits(): PresetItem<OutfitPresetData>[];
    saveGlobalCharacter(item: PresetItem<CharacterPresetData>, autoActivate?: boolean): void;
    saveGlobalOutfit(item: PresetItem<OutfitPresetData>, autoActivate?: boolean): void;
}

export interface SessionMaterialStoreOptions {
    readonly globalPort?: GlobalMaterialStorePort;
}

export interface PushSessionToGlobalOptions {
    readonly mode?: 'overwrite' | 'save_as_new';
    readonly newName?: string;
}

export interface PushSessionToGlobalResult {
    readonly globalId: string;
    readonly name: string;
    readonly mode: 'created' | 'updated';
}

export interface PullGlobalToSessionOptions {
    readonly enable?: boolean;
    readonly triggerMode?: ActivationTriggerMode;
}

export interface SyncAllGlobalsToSessionOptions {
    readonly enableMissing?: boolean;
    readonly refreshOverrides?: boolean;
}

const DEFAULT_FALLBACK_CHAT_KEY = '__default_session__';

/** 创建空白会话级素材状态 */
export function createEmptySessionMaterialState(): SessionMaterialState {
    return {
        version: 1,
        scanDepth: 2,
        includeBoundOutfits: true,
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

function normalizeRulesDict(raw: unknown): Record<string, MaterialItemActivationRule> {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: Record<string, MaterialItemActivationRule> = {};
    for (const [key, val] of Object.entries(raw)) {
        if (FORBIDDEN_MERGE_KEYS.has(key) || !key.trim()) continue;
        const rule = normalizeRuleEntry(val);
        if (rule) {
            out[key] = rule;
        }
    }
    return out;
}

function normalizePresetDict<T>(raw: unknown): Record<string, PresetItem<T>> {
    if (!isPlainObject(raw)) {
        return {};
    }
    const out: Record<string, PresetItem<T>> = {};
    for (const [key, val] of Object.entries(raw)) {
        if (FORBIDDEN_MERGE_KEYS.has(key) || !key.trim()) continue;
        if (!isPlainObject(val) || !isPlainObject(val.data)) continue;
        const id = typeof val.id === 'string' && val.id.trim() ? val.id.trim() : key.trim();
        const name = typeof val.name === 'string' ? val.name : '';
        out[id] = {
            ...(structuredClone(val) as unknown as PresetItem<T>),
            id,
            name,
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

/** 将外部反序列化的会话素材对象规范化为完整的 `SessionMaterialState` */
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

    return {
        version: 1,
        scanDepth,
        includeBoundOutfits: raw.includeBoundOutfits !== false,
        characterRules: normalizeRulesDict(raw.characterRules),
        outfitRules: normalizeRulesDict(raw.outfitRules),
        sessionCharacters: normalizePresetDict<CharacterPresetData>(raw.sessionCharacters),
        sessionOutfits: normalizePresetDict<OutfitPresetData>(raw.sessionOutfits),
        syncMeta: normalizeSyncMetaDict(raw.syncMeta),
    };
}

function resolveEffectiveBucket<T>(
    kind: 'character' | 'outfit',
    globalList: ReadonlyArray<PresetItem<T>>,
    sessionDict: Readonly<Record<string, PresetItem<T>>>,
    rulesDict: Readonly<Record<string, MaterialItemActivationRule>>,
    syncMetaDict?: Readonly<Record<string, SessionMaterialSyncMeta>>
): ResolvedSessionMaterialItem<T>[] {
    const result: ResolvedSessionMaterialItem<T>[] = [];
    const seenIds = new Set<string>();

    for (const globalItem of globalList) {
        if (!globalItem?.id) continue;
        seenIds.add(globalItem.id);
        const sessionOverride = sessionDict[globalItem.id];
        const metaKey = `${kind}:${globalItem.id}`;
        result.push({
            id: globalItem.id,
            item: sessionOverride ? structuredClone(sessionOverride) : structuredClone(globalItem),
            origin: sessionOverride ? 'override' : 'global',
            globalItem: structuredClone(globalItem),
            rule: rulesDict[globalItem.id] ? { ...rulesDict[globalItem.id] } : undefined,
            syncMeta: syncMetaDict?.[metaKey],
        });
    }

    for (const [id, sessionItem] of Object.entries(sessionDict)) {
        if (seenIds.has(id) || !sessionItem) continue;
        const metaKey = `${kind}:${id}`;
        result.push({
            id,
            item: structuredClone(sessionItem),
            origin: 'session',
            rule: rulesDict[id] ? { ...rulesDict[id] } : undefined,
            syncMeta: syncMetaDict?.[metaKey],
        });
    }

    return result;
}

/**
 * 纯函数：将全局素材列表与当前会话隔离层合并为运行时有效角色与服装清单。
 */
export function resolveEffectiveSessionMaterials(params: {
    readonly globalCharacters: ReadonlyArray<PresetItem<CharacterPresetData>>;
    readonly globalOutfits: ReadonlyArray<PresetItem<OutfitPresetData>>;
    readonly sessionState?: SessionMaterialState | null;
}): {
    readonly characters: ResolvedSessionMaterialItem<CharacterPresetData>[];
    readonly outfits: ResolvedSessionMaterialItem<OutfitPresetData>[];
} {
    const session = params.sessionState ?? createEmptySessionMaterialState();
    return {
        characters: resolveEffectiveBucket(
            'character',
            params.globalCharacters,
            session.sessionCharacters,
            session.characterRules,
            session.syncMeta
        ),
        outfits: resolveEffectiveBucket(
            'outfit',
            params.globalOutfits,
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

function resolveUniqueGlobalCopyName(
    desiredName: string,
    existingPresets: ReadonlyArray<{ id: string; name: string }>,
    excludeId?: string
): string {
    const base = desiredName.trim() || '同步档案';
    const takenKeys = new Set(
        existingPresets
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

function remapSessionBoundOutfitId(
    sessionCharacters: Record<string, PresetItem<CharacterPresetData>>,
    fromId: string,
    toId: string
): Record<string, PresetItem<CharacterPresetData>> {
    if (!fromId || !toId || fromId === toId) {
        return sessionCharacters;
    }
    let anyRemapped = false;
    const remapped: Record<string, PresetItem<CharacterPresetData>> = {};
    for (const [cid, cItem] of Object.entries(sessionCharacters)) {
        const bound = cItem.data?.boundOutfitIds || [];
        if (bound.includes(fromId)) {
            anyRemapped = true;
            remapped[cid] = {
                ...cItem,
                data: {
                    ...cItem.data,
                    boundOutfitIds: Array.from(
                        new Set(bound.map((b) => (b === fromId ? toId : b)))
                    ),
                },
            };
        } else {
            remapped[cid] = cItem;
        }
    }
    return anyRemapped ? remapped : sessionCharacters;
}

/**
 * 当前聊天会话素材启用规则与会话演进状态管理器。
 */
export class SessionMaterialStore {
    private globalPort?: GlobalMaterialStorePort;
    private readonly fallbackSessions = new Map<string, SessionMaterialState>();
    private lastWarnedMissingHostKey: string | null = null;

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

    /** 读取当前会话素材状态深拷贝快照 */
    public getState(): SessionMaterialState {
        const hostMeta = getHostChatMetadata();
        if (hostMeta) {
            return normalizeSessionMaterialState(hostMeta[SESSION_MATERIAL_METADATA_KEY]);
        }
        const fallback = this.fallbackSessions.get(this.getFallbackKey());
        return normalizeSessionMaterialState(fallback);
    }

    private commitState(
        nextState: SessionMaterialState,
        reason: 'rule-updated' | 'config-updated' | 'material-synced' | 'session-changed' | 'reset'
    ): SessionMaterialState {
        const normalized = normalizeSessionMaterialState(nextState);
        const hostMeta = getHostChatMetadata();
        if (hostMeta) {
            this.lastWarnedMissingHostKey = null;
            hostMeta[SESSION_MATERIAL_METADATA_KEY] = structuredClone(normalized);
            saveHostChatMetadata();
        } else {
            this.warnMissingHostMetadataIfNeeded();
            this.fallbackSessions.set(this.getFallbackKey(), structuredClone(normalized));
        }

        eventBus.emit('session-materials:updated', {
            chatId: getHostActiveChatId(),
            reason,
        });
        return normalized;
    }

    /** 更新当前会话通用设置 (`scanDepth` / `includeBoundOutfits`) */
    public updateConfig(patch: {
        scanDepth?: number;
        includeBoundOutfits?: boolean;
    }): SessionMaterialState {
        const cur = this.getState();
        const nextScanDepth =
            typeof patch.scanDepth === 'number' && Number.isFinite(patch.scanDepth)
                ? Math.max(0, Math.floor(patch.scanDepth))
                : cur.scanDepth;
        const nextInclude =
            patch.includeBoundOutfits !== undefined
                ? Boolean(patch.includeBoundOutfits)
                : cur.includeBoundOutfits;

        return this.commitState(
            {
                ...cur,
                scanDepth: nextScanDepth,
                includeBoundOutfits: nextInclude,
            },
            'config-updated'
        );
    }

    /** 设置单条角色或服装在当前会话中的启用规则 */
    public setRule(
        kind: 'character' | 'outfit',
        materialId: string,
        patch: Partial<MaterialItemActivationRule>
    ): SessionMaterialState {
        const cleanId = (materialId || '').trim();
        if (!cleanId) {
            return this.getState();
        }
        const cur = this.getState();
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
                  : Boolean(prev?.enabled);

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
            'rule-updated'
        );
    }

    /** 移除单条素材在当前会话中的启用规则 */
    public removeRule(kind: 'character' | 'outfit', materialId: string): SessionMaterialState {
        const cleanId = (materialId || '').trim();
        if (!cleanId) {
            return this.getState();
        }
        const cur = this.getState();
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        if (!(cleanId in cur[ruleGroup])) {
            return cur;
        }
        const nextRules = { ...cur[ruleGroup] };
        delete nextRules[cleanId];
        return this.commitState(
            {
                ...cur,
                [ruleGroup]: nextRules,
            },
            'rule-updated'
        );
    }

    /** 读取合并全局库与会话隔离层后的有效角色与服装清单 */
    public getResolvedMaterials(): {
        readonly state: SessionMaterialState;
        readonly characters: ResolvedSessionMaterialItem<CharacterPresetData>[];
        readonly outfits: ResolvedSessionMaterialItem<OutfitPresetData>[];
    } {
        const state = this.getState();
        const globalCharacters = this.globalPort?.getCharacters() || [];
        const globalOutfits = this.globalPort?.getOutfits() || [];
        const resolved = resolveEffectiveSessionMaterials({
            globalCharacters,
            globalOutfits,
            sessionState: state,
        });
        return {
            state,
            ...resolved,
        };
    }

    /**
     * 在当前会话中写入或更新会话独占/会话演进档案快照。
     * 若与全局预设 ID 一致，则形成该会话对该条目的局部覆盖 (`override`)。
     */
    public upsertSessionMaterial<T extends CharacterPresetData | OutfitPresetData>(
        kind: 'character' | 'outfit',
        item: PresetItem<T>,
        options?: {
            readonly enable?: boolean;
            readonly triggerMode?: ActivationTriggerMode;
            readonly globalSyncId?: string;
        }
    ): PresetItem<T> {
        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const existingMap = cur[storeKey] as Record<string, PresetItem<T>>;

        const globalList =
            kind === 'character'
                ? this.globalPort?.getCharacters() || []
                : this.globalPort?.getOutfits() || [];
        const usedIds = new Set<string>([
            ...globalList.map((g) => g.id),
            ...Object.keys(existingMap),
        ]);

        const cleanId =
            (item.id || '').trim() ||
            buildUniqueSessionId(kind, item.name || 'session_item', usedIds);
        const now = Date.now();
        const savedItem: PresetItem<T> = {
            ...structuredClone(item),
            id: cleanId,
            updatedAt: item.updatedAt || now,
        };

        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        if (options?.globalSyncId) {
            nextSyncMeta[buildSyncMetaKey(kind, cleanId)] = {
                globalId: options.globalSyncId,
                syncedAt: now,
            };
        }

        const nextRules = { ...cur[ruleGroup] };
        if (options?.enable !== false && !nextRules[cleanId]) {
            nextRules[cleanId] = {
                enabled: true,
                triggerMode: options?.triggerMode ?? 'keyword',
            };
        } else if (options?.enable !== undefined || options?.triggerMode !== undefined) {
            const prev = nextRules[cleanId];
            nextRules[cleanId] = {
                enabled: options.enable ?? prev?.enabled ?? true,
                triggerMode: options.triggerMode ?? prev?.triggerMode ?? 'keyword',
            };
        }

        this.commitState(
            {
                ...cur,
                [storeKey]: {
                    ...existingMap,
                    [cleanId]: savedItem,
                },
                [ruleGroup]: nextRules,
                syncMeta: nextSyncMeta,
            },
            'material-synced'
        );
        return savedItem;
    }

    /**
     * 删除会话中自定义的新增档案，或清除对全局档案的会话覆盖（恢复跟随全局基线）。
     */
    public deleteSessionMaterial(kind: 'character' | 'outfit', materialId: string): boolean {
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

        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        delete nextSyncMeta[buildSyncMetaKey(kind, cleanId)];

        const globalExists =
            kind === 'character'
                ? Boolean(this.globalPort?.getCharacters().some((g) => g.id === cleanId))
                : Boolean(this.globalPort?.getOutfits().some((g) => g.id === cleanId));

        const nextRules = { ...cur[ruleGroup] };
        if (!globalExists) {
            delete nextRules[cleanId];
        }

        this.commitState(
            {
                ...cur,
                [storeKey]: nextStoreMap,
                [ruleGroup]: nextRules,
                syncMeta: nextSyncMeta,
            },
            'material-synced'
        );
        return true;
    }

    /** 放弃当前会话对某条全局档案的覆盖修改，恢复同步为全局基线 */
    public resetSessionOverrideToGlobal(kind: 'character' | 'outfit', materialId: string): boolean {
        return this.deleteSessionMaterial(kind, materialId);
    }

    /**
     * 双向同步（全局 ➔ 会话）：拉取指定全局素材到当前会话，消除偏离覆盖并可按需启用。
     */
    public pullGlobalToSession(
        kind: 'character' | 'outfit',
        globalId: string,
        options: PullGlobalToSessionOptions = {}
    ): boolean {
        const cleanId = (globalId || '').trim();
        if (!cleanId || !this.globalPort) return false;

        const globalItem =
            kind === 'character'
                ? this.globalPort.getCharacters().find((g) => g.id === cleanId)
                : this.globalPort.getOutfits().find((g) => g.id === cleanId);
        if (!globalItem) return false;

        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const nextStoreMap = { ...cur[storeKey] };
        delete nextStoreMap[cleanId];
        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        nextSyncMeta[buildSyncMetaKey(kind, cleanId)] = {
            globalId: cleanId,
            syncedAt: Date.now(),
        };

        const nextRules = { ...cur[ruleGroup] };
        const prevRule = nextRules[cleanId];
        if (options.enable !== undefined || options.triggerMode !== undefined || !prevRule) {
            nextRules[cleanId] = {
                enabled: options.enable ?? prevRule?.enabled ?? true,
                triggerMode: options.triggerMode ?? prevRule?.triggerMode ?? 'keyword',
            };
        }

        this.commitState(
            {
                ...cur,
                [storeKey]: nextStoreMap,
                [ruleGroup]: nextRules,
                syncMeta: nextSyncMeta,
            },
            'material-synced'
        );
        return true;
    }

    /**
     * 批量将全局素材库中的新增项纳入当前会话启用列表，并按需刷新已存在会话覆盖的全局条目。
     */
    public syncAllGlobalsToSession(options: SyncAllGlobalsToSessionOptions = {}): {
        readonly addedRules: number;
        readonly refreshedOverrides: number;
    } {
        if (!this.globalPort) {
            return { addedRules: 0, refreshedOverrides: 0 };
        }
        const enableMissing = options.enableMissing !== false;
        const refreshOverrides = Boolean(options.refreshOverrides);
        const cur = this.getState();
        const globalChars = this.globalPort.getCharacters();
        const globalOutfits = this.globalPort.getOutfits();

        const boundOutfitIds = new Set<string>();
        for (const c of globalChars) {
            for (const bid of c.data?.boundOutfitIds || []) {
                if (bid && bid.trim()) boundOutfitIds.add(bid.trim());
            }
        }
        for (const c of Object.values(cur.sessionCharacters)) {
            for (const bid of c.data?.boundOutfitIds || []) {
                if (bid && bid.trim()) boundOutfitIds.add(bid.trim());
            }
        }

        const nextCharRules = { ...cur.characterRules };
        const nextOutfitRules = { ...cur.outfitRules };
        const nextSessionChars = { ...cur.sessionCharacters };
        const nextSessionOutfits = { ...cur.sessionOutfits };
        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        const now = Date.now();
        let addedRules = 0;
        let refreshedOverrides = 0;

        for (const c of globalChars) {
            if (!c?.id) continue;
            if (enableMissing && !nextCharRules[c.id]) {
                nextCharRules[c.id] = { enabled: true, triggerMode: 'keyword' };
                addedRules += 1;
            }
            if (refreshOverrides && c.id in nextSessionChars) {
                delete nextSessionChars[c.id];
                nextSyncMeta[buildSyncMetaKey('character', c.id)] = {
                    globalId: c.id,
                    syncedAt: now,
                };
                refreshedOverrides += 1;
            }
        }

        const includeBoundOutfits = cur.includeBoundOutfits !== false;
        for (const o of globalOutfits) {
            if (!o?.id) continue;
            if (
                (!includeBoundOutfits || !boundOutfitIds.has(o.id)) &&
                enableMissing &&
                !nextOutfitRules[o.id]
            ) {
                nextOutfitRules[o.id] = { enabled: true, triggerMode: 'keyword' };
                addedRules += 1;
            }
            if (refreshOverrides && o.id in nextSessionOutfits) {
                delete nextSessionOutfits[o.id];
                nextSyncMeta[buildSyncMetaKey('outfit', o.id)] = {
                    globalId: o.id,
                    syncedAt: now,
                };
                refreshedOverrides += 1;
            }
        }

        if (addedRules > 0 || refreshedOverrides > 0) {
            this.commitState(
                {
                    ...cur,
                    characterRules: nextCharRules,
                    outfitRules: nextOutfitRules,
                    sessionCharacters: nextSessionChars,
                    sessionOutfits: nextSessionOutfits,
                    syncMeta: nextSyncMeta,
                },
                'material-synced'
            );
        }

        return { addedRules, refreshedOverrides };
    }

    /**
     * 双向同步（会话 ➔ 全局）：将当前会话中演进覆盖或新建的角色/服装保存回全局素材库。
     */
    public pushSessionToGlobal(
        kind: 'character' | 'outfit',
        sessionId: string,
        options: PushSessionToGlobalOptions = {}
    ): PushSessionToGlobalResult | null {
        const cleanId = (sessionId || '').trim();
        if (!cleanId || !this.globalPort) return null;

        const cur = this.getState();
        const storeKey = kind === 'character' ? 'sessionCharacters' : 'sessionOutfits';
        const ruleGroup = kind === 'character' ? 'characterRules' : 'outfitRules';
        const sessionItem = cur[storeKey][cleanId];
        if (!sessionItem) return null;

        const globalList =
            kind === 'character' ? this.globalPort.getCharacters() : this.globalPort.getOutfits();
        const metaKey = buildSyncMetaKey(kind, cleanId);
        const linkedGlobalId = cur.syncMeta?.[metaKey]?.globalId || cleanId;
        // 仅按明确的 linkedGlobalId 判定可覆写目标；若原关联全局档案已删除则转为重新建档，避免误覆盖同名无关条目
        const existingGlobalById = globalList.find((g) => g.id === linkedGlobalId);
        const desiredRawName = (options.newName || sessionItem.name || sessionItem.data?.name || '').trim();

        const mode = options.mode ?? (existingGlobalById ? 'overwrite' : 'save_as_new');
        const targetExisting = mode === 'overwrite' ? existingGlobalById : undefined;
        const now = Date.now();

        let targetId: string;
        let finalName: string;
        let resultMode: 'created' | 'updated';
        if (targetExisting) {
            targetId = targetExisting.id;
            finalName = targetExisting.name;
            resultMode = 'updated';
        } else {
            const usedGlobalIds = new Set(globalList.map((g) => g.id));
            targetId = usedGlobalIds.has(cleanId)
                ? buildUniqueSessionId(kind, desiredRawName || 'synced', usedGlobalIds)
                : cleanId;
            finalName = resolveUniqueGlobalCopyName(desiredRawName, globalList);
            resultMode = 'created';
        }

        const clonedData = structuredClone(sessionItem.data);
        clonedData.name = finalName;
        const persistedItem = {
            ...structuredClone(sessionItem),
            id: targetId,
            name: finalName,
            data: clonedData,
            updatedAt: now,
        };
        if (kind === 'character') {
            this.globalPort.saveGlobalCharacter(
                persistedItem as PresetItem<CharacterPresetData>,
                false
            );
        } else {
            this.globalPort.saveGlobalOutfit(
                persistedItem as PresetItem<OutfitPresetData>,
                false
            );
        }

        const nextStoreMap = { ...cur[storeKey] };
        delete nextStoreMap[cleanId];
        const nextRules = { ...cur[ruleGroup] };
        const prevRule = nextRules[cleanId];
        if (cleanId !== targetId) {
            delete nextRules[cleanId];
        }
        if (resultMode === 'created') {
            nextRules[targetId] = prevRule ?? nextRules[targetId] ?? { enabled: true, triggerMode: 'keyword' };
        } else if (prevRule && !nextRules[targetId]) {
            nextRules[targetId] = prevRule;
        }

        const nextSyncMeta = { ...(cur.syncMeta || {}) };
        delete nextSyncMeta[metaKey];
        nextSyncMeta[buildSyncMetaKey(kind, targetId)] = {
            globalId: targetId,
            syncedAt: now,
        };

        const nextSessionChars =
            kind === 'outfit'
                ? remapSessionBoundOutfitId(cur.sessionCharacters, cleanId, targetId)
                : cur.sessionCharacters;

        this.commitState(
            {
                ...cur,
                ...(kind === 'outfit' ? { sessionCharacters: nextSessionChars } : {}),
                [storeKey]: nextStoreMap,
                [ruleGroup]: nextRules,
                syncMeta: nextSyncMeta,
            },
            'material-synced'
        );

        return {
            globalId: targetId,
            name: finalName,
            mode: resultMode,
        };
    }

    /** 清理当前会话中引用了已删除全局素材的失效规则（会话自建条目完整保留） */
    public pruneMissingGlobalRefs(
        validGlobalCharIds: ReadonlySet<string>,
        validGlobalOutfitIds: ReadonlySet<string>
    ): boolean {
        const cur = this.getState();
        let changed = false;

        const nextCharRules: Record<string, MaterialItemActivationRule> = {};
        for (const [id, rule] of Object.entries(cur.characterRules)) {
            if (validGlobalCharIds.has(id) || id in cur.sessionCharacters) {
                nextCharRules[id] = rule;
            } else {
                changed = true;
            }
        }

        const nextOutfitRules: Record<string, MaterialItemActivationRule> = {};
        for (const [id, rule] of Object.entries(cur.outfitRules)) {
            if (validGlobalOutfitIds.has(id) || id in cur.sessionOutfits) {
                nextOutfitRules[id] = rule;
            } else {
                changed = true;
            }
        }

        if (!changed) {
            return false;
        }

        this.commitState(
            {
                ...cur,
                characterRules: nextCharRules,
                outfitRules: nextOutfitRules,
            },
            'rule-updated'
        );
        return true;
    }

    /** 收集当前会话独占或演进档案中引用的头像 ID（防止全局库回收仍被会话使用的头像） */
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
        eventBus.emit('session-materials:updated', {
            chatId: getHostActiveChatId(),
            reason: 'session-changed',
        });
    }

    /** 清空当前会话的启用规则与演进副本 */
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
        eventBus.emit('session-materials:updated', {
            chatId: getHostActiveChatId(),
            reason: 'reset',
        });
    }

    /** 清空所有内存回退会话（供单测清理使用） */
    public clearFallbackSessions(): void {
        this.fallbackSessions.clear();
    }
}
