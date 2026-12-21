/**
 * ST-DrawAssistant 插件入口与生命周期装配。
 *
 * @remarks
 * 保持入口层薄职责：检测宿主可用性、初始化配置与服务、挂载 UI 外壳，
 * 并将宿主事件绑定与时序协调委托给 {@link HostEventBridge} 与 {@link floorCoordinator}。
 */

import { resolveMaterialAiTracking } from './domain';
import { HostEventBridge, isHostContextAvailable } from './host';
import { AssetSyncCoordinator } from './pipeline/asset-sync-coordinator';
import { floorCoordinator } from './pipeline/floor-coordinator';
import { generationOrchestrator } from './pipeline/generation-orchestrator';
import { aiAssistantApi, bindAiAssistantResetSync } from './pipeline/llm';
import {
    ensureMaterialAiTasksRegistered,
    floorTrackerController,
    type PlannedDnaOpPreview,
} from './pipeline/material-ai';
import {
    hostRegexService,
    shouldSyncHostRegexOnSettingsUpdate,
} from './pipeline/host-regex-service';
import { lexiconIndexService } from './pipeline/lexicon-index-service';
import { promptInjector, shouldSyncPromptInjectorOnSettingsUpdate } from './pipeline/prompt-injector';
import { sessionLifecycle } from './pipeline/session-lifecycle';
import { updateService } from './pipeline/update-service';
import {
    sessionMaterialStore,
    settingsStore,
    type AiChangeFloorFingerprint,
} from './store';
import { urlPool } from './store/url-pool';
import { DrawerEntry, FloatingActionButton } from './ui/entry';
import { Toast, toastService, tooltipService } from './ui/feedback';
import { ConfirmDialog } from './ui/feedback/confirm-dialog';
import { messageDecorator } from './ui/floor/message-decorator';
import { overlayStack } from './ui/framework/overlay-stack';
import { viewportService } from './ui/layout';
import type { ExtractedArchiveItem } from './pipeline/archive-extractor';
import { imageInfoModal, lightboxModal } from './ui/media';
import { imageActionPanel } from './ui/media/image-action-panel';
import { openAiChangeReviewModal } from './ui/modal/ai-change-review-modal';
import { openArchiveConfirmModal } from './ui/modal/archive-confirm-modal';
import { SettingsModal } from './ui/modal/settings-modal';
import { themeService } from './ui/theme';
import { registerDefaultViews } from './ui/views/registry';
import { MESSAGE_SCAN_DEBOUNCE_DELAY_MS } from './config/constants';
import { eventBus } from './util/event-bus';
import { logger } from './util/logger';

let isInitialized = false;
let initPromise: Promise<void> | null = null;
let settingsModalInstance: SettingsModal | null = null;
let fabInstance: FloatingActionButton | null = null;
let drawerEntryInstance: DrawerEntry | null = null;
let unbindSettingsSync: (() => void) | null = null;
let unbindSessionMaterialSync: (() => void) | null = null;
let unbindArchiveConfirmOpen: (() => void) | null = null;
let unbindAiChangeReviewOpen: (() => void) | null = null;
let unbindAiResetSync: (() => void) | null = null;
const hostEventBridge = new HostEventBridge();

function runAiTrackerSafely(action: string, callback: () => void): void {
    try {
        callback();
    } catch (err) {
        logger.warn(`[AI Tracker] ${action} 执行异常:`, err);
    }
}

