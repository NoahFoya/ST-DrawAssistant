/**
 * 插件无法自动更新 / 重装指引模态弹窗 (UpdateTroubleshootModal)。
 *
 * @remarks
 * 对齐开源插件重装回退引导设计：当 `/api/extensions/update` 失败（403/404/500/超时）
 * 或远端有新版但服务端返回 `isUpToDate: true` 时弹出，展示：
 * 1. 清晰故障原因分类与「设置及本机图库不会丢失」安全提示；
 * 2. 一键复制标准 Git 仓库安装地址与手动 4 步重装说明；
 * 3. 可选的二次确认「尝试通过宿主卸载并重装」按钮。
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import {
    ButtonControl,
    ModalShell,
    mountModalPortal,
    type ModalPortalHandle,
    type ModalShellController,
} from '../framework';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { GITHUB_REPO_GIT_URL } from '../../config/constants';
import { uiCatalog } from '../../config/ui-catalog';
import { isHostContextAvailable } from '../../host';
import { updateService } from '../../pipeline/update-service';
import { copyTextToClipboard } from '../../util/browser-io';

const TROUBLESHOOT_UI = uiCatalog.modals.updateTroubleshoot;

export interface UpdateTroubleshootModalOptions {
    /** 失败原因或版本不一致说明 */
    readonly reason?: string;
    /** 本次尝试命中的 HTTP 状态码 */
    readonly errorStatus?: number;
    /** 是否命中的全局扩展目录 */
    readonly targetGlobal?: boolean;
    /** 命中的实际扩展目录名 */
    readonly targetExtensionName?: string;
    /** 成功重装后刷新页面回调 */
    readonly onReloadPage?: () => void;
    /** 关闭回调 */
    readonly onClose?: () => void;
}

