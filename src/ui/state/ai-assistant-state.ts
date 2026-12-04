/**
 * AI 助手设置页签无 DOM 响应式状态模型 (`AiAssistantState`)。
 *
 * @remarks
 * 严格遵循 `src/ui/state/**` 架构边界，不直接引用 DOM 或浏览器全局对象：
 * - 托管纯文本 / 多模态视觉双通道配置编辑、连通性测试反馈与模型列表拉取状态；
 * - 监听 `settings:updated` 同步配置快照并在销毁时中止全部在途请求。
 */

import { signal } from '@preact/signals';
import type {
    AiAssistantSettings,
    LlmCapability,
    LlmChannelConfig,
    LlmConnectionTestResult,
} from '../../domain';
import { aiAssistantService } from '../../pipeline/llm/ai-assistant-service';
import { settingsStore } from '../../store';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import { Toast } from '../feedback/toast';
import type { Disposable } from '../types';

export type AiAssistantSubTab = 'models';

export interface ChannelTestFeedback {
    readonly status: 'idle' | 'testing' | 'ok' | 'error';
    readonly latencyMs?: number;
    readonly message?: string;
}

const DEFAULT_OPENAI_URL = 'https://api.openai.com/v1';
const DEFAULT_GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta';

export class AiAssistantState implements Disposable {
    public readonly subTab = signal<AiAssistantSubTab>('models');
    public readonly aiSettingsSignal = signal<AiAssistantSettings>(
        settingsStore.get('aiAssistant')
    );
    public readonly testFeedback = signal<Record<LlmCapability, ChannelTestFeedback>>({
        text: { status: 'idle' },
        vision: { status: 'idle' },
    });
    public readonly fetchingModels = signal<Record<LlmCapability, boolean>>({
        text: false,
        vision: false,
    });

    private disposed = false;
    private unlistenSettings: (() => void) | null = null;

    public constructor() {
        this.unlistenSettings = eventBus.on('settings:updated', (data) => {
            if (this.disposed) return;
            if (
                !data.key ||
                data.isReset ||
                data.key === 'aiAssistant' ||
                data.keys?.includes('aiAssistant')
            ) {
                this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
            }
        });
    }

    public activate(): void {
        if (this.disposed) return;
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
    }

    public deactivate(): void {
        aiAssistantService.abortAll();
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        aiAssistantService.abortAll();
    }

    /** 更新指定能力通道字段（切换协议且当前地址仍为默认地址时自动切换示例地址） */
    public updateChannel(
        capability: LlmCapability,
        patch: Partial<LlmChannelConfig>
    ): void {
        const prev = this.aiSettingsSignal.peek().channels[capability];
        const nextPatch: Record<string, unknown> = { ...patch };

        if (patch.protocol && patch.protocol !== prev.protocol) {
            const trimmedUrl = (prev.baseUrl || '').trim();
            if (
                !trimmedUrl ||
                trimmedUrl === DEFAULT_OPENAI_URL ||
                trimmedUrl === DEFAULT_GEMINI_URL
            ) {
                nextPatch.baseUrl =
                    patch.protocol === 'gemini_native' ? DEFAULT_GEMINI_URL : DEFAULT_OPENAI_URL;
            }
        }

        if (
            patch.protocol !== undefined ||
            patch.baseUrl !== undefined ||
            patch.apiKey !== undefined ||
            patch.transport !== undefined
        ) {
            this.setFeedback(capability, { status: 'idle' });
        }

        aiAssistantService.updateChannelConfig(capability, nextPatch as Partial<LlmChannelConfig>);
        this.aiSettingsSignal.value = settingsStore.get('aiAssistant');
    }

    private setFeedback(capability: LlmCapability, next: ChannelTestFeedback): void {
        this.testFeedback.value = {
            ...this.testFeedback.peek(),
            [capability]: next,
        };
    }

    /** 执行指定能力通道的服务连通性测试 */
    public async testChannelConnection(capability: LlmCapability): Promise<void> {
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        this.setFeedback(capability, { status: 'testing' });

        try {
            const res: LlmConnectionTestResult =
                await aiAssistantService.testChannelConnection(capability);
            if (this.disposed) return;

            if (res.ok) {
                this.setFeedback(capability, {
                    status: 'ok',
                    latencyMs: res.latencyMs,
                    message: res.message,
                });
                Toast.success(`${channelLabel}通道连接成功 (${res.latencyMs}ms)`);
            } else {
                this.setFeedback(capability, {
                    status: 'error',
                    latencyMs: res.latencyMs,
                    message: res.message,
                });
                Toast.error(`${channelLabel}通道连接失败: ${res.message}`);
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
                this.setFeedback(capability, { status: 'idle' });
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '连接测试失败');
            logger.warn(`[AiAssistantState] ${capability} 测试连接异常:`, msg);
            this.setFeedback(capability, { status: 'error', message: msg });
            Toast.error(`${channelLabel}通道连接失败: ${msg}`);
        }
    }

    /** 从服务端拉取指定通道的可用模型列表并缓存 */
    public async fetchChannelModels(capability: LlmCapability): Promise<void> {
        const channelLabel = capability === 'vision' ? '多模态视觉' : '纯文本';
        this.fetchingModels.value = {
            ...this.fetchingModels.peek(),
            [capability]: true,
        };

        try {
            const models = await aiAssistantService.fetchChannelModels(capability, {
                forceRefresh: true,
                persistCache: true,
            });
            if (this.disposed) return;

            const currentCfg = settingsStore.get('aiAssistant').channels[capability];
            if (models.length > 0 && !(currentCfg.model || '').trim()) {
                aiAssistantService.updateChannelConfig(capability, { model: models[0] });
            }
            this.aiSettingsSignal.value = settingsStore.get('aiAssistant');

            if (models.length > 0) {
                Toast.success(`已拉取 ${models.length} 个${channelLabel}可用模型`);
            } else {
                Toast.info('服务端未提供模型列表或列表为空，请在下方手动填写模型标识');
            }
        } catch (err: unknown) {
            if (this.disposed) return;
            if (err instanceof DOMException && err.name === 'AbortError') {
                return;
            }
            const msg = err instanceof Error ? err.message : String(err || '模型拉取失败');
            logger.warn(`[AiAssistantState] ${capability} 拉取模型异常:`, msg);
            Toast.error(`拉取${channelLabel}模型失败: ${msg}`);
        } finally {
            if (!this.disposed) {
                this.fetchingModels.value = {
                    ...this.fetchingModels.peek(),
                    [capability]: false,
                };
            }
        }
    }
}
