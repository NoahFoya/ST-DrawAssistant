/**
 * ComfyUI 工作流预设管理复合卡片 (WorkflowCard)。
 *
 * @remarks
 * 基于 Preact JSX 装配 CardView 与 PresetToolbar：
 * 1. 包含 ComfyUI 原生 API Prompt JSON 编辑域与实时语法合法性检测；
 * 2. 提供工作流变量分析与格式化诊断模态弹窗，并支持蓝图编辑器跳转；
 * 3. 当工作流包含 WeiLin 节点时响应式呈现按需提示条并支持关闭持久化；
 * 4. 工作流纯领域解析与变量匹配逻辑委托 `domain/provider-specs/comfyui-workflow`。
 */

import type { VNode } from 'preact';
import { useEffect, useState, useRef } from 'preact/hooks';
import { CardView, ButtonControl } from '../framework/controls';
import {
    ModalShell,
    mountModalPortal,
    type ModalShellController,
} from '../framework/modal-shell';
import { renderIcon } from '../components/icons';
import {
    PresetToolbar,
    type PresetToolbarItem,
    type PresetActionType,
} from './preset-toolbar';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { settingsStore } from '../../store/settings-store';
import {
    analyzeAndReplaceWorkflowVariables,
    hasWeilinNodeInWorkflow,
    parseComfyWorkflowInput,
} from '../../domain/provider-specs/comfyui-workflow';

export {
    analyzeAndReplaceWorkflowVariables,
    hasWeilinNodeInWorkflow,
    parseComfyWorkflowInput,
};

/** 工作流卡片内部表单数据模型 */
export interface WorkflowCardData {
    json: string;
}

/** 工作流预设条目 */
export interface WorkflowCardPresetItem {
    id: string;
    name: string;
    data: {
        json: string;
    };
}

/** 工作流卡片组件属性 */
export interface WorkflowCardProps {
    /** 预设工作流列表 */
    presets: WorkflowCardPresetItem[];
    /** 当前激活的预设 ID */
    activePresetId: string;
    /** 受控/初始工作流数据 */
    value?: Partial<WorkflowCardData>;
    /** 受控脏状态（提供时由外部状态模型托管基线与脏状态） */
    dirty?: boolean;
    /** 预设操作动作回调 */
    onAction?: (
        action: PresetActionType,
        presetId: string,
        data?: WorkflowCardData
    ) => void | boolean | Promise<void | boolean>;
    /** 批量/多文件导入自定义解析回调 */
    onImportFiles?: (files: File[]) => void;
    /** 工作流内容变更回调 */
    onChange?: (data: WorkflowCardData) => void;
    /** 打开蓝图编辑器回调 */
    onOpenBlueprint?: (currentJson: string, activePresetId?: string) => void;
    /** 附加 CSS 类名 */
    className?: string;
}

/**
 * 弹出工作流变量分析与格式化诊断模态弹窗。
 */
