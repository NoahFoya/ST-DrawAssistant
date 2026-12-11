/**
 * 关于选项卡无 DOM 状态模型 (AboutState)。
 */

import { signal, type Signal } from '@preact/signals';
import type { FriendLinkItem, UpdateState } from '@types';
import type { Disposable } from '../types';
import {
    DEFAULT_FRIEND_LINKS,
    EXTENSION_TITLE,
    EXTENSION_VERSION,
} from '../../config/constants';
import { settingsStore } from '../../store/settings-store';
import { imageStorage } from '../../store/image-storage';
import { updateService } from '../../pipeline/update-service';
import { eventBus } from '../../util/event-bus';
import { logger } from '../../util/logger';
import {
    copyTextToClipboard,
    downloadJsonFile,
    normalizeSafeHttpUrl,
    readFileAsText,
} from '../../util/browser-io';
import { detectHostRuntime } from '../../util/http-client';
import { createScopedId } from '../../util/format';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { openResetFactoryModal } from '../modal/reset-factory-modal';
import { openUpdateTroubleshootModal } from '../modal/update-troubleshoot-modal';

export interface EnvSummaryState {
    hasST: boolean;
    hostLabel: string;
    pageOrigin: string;
    supportsRelayProxy: boolean;
    userAgent: string;
    usedMb: string;
    quotaMb: string;
    usagePercent: number;
    activeProvider: string;
    transport: string;
}

export interface AboutStateOptions {
    onReloadPage?: () => void;
}

function readEffectiveFriendLinks(): {
    readonly links: FriendLinkItem[];
    readonly customized: boolean;
} {
    const raw = settingsStore.get('ui')?.friendLinks;
    if (Array.isArray(raw)) {
        const sanitized = raw
            .filter(
                (item): item is FriendLinkItem =>
                    Boolean(item) &&
                    typeof item.title === 'string' &&
                    Boolean(item.title.trim()) &&
                    typeof item.url === 'string' &&
                    Boolean(normalizeSafeHttpUrl(item.url))
            )
            .map((item, idx) => ({
                id: (item.id || '').trim() || `friend_link_${idx}`,
                title: item.title.trim(),
                url: normalizeSafeHttpUrl(item.url)!,
                ...(typeof item.category === 'string' && item.category.trim()
                    ? { category: item.category.trim() }
                    : {}),
                ...(typeof item.description === 'string' && item.description.trim()
                    ? { description: item.description.trim() }
                    : {}),
            }));
        return { links: sanitized, customized: true };
    }
    return {
        links: DEFAULT_FRIEND_LINKS.map((item) => ({ ...item })),
        customized: false,
    };
}

export class AboutState implements Disposable {
    public readonly envState: Signal<EnvSummaryState>;
    public readonly copyLabel: Signal<string>;
    public readonly isCopying: Signal<boolean>;
    public readonly updateState: Signal<UpdateState>;
    public readonly friendLinks: Signal<FriendLinkItem[]>;
    public readonly isCustomizedLinks: Signal<boolean>;
    public readonly linkFormOpen: Signal<boolean>;
    public readonly editingLinkId: Signal<string | null>;
    public readonly linkDraftTitle: Signal<string>;
    public readonly linkDraftUrl: Signal<string>;
    public readonly linkDraftCategory: Signal<string>;
    public readonly linkDraftDescription: Signal<string>;
    public readonly linkFormError: Signal<string | null>;

    private readonly onReloadPage?: () => void;
    private copyResetTimer: ReturnType<typeof setTimeout> | null = null;
    private reloadTimer: ReturnType<typeof setTimeout> | null = null;
    private updateAbortController: AbortController | null = null;
    private unlistenUpdate: (() => void) | null = null;
    private unlistenSettings: (() => void) | null = null;
    private disposed = false;
    private envRefreshSeq = 0;

