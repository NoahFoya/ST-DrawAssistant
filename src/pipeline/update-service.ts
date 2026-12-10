/**
 * 插件版本与在线更新状态管理服务 (UpdateService)。
 *
 * @remarks
 * 负责基于 SillyTavern 宿主 Git 能力的更新检测、更新应用与更新说明联动：
 * 1. 纯宿主 Git 校验：通过 `/api/extensions/discover` 与 `/api/extensions/version`
 *    直接比对当前检出分支（如 `main` 或 `dev`）的本地与远端提交状态；不进行跨分支猜测或非 Git 隐性降级；
 * 2. 可选提交摘要：当且仅当宿主确认存在可用更新时，按当前分支向 GitHub 提交接口请求最新提交短哈希与说明（带 `cache: 'no-store'`）；
 * 3. 状态通知与并发控制：维护响应式 UpdateState、防并发竞态代数校验与多调用方解耦取消控制；
 * 4. 宿主同步与更新日志：调用 `/api/extensions/update` 执行 `git pull`，回查最新提交后标记刷新弹窗并管理已读版本。
 */

import type {
    UpdateState,
    CheckUpdateResult,
    ApplyUpdateResult,
    ChangelogItem,
    UpdateCheckSource,
} from '@types';
import {
    EXTENSION_VERSION,
    GITHUB_REPO,
    UPDATE_CHECK_COOLDOWN_MS,
    PENDING_CHANGELOG_POPUP_KEY,
} from '../config/constants';
import {
    discoverHostExtensionTargets,
    extractHostApiError,
    isHostContextAvailable,
    postHostExtensionUpdate,
    postHostExtensionVersion,
    type HostExtensionTarget,
} from '../host';
import { browserStorage } from '../util/storage-port';
import { settingsStore, type SettingsStore } from '../store/settings-store';
import { eventBus } from '../util/event-bus';
import { HttpError } from '../util/http-client';
import { logger } from '../util/logger';
import { UpdateRemoteClient, parseGithubRepoSlug } from './update-remote-client';
import defaultChangelog from '../../config/changelog.json';

/** 默认远端提交摘要补充请求超时时间 (8 秒) */
const DEFAULT_CHECK_TIMEOUT_MS = 8000;
/** 宿主 Git 版本校验超时时间 (12 秒，含服务端 git fetch) */
const HOST_VERSION_TIMEOUT_MS = 12000;
/** 宿主一键更新超时时间 (45 秒) */
const HOST_UPDATE_TIMEOUT_MS = 45000;
/** 宿主扩展发现超时时间 (3 秒) */
const HOST_DISCOVER_TIMEOUT_MS = 3000;

interface HostGitVersionResult {
    readonly hasUpdate: boolean;
    readonly branch: string;
    readonly currentSha: string | null;
    readonly repoSlug: string;
}

type HostTargetStepResult<T> =
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly fatal?: boolean; readonly error: string };

function isTimeoutError(err: unknown): boolean {
    return (
        err instanceof DOMException &&
        (err.name === 'TimeoutError' || err.name === 'AbortError')
    );
}