function openWorkflowFormatModal(
    rawJson: string,
    onApply: (formattedJson: string) => void,
    onOpenBlueprint?: (currentJson: string) => void,
    onClosed?: () => void
): { dispose: () => void } {
    const analysis = analyzeAndReplaceWorkflowVariables(rawJson);
    const modalCopy = uiCatalog.providers.shared.workflowCard.formatModal;
    let ctrl: ModalShellController | null = null;

    return mountModalPortal((portal) => (
        <ModalShell
            id="workflow-format-modal"
            title={modalCopy.title}
            size="lg"
            backdropClassName="da-workflow-format-backdrop"
            panelClassName="da-workflow-format-modal"
            bodyClassName="da-workflow-format-body"
            controllerRef={(nextCtrl) => {
                ctrl = nextCtrl;
            }}
            onClose={() => {
                portal.dispose();
                onClosed?.();
            }}
            footerRight={
                <>
                    <ButtonControl
                        label={modalCopy.cancelBtn}
                        variant="secondary"
                        size="sm"
                        onClick={() => void ctrl?.requestClose()}
                    />
                    {onOpenBlueprint && (
                        <ButtonControl
                            label={modalCopy.blueprintBtn}
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                                portal.dispose();
                                onClosed?.();
                                onOpenBlueprint(rawJson);
                            }}
                        />
                    )}
                    <ButtonControl
                        label={modalCopy.applyBtn}
                        variant="primary"
                        size="sm"
                        disabled={!analysis.success}
                        onClick={() => {
                            onApply(analysis.formattedJson);
                            portal.dispose();
                            onClosed?.();
                        }}
                    />
                </>
            }
        >
            {!analysis.success ? (
                <div className="da-workflow-format-error">
                    {analysis.error || modalCopy.parseErrorFallback}
                </div>
            ) : (
                <>
                    <div className="da-workflow-format-summary">
                        <span>
                            扫描完成：共识别并自动绑定{' '}
                            <strong>{analysis.replaced.length}</strong> 处模板变量，另有{' '}
                            <strong>{analysis.unmatched.length}</strong> 项变量未自动匹配。
                        </span>
                        <span
                            className={`da-workflow-status-badge ${
                                analysis.unmatched.length === 0
                                    ? 'da-workflow-status-badge--matched'
                                    : 'da-workflow-status-badge--unmatched'
                            }`}
                        >
                            {analysis.unmatched.length === 0
                                ? modalCopy.matchedBadge
                                : modalCopy.unmatchedBadge}
                        </span>
                    </div>

                    {analysis.replaced.length > 0 && (
                        <div className="da-workflow-format-section">
                            <div className="da-workflow-format-section-title da-workflow-format-section-title--success">
                                <span>
                                    {formatUiText(modalCopy.replacedSectionTitleTemplate, {
                                        count: analysis.replaced.length,
                                    })}
                                </span>
                            </div>
                            <div className="da-workflow-var-list">
                                {analysis.replaced.map((r, idx) => (
                                    <div
                                        key={`${r.nodeId}_${r.field}_${idx}`}
                                        className="da-workflow-var-item da-workflow-var-item--matched"
                                    >
                                        <span className="da-macro-tag is-valid">
                                            {r.variable}
                                        </span>
                                        <span className="da-workflow-var-target">
                                            ➔ 节点 #{r.nodeId} (
                                            <code>
                                                {r.classType}.{r.field}
                                            </code>
                                            )
                                        </span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}

                    {analysis.unmatched.length > 0 && (
                        <div className="da-workflow-format-section">
                            <div className="da-workflow-format-section-title da-workflow-format-section-title--warning">
                                <span>
                                    {formatUiText(modalCopy.unmatchedSectionTitleTemplate, {
                                        count: analysis.unmatched.length,
                                    })}
                                </span>
                            </div>
                            <div className="da-workflow-var-list">
                                {analysis.unmatched.map((u, idx) => (
                                    <div
                                        key={`${u.variable}_${idx}`}
                                        className="da-workflow-var-item da-workflow-var-item--unmatched"
                                    >
                                        <span className="da-macro-tag da-macro-tag--warning">
                                            {u.variable}
                                        </span>
                                        <span className="da-workflow-var-label">{u.label}</span>
                                        <span className="da-workflow-var-tip">{u.tip}</span>
                                    </div>
                                ))}
                            </div>
                        </div>
                    )}
                </>
            )}
        </ModalShell>
    ));
}

function resolveWorkflowSelection(
    presets: WorkflowCardPresetItem[],
    requestedActiveId: string
): { activeId: string; found?: WorkflowCardPresetItem } {
    let targetId = requestedActiveId || '';
    let found = presets.find((p) => p.id === targetId);
    if (!found && presets.length > 0) {
        targetId = presets[0].id;
        found = presets[0];
    }
    return { activeId: targetId || '', found };
}

function validateWorkflowJson(val: string): string | undefined {
    const trimmed = (val || '').trim();
    if (!trimmed) {
        return undefined;
    }
    const parsedRes = parseComfyWorkflowInput(trimmed);
    return parsedRes.ok ? undefined : `已失效：${parsedRes.error}`;
}

export function WorkflowCard(props: WorkflowCardProps): VNode {
    const isControlled = props.dirty !== undefined && props.value?.json !== undefined;

    const initialSel = resolveWorkflowSelection(props.presets, props.activePresetId);
    const initialJson = props.value?.json ?? (initialSel.found?.data?.json || '{}');

    const [, setTick] = useState(0);
    const standaloneRef = useRef<{
        activeId: string;
        json: string;
        baselineJson: string;
    } | null>(null);
    if (!standaloneRef.current) {
        standaloneRef.current = {
            activeId: initialSel.activeId,
            json: initialJson,
            baselineJson: initialJson,
        };
    }

    const prevSyncSigRef = useRef<string>(
        JSON.stringify({ presets: props.presets, activeId: props.activePresetId })
    );
    const propsRef = useRef(props);
    propsRef.current = props;
    const formatPortalRef = useRef<{ dispose: () => void } | null>(null);

    useEffect(() => {
        return () => {
            formatPortalRef.current?.dispose();
            formatPortalRef.current = null;
        };
    }, []);

    // 独立运行模式下，预设列表或激活 ID 变化时同步（直接更新 ref 避免渲染期间调用 setState）
    const nextSyncSig = JSON.stringify({
        presets: props.presets,
        activeId: props.activePresetId,
    });
    if (!isControlled && nextSyncSig !== prevSyncSigRef.current) {
        prevSyncSigRef.current = nextSyncSig;
        const sel = resolveWorkflowSelection(props.presets, props.activePresetId);
        const curState = standaloneRef.current;
        const wasDirty = curState.json !== curState.baselineJson;

        if (sel.found?.data?.json !== undefined && wasDirty && sel.activeId === curState.activeId) {
            // 同 preset 池刷新时保留未保存草稿
        } else {
            const nextJson = sel.found?.data?.json ?? '{}';
            standaloneRef.current = {
                activeId: sel.activeId,
                json: nextJson,
                baselineJson: nextJson,
            };
        }
    }

    const setStandaloneState = (nextState: {
        activeId: string;
        json: string;
        baselineJson: string;
    }) => {
        standaloneRef.current = nextState;
        setTick((n) => n + 1);
    };

    const standaloneState = standaloneRef.current;

    const resolvedActiveId = isControlled
        ? resolveWorkflowSelection(props.presets, props.activePresetId).activeId
        : standaloneState.activeId;
    const currentJson = isControlled ? props.value?.json ?? '{}' : standaloneState.json;
    const isDirty = isControlled
        ? Boolean(props.dirty)
        : standaloneState.json !== standaloneState.baselineJson;

    const invalidTitle = validateWorkflowJson(currentJson);
    const dismissWeilinNotice = Boolean(settingsStore.signals.ui.value?.dismissWeilinNotice);
    const showWeilinNotice = !dismissWeilinNotice && hasWeilinNodeInWorkflow(currentJson);

    const commitJson = (nextJson: string) => {
        if (!isControlled) {
            setStandaloneState({
                ...standaloneRef.current!,
                json: nextJson,
            });
        }
        propsRef.current.onChange?.({ json: nextJson });
    };

    const handlePresetAction = async (
        action: PresetActionType,
        presetId: string
    ): Promise<boolean> => {
        const curProps = propsRef.current;
        const prevStandalone = standaloneRef.current!;
        const activeJson = isControlled ? curProps.value?.json ?? '{}' : prevStandalone.json;
        const currentlyDirty = isControlled
            ? Boolean(curProps.dirty)
            : prevStandalone.json !== prevStandalone.baselineJson;
        let mutatedState = false;

        if (action === 'new') {
            if (currentlyDirty) {
                const confirmed = await ConfirmDialog.confirm({
                    title: '新建工作流确认',
                    message: '当前工作流存在未保存的修改，新建将放弃未保存的修改。是否确定继续新建？',
                });
                if (!confirmed) return false;
            }
        } else if (action === 'select') {
            const activeTargetId = isControlled ? resolvedActiveId : prevStandalone.activeId;
            if (presetId !== activeTargetId && currentlyDirty) {
                const confirmed = await ConfirmDialog.confirm({
                    title: '切换工作流确认',
                    message: '当前工作流存在未保存的修改，切换将放弃未保存的修改。是否确定继续切换？',
                });
                if (!confirmed) return false;
            }
            if (!isControlled) {
                const found = curProps.presets.find((p) => p.id === presetId);
                const newJson = found?.data?.json ?? '{}';
                const nextState = {
                    activeId: presetId,
                    json: newJson,
                    baselineJson: newJson,
                };
                standaloneRef.current = nextState;
                setStandaloneState(nextState);
                curProps.onChange?.({ json: newJson });
                mutatedState = true;
            }
        } else if (action === 'save' || action === 'saveAs') {
            const parsedRes = parseComfyWorkflowInput((activeJson || '').trim() || '{}');
            if (!parsedRes.ok) {
                Toast.show(
                    `工作流${action === 'saveAs' ? '另存为' : '保存'}失败：${parsedRes.error}`,
                    { level: 'error' }
                );
                return false;
            }
        } else if (action === 'reset') {
            if (currentlyDirty) {
                const confirmed = await ConfirmDialog.confirm({
                    title: '重置修改确认',
                    message: '确定要放弃当前未保存的工作流修改并恢复初始状态吗？',
                });
                if (!confirmed) return false;
            }
            if (!isControlled) {
                const base = curProps.presets.find((p) => p.id === prevStandalone.activeId);
                const resetJson = base?.data?.json ?? prevStandalone.baselineJson;
                const nextState = {
                    activeId: prevStandalone.activeId,
                    json: resetJson,
                    baselineJson: resetJson,
                };
                standaloneRef.current = nextState;
                setStandaloneState(nextState);
                curProps.onChange?.({ json: resetJson });
                mutatedState = true;
            }
        }

        const payload: WorkflowCardData = {
            json: isControlled
                ? curProps.value?.json ?? '{}'
                : standaloneRef.current!.json,
        };
        const result = await curProps.onAction?.(action, presetId, payload);
        if (result === false) {
            if (mutatedState && !isControlled) {
                setStandaloneState(prevStandalone);
                curProps.onChange?.({ json: prevStandalone.json });
            }
            return false;
        }

        if (!isControlled && (action === 'save' || action === 'saveAs')) {
            const committedJson = standaloneRef.current!.json;
            setStandaloneState({
                ...standaloneRef.current!,
                baselineJson: committedJson,
            });
        }

        return true;
    };

    const toolbarItems: PresetToolbarItem[] = props.presets.map((p) => ({
        id: p.id,
        name: p.name,
    }));

    const cardClasses = [
        'da-workflow-preset-manager',
        'da-workflow-card',
        props.className || '',
    ]
        .filter(Boolean)
        .join(' ');

    const wfCopy = uiCatalog.providers.shared.workflowCard;

    return (
        <CardView title={wfCopy.title} subtitle={wfCopy.subtitle} className={cardClasses}>
            <PresetToolbar
                presets={toolbarItems}
                activePresetId={resolvedActiveId}
                dirty={isDirty}
                onAction={(action, presetId) => handlePresetAction(action, presetId)}
                onImportFiles={props.onImportFiles}
            />

            <div className="da-workflow-card__actions-bar">
                <div className="da-workflow-card__actions-title">{wfCopy.jsonSectionTitle}</div>
                <div className="da-workflow-card__actions-btns">
                    <ButtonControl
                        label={wfCopy.formatButtonLabel}
                        tooltip={wfCopy.formatButtonTooltip}
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                            formatPortalRef.current?.dispose();
                            const portalHandle = openWorkflowFormatModal(
                                currentJson,
                                (formatted) => commitJson(formatted),
                                props.onOpenBlueprint
                                    ? (json) => props.onOpenBlueprint?.(json, resolvedActiveId)
                                    : undefined,
                                () => {
                                    if (formatPortalRef.current === portalHandle) {
                                        formatPortalRef.current = null;
                                    }
                                }
                            );
                            formatPortalRef.current = portalHandle;
                        }}
                    />
                    <ButtonControl
                        label={wfCopy.blueprintButtonLabel}
                        tooltip={wfCopy.blueprintButtonTooltip}
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                            props.onOpenBlueprint?.(currentJson, resolvedActiveId);
                        }}
                    />
                </div>
            </div>

            <div className="da-workflow-card__editor-row">
                <textarea
                    className={`da-textarea da-workflow-json-editor${invalidTitle ? ' is-invalid' : ''}`}
                    rows={8}
                    title={invalidTitle}
                    placeholder={wfCopy.jsonPlaceholder}
                    value={currentJson}
                    onInput={(e) => {
                        commitJson((e.currentTarget as HTMLTextAreaElement).value);
                    }}
                />
            </div>

            <div
                className="da-workflow-weilin-notice"
                style={{ display: showWeilinNotice ? 'flex' : 'none' }}
            >
                <span
                    className="da-workflow-weilin-notice__icon"
                    dangerouslySetInnerHTML={{ __html: renderIcon('info', 16) }}
                />
                <div className="da-workflow-weilin-notice__body">
                    <span className="da-workflow-weilin-notice__text">
                        {wfCopy.weilinNoticePrefix}
                        <strong>{wfCopy.weilinNoticeNodeLabel}</strong>
                        {wfCopy.weilinNoticeMiddle}
                        <strong>{wfCopy.weilinNoticePluginLabel}</strong>
                        {wfCopy.weilinNoticeSuffix}
                    </span>
                    <button
                        type="button"
                        className="da-workflow-weilin-notice__dismiss"
                        data-action="dismiss-weilin-notice"
                        onClick={() => {
                            const currentUi = settingsStore.get('ui');
                            settingsStore.set('ui', {
                                ...currentUi,
                                dismissWeilinNotice: true,
                            });
                        }}
                    >
                        {wfCopy.dismissWeilinBtn}
                    </button>
                </div>
            </div>
        </CardView>
    );
}
