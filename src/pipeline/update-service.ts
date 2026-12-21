/**
 * 插件版本检测、一键更新与重装协调服务 (UpdateService)。
 *
 * @remarks
 * 采用与「智绘姬」「酒馆助手」一致的轻量化可靠更新模型：
 * 1. 检查更新：同源核对本地磁盘 `manifest.json` 是否已升级待刷新，并直接从浏览器端拉取远端
 *    `main` 分支的 `manifest.json` 与 `config/changelog.json` 比对语义版本号（绝不依赖宿主阻塞型
 *    `/api/extensions/version` 或跨机制隐性降级）；
 * 2. 一键更新：经 `/api/extensions/discover` 与 `/api/extensions/update` 拉取最新代码，准确解析
 *    SillyTavern 真实返回的 `shortCommitHash` 与 `isUpToDate`；当远端存在新版却仍返回
 *    `isUpToDate: true` 或遭遇 403/404/500 时，显式引导用户排查或重装；
 * 3. 状态通知与更新日志：维护响应式 `UpdateState`、多调用方取消解耦，以及升级后更新说明弹窗。
 */

import type {
    ApplyUpdateResult,
    ChangelogItem,
    CheckUpdateResult,
    UpdateState,
} from '@types';
import {
    EXTENSION_VERSION,
    GITHUB_RELEASE_BRANCH,
    GITHUB_REPO_GIT_URL,
    PENDING_CHANGELOG_POPUP_KEY,
    UPDATE_CHECK_COOLDOWN_MS,
} from '../config/constants';
import {
    discoverHostExtensionTargets,
    extractHostApiError,
    isHostContextAvailable,
    postHostExtensionDelete,
    postHostExtensionInstall,
    postHostExtensionUpdate,
    resolveLocalManifestUrl,
    type HostExtensionTarget,
} from '../host';
import { settingsStore, type SettingsStore } from '../store/settings-store';
import { eventBus } from '../util/event-bus';
import { HttpError } from '../util/http-client';
import { logger } from '../util/logger';
import { browserStorage } from '../util/storage-port';
import { compareSemver, UpdateRemoteClient } from './update-remote-client';
import defaultChangelog from '../../config/changelog.json';

/** 浏览器端远端版本清单检测超时时间 (8 秒) */
const DEFAULT_CHECK_TIMEOUT_MS = 8000;
/** 本地磁盘 manifest.json 核对超时时间 (1.5 秒) */
const LOCAL_MANIFEST_TIMEOUT_MS = 1500;
/** 宿主扩展发现超时时间 (3 秒) */
const HOST_DISCOVER_TIMEOUT_MS = 3000;
/** 宿主一键更新超时时间 (45 秒) */
const HOST_UPDATE_TIMEOUT_MS = 45000;
/** 宿主卸载与重装超时时间 */
const HOST_DELETE_TIMEOUT_MS = 15000;
const HOST_INSTALL_TIMEOUT_MS = 60000;

interface HostUpdateRawOutcome {
    readonly sha: string | null;
    readonly isUpToDate: boolean;
    readonly target: HostExtensionTarget;
}

class HostStepFailureError extends Error {
    public readonly status?: number;
    public readonly target?: HostExtensionTarget;

    public constructor(message: string, status?: number, target?: HostExtensionTarget) {
        super(message);
        this.name = 'HostStepFailureError';
        this.status = status;
        this.target = target;
    }
}

type HostTargetStepResult<T> =
    | { readonly ok: true; readonly value: T }
    | {
          readonly ok: false;
          readonly fatal?: boolean;
          readonly status?: number;
          readonly error: string;
      };

function isTimeoutError(err: unknown): boolean {
    return (
        err instanceof DOMException &&
        (err.name === 'TimeoutError' || err.name === 'AbortError')
    );
}

function getHostTargetKey(target: HostExtensionTarget): string {
    return `${target.global ? 'g' : 'l'}:${target.extensionName}`;
}

function normalizeShortSha(raw: unknown): string | null {
    if (typeof raw !== 'string') {
        return null;
    }
    const trimmed = raw.trim();
    return trimmed ? trimmed.slice(0, 7) : null;
}

export class UpdateService {
    private static _instance: UpdateService | null = null;

    /** 获取全局默认单例 */
    public static getInstance(): UpdateService {
        if (!UpdateService._instance) {
            UpdateService._instance = new UpdateService();
        }
        return UpdateService._instance;
    }

