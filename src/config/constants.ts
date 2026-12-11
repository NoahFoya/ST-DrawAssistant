/**
 * ST-DrawAssistant 全局基础常量定义。
 */

import type { FriendLinkItem, ThemePresetData } from '@types';

export const EXTENSION_NAME = 'ST-DrawAssistant';
export const EXTENSION_TITLE = 'ST-DrawAssistant 绘画助手';
export const EXTENSION_VERSION = '1.8.0';

/** 插件 GitHub 仓库与更新检测配置 */
export const GITHUB_REPO = 'NoahFoya/ST-DrawAssistant';
export const GITHUB_REPO_GIT_URL = 'https://github.com/NoahFoya/ST-DrawAssistant.git';
export const GITHUB_RELEASE_BRANCH = 'main';
export const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
export const GITHUB_CDN_BASES: readonly string[] = Object.freeze([
    'https://fastly.jsdelivr.net/gh',
    'https://cdn.jsdelivr.net/gh',
]);
export const UPDATE_CHECK_COOLDOWN_MS = 5 * 60 * 1000;
export const PENDING_CHANGELOG_POPUP_KEY = 'st_da_pending_changelog_popup';

/** 默认单任务超时时间（毫秒） */
export const DEFAULT_TASK_TIMEOUT_MS = 120_000;

/** 提示词预设“使用轮询”特殊绑定标识 */
export const PROMPT_POLLING_PRESET_ID = '__polling__';

/**
 * 宿主消息全量扫描防抖延时（毫秒）。
 *
 * @remarks
 * 用于在会话切换、聊天载入或窗口就绪等批量事件触发时，防抖合并扫描流程。
 */
export const MESSAGE_SCAN_DEBOUNCE_DELAY_MS = 250;

/**
 * 插件安全回退主题常数（与默认阅读预设 Catppuccin Mocha 保持一致）。
 *
 * @remarks
 * 仅用于配置异常或未初始化预设时的容错回退，不作为预设注入预设列表。
 */
export const SAFE_FALLBACK_THEME: Readonly<ThemePresetData> = Object.freeze({
    // 1. 背景与表面色值
    bgCanvas: '#11111b',
    bgPrimary: '#1e1e2e',
    bgSecondary: '#181825',
    bgCard: '#28293d',
    bgCardHover: '#313244',
    bgInput: '#161622',
    bgInputHover: '#222235',
    bgModal: '#1e1e2e',
    bgOverlay: 'rgba(17, 17, 27, 0.78)',

    // 2. 品牌与强调色体系
    accent: '#cba6f7',
    accentSecondary: '#89b4fa',
    accentHover: '#d8bdf9',
    accentGlow: '0 0 24px rgba(203, 166, 247, 0.28)',
    accentGradient: 'linear-gradient(135deg, #cba6f7 0%, #89b4fa 100%)',

    // 3. 文本与内容层级体系
    textPrimary: '#cdd6f4',
    textSecondary: '#a6adc8',
    textMuted: '#6c7086',
    textOnAccent: '#11111b',

    // 4. 边框与分割体系
    borderColor: 'rgba(205, 214, 244, 0.10)',
    borderHighlight: 'rgba(203, 166, 247, 0.34)',
    borderSubtle: 'rgba(205, 214, 244, 0.05)',
});

/** 「关于」页面默认友情链接与常用外部绘画工具列表 */
export const DEFAULT_FRIEND_LINKS: ReadonlyArray<FriendLinkItem> = Object.freeze([
    {
        id: 'link_spell_looyun',
        title: '魔法咒语解析',
        url: 'https://looyun.github.io/spell/',
        category: '解析工具',
        description: '本地提取图片 EXIF / Stealth 元数据、画师串与生成参数',
    },
    {
        id: 'link_spell_novelai_dev',
        title: '法术解析 (Spell)',
        url: 'https://spell.novelai.dev/',
        category: '解析工具',
        description: '支持 NovelAI / SD-WebUI / ComfyUI 的图片生成参数与提示词反查工具',
    },
    {
        id: 'link_booru_tag_cart',
        title: 'BooruTagCart 标签超市',
        url: 'https://xhoxye.github.io/BooruTagCart/',
        category: '标签超市',
        description: 'Danbooru 标签分类检索、购物车拼词与 NAI / SD 权重切换',
    },
    {
        id: 'link_novelai_tag_book',
        title: 'NovelAI 魔导书',
        url: 'https://thereisnospon.github.io/NovelAiTag/',
        category: '标签超市',
        description: '结构化常用提示词、画风与角色特征标签速查手册',
    },
    {
        id: 'link_danbooru_wiki',
        title: 'Danbooru 标签维基',
        url: 'https://danbooru.donmai.us/wiki_pages/tag_groups',
        category: '词表参考',
        description: 'Danbooru 官方标签分组索引与英文词条释义来源',
    },
    {
        id: 'link_civitai',
        title: 'Civitai 模型社区',
        url: 'https://civitai.com/',
        category: '模型社区',
        description: 'SD / Flux / Illustrious 底模、LoRA 与参考样张检索',
    },
]);