function getHostTargetKey(target: HostExtensionTarget): string {
    return `${target.global ? 'g' : 'l'}:${target.extensionName}`;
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
            currentBranch: '',
            currentVersion: EXTENSION_VERSION,
            currentCommitSha: null,
            remoteCommitSha: null,
            remoteCommitMessage: null,
            checkSource: null,
            rateLimitedUntil: null,
            error: null,
            lastCheckedAt: null,
        };
    }

    /** 清空内存缓存与限流时间戳 */
    public clearCache(): void {
        this._checkGeneration += 1;
        this._inFlightGeneration = 0;
        this._cachedHostTarget = null;
        this._remoteClient.clearCache();
        this._inFlightCheckController?.abort();
        this._inFlightCheckController = null;
        this._activeCheckWaiters = 0;
        this._inFlightCheckPromise = null;
        this._state = this.createInitialState();
    }

    /** 获取当前更新服务只读状态快照 */
    public getState(): Readonly<UpdateState> {
        return this._state;
    }

    /** 内部更新状态并分发通知 */
    private setState(patch: Partial<UpdateState>): void {
        this._state = { ...this._state, ...patch };
        eventBus.emit('update:status-changed', this._state);
    }

    /** 从 SillyTavern 宿主发现实际扩展名称与安装作用域 (`local` / `global`) */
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
            throw new Error(lastError || fallbackError);
        }

        if (hadCachedTarget) {
            this._cachedHostTarget = null;
            const freshTargets = await this.resolveHostExtensionTargets(false, externalSignal);
            const secondPass = await tryTargets(freshTargets);
            if (secondPass.done) {
                return secondPass.value;
            }
        }

        throw new Error(lastError || fallbackError);
    }

    /** 格式化宿主 Git 版本检测致命异常提示 */
    private formatCheckGitError(rawError: string): string {
        if (/not a git repository/i.test(rawError)) {
            return `当前扩展目录未包含 Git 仓库信息 (${rawError})。请确认通过 SillyTavern Git 方式安装。`;
        }
        if (/spawn git|enoent/i.test(rawError)) {
            return `宿主服务端未检测到可用的 Git 命令 (${rawError})。请确认运行 SillyTavern 的环境已安装 Git 并加入 PATH。`;
        }
        return rawError || '宿主 Git 版本检测失败，请查看 SillyTavern 服务端日志';
    }

    /** 通过宿主 `/api/extensions/version` 校验本地 Git 仓库真实提交状态 */
    private async tryHostGitVersionCheck(
        externalSignal?: AbortSignal
    ): Promise<HostGitVersionResult> {
        return await this.withHostTargetRetry<HostGitVersionResult>(
            async (target) => {
                try {
                    const data = await postHostExtensionVersion(target, {
                        signal: externalSignal,
                        timeoutMs: HOST_VERSION_TIMEOUT_MS,
                    });
                    if (externalSignal?.aborted) {
                        throw new DOMException('Aborted', 'AbortError');
                    }

                    const fullHash =
                        typeof data?.currentCommitHash === 'string'
                            ? data.currentCommitHash.trim()
                            : '';
                    const currentSha = fullHash ? fullHash.slice(0, 7) : null;
                    const branch =
                        typeof data?.currentBranchName === 'string'
                            ? data.currentBranchName.trim()
                            : '';

                    if (typeof data?.isUpToDate !== 'boolean') {
                        if (currentSha || branch) {
                            return {
                                ok: false,
                                fatal: true,
                                error: '宿主 Git 接口未返回有效的远端对比状态 (isUpToDate)，请检查上游跟踪分支或服务端 Git 网络连接',
                            };
                        }
                        return {
                            ok: false,
                            error: '宿主扩展目录未返回有效版本状态',
                        };
                    }

                    const repoSlug = parseGithubRepoSlug(data.remoteUrl) || GITHUB_REPO;
                    return {
                        ok: true,
                        value: {
                            hasUpdate: data.isUpToDate === false,
                            branch,
                            currentSha,
                            repoSlug,
                        },
                    };
                } catch (err: unknown) {
                    if (externalSignal?.aborted) {
                        throw err instanceof DOMException && err.name === 'AbortError'
                            ? err
                            : new DOMException('Aborted', 'AbortError');
                    }
                    if (isTimeoutError(err)) {
                        return {
                            ok: false,
                            error: `宿主 Git 版本检测超时 (${Math.round(HOST_VERSION_TIMEOUT_MS / 1000)}s)`,
                        };
                    }
                    if (err instanceof HttpError) {
                        const errMsg = await extractHostApiError(err);
                        if (/not a git repository|spawn git|enoent/i.test(errMsg)) {
                            return {
                                ok: false,
                                fatal: true,
                                error: this.formatCheckGitError(errMsg),
                            };
                        }
                        return { ok: false, error: errMsg };
                    }
                    logger.debug(`[UpdateService] 宿主 Git 版本接口查询异常 (${target.extensionName}):`, err);
                    return {
                        ok: false,
                        error: err instanceof Error ? err.message : String(err),
                    };
                }
            },
            externalSignal,
            '未能从 SillyTavern 宿主获取扩展 Git 版本状态'
        );
    }

    /** 构造更新检测结果并同步响应式状态（仅当前代数仍有效时写入状态） */
    private commitCheckState(
        generation: number,
        patch: Partial<UpdateState>,
        result: Omit<CheckUpdateResult, 'currentSha' | 'remoteSha' | 'remoteMessage'> & {
            currentSha?: string | null;
            remoteSha?: string | null;
            remoteMessage?: string | null;
        }
    ): CheckUpdateResult {
        if (generation !== this._checkGeneration) {
            return this.buildCancelledCheckResult();
        }
        this.setState(patch);
        return {
            success: result.success,
            hasUpdate: result.hasUpdate,
            currentSha: result.currentSha !== undefined ? result.currentSha : this._state.currentCommitSha,
            remoteSha: result.remoteSha !== undefined ? result.remoteSha : this._state.remoteCommitSha,
            remoteMessage:
                result.remoteMessage !== undefined ? result.remoteMessage : this._state.remoteCommitMessage,
            checkSource: this._state.checkSource,
            rateLimitedUntil: this._state.rateLimitedUntil,
            message: result.message,
        };
    }

    private buildCancelledCheckResult(): CheckUpdateResult {
        return {
            success: false,
            hasUpdate: false,
            currentSha: this._state.currentCommitSha,
            remoteSha: this._state.remoteCommitSha,
            remoteMessage: this._state.remoteCommitMessage,
            checkSource: this._state.checkSource,
            rateLimitedUntil: this._state.rateLimitedUntil,
            message: '更新检测已取消',
        };
    }

    /** 取消时仅在当前代数有效时结束检查状态，避免旧请求污染后续检查或既有结果 */
    private cancelCheckWithoutError(generation: number): CheckUpdateResult {
        if (generation === this._checkGeneration && this._state.isChecking) {
            this.setState({ isChecking: false });
        }
        return this.buildCancelledCheckResult();
    }

    /** 让单个调用方的 AbortSignal 与共享在途请求解耦，仅当当前代数全部订阅方均中止时取消底层请求 */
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

    /** 在线检测插件更新 */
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
                currentSha: this._state.currentCommitSha,
                remoteSha: this._state.remoteCommitSha,
                remoteMessage: this._state.remoteCommitMessage,
                checkSource: this._state.checkSource,
                rateLimitedUntil: this._state.rateLimitedUntil,
                message: this._state.hasUpdate ? '发现可用新版本提交' : '当前已是最新版本',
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
                currentSha: this._state.currentCommitSha,
                remoteSha: this._state.remoteCommitSha,
                remoteMessage: this._state.remoteCommitMessage,
                checkSource: this._state.checkSource,
                rateLimitedUntil: this._state.rateLimitedUntil,
                message: this._state.hasUpdate
                    ? `发现新版本提交 (${this._state.remoteCommitSha || '可用'})`
                    : `当前已是最新版本 (${this._state.currentCommitSha || `v${EXTENSION_VERSION}`})`,
            };
        }

        if (!isCurrentGen() || options?.signal?.aborted) {
            return this.buildCancelledCheckResult();
        }

        if (!isHostContextAvailable()) {
            const noHostMsg = '未检测到 SillyTavern 宿主环境，无法检查 Git 更新';
            return this.commitCheckState(
                generation,
                {
                    isChecking: false,
                    hasUpdate: false,
                    remoteCommitSha: null,
                    remoteCommitMessage: null,
                    checkSource: null,
                    error: noHostMsg,
                },
                {
                    success: false,
                    hasUpdate: false,
                    remoteSha: null,
                    remoteMessage: null,
                    message: noHostMsg,
                }
            );
        }

        const timeoutMs = options?.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
        this.setState({
            isChecking: true,
            error: null,
        });

        try {
            const hostRes = await this.tryHostGitVersionCheck(options?.signal);
            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }

            let remoteSha: string | null = hostRes.hasUpdate ? null : hostRes.currentSha;
            let remoteMessage: string | null = null;

            if (hostRes.hasUpdate && hostRes.branch && !this._remoteClient.isRateLimited()) {
                try {
                    const commit = await this._remoteClient.fetchLatestCommit(
                        hostRes.branch,
                        Math.min(timeoutMs, 3500),
                        options?.signal,
                        hostRes.repoSlug
                    );
                    remoteSha = commit.sha;
                    remoteMessage = commit.message;
                } catch (err: unknown) {
                    if (options?.signal?.aborted) {
                        throw err;
                    }
                    logger.debug('[UpdateService] 补充远端最新提交摘要失败:', err);
                }
            }

            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }

            const now = Date.now();
            const branchDesc = hostRes.branch ? `（分支: ${hostRes.branch}）` : '';
            const versionTag = hostRes.branch
                ? `${hostRes.branch}@${hostRes.currentSha || `v${EXTENSION_VERSION}`}`
                : hostRes.currentSha || `v${EXTENSION_VERSION}`;
            const msg = hostRes.hasUpdate
                ? remoteSha
                    ? `发现新版本提交 (${remoteSha}): ${remoteMessage || hostRes.branch}`
                    : `发现可用新版本提交${branchDesc}，可点击立即更新`
                : `当前已是最新版本 (${versionTag})`;

            return this.commitCheckState(
                generation,
                {
                    isChecking: false,
                    hasUpdate: hostRes.hasUpdate,
                    currentBranch: hostRes.branch,
                    currentCommitSha: hostRes.currentSha,
                    remoteCommitSha: remoteSha,
                    remoteCommitMessage: remoteMessage,
                    checkSource: 'host-git' as UpdateCheckSource,
                    rateLimitedUntil: this._remoteClient.isRateLimited()
                        ? this._remoteClient.rateLimitedUntil
                        : null,
                    error: null,
                    lastCheckedAt: now,
                },
                {
                    success: true,
                    hasUpdate: hostRes.hasUpdate,
                    currentSha: hostRes.currentSha,
                    remoteSha,
                    remoteMessage,
                    message: msg,
                }
            );
        } catch (err: unknown) {
            if (!isCurrentGen() || options?.signal?.aborted) {
                return this.cancelCheckWithoutError(generation);
            }
            const errMsg = err instanceof Error ? err.message : String(err);
            logger.warn(`[UpdateService] 宿主 Git 检查更新失败: ${errMsg}`);
            return this.commitCheckState(
                generation,
                {
                    isChecking: false,
                    hasUpdate: false,
                    remoteCommitSha: null,
                    remoteCommitMessage: null,
                    checkSource: 'host-git' as UpdateCheckSource,
                    rateLimitedUntil: this._remoteClient.isRateLimited()
                        ? this._remoteClient.rateLimitedUntil
                        : null,
                    error: errMsg,
                },
                {
                    success: false,
                    hasUpdate: false,
                    remoteSha: null,
                    remoteMessage: null,
                    message: errMsg,
                }
            );
        } finally {
            if (isCurrentGen() && this._state.isChecking) {
                this.setState({ isChecking: false });
            }
        }
    }

    /** 将宿主 Git 拉取异常映射为清晰可操作的排障文案 */
    private formatApplyError(rawError: string): string {
        if (/not a git repository/i.test(rawError)) {
            return `当前扩展目录未包含 Git 仓库信息 (${rawError})。请使用 SillyTavern「扩展管理 -> 安装扩展」通过仓库地址重新安装，或手动覆盖更新。`;
        }
        if (/dirty|local changes|would be overwritten|uncommitted/i.test(rawError)) {
            return `宿主扩展目录存在未提交的本地修改 (${rawError})。请在插件目录执行 git status 检查并清理改动后重试。`;
        }
        if (/spawn git|enoent/i.test(rawError)) {
            return `宿主服务端未检测到可用的 Git 命令 (${rawError})。请确认运行 SillyTavern 的环境已安装 Git 并加入 PATH。`;
        }
        if (/未检测到 SillyTavern 宿主环境/.test(rawError)) {
            return rawError;
        }
        return (
            `宿主更新接口响应失败 (${rawError || '无法连接 /api/extensions/update'})。\n` +
            '请在 SillyTavern 扩展设置菜单中点击更新，或在插件目录手动执行 git pull。'
        );
    }

    /**
     * 执行插件一键更新。
     *
     * @remarks
     * 依次尝试候选目标并调用 SillyTavern 宿主 `/api/extensions/update` 执行 `git pull`，
     * 成功后回查最新提交标识并通知调用方引导刷新。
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
            };
        }

        this.setState({
            isUpdating: true,
            error: null,
        });

        try {
            let pulledSha = await this.withHostTargetRetry<string | null>(
                async (target) => {
                    try {
                        const data = await postHostExtensionUpdate(target, {
                            signal: options?.signal,
                            timeoutMs: HOST_UPDATE_TIMEOUT_MS,
                        });
                        if (options?.signal?.aborted) {
                            throw new DOMException('Aborted', 'AbortError');
                        }
                        const sha =
                            typeof data?.currentCommitHash === 'string' && data.currentCommitHash.trim()
                                ? data.currentCommitHash.trim().slice(0, 7)
                                : null;
                        return { ok: true, value: sha };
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
                            const lastError = await extractHostApiError(e);
                            const isFatal =
                                /not a git repository|dirty|local changes|would be overwritten|uncommitted|spawn git|enoent/i.test(
                                    lastError
                                );
                            return { ok: false, fatal: isFatal, error: lastError };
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

            let refreshedBranch: string | undefined;
            if (!pulledSha) {
                try {
                    const fresh = await this.tryHostGitVersionCheck(options?.signal);
                    if (fresh.currentSha) {
                        pulledSha = fresh.currentSha;
                    }
                    if (fresh.branch) {
                        refreshedBranch = fresh.branch;
                    }
                } catch (err: unknown) {
                    if (options?.signal?.aborted) {
                        throw err;
                    }
                    logger.debug('[UpdateService] 更新后回查宿主 Git 状态失败，沿用既有状态:', err);
                }
            }

            const targetSha = pulledSha || this._state.remoteCommitSha || this._state.currentCommitSha;
            this.markPendingChangelogPopup();

            this.setState({
                isUpdating: false,
                hasUpdate: false,
                ...(refreshedBranch ? { currentBranch: refreshedBranch } : {}),
                currentCommitSha: targetSha,
                remoteCommitSha: targetSha,
                remoteCommitMessage: null,
                checkSource: 'host-git',
                error: null,
                lastCheckedAt: Date.now(),
            });

            return {
                success: true,
                sha: targetSha,
                message: `已成功通过宿主同步至最新版本 (${targetSha || 'latest'})！即将刷新页面应用新代码...`,
                needsReload: true,
            };
        } catch (err: unknown) {
            const isAborted =
                options?.signal?.aborted || (err instanceof DOMException && err.name === 'AbortError');
            const rawErrorMsg = err instanceof Error ? err.message : String(err);
            const errorMsg = isAborted ? '更新已取消' : this.formatApplyError(rawErrorMsg);
            this.setState({
                isUpdating: false,
                error: errorMsg,
            });

            return {
                success: false,
                message: errorMsg,
                needsReload: false,
            };
        }
    }

    /** 获取更新日志列表 */
    public getChangelog(): ChangelogItem[] {
        if (Array.isArray(defaultChangelog) && defaultChangelog.length > 0) {
            return defaultChangelog as ChangelogItem[];
        }
        return [];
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