    private _state: UpdateState;
    private _cachedHostTarget: HostExtensionTarget | null = null;
    private readonly _remoteClient = new UpdateRemoteClient();
    private _checkGeneration = 0;
    private _inFlightGeneration = 0;
    private _inFlightCheckPromise: Promise<CheckUpdateResult> | null = null;
    private _inFlightCheckController: AbortController | null = null;
    private _activeCheckWaiters = 0;

    private constructor() {
        this._state = this.createInitialState();
    }

    private createInitialState(): UpdateState {
        return {
            isChecking: false,
            isUpdating: false,
            hasUpdate: false,
            currentVersion: EXTENSION_VERSION,
            remoteVersion: null,
            diskPendingReloadVersion: null,
            remoteChangelog: [],
            error: null,
            lastCheckedAt: null,
        };
    }

    /** 清空内存缓存与在途检查任务（保留正在执行的更新/重装锁） */
    public clearCache(): void {
        const keepUpdating = this._state.isUpdating;
        this._checkGeneration += 1;
        this._inFlightGeneration = 0;
        this._cachedHostTarget = null;
        this._inFlightCheckController?.abort();
        this._inFlightCheckController = null;
        this._activeCheckWaiters = 0;
        this._inFlightCheckPromise = null;
        this._state = {
            ...this.createInitialState(),
            isUpdating: keepUpdating,
        };
    }

    /** 获取当前更新服务只读状态快照 */
    public getState(): Readonly<UpdateState> {
        return this._state;
    }

    /** 内部更新状态并广播事件 */
    private setState(patch: Partial<UpdateState>): void {
        this._state = { ...this._state, ...patch };
        eventBus.emit('update:status-changed', this._state);
    }

    private async resolveHostExtensionTargets(
        useCached: boolean,
        externalSignal?: AbortSignal
    ): Promise<HostExtensionTarget[]> {
        return await discoverHostExtensionTargets(
            useCached ? this._cachedHostTarget : null,
            externalSignal,
            HOST_DISCOVER_TIMEOUT_MS
        );
    }

    /**
     * 遍历候选宿主扩展目标；若缓存目标非致命性失败，当次自动清缓存并重新 discover 重试未尝试目标。
     */
    private async withHostTargetRetry<T>(
        run: (target: HostExtensionTarget) => Promise<HostTargetStepResult<T>>,
        externalSignal?: AbortSignal,
        fallbackError = '无法连接 SillyTavern 宿主扩展接口'
    ): Promise<T> {
        const hadCachedTarget = Boolean(this._cachedHostTarget);
        const triedKeys = new Set<string>();
        let lastError = '';
        let lastStatus: number | undefined;
        let lastTarget: HostExtensionTarget | undefined;

        const tryTargets = async (
            targets: ReadonlyArray<HostExtensionTarget>
        ): Promise<{ done: true; value: T } | { done: false; fatal?: boolean }> => {
            for (const target of targets) {
                if (externalSignal?.aborted) {
                    throw new DOMException('Aborted', 'AbortError');
                }
                const key = getHostTargetKey(target);
                if (triedKeys.has(key)) {
                    continue;
                }
                triedKeys.add(key);

                const step = await run(target);
                if (step.ok) {
                    this._cachedHostTarget = target;
                    return { done: true, value: step.value };
                }

                lastError = step.error;
                lastStatus = step.status;
                lastTarget = target;
                if (step.fatal) {
                    return { done: false, fatal: true };
                }
            }
            return { done: false };
        };

        const initialTargets = await this.resolveHostExtensionTargets(true, externalSignal);
        const firstPass = await tryTargets(initialTargets);
        if (firstPass.done) {
            return firstPass.value;
        }
        if (firstPass.fatal) {
            throw new HostStepFailureError(lastError || fallbackError, lastStatus, lastTarget);
        }

        if (hadCachedTarget) {
            this._cachedHostTarget = null;
            const freshTargets = await this.resolveHostExtensionTargets(false, externalSignal);
            const secondPass = await tryTargets(freshTargets);
            if (secondPass.done) {
                return secondPass.value;
            }
        }

        throw new HostStepFailureError(lastError || fallbackError, lastStatus, lastTarget);
    }

