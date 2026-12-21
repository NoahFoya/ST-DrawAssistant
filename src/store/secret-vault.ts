/**
 * 本地私密凭据隔离存储与脱敏工具 (SecretVault)。
 *
 * @remarks
 * 负责将 API Key / Secret / Token / Password 等敏感凭据与宿主配置隔离：
 * 1. 导出或同步给宿主前递归置空敏感字段，防止密钥随配置备份泄露；
 * 2. 将敏感字段按服务商键路径独立持久化至浏览器 `localStorage`；
 * 3. 导入脱敏备份或初始化时按路径恢复本地凭据，并保留空字段对应的既有密钥；重置配置时会一并清空已保存密钥。
 */

import { logger } from '../util/logger';
import { FORBIDDEN_MERGE_KEYS, isPlainObject } from '../util/object-safety';
import { browserStorage } from '../util/storage-port';

/** 浏览器本地隔离存储键名 */
export const LOCAL_SECRETS_KEY = 'st_da_local_secrets';

/** AI 助手模型配置独立隔离存储键名 */
export const LOCAL_AI_SECRETS_KEY = 'st_da_ai_assistant_secrets';

/** 敏感凭据字段名匹配规则 */
export const SECRET_FIELD_PATTERN = /^(?:apiKey|secret|token|password)$/i;

/**
 * 递归复制对象，并将命中敏感字段名的字符串值置空。
 *
 * 提供方配置中存在嵌套结构（如按服务商暂存的 serviceProfiles.*.apiKey），
 * 仅处理第一层会使嵌套密钥随宿主配置或导出文件泄露。
 */
export function stripSecretsDeep<T>(value: T, pattern: RegExp = SECRET_FIELD_PATTERN): T {
    if (Array.isArray(value)) {
        return value.map((item) => stripSecretsDeep(item, pattern)) as unknown as T;
    }
    if (!isPlainObject(value)) {
        return value;
    }
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
        result[key] =
            pattern.test(key) && typeof val === 'string' ? '' : stripSecretsDeep(val, pattern);
    }
    return result as T;
}

/** 递归提取对象中非空的敏感字段，保持原有嵌套路径；无敏感值时返回 undefined */
export function collectSecretsDeep(
    value: unknown,
    pattern: RegExp = SECRET_FIELD_PATTERN
): Record<string, unknown> | undefined {
    if (!isPlainObject(value)) {
        return undefined;
    }
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
        if (pattern.test(key) && typeof val === 'string') {
            if (val.trim()) result[key] = val;
        } else {
            const nested = collectSecretsDeep(val, pattern);
            if (nested) result[key] = nested;
        }
    }
    return Object.keys(result).length > 0 ? result : undefined;
}

/** 将 collectSecretsDeep 产出的敏感字段按路径递归写回目标对象，缺失纯对象中间节点时自动补建 */
export function restoreSecretsDeep(
    target: Record<string, unknown>,
    secrets: Record<string, unknown>
): void {
    for (const [key, val] of Object.entries(secrets)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
        if (isPlainObject(val)) {
            let node = target[key];
            if (node === undefined || node === null) {
                node = {};
                target[key] = node;
            }
            if (isPlainObject(node)) {
                restoreSecretsDeep(node, val);
            }
        } else {
            target[key] = val;
        }
    }
}

/** 导入配置时，对传入对象中被置空的敏感字段递归保留本地已有的有效值 */
export function preserveBlankSecretsDeep(
    incoming: Record<string, unknown>,
    local: Record<string, unknown>,
    pattern: RegExp = SECRET_FIELD_PATTERN
): void {
    for (const [key, val] of Object.entries(incoming)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
        if (pattern.test(key)) {
            if (val === '' && typeof local[key] === 'string' && local[key]) {
                incoming[key] = local[key];
            }
        } else if (isPlainObject(val) && isPlainObject(local[key])) {
            preserveBlankSecretsDeep(val, local[key] as Record<string, unknown>, pattern);
        }
    }
}