    public constructor(options: AboutStateOptions = {}) {
        this.onReloadPage = options.onReloadPage;
        const initialRuntime = detectHostRuntime();
        const initialLinks = readEffectiveFriendLinks();

        this.envState = signal<EnvSummaryState>({
            hasST: initialRuntime.hasSillyTavern,
            hostLabel: initialRuntime.hostLabel,
            pageOrigin: initialRuntime.pageOrigin,
            supportsRelayProxy: initialRuntime.supportsRelayProxy,
            userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '未知环境',
            usedMb: '未知',
            quotaMb: '未知',
            usagePercent: 0,
            activeProvider: String(settingsStore.get('activeProvider') || 'comfyui'),
            transport: String(settingsStore.get('transport') || 'direct'),
        });

        this.copyLabel = signal<string>('复制系统诊断报告');
        this.isCopying = signal<boolean>(false);
        this.updateState = signal<UpdateState>(updateService.getState());
        this.friendLinks = signal<FriendLinkItem[]>(initialLinks.links);
        this.isCustomizedLinks = signal<boolean>(initialLinks.customized);
        this.linkFormOpen = signal<boolean>(false);
        this.editingLinkId = signal<string | null>(null);
        this.linkDraftTitle = signal<string>('');
        this.linkDraftUrl = signal<string>('');
        this.linkDraftCategory = signal<string>('');
        this.linkDraftDescription = signal<string>('');
        this.linkFormError = signal<string | null>(null);

        this.unlistenUpdate = eventBus.on('update:status-changed', (state) => {
            if (!this.disposed) {
                this.updateState.value = state;
            }
        });

        this.unlistenSettings = eventBus.on('settings:updated', (payload) => {
            if (this.disposed) return;
            if (
                !payload.key ||
                payload.isReset ||
                payload.key === 'ui' ||
                payload.keys?.includes('ui')
            ) {
                this.syncFriendLinksFromStore();
            }
        });
    }

    public syncFriendLinksFromStore(): void {
        const next = readEffectiveFriendLinks();
        this.friendLinks.value = next.links;
        this.isCustomizedLinks.value = next.customized;
    }

    public openAddFriendLink(): void {
        this.editingLinkId.value = null;
        this.linkDraftTitle.value = '';
        this.linkDraftUrl.value = '';
        this.linkDraftCategory.value = '';
        this.linkDraftDescription.value = '';
        this.linkFormError.value = null;
        this.linkFormOpen.value = true;
    }

    public openEditFriendLink(item: FriendLinkItem): void {
        this.editingLinkId.value = item.id;
        this.linkDraftTitle.value = item.title;
        this.linkDraftUrl.value = item.url;
        this.linkDraftCategory.value = item.category || '';
        this.linkDraftDescription.value = item.description || '';
        this.linkFormError.value = null;
        this.linkFormOpen.value = true;
    }

    public cancelFriendLinkForm(): void {
        this.linkFormOpen.value = false;
        this.editingLinkId.value = null;
        this.linkFormError.value = null;
    }

    public saveFriendLinkForm(): boolean {
        const title = this.linkDraftTitle.value.trim();
        if (!title) {
            this.linkFormError.value = '请输入站点名称';
            return false;
        }
        const safeUrl = normalizeSafeHttpUrl(this.linkDraftUrl.value);
        if (!safeUrl) {
            this.linkFormError.value = '请输入有效的 http:// 或 https:// 网址';
            return false;
        }

        const category = this.linkDraftCategory.value.trim();
        const description = this.linkDraftDescription.value.trim();
        const editId = this.editingLinkId.value;
        const currentList = [...this.friendLinks.value];

        if (editId) {
            const idx = currentList.findIndex((item) => item.id === editId);
            const updated: FriendLinkItem = {
                id: editId,
                title,
                url: safeUrl,
                ...(category ? { category } : {}),
                ...(description ? { description } : {}),
            };
            if (idx >= 0) {
                currentList[idx] = updated;
            } else {
                currentList.push(updated);
            }
        } else {
            const newId = createScopedId('link_custom');
            currentList.push({
                id: newId,
                title,
                url: safeUrl,
                ...(category ? { category } : {}),
                ...(description ? { description } : {}),
            });
        }

        settingsStore.updateUi({ friendLinks: currentList });
        this.syncFriendLinksFromStore();
        this.cancelFriendLinkForm();
        Toast.show(editId ? `已更新友情链接: ${title}` : `已添加友情链接: ${title}`, {
            level: 'success',
        });
        return true;
    }