    /**
     * 在宿主浏览器环境下核对本地扩展目录磁盘上的 `manifest.json` 版本。
     * 用于识别“文件已更新至磁盘、但当前网页尚未刷新”的状态；读取失败时返回 null 不阻断远程检查。
     */
    private async readDiskManifestVersion(externalSignal?: AbortSignal): Promise<string | null> {
        if (typeof window === 'undefined' || !isHostContextAvailable() || typeof fetch !== 'function') {
            return null;
        }
        if (externalSignal?.aborted) {
            throw new DOMException('Aborted', 'AbortError');
        }

        const localUrl = `${resolveLocalManifestUrl()}?t=${Date.now()}`;
        const timeoutHandle =
            typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
                ? AbortSignal.timeout(LOCAL_MANIFEST_TIMEOUT_MS)
                : null;
        const signals = [externalSignal, timeoutHandle].filter(Boolean) as AbortSignal[];
        const requestSignal =
            signals.length > 1 && typeof AbortSignal.any === 'function'
                ? AbortSignal.any(signals)
                : signals[0];

        try {
            const resp = await fetch(localUrl, {
                method: 'GET',
                cache: 'no-store',
                signal: requestSignal,
            });
            if (!resp.ok) {
                return null;
            }
            const contentType = resp.headers.get('content-type') || '';
            if (contentType && !contentType.includes('json') && !contentType.includes('text/plain')) {
                return null;
            }
            const parsed = (await resp.json()) as { version?: unknown };
            const version = typeof parsed?.version === 'string' ? parsed.version.trim() : '';
            return version || null;
        } catch (err: unknown) {
            if (externalSignal?.aborted) {
                throw err instanceof DOMException && err.name === 'AbortError'
                    ? err
                    : new DOMException('Aborted', 'AbortError');
            }
            return null;
        }
    }

    private commitCheckState(
        generation: number,
        patch: Partial<UpdateState>,
        result: Omit<
            CheckUpdateResult,
            'currentVersion' | 'remoteVersion' | 'diskPendingReloadVersion' | 'remoteChangelog'
        > & {
            remoteVersion?: string | null;
            diskPendingReloadVersion?: string | null;
            remoteChangelog?: readonly ChangelogItem[];
        }
    ): CheckUpdateResult {
        if (generation !== this._checkGeneration) {
            return this.buildCancelledCheckResult();
        }
        this.setState(patch);
        return {
            success: result.success,
            hasUpdate: result.hasUpdate,
            currentVersion: this._state.currentVersion,
            remoteVersion:
                result.remoteVersion !== undefined
                    ? result.remoteVersion
                    : this._state.remoteVersion,
            diskPendingReloadVersion:
                result.diskPendingReloadVersion !== undefined
                    ? result.diskPendingReloadVersion
                    : this._state.diskPendingReloadVersion,
            remoteChangelog:
                result.remoteChangelog !== undefined
                    ? result.remoteChangelog
                    : this._state.remoteChangelog,
            message: result.message,
        };
    }

    private buildCancelledCheckResult(): CheckUpdateResult {
        return {
            success: false,
            hasUpdate: false,
            currentVersion: this._state.currentVersion,
            remoteVersion: this._state.remoteVersion,
            diskPendingReloadVersion: this._state.diskPendingReloadVersion,
            remoteChangelog: this._state.remoteChangelog,
            message: '更新检测已取消',
        };
    }

    private cancelCheckWithoutError(generation: number): CheckUpdateResult {
        if (generation === this._checkGeneration && this._state.isChecking) {
            this.setState({ isChecking: false });
        }
        return this.buildCancelledCheckResult();
    }

    private awaitCheckWithCallerSignal(
        task: Promise<CheckUpdateResult>,
        sharedController: AbortController | null,
        generation: number,
        callerSignal?: AbortSignal
    ): Promise<CheckUpdateResult> {
        if (callerSignal?.aborted) {
            return Promise.resolve(this.buildCancelledCheckResult());
        }

        this._activeCheckWaiters += 1;
        let released = false;
        const releaseWaiter = (abortSharedIfEmpty: boolean) => {
            if (released) return;
            released = true;
            this._activeCheckWaiters = Math.max(0, this._activeCheckWaiters - 1);
            if (
                abortSharedIfEmpty &&
                this._activeCheckWaiters === 0 &&
                sharedController &&
                this._inFlightCheckController === sharedController &&
                this._inFlightGeneration === generation
            ) {
                sharedController.abort();
                this.cancelCheckWithoutError(generation);
                if (this._checkGeneration === generation) {
                    this._checkGeneration += 1;
                }
                if (this._inFlightCheckController === sharedController) {
                    this._inFlightCheckPromise = null;
                    this._inFlightCheckController = null;
                    this._inFlightGeneration = 0;
                }
            }
        };

        if (!callerSignal) {
            return task.finally(() => releaseWaiter(false));
        }

        return new Promise<CheckUpdateResult>((resolve, reject) => {
            const onAbort = () => {
                releaseWaiter(true);
                resolve(this.buildCancelledCheckResult());
            };
            callerSignal.addEventListener('abort', onAbort, { once: true });

            task.then(
                (res) => {
                    callerSignal.removeEventListener('abort', onAbort);
                    releaseWaiter(false);
                    resolve(res);
                },
                (err) => {
                    callerSignal.removeEventListener('abort', onAbort);
                    releaseWaiter(false);
                    reject(err);
                }
            );
        });
    }

