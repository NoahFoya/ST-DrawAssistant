/**
 * 插件在线更新与版本检查相关类型定义。
 */

/** 更新日志单条版本结构 */
export interface ChangelogItem {
    /** 语义版本号 (如 1.8.0) */
    readonly version: string;
    /** 发布日期 (YYYY-MM-DD) */
    readonly date: string;
    /** 版本主标题 */
    readonly title: string;
    /** 版本重要更新概览（弹窗默认直接展示） */
    readonly summary?: string;
    /** 详细更新要点列表（弹窗默认折叠展示） */
    readonly items: string[];
}

/** 插件在线更新服务运行状态 */
export interface UpdateState {
    /** 是否正在执行在线更新检测 */
    readonly isChecking: boolean;
    /** 是否正在执行更新同步或重装操作 */
    readonly isUpdating: boolean;
    /** 是否发现可用新版（含远端新版或磁盘已更新待刷新） */
    readonly hasUpdate: boolean;
    /** 当前运行的插件版本 */
    readonly currentVersion: string;
    /** 远端最新语义版本号，未检测或失败时为 null */
    readonly remoteVersion: string | null;
    /** 磁盘 manifest.json 已更新但页面尚未刷新的版本号 */
    readonly diskPendingReloadVersion: string | null;
    /** 从远端提取的高于当前版本的更新说明条目 */
    readonly remoteChangelog: readonly ChangelogItem[];
    /** 异常描述信息，无异常时为 null */
    readonly error: string | null;
    /** 上次成功检测时间戳 (毫秒) */
    readonly lastCheckedAt: number | null;
}

/** 在线检测更新返回结果 */
export interface CheckUpdateResult {
    /** 请求是否成功响应 */
    readonly success: boolean;
    /** 是否存在可用更新或待刷新更新 */
    readonly hasUpdate: boolean;
    /** 当前运行版本 */
    readonly currentVersion: string;
    /** 远端最新语义版本 */
    readonly remoteVersion: string | null;
    /** 磁盘 manifest.json 高于内存版本时的待刷新版本 */
    readonly diskPendingReloadVersion?: string | null;
    /** 高于当前版本的远端更新说明条目 */
    readonly remoteChangelog?: readonly ChangelogItem[];
    /** 状态与反馈提示文案 */
    readonly message: string;
}

/** 执行插件更新或重装返回结果 */
export interface ApplyUpdateResult {
    /** 同步更新是否成功 */
    readonly success: boolean;
    /** 反馈提示文案 */
    readonly message: string;
    /** 同步后的目标提交短哈希 */
    readonly sha?: string | null;
    /** 是否需要引导用户刷新页面 */
    readonly needsReload?: boolean;
    /** 远端存在新版但宿主 /api/extensions/update 返回 isUpToDate === true */
    readonly isUpToDateMismatch?: boolean;
    /** 是否建议展示重装与手动更新指引弹窗 */
    readonly needsReinstallGuide?: boolean;
    /** 失败时的 HTTP 状态码（如 403 / 404 / 500） */
    readonly errorStatus?: number;
    /** 本次命中的扩展安装位置是否为全局目录 */
    readonly targetGlobal?: boolean;
    /** 本次命中的实际扩展目录名 */
    readonly targetExtensionName?: string;
}

/** 「关于」页面友情链接条目 */
export interface FriendLinkItem {
    /** 链接唯一标识 */
    readonly id: string;
    /** 站点显示名称 */
    readonly title: string;
    /** 目标 HTTP / HTTPS 地址 */
    readonly url: string;
    /** 分类徽标文案（如 解析工具 / 标签超市 / 模型社区） */
    readonly category?: string;
    /** 简短用途说明 */
    readonly description?: string;
}
