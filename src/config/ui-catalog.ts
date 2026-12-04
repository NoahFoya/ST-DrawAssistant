/**
 * 本地 UI 文案与界面描述集中访问目录 (`ui-catalog.ts`)。
 *
 * @remarks
 * 从 `config/ui/*.json` 编译期同步导入静态文案配置：
 * - 统一承载设置卡片标题/副标题、表单字段标签/提示说明/占位符及引导内容；
 * - 运行期状态反馈 (Toast / ConfirmDialog) 与日志报错仍保留在各自调用点就近维护。
 */

import navigationAndModalsJson from '../../config/ui/navigation-and-modals.json';
import generalJson from '../../config/ui/general.json';
import providersJson from '../../config/ui/providers.json';
import promptsAndMaterialsJson from '../../config/ui/prompts-and-materials.json';
import workspaceToolsJson from '../../config/ui/workspace-tools.json';
import onboardingJson from '../../config/ui/onboarding.json';
import aiAssistantJson from '../../config/ui/ai-assistant.json';

/** 表单字段通用文案描述 */
export interface UiFieldCopy {
    readonly label?: string;
    readonly compactLabel?: string;
    readonly tooltip?: string;
    readonly placeholder?: string;
    readonly switchLabel?: string;
    readonly options?: Readonly<Record<string, string>>;
}

/** 卡片级通用文案描述 */
export interface UiCardCopy {
    readonly title: string;
    readonly subtitle?: string;
    readonly fields?: Readonly<Record<string, UiFieldCopy>>;
    readonly actions?: Readonly<Record<string, string>>;
    readonly labels?: Readonly<Record<string, string>>;
}

/**
 * 格式化带 `{key}` 占位符的 UI 文案模板。
 *
 * @param template 含 `{key}` 占位符的原始文案
 * @param params 替换参数映射
 * @returns 替换完成的文本（未传参数保留原占位符以便排错）
 */
export function formatUiText(
    template: string,
    params: Readonly<Record<string, string | number | undefined>>
): string {
    if (!template) return '';
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (full, key: string) => {
        const val = params[key];
        return val !== undefined ? String(val) : full;
    });
}

/** 全量本地 UI 文案目录只读对象 */
export const uiCatalog = {
    navigation: navigationAndModalsJson,
    settingsShell: navigationAndModalsJson.settingsShell,
    quickPanel: navigationAndModalsJson.quickPanel,
    drawer: navigationAndModalsJson.drawer,
    modals: navigationAndModalsJson.modals,
    general: generalJson,
    providers: providersJson,
    promptsAndMaterials: promptsAndMaterialsJson,
    workspaceTools: workspaceToolsJson,
    onboarding: onboardingJson,
    aiAssistant: aiAssistantJson,
} as const;
