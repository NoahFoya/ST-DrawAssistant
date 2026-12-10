/**
 * 关于选项卡视图 (AboutTab / createAboutTabDescriptor)。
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
import { ButtonControl, TextInputControl } from '../framework';
import type { StatefulSettingsTabDescriptor } from '../types';
import { openChangelogModal } from '../modal/changelog-modal';
import { EXTENSION_TITLE, EXTENSION_VERSION } from '../../config/constants';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { extractUrlHostLabel, normalizeSafeHttpUrl } from '../../util/browser-io';
import { AboutState } from '../state';

export function AboutTab(props: { state: AboutState }): VNode {
    const { state } = props;
    const fileInputRef = useRef<HTMLInputElement | null>(null);
    const env = state.envState.value;
    const update = state.updateState.value;
    const aboutCopy = uiCatalog.workspaceTools.aboutTab;
    const secCopy = aboutCopy.sections;

        // 1. 构建版本状态标签（错误态优先于可更新态，防止历史状态掩盖新失败）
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
        } else if (update.error) {
            statusPill = (
                <span className="da-version-pill da-version-pill--error" title={`检查失败: ${update.error}`}>
                    <span className="da-version-pill__dot" />
                    <span>检查失败</span>
                </span>
            );
        } else if (update.hasUpdate) {
            const targetHint = update.remoteCommitSha
                ? update.currentBranch
                    ? `${update.currentBranch}@${update.remoteCommitSha}`
                    : update.remoteCommitSha
                : update.currentBranch || '可用提交';
            const summaryHint = update.remoteCommitMessage
                ? ` · ${update.remoteCommitMessage}`
                : '';
            statusPill = (
                <span
                    className="da-version-pill da-version-pill--warn"
                    title={`发现可用更新: ${targetHint}${summaryHint}`}
                >
                    <span className="da-version-pill__dot" />
                    <span>可更新</span>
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

        const branchChipSuffix = update.currentBranch ? ` · ${update.currentBranch}` : '';
        const statusBannerText =
            !update.isChecking && !update.isUpdating
                ? update.error
                    ? `检查更新失败：${update.error}`
                    : update.hasUpdate
                      ? (() => {
                            const branchPart = update.currentBranch
                                ? `分支 ${update.currentBranch}`
                                : '当前分支';
                            const shaPart = update.remoteCommitSha
                                ? ` · ${update.remoteCommitSha}`
                                : '';
                            const msgPart = update.remoteCommitMessage
                                ? ` — ${update.remoteCommitMessage}`
                                : '（可点击「立即更新」拉取最新代码）';
                            return `发现可用更新（${branchPart}${shaPart}）${msgPart}`;
                        })()
                      : null
                : null;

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
                                    : update.currentBranch
                                      ? `当前分支: ${update.currentBranch}`
                                      : undefined
                            }
                        >
                            {`v${EXTENSION_VERSION}${branchChipSuffix}`}
                        </span>
                        {statusPill}
                    </div>
                    <div className="da-about-header__desc">{aboutCopy.headerDesc}</div>
                    <div className="da-about-header__actions">
                        {update.hasUpdate && !update.error && (
                            <ButtonControl
                                label={
                                    update.isUpdating
                                        ? aboutCopy.actions.updating
                                        : update.remoteCommitSha
                                          ? `更新至 ${update.remoteCommitSha}`
                                          : `立即更新 (${update.currentBranch || '最新'})`
                                }
                                variant="primary"
                                size="sm"
                                disabled={update.isUpdating}
                                onClick={() => void state.handleApplyUpdate()}
                            />
                        )}
                        <ButtonControl
                            label={
                                update.isChecking
                                    ? aboutCopy.actions.checking
                                    : aboutCopy.actions.checkUpdate
                            }
                            variant="secondary"
                            size="sm"
                            disabled={update.isChecking || update.isUpdating}
                            onClick={() => void state.handleCheckUpdate(false)}
                        />
                        <ButtonControl
                            label={aboutCopy.actions.changelog}
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                                openChangelogModal();
                            }}
                        />
                        <ButtonControl
                            label={aboutCopy.actions.github}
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
                            label={aboutCopy.actions.issue}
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
                    {statusBannerText && (
                        <div
                            className={`da-about-status-banner ${
                                update.error
                                    ? 'da-about-status-banner--error'
                                    : 'da-about-status-banner--warn'
                            }`}
                            role="status"
                        >
                            {statusBannerText}
                        </div>
                    )}
                </div>

                {/* 分组 1: 状态与诊断 */}
                <div className="da-settings-section">
                    <h3 className="da-settings-section__title">{secCopy.statusTitle}</h3>
                    <div className="da-settings-group">
                        {/* 行 1: 酒馆连接状态 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>{secCopy.stConnTitle}</span>
                                </div>
                                <div className="da-settings-row__desc">{secCopy.stConnDesc}</div>
                            </div>
                            <div className="da-settings-row__action">
                                {env.hasST ? (
                                    <span className="da-version-pill da-version-pill--success">
                                        <span className="da-version-pill__dot" />
                                        <span>{secCopy.stConnected}</span>
                                    </span>
                                ) : (
                                    <span className="da-version-pill da-version-pill--warn">
                                        <span className="da-version-pill__dot" />
                                        <span>{secCopy.stDisconnected}</span>
                                    </span>
                                )}
                            </div>
                        </div>

                        {/* 行 2: 生图服务与网络连接 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>{secCopy.providerTitle}</span>
                                </div>
                                <div className="da-settings-row__desc">{secCopy.providerDesc}</div>
                            </div>
                            <div className="da-settings-row__action">
                                <span className="da-tag-chip">
                                    {`${env.activeProvider.toUpperCase()} · ${
                                        env.transport === 'direct'
                                            ? secCopy.transportDirect
                                            : secCopy.transportRelay
                                    }`}
                                </span>
                            </div>
                        </div>

                        {/* 行 3: 本机图库占用 */}
                        <div className="da-settings-row">
                            <div className="da-settings-row__main">
                                <div className="da-settings-row__title">
                                    <span>{secCopy.storageTitle}</span>
                                </div>
                                <div className="da-settings-row__desc">{secCopy.storageDesc}</div>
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
                                    <span>{secCopy.diagnosticsTitle}</span>
                                </div>
                                <div className="da-settings-row__desc">
                                    {secCopy.diagnosticsDesc}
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
                                    label={secCopy.refreshEnvBtn}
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
                        <h3 className="da-settings-section__title">{secCopy.friendLinksTitle}</h3>
                        <div className="da-settings-section__actions">
                            <ButtonControl
                                label={
                                    state.linkFormOpen.value
                                        ? secCopy.closeLinkFormBtn
                                        : secCopy.openLinkFormBtn
                                }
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
                                    label={secCopy.resetLinksBtn}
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
                                {state.editingLinkId.value
                                    ? secCopy.editLinkTitle
                                    : secCopy.addLinkTitle}
                            </div>
                            <div className="da-friend-link-editor__grid">
                                <label className="da-friend-link-editor__field">
                                    <span>{secCopy.linkTitleLabel}</span>
                                    <TextInputControl
                                        placeholder={secCopy.linkTitlePlaceholder}
                                        value={state.linkDraftTitle.value}
                                        onChange={(val) => {
                                            state.linkDraftTitle.value = val;
                                            state.linkFormError.value = null;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field">
                                    <span>{secCopy.linkCategoryLabel}</span>
                                    <TextInputControl
                                        placeholder={secCopy.linkCategoryPlaceholder}
                                        value={state.linkDraftCategory.value}
                                        onChange={(val) => {
                                            state.linkDraftCategory.value = val;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field da-friend-link-editor__field--full">
                                    <span>{secCopy.linkUrlLabel}</span>
                                    <TextInputControl
                                        type="url"
                                        placeholder={secCopy.linkUrlPlaceholder}
                                        value={state.linkDraftUrl.value}
                                        onChange={(val) => {
                                            state.linkDraftUrl.value = val;
                                            state.linkFormError.value = null;
                                        }}
                                    />
                                </label>
                                <label className="da-friend-link-editor__field da-friend-link-editor__field--full">
                                    <span>{secCopy.linkDescLabel}</span>
                                    <TextInputControl
                                        placeholder={secCopy.linkDescPlaceholder}
                                        value={state.linkDraftDescription.value}
                                        onChange={(val) => {
                                            state.linkDraftDescription.value = val;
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
                                    label={secCopy.cancelBtn}
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => state.cancelFriendLinkForm()}
                                />
                                <ButtonControl
                                    label={secCopy.saveLinkBtn}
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
                            <span>{secCopy.emptyLinksText}</span>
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
                                                label={secCopy.editBtn}
                                                variant="ghost"
                                                size="sm"
                                                onClick={() => state.openEditFriendLink(link)}
                                            />
                                            <ButtonControl
                                                label={secCopy.removeBtn}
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
                    <h3 className="da-settings-section__title">{secCopy.backupSectionTitle}</h3>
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
                                    <span>{secCopy.backupRowTitle}</span>
                                </div>
                                <div className="da-settings-row__desc">{secCopy.backupRowDesc}</div>
                            </div>
                            <div className="da-settings-row__action">
                                <ButtonControl
                                    label={secCopy.exportFullBtn}
                                    variant="secondary"
                                    size="sm"
                                    onClick={() => state.handleExportFullSettings()}
                                />
                                <ButtonControl
                                    label={secCopy.importFullBtn}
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
                                        {secCopy.resetFactoryTitle}
                                    </span>
                                </div>
                                <div className="da-settings-row__desc">
                                    {secCopy.resetFactoryDesc}
                                </div>
                            </div>
                            <div className="da-settings-row__action">
                                <ButtonControl
                                    label={secCopy.resetFactoryBtn}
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

export function createAboutTabDescriptor(): StatefulSettingsTabDescriptor<AboutState> {
    return {
        id: 'about',
        title: getTabDisplayTitle('about'),
        className: 'da-view-about',
        createState: () =>
            new AboutState({
                onReloadPage: () => {
                    if (typeof window !== 'undefined') {
                        window.location.reload();
                    }
                },
            }),
        render: (state) => <AboutTab state={state} />,
    };
}