    public async deleteFriendLink(id: string): Promise<boolean> {
        const target = this.friendLinks.value.find((item) => item.id === id);
        if (!target) return false;

        const confirmed = await ConfirmDialog.confirm({
            title: '移除友情链接',
            message: `确定要从常用链接列表移除「${target.title}」吗？`,
            confirmText: '移除',
            isDanger: true,
        });
        if (!confirmed || this.disposed) return false;

        const nextList = this.friendLinks.value.filter((item) => item.id !== id);
        settingsStore.updateUi({ friendLinks: nextList });
        this.syncFriendLinksFromStore();
        if (this.editingLinkId.value === id) {
            this.cancelFriendLinkForm();
        }
        Toast.show(`已移除友情链接: ${target.title}`, { level: 'info' });
        return true;
    }

    public async resetFriendLinksToDefault(): Promise<boolean> {
        const confirmed = await ConfirmDialog.confirm({
            title: '恢复推荐友情链接',
            message: '确定要恢复默认的精选友情链接列表吗？你手动添加或修改的链接将会被替换。',
            confirmText: '恢复默认',
        });
        if (!confirmed || this.disposed) return false;

        const nextUi = { ...(settingsStore.get('ui') || {}) };
        delete nextUi.friendLinks;
        settingsStore.set('ui', nextUi);
        this.syncFriendLinksFromStore();
        this.cancelFriendLinkForm();
        Toast.show('已恢复默认推荐友情链接', { level: 'success' });
        return true;
    }

    public async refreshEnvState(): Promise<void> {
        const seq = ++this.envRefreshSeq;
        const runtime = detectHostRuntime();
        const userAgent = typeof navigator !== 'undefined' ? navigator.userAgent : '未知环境';
        const estimate = await imageStorage.getStorageEstimate();
        if (this.disposed || seq !== this.envRefreshSeq) return;

        const quotaMb = estimate ? (estimate.quotaBytes / (1024 * 1024)).toFixed(0) : '未知';
        const usedMb = estimate ? (estimate.usageBytes / (1024 * 1024)).toFixed(1) : '未知';
        const activeProvider = String(settingsStore.get('activeProvider') || 'comfyui');
        const transport = String(settingsStore.get('transport') || 'direct');

        this.envState.value = {
            hasST: runtime.hasSillyTavern,
            hostLabel: runtime.hostLabel,
            pageOrigin: runtime.pageOrigin,
            supportsRelayProxy: runtime.supportsRelayProxy,
            userAgent,
            usedMb,
            quotaMb,
            usagePercent: estimate?.usagePercent ?? 0,
            activeProvider,
            transport,
        };
    }

