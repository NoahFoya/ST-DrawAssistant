/**
 * AI 助手楼层追踪结果人工审阅弹窗 (`AiChangeReviewModal`)。
 *
 * @remarks
 * `confirm` 模式下在应用前展示全部已检验的增量操作与前后对比，支持勾选保留后应用。
 */

import type { VNode } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { ValidatedDnaTrackingOp } from '../../domain';
import { sanitizeDrawingText } from '../../domain';
import { getHostActiveChatId, getHostChatMessages } from '../../host/host-context';
import {
    applyValidatedDnaOps,
    computeFloorTextFingerprint,
    type PlannedDnaOpPreview,
} from '../../pipeline/material-ai';
import { settingsStore, type AiChangeFloorFingerprint } from '../../store';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import {
    BadgeView,
    ButtonControl,
    CheckboxControl,
    ModalShell,
    createSingletonModal,
    type ModalShellController,
} from '../framework';

export interface AiChangeReviewModalOptions {
    readonly summary: string;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly previews: readonly PlannedDnaOpPreview[];
    readonly floorFingerprints?: readonly AiChangeFloorFingerprint[];
    /** 发起审阅时的聊天会话 ID；提交前核对当前激活会话，防止切聊后交叉写入 */
    readonly chatId?: string;
    /** 自定义应用回调（未提供时调用 applyValidatedDnaOps 写入会话档案并记入变更日志） */
    readonly onApplySelected?: (selectedOps: ValidatedDnaTrackingOp[]) => Promise<void> | void;
    readonly onClose?: () => void;
}