    /** 在线检测插件更新（浏览器直接比对 `manifest.json` 语义版本与远端更新说明，不做隐性降级） */
    public async checkUpdate(options?: {
        signal?: AbortSignal;
        timeoutMs?: number;
        force?: boolean;
    }): Promise<CheckUpdateResult> {
        if (options?.signal?.aborted) {
            return this.buildCancelledCheckResult();
        }

        if (this._state.isUpdating) {
            return {
                success: true,
                hasUpdate: this._state.hasUpdate,
                currentVersion: this._state.currentVersion,
                remoteVersion: this._state.remoteVersion,
                diskPendingReloadVersion: this._state.diskPendingReloadVersion,
                remoteChangelog: this._state.remoteChangelog,
                message: this._state.hasUpdate
                    ? `发现新版本 ${this._state.remoteVersion ? `v${this._state.remoteVersion}` : ''}`.trim()
                    : `当前已是最新版本 (v${EXTENSION_VERSION})`,
            };
        }

        if (this._inFlightCheckPromise && this._inFlightGeneration === this._checkGeneration) {
            if (!options?.force) {
                return await this.awaitCheckWithCallerSignal(
                    this._inFlightCheckPromise,
                    this._inFlightCheckController,
                    this._inFlightGeneration,
                    options?.signal
                );
            }
            this._checkGeneration += 1;
            const staleController = this._inFlightCheckController;
            this._inFlightCheckPromise = null;
            this._inFlightCheckController = null;
            this._inFlightGeneration = 0;
            this._activeCheckWaiters = 0;
            staleController?.abort();
        }

        const generation = ++this._checkGeneration;
        const sharedController = new AbortController();
        this._inFlightGeneration = generation;
        this._inFlightCheckController = sharedController;
        this._activeCheckWaiters = 0;

        const task = this.executeCheckUpdate(generation, {
            ...options,
            signal: sharedController.signal,
        });
        this._inFlightCheckPromise = task;
        try {
            return await this.awaitCheckWithCallerSignal(
                task,
                sharedController,
                generation,
                options?.signal
            );
        } finally {
            if (this._inFlightCheckPromise === task) {
                this._inFlightCheckPromise = null;
                this._inFlightCheckController = null;
                this._inFlightGeneration = 0;
                this._activeCheckWaiters = 0;
            }
        }
    }

    private async executeCheckUpdate(
        generation: number,
        options?: {
            signal?: AbortSignal;
            timeoutMs?: number;
            force?: boolean;
        }
    ): Promise<CheckUpdateResult> {
        const isCurrentGen = () => generation === this._checkGeneration;

        if (
            !options?.force &&
            this._state.lastCheckedAt !== null &&
            this._state.error === null &&
            Date.now() - this._state.lastCheckedAt < UPDATE_CHECK_COOLDOWN_MS
        ) {
            return {
                success: true,
                hasUpdate: this._state.hasUpdate,
                currentVersion: this._state.currentVersion,
                remoteVersion: this._state.remoteVersion,
                diskPendingReloadVersion: this._state.diskPendingReloadVersion,
                remoteChangelog: this._state.remoteChangelog,
                message: this._state.diskPendingReloadVersion
                    ? `本地文件已更新至 v${this._state.diskPendingReloadVersion}，请刷新页面生效`
                    : this._state.hasUpdate
                      ? `发现新版本 v${this._state.remoteVersion}（当前 v${EXTENSION_VERSION}）`
                      : `当前已是最新版本 (v${EXTENSION_VERSION})`,
            };
        }

        if (!isCurrentGen() || options?.signal?.aborted) {
            return this.buildCancelledCheckResult();
        }

        const timeoutMs = options?.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
        this.setState({
            isChecking: true,
            error: null,
        });

        try {
            // 1. 先核对本地扩展目录磁盘上的 manifest.json，避免已拉取新文件却未刷新页面时反复提示更新
            const diskVersion = await this.readDiskManifestVersion(options?.signal);
            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }
            if (diskVersion && compareSemver(diskVersion, EXTENSION_VERSION) > 0) {
                const now = Date.now();
                const reloadMsg = `扩展目录已更新至 v${diskVersion}（当前页面仍运行 v${EXTENSION_VERSION}），请刷新页面生效`;
                return this.commitCheckState(
                    generation,
                    {
                        isChecking: false,
                        hasUpdate: true,
                        currentVersion: EXTENSION_VERSION,
                        remoteVersion: diskVersion,
                        diskPendingReloadVersion: diskVersion,
                        remoteChangelog: [],
                        error: null,
                        lastCheckedAt: now,
                    },
                    {
                        success: true,
                        hasUpdate: true,
                        remoteVersion: diskVersion,
                        diskPendingReloadVersion: diskVersion,
                        remoteChangelog: [],
                        message: reloadMsg,
                    }
                );
            }

            // 2. 直接拉取远端 manifest.json 与更新说明比对语义版本（失败则直接报错，不隐性降级）
            const remoteInfo = await this._remoteClient.fetchRemoteVersionInfo({
                timeoutMs,
                signal: options?.signal,
            });
            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }

