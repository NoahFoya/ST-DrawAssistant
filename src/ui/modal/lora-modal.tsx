/**
 * LoRA 模型管理独立模态弹窗 (LoraModal)。
 *
 * @remarks
 * 基于 Preact、ModalShell 与 `LoraManagerView` 构建：
 * 1. 内嵌无外框 `LoraManagerView` (`embedded: true`)，提供联想下拉添加与三权重微调；
 * 2. 支持无上限挂载、单条启用/停用切换与常驻/关键词触发；
 * 3. 关闭前通过 `ModalShell.onBeforeClose` 比对初始快照，存在未应用修改时弹出二次确认。
 */

import type { VNode } from 'preact';
import { useCallback, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import {
    ButtonControl,
    ModalShell,
    mountModalPortal,
    type ModalShellController,
} from '../framework';
import { overlayStack } from '../framework/overlay-stack';
import {
    LoraManagerView,
    validateLoraKeywordRules,
    type LoraEntryItem,
} from '../composite/lora-manager';
import { DEFAULT_LORA_WEIGHTS } from '../../domain/lora/lora-syntax';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { uiCatalog } from '../../config/ui-catalog';

const LORA_MODAL_UI = uiCatalog.modals.lora;

function normalizeLoraSnapshot(items: readonly LoraEntryItem[]): string {
    return JSON.stringify(
        items.map((it) => ({
            id: it.id,
            enabled: it.enabled !== false,
            modelName: (it.modelName || '').trim(),
            modelWeight: it.modelWeight,
            clipWeight: it.clipWeight,
            triggerWeight: it.triggerWeight ?? DEFAULT_LORA_WEIGHTS.triggerWeight,
            triggerMode: it.triggerMode === 'keyword' ? 'keyword' : 'always',
            keywords: it.keywords ?? '',
        }))
    );
}

export interface LoraModalOptions {
    /** 可选的可用 LoRA 模型文件名列表 */
    readonly availableModels?: string[];
    /** 初始挂载的 LoRA 条目快照 */
    readonly initialItems?: LoraEntryItem[];
    /** 保存/确认回调 */
    readonly onSave?: (items: LoraEntryItem[]) => void;
    /** 关闭或取消回调 */
    readonly onClose?: () => void;
}

let activeLoraModalInstance: Disposable | null = null;

function LoraModalView(props: {
    options: LoraModalOptions;
    onCancelClose: () => void;
    onForceDispose: () => void;
}): VNode {
    const { options, onCancelClose, onForceDispose } = props;
    const initialSnapshot = useMemo(
        () => normalizeLoraSnapshot(options.initialItems ?? []),
        [options.initialItems]
    );

    const [items, setItems] = useState<LoraEntryItem[]>(() =>
        options.initialItems ? options.initialItems.map((it) => ({ ...it })) : []
    );
    const itemsRef = useRef(items);
    itemsRef.current = items;

    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const keywordInputRefs = useRef<Map<string, HTMLTextAreaElement>>(new Map());

    const registerKeywordRef = useCallback(
        (id: string, el: HTMLTextAreaElement | null) => {
            if (el) {
                keywordInputRefs.current.set(id, el);
            } else {
                keywordInputRefs.current.delete(id);
            }
        },
        []
    );

    const handleSave = useCallback((): boolean => {
        const curItems = itemsRef.current;
        const invalidRules = validateLoraKeywordRules(curItems);
        if (invalidRules.length > 0) {
            const first = invalidRules[0];
            const firstItem = curItems.find((it) => it.id === first.id);
            const kwEl = keywordInputRefs.current.get(first.id);
            if (firstItem?.triggerMode === 'keyword' && kwEl && !kwEl.disabled) {
                kwEl.focus();
            }
            Toast.warning(
                `请先修正「${first.modelName}」中的无效关键词正则：${first.errors[0]}`
            );
            return false;
        }
        const finalItems = curItems.map((it) => ({ ...it }));
        onForceDispose();
        options.onSave?.(finalItems);
        return true;
    }, [onForceDispose, options]);

    const handleBeforeClose = useCallback((): Promise<boolean> | boolean => {
        const currentSnapshot = normalizeLoraSnapshot(itemsRef.current);
        if (currentSnapshot === initialSnapshot) {
            return true;
        }
        return ConfirmDialog.choose({
            title: '存在未应用修改',
            message: '当前 LoRA 配置存在尚未应用的修改，是否在关闭前应用？',
            primaryText: '应用并关闭',
            secondaryText: '放弃修改',
            cancelText: '继续编辑',
            isSecondaryDanger: true,
        }).then((choice) => {
            if (choice === 'primary') {
                handleSave();
                return false;
            }
            return choice === 'secondary';
        });
    }, [initialSnapshot, handleSave]);

    return (
        <ModalShell
            id="lora-modal"
            title={<span className="da-lora-modal-title">{LORA_MODAL_UI.title}</span>}
            subtitle={LORA_MODAL_UI.subtitle}
            size="md"
            backdropClassName="da-lora-modal-backdrop"
            panelClassName="da-lora-modal-panel"
            headerClassName="da-lora-modal-header"
            bodyClassName="da-lora-modal-body"
            footerClassName="da-lora-modal-footer"
            ariaLabel={LORA_MODAL_UI.title}
            controllerRef={modalCtrlRef}
            onBeforeClose={handleBeforeClose}
            onClose={onCancelClose}
            footerLeft={
                <ButtonControl
                    variant="ghost"
                    size="sm"
                    label={LORA_MODAL_UI.clearBtn}
                    className={items.length === 0 ? 'da-hidden' : ''}
                    onClick={() => setItems([])}
                />
            }
            footerRight={
                <>
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={LORA_MODAL_UI.cancelBtn}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        variant="primary"
                        size="sm"
                        label={LORA_MODAL_UI.applyBtn}
                        onClick={() => {
                            handleSave();
                        }}
                    />
                </>
            }
        >
            <LoraManagerView
                embedded
                availableModels={options.availableModels ?? []}
                items={items}
                onChangeItems={setItems}
                registerKeywordRef={registerKeywordRef}
            />
        </ModalShell>
    );
}

/**
 * 弹出独立的 LoRA 模型管理模态对话框。
 *
 * @param options 配置选项
 * @returns 资源释放句柄
 */
export function openLoraModal(options: LoraModalOptions): Disposable {
    if (typeof document === 'undefined') {
        return { dispose: () => {} };
    }

    if (activeLoraModalInstance) {
        activeLoraModalInstance.dispose();
        activeLoraModalInstance = null;
    }

    let isDisposed = false;
    let portalDispose = () => {};

    const dispose = (triggerOnClose = true) => {
        if (isDisposed) return;
        isDisposed = true;
        ConfirmDialog.dispose();
        portalDispose();
        overlayStack.remove('lora-modal');
        if (activeLoraModalInstance === instance) {
            activeLoraModalInstance = null;
        }
        if (triggerOnClose) {
            options.onClose?.();
        }
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return (
            <LoraModalView
                options={options}
                onCancelClose={() => dispose(true)}
                onForceDispose={() => dispose(false)}
            />
        );
    });
    portalDispose = portal.dispose;

    const instance: Disposable = { dispose: () => dispose(true) };
    activeLoraModalInstance = instance;
    return instance;
}