async function scheduleStableAutoGenerate(params: {
    messageId: number;
    initialChatId: string | undefined;
    initialMessageObj: unknown;
    initialSwipeId: number;
    expectedLifecycleGen: number;
    expectedGenEpoch: number;
}): Promise<void> {
    if (!floorCoordinator.isAutoGenContextValid(params)) {
        messageDecorator.clearPendingAutoGenerate(params.messageId);
        return;
    }

    const controller = new AbortController();
    const untrack = floorCoordinator.trackAutoGenWaitController(controller);
    try {
        const stable = await messageDecorator.waitForFloorDomStable(params.messageId, {
            quietMs: 300,
            maxWaitMs: 3000,
            signal: controller.signal,
            isAborted: () =>
                controller.signal.aborted || !floorCoordinator.isAutoGenContextValid(params),
            isHostGenerating: () => floorCoordinator.isHostGenerating(),
            waitForGenerationEnd: () => floorCoordinator.waitForGenerationEnd(controller.signal),
        });

        if (!stable || controller.signal.aborted || !floorCoordinator.isAutoGenContextValid(params)) {
            messageDecorator.clearPendingAutoGenerate(params.messageId);
            return;
        }

        const messageDom = document.querySelector(`#chat .mes[mesid="${params.messageId}"]`);
        if (messageDom && messageDom.querySelectorAll('.da-floor-action-btn').length === 0) {
            await messageDecorator.decorateMessage(params.messageId);
            if (controller.signal.aborted || !floorCoordinator.isAutoGenContextValid(params)) {
                messageDecorator.clearPendingAutoGenerate(params.messageId);
                return;
            }
        }

        void promptInjector.scheduleSyncToHost();
        messageDecorator.triggerReadyButtons(params.messageId);
    } finally {
        untrack();
    }
}

async function handleCharacterMessageRendered(
    messageId: number,
    type: unknown,
    expectedLifecycleGen: number
): Promise<void> {
    const initialSnapshot = floorCoordinator.getMessageSnapshot(messageId);
    const initialChatId = initialSnapshot?.hostContext.chatId;
    const initialMessageObj = initialSnapshot?.message;
    const initialSwipeId = initialSnapshot?.swipeId ?? 0;

    const isSnapshotStillCurrent = (): boolean => {
        const settledSnapshot = floorCoordinator.getMessageSnapshot(messageId);
        return Boolean(
            floorCoordinator.getLifecycleGeneration() === expectedLifecycleGen &&
                settledSnapshot?.hostContext.chatId === initialChatId &&
                settledSnapshot?.message === initialMessageObj &&
                (settledSnapshot?.swipeId ?? 0) === initialSwipeId
        );
    };

    const effectiveChatId = initialChatId || 'default_chat';
    let canAutoGenerate = false;

    // 经统一合批队列延后至下一事件循环，待同轮后处理脚本完成 DOM 重绘后再执行装饰
    await messageDecorator.scheduleDecorateMessage(messageId, {
        canProceed: isSnapshotStillCurrent,
        beforeDecorate: () => {
            canAutoGenerate = floorCoordinator.consumeAutoGenTicket({
                chatId: effectiveChatId,
                messageId,
                swipeId: initialSwipeId,
                type,
                messageObj: initialMessageObj,
            });
            if (canAutoGenerate) {
                messageDecorator.markPendingAutoGenerate(effectiveChatId, messageId, initialSwipeId);
            } else {
                messageDecorator.clearPendingAutoGenerate(messageId);
            }
        },
    });

    if (!isSnapshotStillCurrent()) {
        messageDecorator.clearPendingAutoGenerate(messageId);
        return;
    }

    void promptInjector.scheduleSyncToHost();

    const expectedGenEpoch = floorCoordinator.getGenerationEpoch();
    let modalOpened = false;
    if (type !== 'first_message') {
        modalOpened = messageDecorator.inspectAndShowArchiveModal(messageId, {
            onFinished: () => {
                if (canAutoGenerate) {
                    void scheduleStableAutoGenerate({
                        messageId,
                        initialChatId,
                        initialMessageObj,
                        initialSwipeId,
                        expectedLifecycleGen,
                        expectedGenEpoch,
                    });
                } else {
                    messageDecorator.clearPendingAutoGenerate(messageId);
                }
            },
        });
    }

    if (!modalOpened && canAutoGenerate && settingsStore.get('enabled') && settingsStore.get('autoGenerate')) {
        await scheduleStableAutoGenerate({
            messageId,
            initialChatId,
            initialMessageObj,
            initialSwipeId,
            expectedLifecycleGen,
            expectedGenEpoch,
        });
    } else if (!modalOpened) {
        messageDecorator.clearPendingAutoGenerate(messageId);
    }
}

/**
 * 插件单例初始化函数（幂等保护）。
 */