/** 从浏览器本地隔离存储载入敏感凭据并写回 providers 配置对象 */
export function restoreProviderSecretsFromStorage(
    providers: unknown,
    storageKey = LOCAL_SECRETS_KEY
): void {
    if (!isPlainObject(providers)) return;
    try {
        const raw = browserStorage.getItem(storageKey);
        if (!raw) return;
        const secrets = JSON.parse(raw) as Record<string, Record<string, unknown>>;
        if (secrets && typeof secrets === 'object') {
            for (const [pKey, secObj] of Object.entries(secrets)) {
                if (FORBIDDEN_MERGE_KEYS.has(pKey)) continue;
                if (isPlainObject(secObj)) {
                    let provider = providers[pKey];
                    if (provider === undefined || provider === null) {
                        provider = {};
                        providers[pKey] = provider;
                    }
                    if (isPlainObject(provider)) {
                        restoreSecretsDeep(provider, secObj);
                    }
                }
            }
        }
    } catch (err) {
        logger.warn('从本地隔离存储载入私密凭据异常:', err);
    }
}

function readSecretsMapFromStorage(storageKey: string): Record<string, Record<string, unknown>> {
    const secrets: Record<string, Record<string, unknown>> = {};
    const raw = browserStorage.getItem(storageKey);
    if (!raw) {
        return secrets;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainObject(parsed)) {
        return secrets;
    }
    for (const [key, val] of Object.entries(parsed)) {
        if (FORBIDDEN_MERGE_KEYS.has(key)) continue;
        if (isPlainObject(val)) {
            secrets[key] = val;
        }
    }
    return secrets;
}

/** 将 providers 配置中的非空敏感凭据提取并按范围持久化至浏览器本地隔离存储 */
export function persistProviderSecretsToStorage(
    providers: unknown,
    storageKey = LOCAL_SECRETS_KEY,
    options?: { readonly scopeKeys?: ReadonlyArray<string> | 'all' }
): void {
    if (!isPlainObject(providers)) return;
    try {
        const scopeKeys = options?.scopeKeys;
        if (Array.isArray(scopeKeys)) {
            if (scopeKeys.length === 0) return;
            const secrets = readSecretsMapFromStorage(storageKey);
            for (const pKey of scopeKeys) {
                if (FORBIDDEN_MERGE_KEYS.has(pKey)) continue;
                const collected = collectSecretsDeep(providers[pKey], SECRET_FIELD_PATTERN);
                if (collected) {
                    secrets[pKey] = collected;
                } else {
                    delete secrets[pKey];
                }
            }
            browserStorage.setItem(storageKey, JSON.stringify(secrets));
            return;
        }

        const secrets: Record<string, Record<string, unknown>> = {};
        for (const [pKey, pCfg] of Object.entries(providers)) {
            if (FORBIDDEN_MERGE_KEYS.has(pKey)) continue;
            const collected = collectSecretsDeep(pCfg, SECRET_FIELD_PATTERN);
            if (collected) secrets[pKey] = collected;
        }
        browserStorage.setItem(storageKey, JSON.stringify(secrets));
    } catch (err) {
        logger.warn('持久化私密凭据至本地隔离存储异常:', err);
    }
}

/** 从浏览器本地隔离存储载入 AI 助手模型密钥并写回配置对象 */
export function restoreAiAssistantSecretsFromStorage(
    aiAssistant: unknown,
    storageKey = LOCAL_AI_SECRETS_KEY
): void {
    if (!isPlainObject(aiAssistant) || !isPlainObject(aiAssistant.channels)) {
        return;
    }
    restoreProviderSecretsFromStorage(aiAssistant.channels, storageKey);
}

/** 将 AI 助手模型配置中的非空 API Key 持久化至浏览器本地隔离存储 */
export function persistAiAssistantSecretsToStorage(
    aiAssistant: unknown,
    storageKey = LOCAL_AI_SECRETS_KEY,
    options?: { readonly scopeKeys?: ReadonlyArray<string> | 'all' }
): void {
    if (!isPlainObject(aiAssistant) || !isPlainObject(aiAssistant.channels)) {
        return;
    }
    persistProviderSecretsToStorage(aiAssistant.channels, storageKey, options);
}

/** 剥离 AI 助手配置对象副本中的敏感凭据字段，保留提示词与追踪配置 */
export function stripAiAssistantSecrets<T>(aiAssistant: T): T {
    if (!isPlainObject(aiAssistant)) {
        return aiAssistant;
    }
    const copy = structuredClone(aiAssistant) as Record<string, unknown>;
    if (isPlainObject(copy.channels)) {
        copy.channels = stripSecretsDeep(copy.channels, SECRET_FIELD_PATTERN);
    }
    return copy as T;
}
