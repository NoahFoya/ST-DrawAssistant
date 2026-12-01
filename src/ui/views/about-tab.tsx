/**
 * 关于选项卡视图 (AboutTab / createAboutTabView)。
 *
 * @remarks
 * 基于 Preact JSX 与 AboutState 构建：
 * 1. 顶栏产品身份标识、版本状态胶囊与独立操作工具行；
 * 2. 运行环境与系统诊断（支持生成并复制 Issue 诊断报告）；
 * 3. 友情链接与常用工具（内置魔法咒语解析、标签超市等快速访问，支持自定义增删改）；
 * 4. 配置备份导入与恢复出厂设置。
 */

import { useRef } from 'preact/hooks';
import type { VNode } from 'preact';
import {
    createPreactSettingsView,
    ButtonControl,
    type StatefulSettingsView,
} from '../framework';
import { openChangelogModal } from '../modal/changelog-modal';
import { EXTENSION_TITLE, EXTENSION_VERSION } from '../../config/constants';
import { extractUrlHostLabel, normalizeSafeHttpUrl } from '../../util/browser-io';
import { AboutState } from '../state';

export function AboutTab(props: { state: AboutState }): VNode {
    const { state } = props;
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const env = state.envState.value;
    const update = state.updateState.value;

        // 1. 构建版本状态标签
        let statusPill: VNode | null = null;
        if (update.isChecking) {
            statusPill = (
                <span className="da-version-pill da-version-pill--info" title="正在检查版本更新">
                    <span className="da-version-pill__dot" />
                    <span>检查中...</span>
                </span>
            );
        } else if (update.isUpdating) {
            statusPill = (
                <span className="da-version-pill da-version-pill--warn" title="正在执行更新，请勿关闭页面">
                    <span className="da-version-pill__dot" />
                    <span>更新中...</span>
                </span>
            );
        } else if (update.hasUpdate) {
            const targetHint =
                update.remoteCommitSha ||
                (update.remoteVersion ? `v${update.remoteVersion}` : update.currentBranch || '可用');
            statusPill = (
                <span
                    className="da-version-pill da-version-pill--warn"
                    title={`发现可用更新: ${targetHint}`}
                >
                    <span className="da-version-pill__dot" />
                    <span>可更新</span>
                </span>
            );
        } else if (update.error) {
            statusPill = (
                <span className="da-version-pill da-version-pill--error" title={`检查失败: ${update.error}`}>
                    <span className="da-version-pill__dot" />
                    <span>检查失败</span>
                </span>
            );
        } else if (update.lastCheckedAt) {
            const timeStr = new Date(update.lastCheckedAt).toLocaleTimeString();
            const commitShort = update.currentCommitSha
                ? update.currentCommitSha.slice(0, 7)
                : '';
            const branchPrefix = update.currentBranch ? `${update.currentBranch}@` : '';
            const commitDetail = commitShort ? ` (${branchPrefix}${commitShort})` : '';
            statusPill = (
                <span
                    className="da-version-pill da-version-pill--success"
                    title={`已是最新版本${commitDetail} · 检查时间: ${timeStr}`}
                >
                    <span className="da-version-pill__dot" />
                    <span>已是最新</span>
                </span>
            );
        }

        return (
            <>
                {/* 顶部品牌与全局操作通栏 */}
                <div className="da-about-header">
                    <div className="da-about-header__title-row">
                        <h2 className="da-about-header__title">{EXTENSION_TITLE}</h2>
                        <span
                            className="da-tag-chip"
                            title={
                                update.currentCommitSha
                                    ? update.currentBranch
                                        ? `当前分支与提交: ${update.currentBranch}@${update.currentCommitSha}`
                                        : `当前提交: ${update.currentCommitSha}`
                                    : undefined
                            }
                        >
                            v{EXTENSION_VERSION}
                        </span>
                        {statusPill}
                    </div>
                    <div className="da-about-header__desc">
                        适用于 SillyTavern 的多后端 AI 生图扩展插件 · 作者: NoahFoya · 开源协议: GPL-3.0 License
                    </div>
                    <div className="da-about-header__actions">
                        {update.hasUpdate && (
                            <ButtonControl
                                label={
                                    update.isUpdating
                                        ? '正在更新...'
                                        : update.remoteCommitSha
                                          ? `更新至 ${update.remoteCommitSha}`
                                          : update.remoteVersion
                                            ? `更新至 v${update.remoteVersion}`
                                            : `立即更新 (${update.currentBranch || '最新'})`
                                }
                                variant="primary"
                                size="sm"
                                disabled={update.isUpdating}
                                onClick={() => void state.handleApplyUpdate()}
                            />
                        )}
                        <ButtonControl
                            label={update.isChecking ? '正在检查...' : '检查更新'}
                            variant="secondary"
                            size="sm"
                            disabled={update.isChecking || update.isUpdating}
                            onClick={() => void state.handleCheckUpdate(false)}
                        />
                        <ButtonControl
                            label="更新说明"
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                                openChangelogModal();
                            }}
                        />
                        <ButtonControl
                            label="GitHub ↗"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                                if (typeof window !== 'undefined') {
                                    window.open(
                                        'https://github.com/NoahFoya/ST-DrawAssistant',
                                        '_blank',
                                        'noopener,noreferrer'
                                    );
                                }
                            }}
                        />
                        <ButtonControl
                            label="Issue ↗"
                            variant="ghost"
                            size="sm"
                            onClick={() => {
                                if (typeof window !== 'undefined') {
                                    window.open(
                                        'https://github.com/NoahFoya/ST-DrawAssistant/issues',
                                        '_blank',
                                        'noopener,noreferrer'
                                    );
                                }
                            }}
                        />
                    </div>
                </div>

                {/* 分组 1: 状态与诊断 */}
                <div className="da-settings-section">
                    <h3 className="da-settings-section__title">状态与诊断</h3>
                    <div className="da-settings-group">
                        {/* 行 1: 酒馆连接状态 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>酒馆连接状态</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    扩展与当前酒馆页面的连接与运行状态
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                {env.hasST ? (
                                    <span className="da-version-pill da-version-pill--success">
                                        <span className="da-version-pill__dot" />
                                        <span>已连接 (就绪)</span>
                                    </span>
                                ) : (
                                    <span className="da-version-pill da-version-pill--warn">
                                        <span className="da-version-pill__dot" />
                                        <span>未连接酒馆</span>
                                    </span>
                                )}
                            </div>
                        </div>

                        {/* 行 2: 生图服务与网络连接 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>当前默认出图服务</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    当前选中的出图服务与网络连接方式
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <span className="da-tag-chip">
                                    {`${env.activeProvider.toUpperCase()} · ${
                                        env.transport === 'direct' ? '浏览器直连' : '酒馆代理'
                                    }`}
                                </span>
                            </div>
                        </div>

                        {/* 行 3: 本机图库占用 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>本机图库占用</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    浏览器本机存储配额与图库图片占用空间
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <div className="da-meter-group">
                                    <div
                                        className="da-meter-track"
                                        title={`存储使用率: ${env.usagePercent}%`}
                                    >
                                        <div
                                            className="da-meter-fill"
                                            style={{
                                                width: `${Math.min(
                                                    100,
                                                    Math.max(0, env.usagePercent)
                                                )}%`,
                                            }}
                                        />
                                    </div>
                                    <span className="da-meter-label">
                                        {`${env.usedMb} MB / ${env.quotaMb} MB (${env.usagePercent}%)`}
                                    </span>
                                </div>
                            </div>
                        </div>

                        {/* 行 4: 问题诊断报告 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>问题诊断报告</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    复制扩展版本、运行环境与当前配置信息到剪贴板，方便反馈或排查问题
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <ButtonControl
                                    label={state.copyLabel.value}
                                    variant="secondary"
                                    size="sm"
                                    disabled={state.isCopying.value}
                                    onClick={() => void state.handleCopyDiagnosticReport()}
                                />
                                <ButtonControl
                                    label="刷新状态"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => void state.refreshEnvState()}
                                />
                            </div>
                        </div>
                    </div>
                </div>

                {/* 分组 2: 友情链接与常用工具 */}
                <div id="da-about-friend-links" className="da-settings-section">
                    <div className="da-settings-section__header">
                        <h3 className="da-settings-section__title">友情链接与常用工具</h3>
                        <div className="da-settings-section__actions">
                            <ButtonControl
                                label={state.linkFormOpen.value ? '收起表单' : '+ 添加链接'}
                                variant="secondary"
                                size="sm"
                                onClick={() =>
                                    state.linkFormOpen.value
                                        ? state.cancelFriendLinkForm()
                                        : state.openAddFriendLink()
                                }
                            />
                            {state.isCustomizedLinks.value && (
                                <ButtonControl
                                    label="恢复默认"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => void state.resetFriendLinksToDefault()}
                                />
                            )}
                        </div>
                    </div>

                    {state.linkFormOpen.value && (
                        <div className="da-friend-link-editor">
                            <div className="da-friend-link-editor__title">
                                {state.editingLinkId.value ? '编辑友情链接' : '添加友情链接'}
                            </div>
                            <div className="da-friend-link-editor__grid">
                                <label className="da-friend-link-editor__field">
                                    <span>站点名称 *</span>
                                    <input
                                        type="text"
                                        className="da-input"
                                        placeholder="例如: 魔法咒语解析"
                                        value={state.linkDraftTitle.value}
                                        onInput={(e) => {
                                            state.linkDraftTitle.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                            state.linkFormError.value = null;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field">
                                    <span>分类标签（可选）</span>
                                    <input
                                        type="text"
                                        className="da-input"
                                        placeholder="例如: 标签超市 / 解析工具"
                                        value={state.linkDraftCategory.value}
                                        onInput={(e) => {
                                            state.linkDraftCategory.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field da-friend-link-editor__field--full">
                                    <span>网址 URL *</span>
                                    <input
                                        type="url"
                                        className="da-input"
                                        placeholder="https://looyun.github.io/spell/"
                                        value={state.linkDraftUrl.value}
                                        onInput={(e) => {
                                            state.linkDraftUrl.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                            state.linkFormError.value = null;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field da-friend-link-editor__field--full">
                                    <span>简短说明（可选）</span>
                                    <input
                                        type="text"
                                        className="da-input"
                                        placeholder="一句话说明该网站或工具的用途"
                                        value={state.linkDraftDescription.value}
                                        onInput={(e) => {
                                            state.linkDraftDescription.value = (
                                                e.currentTarget as HTMLInputElement
                                            ).value;
                                        }}
                                    />
                                </label>
                            </div>
                            {state.linkFormError.value && (
                                <div className="da-friend-link-editor__error">
                                    {state.linkFormError.value}
                                </div>
                            )}
                            <div className="da-friend-link-editor__actions">
                                <ButtonControl
                                    label="取消"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => state.cancelFriendLinkForm()}
                                />
                                <ButtonControl
                                    label="保存链接"
                                    variant="primary"
                                    size="sm"
                                    onClick={() => {
                                        state.saveFriendLinkForm();
                                    }}
                                />
                            </div>
                        </div>
                    )}

                    {state.friendLinks.value.length === 0 ? (
                        <div className="da-friend-links-empty">
                            <span>
                                暂无友情链接，可点击「+ 添加链接」自建收藏或点击「恢复默认」载入推荐工具站。
                            </span>
                        </div>
                    ) : (
                        <div className="da-friend-links-grid">
                            {state.friendLinks.value.map((link) => {
                                const safeHref = normalizeSafeHttpUrl(link.url) || '#';
                                const hostLabel = extractUrlHostLabel(link.url);
                                return (
                                    <div key={link.id} className="da-friend-link-card">
                                        <a
                                            className="da-friend-link-card__anchor"
                                            href={safeHref}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            title={link.url}
                                        >
                                            <div className="da-friend-link-card__top">
                                                <span className="da-friend-link-card__title">
                                                    {link.title}
                                                </span>
                                                <div className="da-friend-link-card__badges">
                                                    {link.category && (
                                                        <span className="da-tag-chip">
                                                            {link.category}
                                                        </span>
                                                    )}
                                                    <span
                                                        className="da-friend-link-card__arrow"
                                                        aria-hidden="true"
                                                    >
                                                        ↗
                                                    </span>
                                                </div>
                                            </div>
                                            {hostLabel && (
                                                <div className="da-friend-link-card__host">
                                                    {hostLabel}
                                                </div>
                                            )}
                                            {link.description && (
                                                <div className="da-friend-link-card__desc">
                                                    {link.description}
                                                </div>
                                            )}
                                        </a>
                                        <div className="da-friend-link-card__actions">
                                            <ButtonControl
                                                label="编辑"
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => state.openEditFriendLink(link)}
                                            />
                                            <ButtonControl
                                                label="移除"
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => void state.deleteFriendLink(link.id)}
                                            />
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>

                {/* 分组 3: 配置备份与恢复 */}
                <div className="da-settings-section">
                    <h3 className="da-settings-section__title">配置备份与恢复</h3>
                    <div className="da-settings-group">
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept=".json,application/json"
                            className="da-hidden"
                            onChange={async (e) => {
                                const input = e.currentTarget as HTMLInputElement;
                                const file = input.files?.[0];
                                if (file) {
                                    await state.handleImportConfigFile(file);
                                    input.value = '';
                                }
                            }}
                        />
                        {/* 行 1: 配置全量备份与导入 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>配置备份与导入</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    导出全部设置与各类预设为 JSON 备份文件，或从本地备份文件恢复
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <ButtonControl
                                    label="导出完整配置 (JSON)"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => state.handleExportFullSettings()}
                                />
                                <ButtonControl
                                    label="导入配置备份 (JSON)"
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => fileInputRef.current?.click()}
                                />
                            </div>
                        </div>

                        {/* 行 2: 恢复出厂设置 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span className="da-text-danger">
                                        恢复出厂设置
                                    </span>
                                </div>
                                <div className="da-settings-row__desc">
                                    清空自定义配置与预设并恢复出厂默认值，操作前建议先导出备份
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <ButtonControl
                                    label="恢复出厂设置"
                                    variant="danger"
                                    size="sm"
                                    onClick={() => state.handleFactoryReset()}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </>
        );
}

export function createAboutTabView(): StatefulSettingsView<AboutState> {
    const state = new AboutState({
        onReloadPage: () => {
            if (typeof window !== 'undefined') {
                window.location.reload();
            }
        },
    });
    return createPreactSettingsView<AboutState>({
        id: 'about',
        title: '关于',
        className: 'da-tab-pane da-view-about',
        state,
        render: () => <AboutTab state={state} />,
        onActivate: () => state.activate(),
        onDeactivate: () => state.deactivate(),
        onDispose: () => state.dispose(),
    });
}