export async function initOnce(): Promise<void> {
    if (isInitialized) {
        return;
    }
    if (initPromise) {
        return initPromise;
    }
    if (typeof window === 'undefined' || !isHostContextAvailable()) {
        if (typeof window !== 'undefined') {
            logger.info('未检测到 SillyTavern 宿主上下文，跳过生命周期挂载');
        }
        return;
    }

    floorCoordinator.resetLifecycle();
    const expectedLifecycleGen = floorCoordinator.getLifecycleGeneration();

    initPromise = (async () => {
        try {
            // 1. 从宿主异步初始化配置存储（首次启用时载入静态预设文件）
            try {
                await settingsStore.initializeFromHost();
            } catch (err) {
                logger.error('ST-DrawAssistant 预设初始化失败，已中止挂载:', err);
                Toast.error('默认预设初始化失败，请检查静态预设资源后重试');
                return;
            }
            ensureMaterialAiTasksRegistered();
            unbindAiResetSync?.();
            unbindAiResetSync = bindAiAssistantResetSync();

            if (floorCoordinator.getLifecycleGeneration() !== expectedLifecycleGen) {
                return;
            }

            // 2. 恢复核心运行服务并初始化 UI 基础设施
            generationOrchestrator.restore();
            lexiconIndexService.bind();
            messageDecorator.bind();

            viewportService.mount();
            themeService.bindTarget();
            themeService.applyCurrentTheme();
            themeService.listenSettings();
            tooltipService.mount();
            toastService.bindEventBus();
            unbindArchiveConfirmOpen?.();
            unbindArchiveConfirmOpen = eventBus.on('ui:open-archive-confirm', (payload) => {
                openArchiveConfirmModal({
                    items: (payload.items || []) as ExtractedArchiveItem[],
                    deferredAvatarBlob: payload.deferredAvatarBlob,
                    defaultAlsoExportGlobal: payload.defaultAlsoExportGlobal,
                    onConfirmed: payload.onConfirmed,
                });
            });
            unbindAiChangeReviewOpen?.();
            unbindAiChangeReviewOpen = eventBus.on('ui:open-ai-change-review', (payload) => {
                openAiChangeReviewModal({
                    summary: payload.summary,
                    floorRange: payload.floorRange,
                    previews: (payload.previews || []) as PlannedDnaOpPreview[],
                    floorFingerprints: payload.floorFingerprints as
                        | AiChangeFloorFingerprint[]
                        | undefined,
                    chatId: payload.chatId,
                });
            });

            // 3. 挂载主设置弹窗、悬浮球与扩展抽屉入口
            settingsModalInstance = new SettingsModal();
            registerDefaultViews(settingsModalInstance);
            fabInstance = new FloatingActionButton({
                onClick: () => {
                    settingsModalInstance?.open();
                },
            });
            document.body?.appendChild(fabInstance.element);

            drawerEntryInstance = new DrawerEntry({
                onOpenSettings: () => {
                    settingsModalInstance?.open();
                },
            });
            drawerEntryInstance.mount();

            // 4. 同步初始会话并绑定宿主事件桥
            let hasScheduledInitialChatScan = false;
            const scheduleInitialChatScanOnce = (): void => {
                if (hasScheduledInitialChatScan) {
                    return;
                }
                hasScheduledInitialChatScan = true;
                messageDecorator.scheduleScanAllMessages(MESSAGE_SCAN_DEBOUNCE_DELAY_MS);
            };

            sessionLifecycle.syncInitialChat();
            hostEventBridge.bind({
                onMessageReceived: ({ messageId, type }) => {
                    floorCoordinator.issueAutoGenTicket(messageId, type);
                    runAiTrackerSafely('handleMessageReceived', () => {
                        floorTrackerController.handleMessageReceived({ messageId, type });
                    });
                },
                onGenerationStarted: () => {
                    floorCoordinator.onHostGenerationStarted();
                    promptInjector.syncToHost();
                },
                onGenerationEnded: () => {
                    floorCoordinator.onHostGenerationEnded();
                    messageDecorator.restoreLatestAiFloorIfMissingSlots();
                },
                onGenerationStopped: () => {
                    floorCoordinator.onHostGenerationStopped();
                    messageDecorator.restoreLatestAiFloorIfMissingSlots();
                },
                onBeforeCombinedPrompts: () => {
                    promptInjector.syncToHost();
                },
                onCharacterMessageRendered: ({ messageId, type }) =>
                    handleCharacterMessageRendered(messageId, type, expectedLifecycleGen),
                onUserMessageRendered: ({ messageId }) => {
                    void messageDecorator.scheduleDecorateMessage(messageId);
                    void promptInjector.scheduleSyncToHost();
                },
                onMessageSent: () => {
                    void promptInjector.scheduleSyncToHost();
                    runAiTrackerSafely('handleMessageSent', () => {
                        floorTrackerController.handleMessageSent();
                    });
                },
                onMessageSwiped: ({ messageId, swipeId }) => {
                    floorCoordinator.clearAutoGenTicket();
                    floorCoordinator.abortActiveAutoGenWaits();
                    runAiTrackerSafely('handleMessageSwiped', () => {
                        floorTrackerController.handleMessageSwiped({ messageId });
                    });
                    void messageDecorator.handleMessageSwiped(messageId, swipeId);
                    void promptInjector.scheduleSyncToHost();
                },
                onMessageSwipeDeleted: ({ messageId, swipeId, newSwipeId }) => {
                    runAiTrackerSafely('handleMessageSwipeDeleted', () => {
                        floorTrackerController.handleMessageSwiped({ messageId });
                    });
                    floorCoordinator.handleSwipeDeleted(messageId, swipeId);
                    void messageDecorator.handleMessageSwiped(messageId, newSwipeId, {
                        skipSwipeCancel: true,
                        preserveFloorSlots: true,
                    });
                    void promptInjector.scheduleSyncToHost();
                },
                onMessageEdited: ({ messageId }) => {
                    runAiTrackerSafely('handleMessageEdited', () => {
                        floorTrackerController.handleMessageEdited({ messageId });
                    });
                    if (!settingsStore.get('enabled')) {
                        return;
                    }
                    void messageDecorator.handleMessageEdited(messageId);
                    void promptInjector.scheduleSyncToHost();
                },
                onMessageDeleted: ({ remainingCount }) => {
                    floorCoordinator.clearAutoGenTicket();
                    floorCoordinator.abortActiveAutoGenWaits();
                    floorCoordinator.reconcileDeletedMessages({ remainingCount });
                    runAiTrackerSafely('handleMessageDeleted', () => {
                        floorTrackerController.handleMessageDeleted({ remainingCount });
                    });
                    void messageDecorator.resyncAfterMessageDeleted();
                    void promptInjector.scheduleSyncToHost();
                },
                onChatChanged: (payload) => {
                    floorCoordinator.clearAutoGenTicket();
                    floorCoordinator.abortActiveAutoGenWaits();
                    sessionLifecycle.handleChatChanged(payload?.chatId);
                    messageDecorator.clearCurrentButtons({ preserveFloorSlots: true });
                    messageDecorator.scheduleScanAllMessages(MESSAGE_SCAN_DEBOUNCE_DELAY_MS);
                    sessionMaterialStore.notifyChatChanged();
                    runAiTrackerSafely('handleChatChanged', () => {
                        floorTrackerController.handleChatChanged();
                    });
                    void promptInjector.scheduleSyncToHost();
                },
                onChatLoaded: (payload) => {
                    floorCoordinator.clearAutoGenTicket();
                    sessionLifecycle.handleChatLoaded(payload?.chatId);
                    messageDecorator.scheduleScanAllMessages(MESSAGE_SCAN_DEBOUNCE_DELAY_MS);
                    sessionMaterialStore.notifyChatChanged();
                    runAiTrackerSafely('handleChatChanged(onChatLoaded)', () => {
                        floorTrackerController.handleChatChanged();
                    });
                    void promptInjector.scheduleSyncToHost();
                },
                onMoreMessagesLoaded: () => {
                    void messageDecorator.scanAllMessages();
                },
                onAppReady: () => {
                    drawerEntryInstance?.mount();
                    if (!hasScheduledInitialChatScan || document.querySelector('#chat .mes[mesid]') !== null) {
                        messageDecorator.scheduleScanAllMessages(MESSAGE_SCAN_DEBOUNCE_DELAY_MS);
                        hasScheduledInitialChatScan = true;
                    }
                },
            });

            // 5. 监听设置更新与总开关切换
            let lastPluginEnabled = settingsStore.get('enabled');
            unbindSettingsSync = eventBus.on('settings:updated', (payload) => {
                const nowEnabled = settingsStore.get('enabled');
                const nowAutoGenerate = settingsStore.get('autoGenerate');
                const trackingCfg = resolveMaterialAiTracking(settingsStore.get('materialConfig'));
                if (!nowEnabled || !nowAutoGenerate) {
                    floorCoordinator.clearAutoGenTicket();
                    floorCoordinator.abortActiveAutoGenWaits();
                }
                if (nowEnabled !== lastPluginEnabled) {
                    lastPluginEnabled = nowEnabled;
                    if (nowEnabled) {
                        messageDecorator.scheduleScanAllMessages(50);
                    } else {
                        hostEventBridge.clearPendingEditFallbackTimers();
                        messageDecorator.clearCurrentButtons({ preserveFloorSlots: true });
                    }
                }
                const touchesTrackerConfig =
                    !payload?.key && !Array.isArray(payload?.keys)
                        ? true
                        : payload?.key === 'enabled' ||
                          payload?.key === 'materialConfig' ||
                          (Array.isArray(payload?.keys) &&
                              (payload.keys.includes('enabled') ||
                                  payload.keys.includes('materialConfig')));
                if (
                    touchesTrackerConfig &&
                    (!nowEnabled || !trackingCfg?.enabled || trackingCfg.mode === 'manual')
                ) {
                    floorTrackerController.dispose();
                }
                if (shouldSyncHostRegexOnSettingsUpdate(payload)) {
                    hostRegexService.syncToHost({ reloadChatOnDisplayChange: true });
                }
                if (shouldSyncPromptInjectorOnSettingsUpdate(payload)) {
                    void promptInjector.scheduleSyncToHost();
                }
            });
            unbindSessionMaterialSync = eventBus.on('session-materials:updated', () => {
                void promptInjector.scheduleSyncToHost();
            });

            // 6. 首屏初始化同步（外部服务连通检测与资产同步延后至设置弹窗开启或用户按需触发）
            hostRegexService.syncToHost();
            if (document.querySelector('#chat .mes[mesid]') !== null) {
                scheduleInitialChatScanOnce();
            }
            void promptInjector.scheduleSyncToHost();

            isInitialized = true;
            logger.info('ST-DrawAssistant 扩展核心生命周期与 UI 系统已就绪');
        } finally {
            initPromise = null;
        }
    })();

    return initPromise;
}