function UpdateTroubleshootView(props: {
    options: UpdateTroubleshootModalOptions;
    onRequestClose: () => void;
}): VNode {
    const { options, onRequestClose } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const mountedRef = useRef(true);
    const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const abortControllerRef = useRef<AbortController | null>(null);
    const repoInputRef = useRef<HTMLInputElement | null>(null);

    const [copied, setCopied] = useState(false);
    const [reinstalling, setReinstalling] = useState(false);
    const [inlineError, setInlineError] = useState<string | null>(null);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            abortControllerRef.current?.abort();
            abortControllerRef.current = null;
            if (copyResetTimerRef.current !== null) {
                clearTimeout(copyResetTimerRef.current);
                copyResetTimerRef.current = null;
            }
            if (reloadTimerRef.current !== null) {
                clearTimeout(reloadTimerRef.current);
                reloadTimerRef.current = null;
            }
        };
    }, []);

    const hasHost = isHostContextAvailable();
    const isGlobalForbidden = Boolean(options.targetGlobal && options.errorStatus === 403);
    const canAutoReinstall = hasHost && !isGlobalForbidden;

    const handleCopyRepoUrl = useCallback(async () => {
        const ok = await copyTextToClipboard(GITHUB_REPO_GIT_URL);
        if (!mountedRef.current) return;
        if (!ok && repoInputRef.current) {
            repoInputRef.current.focus();
            repoInputRef.current.select();
        }
        if (ok) {
            setCopied(true);
            Toast.show('安装仓库地址已复制到剪贴板', { level: 'success' });
            if (copyResetTimerRef.current !== null) {
                clearTimeout(copyResetTimerRef.current);
            }
            copyResetTimerRef.current = setTimeout(() => {
                copyResetTimerRef.current = null;
                if (mountedRef.current) {
                    setCopied(false);
                }
            }, 2000);
        } else {
            Toast.show('自动复制受限，已选中地址框，请手动复制', { level: 'warning' });
        }
    }, []);

    const handleReinstallClick = useCallback(async () => {
        if (!canAutoReinstall || reinstalling) {
            return;
        }
        const confirmed = await ConfirmDialog.confirm({
            title: TROUBLESHOOT_UI.reinstallConfirmTitle,
            message: TROUBLESHOOT_UI.reinstallConfirmDesc,
            confirmText: TROUBLESHOOT_UI.reinstallBtn,
            isDanger: true,
        });
        if (!confirmed || !mountedRef.current) {
            return;
        }

        abortControllerRef.current?.abort();
        const ctrl = new AbortController();
        abortControllerRef.current = ctrl;
        setReinstalling(true);
        setInlineError(null);

        const target = options.targetExtensionName
            ? {
                  extensionName: options.targetExtensionName,
                  global: Boolean(options.targetGlobal),
              }
            : undefined;
        const result = await updateService.reinstallUpdate({
            signal: ctrl.signal,
            target,
        });
        if (!mountedRef.current || ctrl.signal.aborted) {
            return;
        }

        setReinstalling(false);
        if (result.success) {
            Toast.show('重装成功，正在刷新页面...', { level: 'success' });
            reloadTimerRef.current = setTimeout(() => {
                reloadTimerRef.current = null;
                if (mountedRef.current) {
                    options.onReloadPage?.();
                }
            }, 1500);
        } else {
            setInlineError(result.message);
            Toast.error('自动重装失败，请复制上方仓库地址手动重装');
        }
    }, [canAutoReinstall, options, reinstalling]);

    const displayReason = (inlineError || options.reason || '').trim();
    const disabledHint = !hasHost
        ? TROUBLESHOOT_UI.reinstallDisabledNoHost
        : isGlobalForbidden
          ? TROUBLESHOOT_UI.reinstallDisabledGlobal
          : undefined;

    return (
        <ModalShell
            id="update-troubleshoot-modal"
            size="md"
            title={TROUBLESHOOT_UI.title}
            ariaLabel={TROUBLESHOOT_UI.title}
            subtitle={TROUBLESHOOT_UI.subtitle}
            backdropClassName="da-troubleshoot-backdrop"
            panelClassName="da-troubleshoot-panel"
            bodyClassName="da-troubleshoot-body"
            closeButtonAriaLabel={TROUBLESHOOT_UI.closeAriaLabel}
            controllerRef={shellControllerRef}
            onClose={onRequestClose}
            footerLeft={
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={reinstalling ? TROUBLESHOOT_UI.reinstallingBtn : TROUBLESHOOT_UI.reinstallBtn}
                    tooltip={disabledHint}
                    disabled={!canAutoReinstall || reinstalling}
                    onClick={() => void handleReinstallClick()}
                />
            }
            footerRight={
                <ButtonControl
                    variant="primary"
                    size="sm"
                    label={TROUBLESHOOT_UI.closeBtn}
                    disabled={reinstalling}
                    onClick={() => {
                        void shellControllerRef.current?.requestClose();
                    }}
                />
            }
        >
            {displayReason && (
                <div className="da-troubleshoot-box da-troubleshoot-box--warn" role="status">
                    <div className="da-troubleshoot-box__title">{TROUBLESHOOT_UI.reasonLabel}</div>
                    <div className="da-troubleshoot-box__text">{displayReason}</div>
                </div>
            )}

            <div className="da-troubleshoot-box da-troubleshoot-box--safe">
                <div className="da-troubleshoot-box__title">{TROUBLESHOOT_UI.dataSafeTitle}</div>
                <div className="da-troubleshoot-box__text">{TROUBLESHOOT_UI.dataSafeDesc}</div>
            </div>

            <div className="da-troubleshoot-section">
                <div className="da-troubleshoot-section__label">{TROUBLESHOOT_UI.repoUrlLabel}</div>
                <div className="da-troubleshoot-repo-row">
                    <input
                        ref={repoInputRef}
                        type="text"
                        readOnly
                        className="da-input da-troubleshoot-repo-input"
                        value={GITHUB_REPO_GIT_URL}
                        aria-label={TROUBLESHOOT_UI.repoUrlLabel}
                        onClick={(e) => (e.currentTarget as HTMLInputElement).select()}
                    />
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={copied ? TROUBLESHOOT_UI.copiedRepoBtn : TROUBLESHOOT_UI.copyRepoBtn}
                        onClick={() => void handleCopyRepoUrl()}
                    />
                </div>
            </div>

            <div className="da-troubleshoot-section">
                <div className="da-troubleshoot-section__label">{TROUBLESHOOT_UI.stepsTitle}</div>
                <ol className="da-troubleshoot-steps">
                    {TROUBLESHOOT_UI.steps.map((step, idx) => (
                        <li key={idx} className="da-troubleshoot-steps__item">
                            {step}
                        </li>
                    ))}
                </ol>
            </div>

            {disabledHint && (
                <div className="da-troubleshoot-hint">{disabledHint}</div>
            )}
        </ModalShell>
    );
}

export class UpdateTroubleshootModal implements Disposable {
    private static activeInstance: UpdateTroubleshootModal | null = null;
    private isDisposed = false;
    private portalHandle: ModalPortalHandle | null = null;

    public constructor(options: UpdateTroubleshootModalOptions = {}) {
        if (UpdateTroubleshootModal.activeInstance) {
            UpdateTroubleshootModal.activeInstance.dispose();
        }
        if (typeof document === 'undefined') {
            return;
        }
        UpdateTroubleshootModal.activeInstance = this;
        this.mount(options);
    }

    private mount(options: UpdateTroubleshootModalOptions): void {
        const handleClose = () => {
            if (this.isDisposed) {
                return;
            }
            options.onClose?.();
            this.dispose();
        };

        this.portalHandle = mountModalPortal(() => (
            <UpdateTroubleshootView options={options} onRequestClose={handleClose} />
        ));
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;
        this.portalHandle?.dispose();
        this.portalHandle = null;
        if (UpdateTroubleshootModal.activeInstance === this) {
            UpdateTroubleshootModal.activeInstance = null;
        }
    }
}

/** 快捷打开无法自动更新 / 重装指引弹窗 */
export function openUpdateTroubleshootModal(
    options: UpdateTroubleshootModalOptions = {}
): Disposable {
    return new UpdateTroubleshootModal(options);
}
