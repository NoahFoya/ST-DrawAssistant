/**
 * AI 助手统一调度与通道连接服务 (`AiAssistantService`)。
 *
 * @remarks
 * 位于 `pipeline` 层：
 * 1. 从 `SettingsStore` 读取 `aiAssistant` 双通道配置与全局传输模式，解析 `'follow_global'`；
 * 2. 委托 `createLlmClient` 实例化具体协议客户端（`openai_compatible` / `gemini_native`）；
 * 3. 管理连通性测试、模型列表拉取与任务请求的并发 `AbortController` 生命周期。
 */

import type { TransportMode } from '@types';
import type {
    AiAssistantSettings,
    LlmCapability,
    LlmChannelConfig,
    LlmChatRequest,
    LlmChatResponse,
    LlmConnectionTestResult,
    LlmTransportSetting,
} from '../../domain';
import { createLlmClient, type LlmClient, type LlmClientContext } from '../../provider/llm';
import { settingsStore as defaultSettingsStore, type SettingsStore } from '../../store';
import { logger } from '../../util/logger';

export interface AiAssistantServiceDeps {
    readonly store?: Pick<SettingsStore, 'get' | 'set' | 'getSettings'>;
    readonly clientFactory?: (context: LlmClientContext) => LlmClient;
}

/** 将内部控制器与可选外部 AbortSignal 联动组合 */
function linkExternalAbortSignal(
    controller: AbortController,
    externalSignal?: AbortSignal
): () => void {
    if (!externalSignal) {
        return () => {};
    }
    if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
        return () => {};
    }
    const onAbort = () => controller.abort(externalSignal.reason);
    externalSignal.addEventListener('abort', onAbort, { once: true });
    return () => externalSignal.removeEventListener('abort', onAbort);
}

export class AiAssistantService {
    private readonly store: Pick<SettingsStore, 'get' | 'set' | 'getSettings'>;
    private readonly clientFactory: (context: LlmClientContext) => LlmClient;
    private readonly activeControllers = new Map<string, AbortController>();

    public constructor(deps: AiAssistantServiceDeps = {}) {
        this.store = deps.store ?? defaultSettingsStore;
        this.clientFactory = deps.clientFactory ?? createLlmClient;
    }

    /** 读取当前 AI 助手完整配置快照 */
    public getAiSettings(): AiAssistantSettings {
        return structuredClone(this.store.get('aiAssistant'));
    }

    /** 读取指定能力通道的配置快照 */
    public getChannelConfig(capability: LlmCapability): LlmChannelConfig {
        const ai = this.getAiSettings();
        return structuredClone(ai.channels[capability]);
    }

    /** 将通道传输设置解析为实际的 `direct` / `relay` 传输模式 */
    public resolveTransport(setting: LlmTransportSetting): TransportMode {
        if (setting === 'direct' || setting === 'relay') {
            return setting;
        }
        return this.store.get('transport') === 'relay' ? 'relay' : 'direct';
    }

    /** 局部更新指定能力通道配置并同步持久层 */
    public updateChannelConfig(
        capability: LlmCapability,
        patch: Partial<LlmChannelConfig>
    ): LlmChannelConfig {
        const current = this.getAiSettings();
        const prevChannel = current.channels[capability];
        const nextChannel: LlmChannelConfig = {
            ...prevChannel,
            ...patch,
        };
        const nextSettings: AiAssistantSettings = {
            ...current,
            channels: {
                ...current.channels,
                [capability]: nextChannel,
            },
        };
        this.store.set('aiAssistant', nextSettings);
        return structuredClone(nextChannel);
    }

    /** 为指定通道创建协议客户端实例 */
    public createClientForChannel(
        capability: LlmCapability,
        overrideConfig?: LlmChannelConfig
    ): LlmClient {
        const config = overrideConfig ?? this.getChannelConfig(capability);
        const transport = this.resolveTransport(config.transport);
        return this.clientFactory({ config, transport });
    }

    private beginTrackedRequest(
        scopeKey: string,
        externalSignal?: AbortSignal
    ): { controller: AbortController; release: () => void } {
        const prev = this.activeControllers.get(scopeKey);
        if (prev) {
            prev.abort(new DOMException('已启动新请求，旧请求已取消', 'AbortError'));
        }
        const controller = new AbortController();
        this.activeControllers.set(scopeKey, controller);
        const unlink = linkExternalAbortSignal(controller, externalSignal);
        const release = () => {
            unlink();
            if (this.activeControllers.get(scopeKey) === controller) {
                this.activeControllers.delete(scopeKey);
            }
        };
        return { controller, release };
    }

