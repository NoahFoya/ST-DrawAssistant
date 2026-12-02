/**
 * 提示词轮询候选池管理独立模态弹窗 (PromptPollingModal)。
 *
 * @remarks
 * 基于 Preact、ModalShell 与 `PromptPollingManagerView` 构建：
 * 1. 内嵌无外框 `PromptPollingManagerView` (`embedded: true`)，支持一键添加全部、全启/全停、下拉检索与单项开关/移除；
 * 2. 弹窗内部维持局部草稿编辑，点击「应用配置」后统一回写至绘画预设并退出；
 * 3. 点击「取消」、右上角关闭按钮、Esc 键或遮罩层均放弃本次弹窗修改。
 */

import type { VNode } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { PresetItem, PromptPollingPoolItem, PromptPresetData } from '@types';
import type { Disposable } from '../types';
import {
    ButtonControl,
    ModalShell,
    mountModalPortal,
    type ModalShellController,
} from '../framework';
import { overlayStack } from '../framework/overlay-stack';
import { PromptPollingManagerView } from '../composite/prompt-polling-manager';
import { uiCatalog } from '../../config/ui-catalog';

const POLLING_MODAL_UI = uiCatalog.modals.promptPolling;

export interface PromptPollingModalOptions {
    /** 当前服务可用的全部提示词预设列表 */
    readonly availablePresets: PresetItem<PromptPresetData>[];
    /** 初始轮询池条目快照 */
    readonly initialItems?: PromptPollingPoolItem[];
    /** 点击「应用配置」后的保存回调 */
    readonly onSave?: (items: PromptPollingPoolItem[]) => void;
    /** 关闭或取消回调 */
    readonly onClose?: () => void;
}

let activePromptPollingModalInstance: Disposable | null = null;

function PromptPollingModalContent(props: {
    options: PromptPollingModalOptions;
    onCancelClose: () => void;
    onForceDispose: () => void;
}): VNode {
    const { options, onCancelClose, onForceDispose } = props;
    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const [items, setItems] = useState<PromptPollingPoolItem[]>(() =>
        Array.isArray(options.initialItems)
            ? options.initialItems.map((it) => ({ ...it }))
            : []
    );

    return (
        <ModalShell
            id="prompt-polling-modal"
            title={<span className="da-polling-modal-title">{POLLING_MODAL_UI.title}</span>}
            subtitle={POLLING_MODAL_UI.subtitle}
            size="md"
            backdropClassName="da-polling-modal-backdrop"
            panelClassName="da-polling-modal-panel"
            headerClassName="da-polling-modal-header"
            bodyClassName="da-polling-modal-body"
            footerClassName="da-polling-modal-footer"
            ariaLabel={POLLING_MODAL_UI.title}
            controllerRef={modalCtrlRef}
            onClose={onCancelClose}
            footerLeft={
                <ButtonControl
                    variant="ghost"
                    size="sm"
                    label={POLLING_MODAL_UI.clearBtn}
                    className={items.length === 0 ? 'da-hidden' : ''}
                    onClick={() => setItems([])}
                />
            }
            footerRight={
                <>
                    <ButtonControl
                        variant="ghost"
                        size="sm"
                        label={POLLING_MODAL_UI.cancelBtn}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        variant="primary"
                        size="sm"
                        label={POLLING_MODAL_UI.applyBtn}
                        onClick={() => {
                            const finalItems = items.map((it) => ({ ...it }));
                            options.onSave?.(finalItems);
                            onForceDispose();
                        }}
                    />
                </>
            }
        >
            <PromptPollingManagerView
                embedded
                availablePresets={options.availablePresets}
                items={items}
                onChange={setItems}
            />
        </ModalShell>
    );
}

/**
 * 弹出独立的提示词轮询候选池管理对话框。
 *
 * @param options 配置选项
 * @returns 资源释放句柄
 */
export function openPromptPollingModal(options: PromptPollingModalOptions): Disposable {
    if (typeof document === 'undefined') {
        return { dispose: () => {} };
    }

    if (activePromptPollingModalInstance) {
        activePromptPollingModalInstance.dispose();
        activePromptPollingModalInstance = null;
    }

    let isDisposed = false;
    let portalDispose = () => {};

    const dispose = (triggerOnClose = true) => {
        if (isDisposed) return;
        isDisposed = true;
        portalDispose();
        overlayStack.remove('prompt-polling-modal');
        if (activePromptPollingModalInstance === instance) {
            activePromptPollingModalInstance = null;
        }
        if (triggerOnClose) {
            options.onClose?.();
        }
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return (
            <PromptPollingModalContent
                options={options}
                onCancelClose={() => dispose(true)}
                onForceDispose={() => dispose(false)}
            />
        );
    });
    portalDispose = portal.dispose;

    const instance: Disposable = { dispose: () => dispose(true) };
    activePromptPollingModalInstance = instance;
    return instance;
}
