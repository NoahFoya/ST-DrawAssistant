/**
 * AI 助手大模型协议客户端工厂 (`llm-client-factory.ts`)。
 */

import { assertNever } from '../../domain';
import type { LlmClient, LlmClientContext } from './llm-client';
import { OpenAICompatibleLlmClient } from './openai-compatible-llm-client';
import { GeminiNativeLlmClient } from './gemini-native-llm-client';

/** 按指定协议实例化对应 LLM 客户端 */
export function createLlmClient(context: LlmClientContext): LlmClient {
    switch (context.config.protocol) {
        case 'openai_compatible':
            return new OpenAICompatibleLlmClient(context);
        case 'gemini_native':
            return new GeminiNativeLlmClient(context);
        default:
            return assertNever(context.config.protocol, '未知 LLM 通信协议');
    }
}
