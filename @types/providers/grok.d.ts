/**
 * xAI Grok 原生绘图服务提供方私有配置模型。
 */

import type { ProviderStoredConfig } from '../provider';

/** xAI Grok 原生绘图服务提供方私有配置 */
export interface GrokProviderConfig extends Omit<ProviderStoredConfig, 'serverUrl' | 'apiKey'> {
    /** 服务端基础接口地址（默认官方 https://api.x.ai/v1） */
    readonly serverUrl: string;
    /** 访问认证密钥 (Bearer Token) */
    readonly apiKey: string;
}
