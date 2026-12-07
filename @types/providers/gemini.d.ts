/**
 * Google Gemini 原生绘图服务提供方私有配置模型。
 */

import type { ProviderStoredConfig } from '../provider';

/** Google Gemini 原生绘图服务提供方私有配置 */
export interface GeminiProviderConfig extends Omit<ProviderStoredConfig, 'serverUrl' | 'apiKey'> {
    /** 服务端基础接口地址（默认官方 https://generativelanguage.googleapis.com/v1beta） */
    readonly serverUrl: string;
    /** 访问认证密钥 (x-goog-api-key) */
    readonly apiKey: string;
}