    /** 中止指定作用域的在途请求 */
    public abortScope(scopeKey: string): void {
        const ctrl = this.activeControllers.get(scopeKey);
        if (ctrl) {
            this.activeControllers.delete(scopeKey);
            ctrl.abort(new DOMException('请求已取消', 'AbortError'));
        }
    }

    /** 中止全部 AI 助手在途请求 */
    public abortAll(): void {
        for (const [key, ctrl] of this.activeControllers.entries()) {
            this.activeControllers.delete(key);
            ctrl.abort(new DOMException('服务已停止，请求已取消', 'AbortError'));
        }
    }

    /** 测试指定能力通道的服务连通性与延迟 */
    public async testChannelConnection(
        capability: LlmCapability,
        options?: {
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
        }
    ): Promise<LlmConnectionTestResult> {
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const scopeKey = `test:${capability}`;
        const { controller, release } = this.beginTrackedRequest(scopeKey, options?.signal);
        try {
            const client = this.createClientForChannel(capability, config);
            return await client.testConnection(controller.signal);
        } catch (err: unknown) {
            if (controller.signal.aborted) {
                throw err;
            }
            const message = err instanceof Error ? err.message : String(err || '连接测试失败');
            logger.warn(`[AiAssistantService] ${capability} 通道连接测试异常:`, message);
            return {
                ok: false,
                latencyMs: 0,
                message,
            };
        } finally {
            release();
        }
    }

    /** 拉取指定能力通道的可用模型列表，并按需写回缓存 */
    public async fetchChannelModels(
        capability: LlmCapability,
        options?: {
            readonly forceRefresh?: boolean;
            readonly signal?: AbortSignal;
            readonly overrideConfig?: LlmChannelConfig;
            readonly persistCache?: boolean;
        }
    ): Promise<string[]> {
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const scopeKey = `models:${capability}`;
        const { controller, release } = this.beginTrackedRequest(scopeKey, options?.signal);
        try {
            const client = this.createClientForChannel(capability, config);
            const models = await client.fetchModels(
                controller.signal,
                options?.forceRefresh ?? true
            );

            if (
                options?.persistCache !== false &&
                !options?.overrideConfig &&
                models.length > 0
            ) {
                const same =
                    models.length === config.cachedModels.length &&
                    models.every((m, idx) => m === config.cachedModels[idx]);
                if (!same) {
                    this.updateChannelConfig(capability, { cachedModels: models });
                }
            }
            return models;
        } finally {
            release();
        }
    }

    /** 使用指定能力通道执行模型对话请求 */
    public async runChat(
        capability: LlmCapability,
        request: LlmChatRequest,
        options?: {
            readonly overrideConfig?: LlmChannelConfig;
            readonly requireEnabled?: boolean;
            readonly scopeKey?: string;
        }
    ): Promise<LlmChatResponse> {
        const config = options?.overrideConfig ?? this.getChannelConfig(capability);
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        if (options?.requireEnabled !== false && !config.enabled) {
            throw new Error(
                `尚未启用「${channelLabel}」模型通道，请前往「AI 助手 → 模型与接口」开启并配置`
            );
        }
        if (!(config.baseUrl || '').trim()) {
            throw new Error(
                `「${channelLabel}」模型通道未配置服务地址，请前往「AI 助手 → 模型与接口」填写`
            );
        }
        const effectiveModel = (request.model || config.model || '').trim();
        if (!effectiveModel) {
            throw new Error(
                `「${channelLabel}」模型通道未选择或填写模型标识，请前往「AI 助手 → 模型与接口」配置`
            );
        }

        const scopeKey = options?.scopeKey ?? `chat:${capability}`;
        const { controller, release } = this.beginTrackedRequest(scopeKey, request.signal);
        try {
            const client = this.createClientForChannel(capability, config);
            return await client.chat({
                ...request,
                model: effectiveModel,
                signal: controller.signal,
            });
        } finally {
            release();
        }
    }
}

/** 全局默认 AI 助手服务实例 */
export const aiAssistantService = new AiAssistantService();