    public async generateDiagnosticReport(): Promise<string> {
        await this.refreshEnvState();
        const env = this.envState.value;

        const lines = [
            `### ${EXTENSION_TITLE} 系统诊断报告`,
            `- **插件版本**: v${EXTENSION_VERSION}${
                this.updateState.value.diskPendingReloadVersion
                    ? ` (本地磁盘已升级至 v${this.updateState.value.diskPendingReloadVersion}，待刷新)`
                    : this.updateState.value.hasUpdate && this.updateState.value.remoteVersion
                      ? ` (远端最新 v${this.updateState.value.remoteVersion})`
                      : ''
            }`,
            `- **生成时间**: ${new Date().toISOString()}`,
            `- **SillyTavern 宿主**: ${env.hasST ? '已集成' : '未检测到宿主'}`,
            `- **运行外壳**: ${env.hostLabel} (${env.supportsRelayProxy ? '支持 /proxy/' : '不支持 /proxy/'})`,
            `- **页面来源**: ${env.pageOrigin || '未知'}`,
            `- **生图服务**: ${env.activeProvider}`,
            `- **连接方式**: ${env.transport}`,
            `- **存储空间**: ${env.usedMb} MB / ${env.quotaMb} MB (${env.usagePercent}%)`,
            `- **用户代理**: \`${env.userAgent}\``,
        ];

        const recentIssues = logger
            .getRecentLogs(200)
            .filter((entry) => entry.level === 'error' || entry.level === 'warn')
            .slice(-10);

        if (recentIssues.length > 0) {
            lines.push('', '#### 最近警告与错误日志');
            for (const entry of recentIssues) {
                const timeStr = new Date(entry.timestamp).toISOString();
                lines.push(`- \`[${timeStr}] [${entry.level.toUpperCase()}]\` ${entry.message}`);
            }
        }

        return lines.join('\n');
    }

    public async handleCopyDiagnosticReport(): Promise<void> {
        this.isCopying.value = true;
        try {
            const report = await this.generateDiagnosticReport();
            if (this.disposed) return;
            const success = await copyTextToClipboard(report);
            if (this.disposed) return;
            if (success) {
                this.copyLabel.value = '已复制';
                if (this.copyResetTimer !== null) {
                    clearTimeout(this.copyResetTimer);
                }
                this.copyResetTimer = setTimeout(() => {
                    this.copyResetTimer = null;
                    if (this.disposed) return;
                    this.copyLabel.value = '复制系统诊断报告';
                }, 2000);
            } else {
                Toast.show('复制失败，请手动在控制台查看报告', { level: 'warning' });
            }
        } finally {
            if (!this.disposed) {
                this.isCopying.value = false;
            }
        }
    }

    public abortPendingUpdateCheck(): void {
        if (this.updateAbortController) {
            this.updateAbortController.abort();
            this.updateAbortController = null;
        }
    }

    public async handleCheckUpdate(silent = false): Promise<void> {
        this.abortPendingUpdateCheck();
        const controller = new AbortController();
        this.updateAbortController = controller;

        const res = await updateService.checkUpdate({
            force: !silent,
            signal: controller.signal,
        });
        if (this.updateAbortController === controller) {
            this.updateAbortController = null;
        }
        if (this.disposed || controller.signal.aborted) return;
        if (!silent) {
            if (res.diskPendingReloadVersion) {
                Toast.show(
                    `扩展文件已在本地更新至 v${res.diskPendingReloadVersion}，请刷新页面生效`,
                    { level: 'info' }
                );
            } else if (res.hasUpdate) {
                const targetVer = res.remoteVersion ? `v${res.remoteVersion}` : '最新版本';
                Toast.show(`发现新版本 ${targetVer}，可查看更新说明或点击立即更新`, {
                    level: 'info',
                });
            } else if (!res.success) {
                reportRuntimeError(
                    '[AboutState] 检查更新失败:',
                    '检查更新失败，请前往「日志与统计」查看详情',
                    res.message
                );
            } else {
                Toast.show(res.message || '当前已是最新版本', { level: 'success' });
            }
        }
    }

    public handleReloadPage(): void {
        if (!this.disposed) {
            this.onReloadPage?.();
        }
    }

    public handleOpenTroubleshootGuide(reason?: string): void {
        if (this.disposed) return;
        openUpdateTroubleshootModal({
            reason: reason ?? this.updateState.value.error ?? undefined,
            onReloadPage: this.onReloadPage,
        });
    }

