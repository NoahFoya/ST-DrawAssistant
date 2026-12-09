/**
 * 设置模态弹窗选项卡视图注册表。
 *
 * @remarks
 * 统一为 SettingsModal 注册各声明式功能选项卡描述符，
 * 隔离容器外壳与具体视图实现。
 */

import type { SettingsModal } from '../modal/settings-modal';
import { createGeneralTabDescriptor } from './general-tab';
import { createComfyUITabDescriptor } from './comfyui-tab';
import { createSDWebUITabDescriptor } from './sdwebui-tab';
import { createNovelAITabDescriptor } from './novelai-tab';
import { createOpenAITabDescriptor } from './openai-tab';
import { createGeminiTabDescriptor } from './gemini-tab';
import { createGrokTabDescriptor } from './grok-tab';
import { createLogsStatsTabDescriptor } from './logs-stats-tab';
import { createAboutTabDescriptor } from './about-tab';
import { createThemeTabDescriptor } from './theme-tab';
import { createMaterialsTabDescriptor } from './materials-tab';
import { createPromptsTabDescriptor } from './prompts-tab';
import { createLexiconTabDescriptor } from './lexicon-tab';
import { createPresetsTabDescriptor } from './presets-tab';
import { createGalleryTabDescriptor } from './gallery-tab';
import { createFabTabDescriptor } from './fab-tab';
import { createAiAssistantTabDescriptor } from './ai-assistant-tab';

/**
 * 为主设置模态外壳集中注册所有已就绪的声明式选项卡描述符。
 *
 * @param modal 主设置模态外壳实例
 */
export function registerDefaultViews(modal: SettingsModal): void {
    // 1. 插件设置选项卡
    modal.registerTab(createGeneralTabDescriptor());

    // 2. ComfyUI 专属生图服务设置选项卡
    modal.registerTab(createComfyUITabDescriptor());

    // 3. SD-WebUI / Forge 专属生图服务设置选项卡
    modal.registerTab(createSDWebUITabDescriptor());

    // 4. NovelAI 专属生图服务设置选项卡
    modal.registerTab(createNovelAITabDescriptor());

    // 5. OpenAI 兼容专属生图服务设置选项卡
    modal.registerTab(createOpenAITabDescriptor());

    // 6. Google Gemini 原生生图服务设置选项卡
    modal.registerTab(createGeminiTabDescriptor());

    // 7. xAI Grok 原生生图服务设置选项卡
    modal.registerTab(createGrokTabDescriptor());

    // 8. 日志与统计选项卡
    modal.registerTab(createLogsStatsTabDescriptor());

    // 9. 关于选项卡
    modal.registerTab(createAboutTabDescriptor());

    // 10. 主题设置选项卡
    modal.registerTab(createThemeTabDescriptor());

    // 11. 提示词多通道多深度注入选项卡
    modal.registerTab(createPromptsTabDescriptor());

    // 12. 素材管理选项卡
    modal.registerTab(createMaterialsTabDescriptor());

    // 13. 本地联想词库选项卡
    modal.registerTab(createLexiconTabDescriptor());

    // 14. 统一预设管理选项卡
    modal.registerTab(
        createPresetsTabDescriptor({
            onNavigateToTarget: (target) => {
                void modal.navigateToPresetTarget(target);
            },
        })
    );

    // 15. AI 助手选项卡
    modal.registerTab(createAiAssistantTabDescriptor());

    // 16. 本地图库选项卡
    modal.registerTab(createGalleryTabDescriptor());

    // 17. 悬浮球快捷入口选项卡
    modal.registerTab(createFabTabDescriptor());
}