/** SillyTavern 扩展清单激活钩子 */
export async function onActivate(): Promise<void> {
    await initOnce();
}

/** SillyTavern 扩展清单停用钩子 */
export async function onDisable(): Promise<void> {
    disposeExtension();
}

/** 插件全局资源卸载与监听器清理函数 */
export function disposeExtension(): void {
    floorCoordinator.resetLifecycle();
    floorTrackerController.dispose();
    aiAssistantApi.abortAll();
    initPromise = null;

    promptInjector.clearAllFromHost();
    hostEventBridge.dispose();
    if (unbindSettingsSync) {
        unbindSettingsSync();
        unbindSettingsSync = null;
    }
    if (unbindSessionMaterialSync) {
        unbindSessionMaterialSync();
        unbindSessionMaterialSync = null;
    }
    if (unbindArchiveConfirmOpen) {
        unbindArchiveConfirmOpen();
        unbindArchiveConfirmOpen = null;
    }
    if (unbindAiChangeReviewOpen) {
        unbindAiChangeReviewOpen();
        unbindAiChangeReviewOpen = null;
    }
    if (unbindAiResetSync) {
        unbindAiResetSync();
        unbindAiResetSync = null;
    }

    sessionLifecycle.dispose();
    updateService.clearCache();
    AssetSyncCoordinator.resetSessionSyncCache();
    lexiconIndexService.dispose();
    generationOrchestrator.dispose();

    drawerEntryInstance?.dispose();
    drawerEntryInstance = null;

    fabInstance?.dispose();
    fabInstance = null;

    settingsModalInstance?.dispose();
    settingsModalInstance = null;

    messageDecorator.dispose();
    imageActionPanel.dispose();
    lightboxModal.dispose();
    imageInfoModal.dispose();
    ConfirmDialog.dispose();
    overlayStack.disposeAll();
    tooltipService.dispose();
    viewportService.dispose();
    toastService.dispose();
    themeService.dispose();

    urlPool.revokeAll();
    isInitialized = false;
    logger.info('ST-DrawAssistant 扩展已安全卸载');
}

if (typeof window !== 'undefined' && isHostContextAvailable()) {
    void initOnce();
}