function AiChangeReviewView(props: {
    readonly options: AiChangeReviewModalOptions;
    readonly onClose: () => void;
}): VNode {
    const { options, onClose } = props;
    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const [selectedSet, setSelectedSet] = useState<Set<number>>(
        () => new Set(options.previews.map((_, idx) => idx))
    );
    const [submitting, setSubmitting] = useState(false);

    const total = options.previews.length;
    const selectedCount = selectedSet.size;
    const allChecked = total > 0 && selectedCount === total;

    const toggleAll = (checked: boolean) => {
        if (checked) {
            setSelectedSet(new Set(options.previews.map((_, idx) => idx)));
        } else {
            setSelectedSet(new Set());
        }
    };

    const toggleOne = (idx: number, checked: boolean) => {
        setSelectedSet((prev) => {
            const next = new Set(prev);
            if (checked) next.add(idx);
            else next.delete(idx);
            return next;
        });
    };

    const handleConfirmApply = async () => {
        if (submitting || selectedCount === 0) return;
        const expectedChatId = options.chatId;
        if (expectedChatId !== undefined) {
            const currentChatId = getHostActiveChatId() ?? '__memory__';
            if (currentChatId !== expectedChatId) {
                Toast.warning('当前聊天会话已切换，已取消应用旧会话的变更');
                modalCtrlRef.current?.forceClose();
                return;
            }
        }
        if (
            !options.onApplySelected &&
            options.floorFingerprints &&
            options.floorFingerprints.length > 0
        ) {
            const hostMsgs = getHostChatMessages(0);
            if (hostMsgs.length > 0) {
                const promptStartTag = settingsStore.get('promptStartTag');
                const currentFingerprints = new Map<number, string>();
                for (const item of hostMsgs) {
                    if (!item.message || item.message.is_system) continue;
                    const cleaned = sanitizeDrawingText(item.message.mes || '', {
                        promptStartTag,
                    });
                    if (cleaned) {
                        currentFingerprints.set(
                            item.index,
                            computeFloorTextFingerprint(cleaned)
                        );
                    }
                }
                const hasStaleFloor = options.floorFingerprints.some(
                    (fp) => currentFingerprints.get(fp.index) !== fp.fingerprint
                );
                if (hasStaleFloor) {
                    const proceed = await ConfirmDialog.confirm({
                        title: '楼层内容已变化',
                        message:
                            '检测到所审阅的剧情楼层在弹窗打开后发生过编辑、分支切换或删除，继续应用可能与当前剧情不一致，确定仍要写入吗？',
                        confirmText: '仍要应用',
                        cancelText: '取消',
                        isDanger: true,
                    });
                    if (!proceed) {
                        return;
                    }
                }
            }
        }
        setSubmitting(true);
        try {
            const pickedOps = options.previews
                .filter((_, idx) => selectedSet.has(idx))
                .map((p) => p.op);
            if (options.onApplySelected) {
                await options.onApplySelected(pickedOps);
            } else {
                const entry = await applyValidatedDnaOps({
                    ops: pickedOps,
                    summary: options.summary,
                    source: 'confirm',
                    floorRange: options.floorRange,
                    floorFingerprints: options.floorFingerprints,
                    ...(expectedChatId !== undefined ? { getChatId: () => expectedChatId } : {}),
                });
                if (entry) {
                    Toast.success(`已审阅并应用 ${entry.ops.length} 项角色档案变更`);
                } else {
                    Toast.info('所选条目无有效增量可写入');
                }
            }
            modalCtrlRef.current?.forceClose();
        } catch (err: unknown) {
            Toast.error(
                `应用变更失败: ${err instanceof Error ? err.message : String(err || '未知错误')}`
            );
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <ModalShell
            id="ai-change-review-modal"
            title="AI 角色特征追踪 · 变更审阅确认"
            subtitle={options.summary || '请核对并勾选需要同步至当前会话档案的调整项'}
            size="md"
            controllerRef={modalCtrlRef}
            onClose={onClose}
            footerLeft={
                <CheckboxControl
                    checked={allChecked}
                    label={`全选 (${selectedCount}/${total})`}
                    onChange={(checked) => toggleAll(checked)}
                />
            }
            footerRight={
                <>
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label="跳过本次"
                        disabled={submitting}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        className="da-ai-review-apply-btn"
                        loading={submitting}
                        disabled={selectedCount === 0}
                        label={`应用所选 (${selectedCount})`}
                        onClick={() => void handleConfirmApply()}
                    />
                </>
            }
        >
            <div className="da-ai-review-body">
                <div className="da-ai-review-meta-row">
                    <BadgeView
                        text={`分析楼层 #${options.floorRange.from}-#${options.floorRange.to}`}
                        variant="primary"
                    />
                    <BadgeView text={`共 ${total} 项建议操作`} variant="neutral" />
                </div>

                <div className="da-ai-review-list">
                    {options.previews.map((item, idx) => {
                        const checked = selectedSet.has(idx);
                        return (
                            <div
                                key={`${item.targetId}_${item.fieldLabel}_${idx}`}
                                className={`da-ai-changelog-op da-ai-review-item${
                                    checked ? ' is-selected' : ' is-unchecked'
                                }`}
                            >
                                <div className="da-ai-changelog-op-top">
                                    <CheckboxControl
                                        checked={checked}
                                        inputClassName="da-ai-review-item-checkbox"
                                        label={`[${
                                            item.op.op === 'create_outfit' ||
                                            (item.op as { targetType?: string }).targetType === 'outfit'
                                                ? '服装'
                                                : '角色'
                                        }] ${item.targetName}`}
                                        onChange={(nextChecked) => toggleOne(idx, nextChecked)}
                                    />
                                    <BadgeView text={item.fieldLabel} variant="neutral" />
                                </div>
                                <div className="da-ai-changelog-reason">依据：{item.op.reason}</div>
                                <div className="da-ai-changelog-diff">
                                    <span className="da-ai-diff-before">- {item.beforeSummary}</span>
                                    <span className="da-ai-diff-after">+ {item.afterSummary}</span>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </ModalShell>
    );
}

/** 打开 AI 角色追踪变更审阅确认弹窗 */
export const openAiChangeReviewModal = createSingletonModal<AiChangeReviewModalOptions>({
    canOpen: (options) => Array.isArray(options.previews) && options.previews.length > 0,
    render: (options, controls) => (
        <AiChangeReviewView options={options} onClose={() => controls.close(true)} />
    ),
});