    public async handleApplyUpdate(): Promise<void> {
        const state = this.updateState.value;
        if (state.diskPendingReloadVersion) {
            this.handleReloadPage();
            return;
        }
        const targetLabel = state.remoteVersion ? ` v${state.remoteVersion}` : '';
        const confirmed = await ConfirmDialog.confirm({
            title: '确认更新插件',
            message: `即将拉取 ST-DrawAssistant 最新版本${targetLabel}并覆盖扩展代码。更新完成后将自动刷新页面，确定继续吗？`,
            confirmText: '立即更新',
            cancelText: '取消',
        });
        if (!confirmed || this.disposed) {
            return;
        }

        const result = await updateService.applyUpdate();
        if (this.disposed) return;
        if (result.success) {
            Toast.show('更新成功，正在刷新页面...', { level: 'success' });
            if (this.reloadTimer !== null) {
                clearTimeout(this.reloadTimer);
            }
            this.reloadTimer = setTimeout(() => {
                this.reloadTimer = null;
                if (!this.disposed) {
                    this.onReloadPage?.();
                }
            }, 1500);
        } else if (result.needsReinstallGuide) {
            logger.warn('[AboutState] 应用更新未生效或失败:', result.message);
            openUpdateTroubleshootModal({
                reason: result.message,
                errorStatus: result.errorStatus,
                targetGlobal: result.targetGlobal,
                targetExtensionName: result.targetExtensionName,
                onReloadPage: this.onReloadPage,
            });
        } else {
            reportRuntimeError(
                '[AboutState] 应用更新失败:',
                '插件更新失败，请前往「日志与统计」查看详情',
                result.message || '未知错误'
            );
        }
    }

    public handleExportFullSettings(): void {
        try {
            const jsonStr = settingsStore.exportSettings(true);
            downloadJsonFile(
                `st_draw_assistant_backup_${Date.now()}.json`,
                jsonStr,
                'application/json;charset=utf-8'
            );
            logger.info('[AboutState] 完整配置备份已导出');
        } catch (err) {
            reportRuntimeError(
                '[AboutState] 导出配置备份失败:',
                '导出配置失败，请前往「日志与统计」查看详情',
                err
            );
        }
    }

    public async handleImportConfigFile(file: File): Promise<void> {
        try {
            const text = await readFileAsText(file);
            if (this.disposed) return;
            const result = settingsStore.importSettings(text);
            if (result.success) {
                Toast.show('配置备份导入成功！相关设置与预设已同步恢复', {
                    level: 'success',
                });
                logger.info('[AboutState] 配置备份已成功导入');
            } else {
                reportRuntimeError(
                    '[AboutState] 导入配置备份失败:',
                    '导入配置失败，请检查文件格式或在日志查看详情',
                    result.error || '未知格式错误'
                );
            }
        } catch (err) {
            reportRuntimeError(
                '[AboutState] 读取配置文件发生错误:',
                '读取配置文件失败，请前往「日志与统计」查看详情',
                err
            );
        }
    }

    public handleFactoryReset(): void {
        openResetFactoryModal({
            onResetSuccess: () => {
                logger.info('[AboutState] 已按选定分类恢复出厂设置');
            },
        });
    }

    public activate(): void {
        if (this.disposed) return;
        this.syncFriendLinksFromStore();
        void this.refreshEnvState();
        void this.handleCheckUpdate(true);
    }

    public deactivate(): void {
        this.abortPendingUpdateCheck();
    }

    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.envRefreshSeq++;
        this.abortPendingUpdateCheck();
        if (this.unlistenUpdate) {
            this.unlistenUpdate();
            this.unlistenUpdate = null;
        }
        if (this.unlistenSettings) {
            this.unlistenSettings();
            this.unlistenSettings = null;
        }
        if (this.copyResetTimer !== null) {
            clearTimeout(this.copyResetTimer);
            this.copyResetTimer = null;
        }
        if (this.reloadTimer !== null) {
            clearTimeout(this.reloadTimer);
            this.reloadTimer = null;
        }
    }
}