            const hasNewVersion =
                compareSemver(remoteInfo.remoteVersion, EXTENSION_VERSION) > 0;
            const newerChangelog = hasNewVersion
                ? remoteInfo.changelog.filter(
                      (item) => compareSemver(item.version, EXTENSION_VERSION) > 0
                  )
                : [];
            const now = Date.now();
            const msg = hasNewVersion
                ? `发现新版本 v${remoteInfo.remoteVersion}（当前 v${EXTENSION_VERSION}）`
                : `当前已是最新版本 (v${EXTENSION_VERSION})`;

            return this.commitCheckState(
                generation,
                {
                    isChecking: false,
                    hasUpdate: hasNewVersion,
                    currentVersion: EXTENSION_VERSION,
                    remoteVersion: remoteInfo.remoteVersion,
                    diskPendingReloadVersion: null,
                    remoteChangelog: newerChangelog,
                    error: null,
                    lastCheckedAt: now,
                },
                {
                    success: true,
                    hasUpdate: hasNewVersion,
                    remoteVersion: remoteInfo.remoteVersion,
                    diskPendingReloadVersion: null,
                    remoteChangelog: newerChangelog,
                    message: msg,
                }
            );
        } catch (err: unknown) {
            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.warn(`[UpdateService] 检查更新失败: ${errMsg}`);
            return this.commitCheckState(
                generation,
                {
                    isChecking: false,
                    hasUpdate: false,
                    remoteVersion: null,
                    diskPendingReloadVersion: null,
                    remoteChangelog: [],
                    error: errMsg,
                },
                {
                    success: false,
                    hasUpdate: false,
                    remoteVersion: null,
                    diskPendingReloadVersion: null,
                    remoteChangelog: [],
                    message: errMsg,
                }
            );
        } finally {
            if (isCurrentGen() && this._state.isChecking) {
                this.setState({ isChecking: false });
            }
        }
    }

    /** 将宿主 `/api/extensions/update` 异常分类映射为可读中文排障文案 */
    private formatApplyError(rawError: string, status?: number): string {
        if (status === 403 || /forbidden|permission/i.test(rawError)) {
            return '当前账号没有更新全局扩展的权限，请使用管理员账号登录后重试，或卸载后重新安装为当前用户扩展。';
        }
        if (status === 404 || /does not exist|not found/i.test(rawError)) {
            return '宿主未找到可更新的扩展目录（可能扩展名不一致或安装路径已移动），请查看重装指引手动确认。';
        }
        if (/not a git repository/i.test(rawError)) {
            return '当前扩展目录不包含 Git 仓库信息（例如通过压缩包解压安装），无法直接 git pull，请按指引重装最新版本。';
        }
        if (/dirty|local changes|would be overwritten|uncommitted/i.test(rawError)) {
            return '扩展目录存在未提交的本地修改导致 git pull 冲突，请清理本地改动或按指引重装。';
        }
        if (/spawn git|enoent/i.test(rawError)) {
            return '宿主服务端未检测到可用的 Git 命令，请安装 Git 并加入 PATH，或参考指引手动覆盖/重装。';
        }
        if (status === 500 || /internal server error/i.test(rawError)) {
            return '酒馆后端执行 git pull 失败（HTTP 500），常见原因：1) 酒馆服务端无法访问 GitHub（需为启动终端配置代理）；2) 插件通过压缩包安装而非 Git 克隆；3) 本地扩展目录存在未提交改动冲突。';
        }
        if (/未检测到 SillyTavern 宿主环境/.test(rawError)) {
            return rawError;
        }
        return `宿主更新接口失败 (${rawError || '无法连接 /api/extensions/update'})。`;
    }

    /**
     * 调用 SillyTavern `/api/extensions/update` 执行一键更新。
     * 严格检验 `isUpToDate`：当远端存在新版却返回 `isUpToDate: true` 时显式拦截并触发重装引导。
     */
    public async applyUpdate(options?: { signal?: AbortSignal }): Promise<ApplyUpdateResult> {
        if (options?.signal?.aborted) {
            return {
                success: false,
                message: '更新已取消',
                needsReload: false,
            };
        }

        if (this._state.isUpdating) {
            return {
                success: false,
                message: '当前已有更新任务正在执行中，请稍候',
            };
        }

        if (!isHostContextAvailable()) {
            const noHostMsg = '未检测到 SillyTavern 宿主环境，无法执行一键更新';
            this.setState({ error: noHostMsg });
            return {
                success: false,
                message: noHostMsg,
                needsReload: false,
                needsReinstallGuide: true,
            };
        }

        this.setState({
            isUpdating: true,
            error: null,
        });

        try {
            const outcome = await this.withHostTargetRetry<HostUpdateRawOutcome>(
                async (target) => {
                    try {
                        const data = await postHostExtensionUpdate(target, {
                            signal: options?.signal,
                            timeoutMs: HOST_UPDATE_TIMEOUT_MS,
                        });
                        if (options?.signal?.aborted) {
                            throw new DOMException('Aborted', 'AbortError');
                        }
                        const sha = normalizeShortSha(data?.shortCommitHash);
                        return {
                            ok: true,
                            value: {
                                sha,
                                isUpToDate: data?.isUpToDate === true,
                                target,
                            },
                        };
                    } catch (e: unknown) {
                        if (options?.signal?.aborted) {
                            throw e instanceof DOMException && e.name === 'AbortError'
                                ? e
                                : new DOMException('Aborted', 'AbortError');
                        }
                        if (isTimeoutError(e)) {
                            return {
                                ok: false,
                                error: `连接或 git pull 超时 (${Math.round(HOST_UPDATE_TIMEOUT_MS / 1000)}s)`,
                            };
                        }
                        if (e instanceof HttpError) {
                            const detail = await extractHostApiError(e);
                            const isFatal =
                                e.status === 403 ||
                                e.status === 500 ||
                                /not a git repository|dirty|local changes|would be overwritten|uncommitted|spawn git|enoent/i.test(
                                    detail
                                );
                            return { ok: false, fatal: isFatal, status: e.status, error: detail };
                        }
                        return {
                            ok: false,
                            error: e instanceof Error ? e.message : String(e),
                        };
                    }
                },
                options?.signal,
                '无法连接 /api/extensions/update'
            );

            // 检查磁盘版本：即使服务端返回 isUpToDate: true，若磁盘文件实际已经升级则直接提示刷新即可
            const diskVersion = await this.readDiskManifestVersion(options?.signal);
            const isDiskAlreadyNewer = Boolean(
                diskVersion && compareSemver(diskVersion, EXTENSION_VERSION) > 0
            );
            const hasRemoteNewer = Boolean(
                this._state.remoteVersion &&
                    compareSemver(this._state.remoteVersion, EXTENSION_VERSION) > 0
            );

            // 智绘姬关键防假最新守卫：明确检测到远端新版，但宿主 update 接口声明未拉取到任何更新
            if (outcome.isUpToDate && hasRemoteNewer && !isDiskAlreadyNewer) {
                const targetVer = this._state.remoteVersion!;
                const mismatchMsg =
                    `已检测到远端新版本 v${targetVer}（当前运行 v${EXTENSION_VERSION}），但酒馆后端 Git 更新未拉取到新版。` +
                    '常见原因：服务端无法连上 GitHub、扩展以压缩包安装非 Git 仓库、或本地远端地址指向旧分支/fork。建议重新安装最新版本。';
                this.setState({
                    isUpdating: false,
                    error: mismatchMsg,
                });
                return {
                    success: false,
                    message: mismatchMsg,
                    needsReload: false,
                    isUpToDateMismatch: true,
                    needsReinstallGuide: true,
                    targetGlobal: outcome.target.global,
                    targetExtensionName: outcome.target.extensionName,
                };
            }

            const updatedTargetVersion = isDiskAlreadyNewer
                ? diskVersion
                : this._state.remoteVersion;
            this.markPendingChangelogPopup();
            this.setState({
                isUpdating: false,
                hasUpdate: false,
                diskPendingReloadVersion: updatedTargetVersion,
                error: null,
                lastCheckedAt: Date.now(),
            });

            const versionHint = updatedTargetVersion ? `v${updatedTargetVersion}` : '最新版本';
            const shaHint = outcome.sha ? ` (${outcome.sha})` : '';
            return {
                success: true,
                sha: outcome.sha,
                message: `已成功更新至 ${versionHint}${shaHint}！正在刷新页面应用新代码...`,
                needsReload: true,
                targetGlobal: outcome.target.global,
                targetExtensionName: outcome.target.extensionName,
            };
        } catch (err: unknown) {
            const isAborted =
                options?.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
            const status = err instanceof HostStepFailureError ? err.status : undefined;
            const target = err instanceof HostStepFailureError ? err.target : undefined;
            const rawErrorMsg = err instanceof Error ? err.message : String(err);
            const errorMsg = isAborted ? '更新已取消' : this.formatApplyError(rawErrorMsg, status);
            this.setState({
                isUpdating: false,
                error: isAborted ? null : errorMsg,
            });

            return {
                success: false,
                message: errorMsg,
                needsReload: false,
                needsReinstallGuide: !isAborted,
                errorStatus: status,
                targetGlobal: target?.global,
                targetExtensionName: target?.extensionName,
            };
        }
    }

    /**
     * 在用户明确二次确认后，调用 SillyTavern `/api/extensions/delete` 与 `/api/extensions/install`
     * 执行彻底重装（仅替换扩展程序文件，不清理用户配置与本机图库）。
     */
    public async reinstallUpdate(options?: {
        readonly signal?: AbortSignal;
        readonly target?: HostExtensionTarget;
    }): Promise<ApplyUpdateResult> {
        if (options?.signal?.aborted) {
            return {
                success: false,
                message: '重装已取消',
                needsReload: false,
            };
        }
        if (this._state.isUpdating) {
            return {
                success: false,
                message: '当前已有更新任务正在执行中，请稍候',
                needsReload: false,
            };
        }
        if (!isHostContextAvailable()) {
            return {
                success: false,
                message: '未检测到 SillyTavern 宿主环境，无法自动重装',
                needsReload: false,
            };
        }

        this.setState({
            isUpdating: true,
            error: null,
        });

        try {
            let resolvedTarget = options?.target ?? this._cachedHostTarget;
            if (!resolvedTarget) {
                const candidates = await this.resolveHostExtensionTargets(true, options?.signal);
                resolvedTarget = candidates[0];
            }
            if (!resolvedTarget) {
                throw new Error('无法定位当前扩展安装目录，请复制仓库地址后在「管理扩展」手动重装');
            }

            try {
                await postHostExtensionDelete(resolvedTarget, {
                    signal: options?.signal,
                    timeoutMs: HOST_DELETE_TIMEOUT_MS,
                });
            } catch (delErr: unknown) {
                if (delErr instanceof HttpError && delErr.status === 404) {
                    // 目录若本就不存在则直接继续安装步骤
                    logger.debug(
                        `[UpdateService] 删除旧扩展目录返回 404 (${resolvedTarget.extensionName})，直接进入重装`
                    );
                } else {
                    throw delErr;
                }
            }

            if (options?.signal?.aborted) {
                throw new DOMException('Aborted', 'AbortError');
            }

            await postHostExtensionInstall(
                {
                    url: GITHUB_REPO_GIT_URL,
                    global: resolvedTarget.global,
                    branch: GITHUB_RELEASE_BRANCH,
                },
                {
                    signal: options?.signal,
                    timeoutMs: HOST_INSTALL_TIMEOUT_MS,
                }
            );

            this._cachedHostTarget = resolvedTarget;
            this.markPendingChangelogPopup();
            this.setState({
                isUpdating: false,
                hasUpdate: false,
                diskPendingReloadVersion: this._state.remoteVersion,
                error: null,
                lastCheckedAt: Date.now(),
            });

            return {
                success: true,
                message: '已成功通过宿主卸载并重装最新版扩展，正在刷新页面...',
                needsReload: true,
                targetGlobal: resolvedTarget.global,
                targetExtensionName: resolvedTarget.extensionName,
            };
        } catch (err: unknown) {
            const isAborted =
                options?.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
            let message = '重装失败，请复制仓库地址后按手动步骤安装。';
            if (isAborted) {
                message = '重装已取消';
            } else if (err instanceof HttpError) {
                const detail = await extractHostApiError(err);
                if (err.status === 403) {
                    message = '当前账号无权删除或安装全局扩展，请使用管理员账号操作或改用本地用户安装。';
                } else {
                    message = `通过宿主重装失败 (HTTP ${err.status}${detail ? `: ${detail}` : ''})。若旧目录已被移除，请复制仓库地址到「安装扩展」手动安装。`;
                }
            } else if (isTimeoutError(err)) {
                message = '宿主重装请求超时，请检查酒馆后端到 GitHub 的网络连通性后手动安装。';
            } else if (err instanceof Error && err.message.trim()) {
                message = err.message.trim();
            }

            this.setState({
                isUpdating: false,
                error: isAborted ? null : message,
            });
            return {
                success: false,
                message,
                needsReload: false,
            };
        }
    }

    /** 获取本地内置更新日志列表 */
    public getChangelog(): ChangelogItem[] {
        if (Array.isArray(defaultChangelog) && defaultChangelog.length > 0) {
            return defaultChangelog as ChangelogItem[];
        }
        return [];
    }

    /**
     * 获取合并远端待更新条目的完整更新日志（远端高于当前版本的记录置顶去重展示）。
     */
    public getDisplayChangelogItems(): {
        readonly items: ChangelogItem[];
        readonly newerVersions: ReadonlySet<string>;
    } {
        const localItems = this.getChangelog();
        const remoteItems = this._state.remoteChangelog.filter(
            (item) => compareSemver(item.version, EXTENSION_VERSION) > 0
        );
        if (remoteItems.length === 0) {
            return {
                items: localItems,
                newerVersions: new Set<string>(),
            };
        }

        const newerVersions = new Set<string>();
        const merged: ChangelogItem[] = [];
        const seenVersions = new Set<string>();
        for (const item of remoteItems) {
            const ver = item.version.trim();
            if (!ver || seenVersions.has(ver)) {
                continue;
            }
            seenVersions.add(ver);
            newerVersions.add(ver);
            merged.push(item);
        }
        for (const item of localItems) {
            const ver = item.version.trim();
            if (ver && seenVersions.has(ver)) {
                continue;
            }
            if (ver) {
                seenVersions.add(ver);
            }
            merged.push(item);
        }
        return { items: merged, newerVersions };
    }

    /** 获取当前最新更新标志版本号（优先取 changelog 首条版本，回退 EXTENSION_VERSION） */
    public getLatestChangelogVersion(): string {
        const list = this.getChangelog();
        const topVer = typeof list[0]?.version === 'string' ? list[0].version.trim() : '';
        return topVer || EXTENSION_VERSION;
    }

    /** 标记通过应用内更新拉取后需在下次打开设置面板时弹出更新说明 */
    public markPendingChangelogPopup(): void {
        browserStorage.setItem(PENDING_CHANGELOG_POPUP_KEY, '1');
    }

    private hasPendingPopupFlag(): boolean {
        return browserStorage.getItem(PENDING_CHANGELOG_POPUP_KEY) === '1';
    }

    private clearPendingPopupFlag(): void {
        browserStorage.removeItem(PENDING_CHANGELOG_POPUP_KEY);
    }

    /**
     * 判断已初始化用户在版本升级后是否存在尚未阅读的更新说明。
     * 首次安装（`!ui.seenGuides?.plugin`）由新手引导接管，不重复弹窗。
     */
    public hasPendingChangelogNotice(
        store: Pick<SettingsStore, 'get'> = settingsStore
    ): boolean {
        if (!Boolean(store.get('isInitialized')) || !Boolean(store.get('ui')?.seenGuides?.plugin)) {
            return false;
        }
        if (this.hasPendingPopupFlag()) {
            return true;
        }
        const seenVersion = store.get('lastSeenChangelogVersion');
        const normalizedSeen = typeof seenVersion === 'string' ? seenVersion.trim() : '';
        return normalizedSeen !== this.getLatestChangelogVersion();
    }

    /** 将当前更新日志版本标记为已阅读并清除待弹窗临时标记 */
    public markChangelogAsSeen(
        store: Pick<SettingsStore, 'get' | 'set'> = settingsStore
    ): void {
        const latest = this.getLatestChangelogVersion();
        const currentSeen = store.get('lastSeenChangelogVersion');
        if (currentSeen !== latest) {
            store.set('lastSeenChangelogVersion', latest);
        }
        this.clearPendingPopupFlag();
    }
}

/** 全局默认单例更新管理服务 */
export const updateService = UpdateService.getInstance();
