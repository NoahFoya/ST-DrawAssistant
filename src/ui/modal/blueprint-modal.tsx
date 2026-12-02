/**
 * ComfyUI 蓝图节点编辑器模态弹窗 (BlueprintModal)。
 *
 * @remarks
 * 基于 Preact、`ModalShell` 与基础控件库构建，为 ComfyUI API 格式工作流提供可视化节点查看与在线编辑：
 * 1. 结构解析：解析工作流 JSON 节点结构字典（兼容 `{ data: { workflow } }` 包装解包）；
 * 2. 画布与节点流：按分类渲染节点卡片，支持关键字检索、分类筛选与画布缩放；
 * 3. 属性编辑：编辑选定节点的 inputs 输入参数，支持插入预设宏变量与模板变量；
 * 4. 数据保存：保存修改并写回外层工作流，通过 `ModalShell` 接入 OverlayStack。
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import {
    BadgeView,
    ButtonControl,
    ModalShell,
    SwitchControl,
    TextInputControl,
    TextareaControl,
    mountModalPortal,
    type ModalPortalHandle,
    type ModalShellController,
} from '../framework';
import { renderIcon } from '../components/icons';
import { overlayStack } from '../framework/overlay-stack';
import { ConfirmDialog } from '../feedback/confirm-dialog';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { openFloatingSurface, type FloatingMenuEntry } from '../layout/floating-sheet';
import { scrollChildIntoContainerView } from '../layout/viewport';
import {
    COMFYUI_VARIABLE_DEFINITIONS,
    isWorkflowFieldEligibleForVariable,
    parseComfyWorkflowInput,
} from '../../domain/provider-specs/comfyui-workflow';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const BLUEPRINT_UI = uiCatalog.modals.blueprint;

export interface WorkflowNodeData {
    class_type: string;
    inputs: Record<string, unknown>;
    _meta?: { title?: string };
}

export type WorkflowJsonObj = Record<string, WorkflowNodeData>;

export type BlueprintSaveCallback = (updatedJsonStr: string) => void;

type NodeCategory = 'ALL' | 'CORE' | 'PROMPT' | 'SAMPLER' | 'SIZE';

interface CategoryTab {
    id: NodeCategory;
    label: string;
}

const CATEGORY_TABS: CategoryTab[] = [
    { id: 'ALL', label: BLUEPRINT_UI.categories.ALL },
    { id: 'CORE', label: BLUEPRINT_UI.categories.CORE },
    { id: 'PROMPT', label: BLUEPRINT_UI.categories.PROMPT },
    { id: 'SAMPLER', label: BLUEPRINT_UI.categories.SAMPLER },
    { id: 'SIZE', label: BLUEPRINT_UI.categories.SIZE },
];

interface NodeClassification {
    title: string;
    badgeText: string;
    badgeClass: string;
    category: NodeCategory;
    isCore: boolean;
}

function classifyWorkflowNode(node: WorkflowNodeData): NodeClassification {
    const classType = (node.class_type || '').toLowerCase();
    const customTitle = node._meta?.title;

    if (classType.includes('cliptextencode') || classType.includes('prompt')) {
        return {
            title: customTitle || '条件文本编码',
            badgeText: 'Prompt',
            badgeClass: 'da-blueprint-badge--prompt',
            category: 'PROMPT',
            isCore: true,
        };
    }
    if (classType.includes('ksampler') || classType.includes('sampler')) {
        return {
            title: customTitle || '采样器 (KSampler)',
            badgeText: 'Sampler',
            badgeClass: 'da-blueprint-badge--sampler',
            category: 'SAMPLER',
            isCore: true,
        };
    }
    if (
        classType.includes('checkpointloader') ||
        classType.includes('loraloader') ||
        classType.includes('vaeloader') ||
        classType.includes('unetloader') ||
        classType.includes('cliploader')
    ) {
        return {
            title: customTitle || '模型加载器',
            badgeText: 'Model',
            badgeClass: 'da-blueprint-badge--model',
            category: 'SAMPLER',
            isCore: true,
        };
    }
    if (
        classType.includes('emptylatent') ||
        classType.includes('saveimage') ||
        classType.includes('previewimage')
    ) {
        return {
            title: customTitle || '尺寸与潜空间',
            badgeText: 'Output',
            badgeClass: 'da-blueprint-badge--size',
            category: 'SIZE',
            isCore: true,
        };
    }

    return {
        title: customTitle || node.class_type,
        badgeText: 'Generic',
        badgeClass: 'da-blueprint-badge--generic',
        category: 'ALL',
        isCore: false,
    };
}

/**
 * 基于工作流节点连线与语义分析识别最匹配的宏变量。
 */
export function findRecommendedBlueprintVariable(
    workflowData: WorkflowJsonObj,
    nodeId: string,
    node: WorkflowNodeData,
    fieldKey: string
): (typeof COMFYUI_VARIABLE_DEFINITIONS)[number] | null {
    const keyLower = fieldKey.toLowerCase();
    const classLower = (node.class_type || '').toLowerCase();
    const titleLower = (node._meta?.title || '').toLowerCase();

    if (keyLower === 'text' || keyLower === 'positive' || keyLower === 'negative') {
        let isWiredToPositive = false;
        let isWiredToNegative = false;

        for (const targetNode of Object.values(workflowData)) {
            const targetClass = (targetNode.class_type || '').toLowerCase();
            if (targetClass.includes('sampler')) {
                const posInput = targetNode.inputs?.positive;
                if (Array.isArray(posInput) && String(posInput[0]) === nodeId) {
                    isWiredToPositive = true;
                }
                const negInput = targetNode.inputs?.negative;
                if (Array.isArray(negInput) && String(negInput[0]) === nodeId) {
                    isWiredToNegative = true;
                }
            }
        }

        if (isWiredToNegative) {
            return (
                COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%negative_prompt%') ??
                null
            );
        }
        if (isWiredToPositive) {
            return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%prompt%') ?? null;
        }

        const isNegText =
            titleLower.includes('neg') ||
            titleLower.includes('负') ||
            keyLower.includes('neg');
        if (isNegText) {
            return (
                COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%negative_prompt%') ??
                null
            );
        }
        if (
            classLower.includes('cliptextencode') ||
            titleLower.includes('prompt') ||
            titleLower.includes('正')
        ) {
            return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%prompt%') ?? null;
        }
    }

    for (const def of COMFYUI_VARIABLE_DEFINITIONS) {
        if (def.variable === '%prompt%' || def.variable === '%negative_prompt%') {
            continue;
        }
        if (!isWorkflowFieldEligibleForVariable(def.variable, node.class_type || '', fieldKey)) {
            continue;
        }
        if (def.matchKeys.some((k) => k.toLowerCase() === keyLower)) {
            return def;
        }
    }

    if (keyLower.includes('width')) {
        return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%width%') ?? null;
    }
    if (keyLower.includes('height')) {
        return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%height%') ?? null;
    }
    if (keyLower.includes('seed')) {
        return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%seed%') ?? null;
    }
    if (keyLower.includes('step')) {
        return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%steps%') ?? null;
    }
    if (keyLower.includes('cfg')) {
        return COMFYUI_VARIABLE_DEFINITIONS.find((v) => v.variable === '%cfg%') ?? null;
    }

    return null;
}

function serializeFieldDisplayValue(val: unknown, isLongText: boolean): string {
    if (typeof val === 'object' && val !== null) {
        return isLongText ? JSON.stringify(val, null, 2) : JSON.stringify(val);
    }
    if (val === undefined || val === null) {
        return '';
    }
    return String(val);
}

function parseFieldInputValue(
    rawInput: string,
    wasObject: boolean,
    isLongText: boolean
): unknown {
    const trimmed = rawInput.trim();
    if (wasObject) {
        if (isLongText || trimmed.startsWith('{') || trimmed.startsWith('[')) {
            try {
                const parsedObj = JSON.parse(isLongText ? rawInput : trimmed);
                if (parsedObj && typeof parsedObj === 'object') {
                    return parsedObj;
                }
            } catch {
                // 编辑过程暂不成合法 JSON 时按原字符串保留，避免丢失用户输入
            }
        }
        return rawInput;
    }

    if (isLongText) {
        return rawInput;
    }

    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
        const parsed = Number(trimmed);
        return Number.isInteger(parsed) && !Number.isSafeInteger(parsed) ? trimmed : parsed;
    }
    if (trimmed === 'true' || trimmed === 'false') {
        return trimmed === 'true';
    }
    return rawInput;
}

function BlueprintCardVarList(props: { nodeData: WorkflowNodeData }): VNode {
    const entries = Object.entries(props.nodeData.inputs || {});
    if (entries.length === 0) {
        return (
            <div className="da-blueprint-card-var-list">
                <div className="da-blueprint-var-empty">无输入参数</div>
            </div>
        );
    }

    return (
        <div className="da-blueprint-card-var-list">
            {entries.map(([key, val]) => {
                let chipClass = 'da-blueprint-chip da-blueprint-literal-chip';
                let chipText = '';
                let chipTitle = '';

                if (typeof val === 'string' && val.includes('%')) {
                    chipClass = 'da-blueprint-chip da-blueprint-var-chip';
                    chipText = val;
                    chipTitle = `参数变量: ${key} = ${val}`;
                } else if (Array.isArray(val) && val.length === 2 && typeof val[0] === 'string') {
                    chipClass = 'da-blueprint-chip da-blueprint-link-chip';
                    chipText = `➔ #${val[0]}`;
                    chipTitle = `连线引用节点 #${val[0]} (输出端 ${val[1]})`;
                } else {
                    const valStr =
                        typeof val === 'object' && val !== null
                            ? JSON.stringify(val)
                            : String(val ?? '');
                    chipText = valStr.length > 18 ? `${valStr.slice(0, 16)}…` : valStr;
                    chipTitle = `${key}: ${valStr}`;
                }

                return (
                    <div key={key} className="da-blueprint-var-row">
                        <span className="da-blueprint-var-key" title={key}>
                            {key}
                        </span>
                        <span className="da-blueprint-var-val">
                            <span className={chipClass} title={chipTitle}>
                                {chipText}
                            </span>
                        </span>
                    </div>
                );
            })}
        </div>
    );
}

function BlueprintModalView(props: {
    workflow: WorkflowJsonObj;
    onSave?: BlueprintSaveCallback;
    onCloseModal: () => void;
}): VNode {
    const { onSave, onCloseModal } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const canvasWrapperRef = useRef<HTMLDivElement | null>(null);
    const dropdownHandleRef = useRef<Disposable | null>(null);
    const activeDropdownFieldKeyRef = useRef<string | null>(null);

    const [workflowData, setWorkflowData] = useState<WorkflowJsonObj>(props.workflow);
    const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
    const [currentCategory, setCurrentCategory] = useState<NodeCategory>('ALL');
    const [searchQuery, setSearchQuery] = useState('');
    const [canvasZoom, setCanvasZoom] = useState(1.0);
    const [dirtyNodeIds, setDirtyNodeIds] = useState<Set<string>>(() => new Set());
    // 保留数字小数点或未闭合 JSON 的输入草稿文本，避免受控回写打断用户输入
    const [fieldDraftMap, setFieldDraftMap] = useState<Record<string, string>>({});
    const [objectFieldKeys] = useState<Set<string>>(() => {
        const set = new Set<string>();
        for (const [nodeId, node] of Object.entries(props.workflow)) {
            for (const [key, val] of Object.entries(node.inputs || {})) {
                if (typeof val === 'object' && val !== null && !Array.isArray(val)) {
                    set.add(`${nodeId}::${key}`);
                } else if (
                    Array.isArray(val) &&
                    !(val.length === 2 && typeof val[0] === 'string' && typeof val[1] === 'number')
                ) {
                    set.add(`${nodeId}::${key}`);
                }
            }
        }
        return set;
    });

    const closeDropdown = useCallback(() => {
        if (dropdownHandleRef.current) {
            const handle = dropdownHandleRef.current;
            dropdownHandleRef.current = null;
            activeDropdownFieldKeyRef.current = null;
            handle.dispose();
        }
    }, []);

    useEffect(() => {
        return () => {
            closeDropdown();
        };
    }, [closeDropdown]);

    useLayoutEffect(() => {
        if (!selectedNodeId || !canvasWrapperRef.current) {
            return;
        }
        const escapedNodeId =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
                ? CSS.escape(selectedNodeId)
                : selectedNodeId.replace(/"/g, '\\"');
        const activeCard = canvasWrapperRef.current.querySelector<HTMLElement>(
            `.da-blueprint-mini-card[data-node-id="${escapedNodeId}"]`
        );
        if (activeCard) {
            scrollChildIntoContainerView(canvasWrapperRef.current, activeCard);
        }
    }, [selectedNodeId]);

    const updateNodeField = useCallback(
        (nodeId: string, fieldKey: string, nextValue: unknown, draftText?: string) => {
            const composeKey = `${nodeId}::${fieldKey}`;
            if (draftText !== undefined) {
                setFieldDraftMap((prev) => ({
                    ...prev,
                    [composeKey]: draftText,
                }));
            } else {
                setFieldDraftMap((prev) => {
                    if (!(composeKey in prev)) return prev;
                    const next = { ...prev };
                    delete next[composeKey];
                    return next;
                });
            }

            setWorkflowData((prev) => {
                const target = prev[nodeId];
                if (!target) return prev;
                return {
                    ...prev,
                    [nodeId]: {
                        ...target,
                        inputs: {
                            ...target.inputs,
                            [fieldKey]: nextValue,
                        },
                    },
                };
            });

            setDirtyNodeIds((prev) => {
                if (prev.has(nodeId)) return prev;
                const next = new Set(prev);
                next.add(nodeId);
                return next;
            });
        },
        []
    );

    const toggleVarDropdown = useCallback(
        (
            btn: HTMLElement,
            fieldKey: string,
            nodeId: string,
            recommended: (typeof COMFYUI_VARIABLE_DEFINITIONS)[number] | null
        ) => {
            const composeKey = `${nodeId}::${fieldKey}`;
            if (dropdownHandleRef.current) {
                const isSame = activeDropdownFieldKeyRef.current === composeKey;
                closeDropdown();
                if (isSame) {
                    return;
                }
            }

            const entries: FloatingMenuEntry[] = [];
            if (recommended) {
                entries.push({ type: 'header', label: '推荐匹配', highlighted: true });
                entries.push({
                    badgeText: recommended.variable,
                    label: recommended.label,
                    highlighted: true,
                    onSelect: () => {
                        updateNodeField(nodeId, fieldKey, recommended.variable);
                        Toast.info(
                            `已为字段 [${fieldKey}] 填入推荐变量 ${recommended.variable}`
                        );
                    },
                });
            }

            entries.push({ type: 'header', label: '所有参数变量' });
            for (const item of COMFYUI_VARIABLE_DEFINITIONS) {
                if (recommended && item.variable === recommended.variable) {
                    continue;
                }
                entries.push({
                    badgeText: item.variable,
                    label: item.label,
                    onSelect: () => {
                        updateNodeField(nodeId, fieldKey, item.variable);
                        Toast.info(`已为字段 [${fieldKey}] 填入变量 ${item.variable}`);
                    },
                });
            }

            activeDropdownFieldKeyRef.current = composeKey;
            dropdownHandleRef.current = openFloatingSurface({
                stackId: 'blueprint-var-dropdown',
                title: `插入参数变量（${fieldKey}）`,
                anchorRect: btn.getBoundingClientRect(),
                preferredPlacement: 'bottom',
                align: 'end',
                desktopWidth: 270,
                estimatedHeight: 320,
                panelClassName: 'da-blueprint-var-dropdown',
                entries,
                onClose: () => {
                    dropdownHandleRef.current = null;
                    activeDropdownFieldKeyRef.current = null;
                },
            });
        },
        [closeDropdown, updateNodeField]
    );

    const normalizedQuery = searchQuery.trim().toLowerCase();
    const visibleNodes = useMemo(() => {
        const results: Array<{
            nodeId: string;
            nodeData: WorkflowNodeData;
            meta: NodeClassification;
        }> = [];

        for (const [nodeId, nodeData] of Object.entries(workflowData)) {
            if (!nodeData || typeof nodeData !== 'object') continue;
            const meta = classifyWorkflowNode(nodeData);

            if (currentCategory !== 'ALL') {
                if (currentCategory === 'CORE' && !meta.isCore) continue;
                if (currentCategory === 'PROMPT' && meta.category !== 'PROMPT') continue;
                if (currentCategory === 'SAMPLER' && meta.category !== 'SAMPLER') continue;
                if (currentCategory === 'SIZE' && meta.category !== 'SIZE') continue;
            }

            if (normalizedQuery) {
                const matchId = nodeId.toLowerCase().includes(normalizedQuery);
                const matchType = (nodeData.class_type || '').toLowerCase().includes(normalizedQuery);
                const matchTitle = meta.title.toLowerCase().includes(normalizedQuery);
                const matchInputs = JSON.stringify(nodeData.inputs || {})
                    .toLowerCase()
                    .includes(normalizedQuery);
                if (!matchId && !matchType && !matchTitle && !matchInputs) {
                    continue;
                }
            }

            results.push({ nodeId, nodeData, meta });
        }
        return results;
    }, [workflowData, currentCategory, normalizedQuery]);

    const selectedNode = selectedNodeId ? workflowData[selectedNodeId] : undefined;
    const selectedNodeMeta = selectedNode ? classifyWorkflowNode(selectedNode) : null;
    const totalNodeCount = Object.keys(workflowData).length;
    const hasDirty = dirtyNodeIds.size > 0;
    const hasDirtyRef = useRef(hasDirty);
    hasDirtyRef.current = hasDirty;

    const handleSaveWorkflow = useCallback((closeAfterSave = true): boolean => {
        try {
            const formatted = JSON.stringify(workflowData, null, 2);
            onSave?.(formatted);
            Toast.success('蓝图工作流节点配置已更新！');
            if (closeAfterSave) {
                shellControllerRef.current?.forceClose();
            }
            return true;
        } catch (err) {
            reportRuntimeError(
                '[BlueprintModal] 保存工作流修改失败:',
                '保存工作流修改失败，请前往「日志与统计」查看详情',
                err
            );
            return false;
        }
    }, [workflowData, onSave]);

    const handleSaveWorkflowRef = useRef(handleSaveWorkflow);
    handleSaveWorkflowRef.current = handleSaveWorkflow;

    const handleBeforeClose = useCallback(async (): Promise<boolean> => {
        if (!hasDirtyRef.current) {
            return true;
        }
        const choice = await ConfirmDialog.choose({
            title: '存在未保存的工作流修改',
            message: '当前蓝图节点参数有未保存修改，是否在关闭前保存？',
            primaryText: '保存并关闭',
            secondaryText: '放弃修改',
            cancelText: '继续编辑',
            isSecondaryDanger: true,
        });
        if (choice === 'primary') {
            return handleSaveWorkflowRef.current(false);
        }
        return choice === 'secondary';
    }, []);

    return (
        <ModalShell
            id="blueprint-modal"
            ariaLabel={BLUEPRINT_UI.title}
            backdropClassName="da-modal-backdrop--fullscreen da-blueprint-backdrop"
            panelClassName="da-blueprint-container"
            headerClassName="da-blueprint-header"
            bodyClassName="da-blueprint-workspace"
            footerClassName="da-blueprint-footer"
            closeButtonAriaLabel={BLUEPRINT_UI.closeAriaLabel}
            controllerRef={shellControllerRef}
            onBeforeClose={handleBeforeClose}
            onClose={() => {
                closeDropdown();
                onCloseModal();
            }}
            title={
                <span className="da-header-left">
                    <span className="da-header-title">{BLUEPRINT_UI.title}</span>
                    <BadgeView
                        text={formatUiText(BLUEPRINT_UI.nodeCountTemplate, {
                            count: totalNodeCount,
                        })}
                        variant="neutral"
                        className="da-header-badge"
                    />
                </span>
            }
            headerExtra={
                <div className="da-blueprint-toolbar">
                    <TextInputControl
                        value={searchQuery}
                        placeholder={BLUEPRINT_UI.searchPlaceholder}
                        clearable
                        className="da-blueprint-search-wrapper"
                        inputClassName="da-blueprint-search-input"
                        onChange={setSearchQuery}
                    />

                    <div className="da-blueprint-cat-group">
                        {CATEGORY_TABS.map((cat) => (
                            <ButtonControl
                                key={cat.id}
                                size="sm"
                                variant={currentCategory === cat.id ? 'primary' : 'secondary'}
                                label={cat.label}
                                onClick={() => setCurrentCategory(cat.id)}
                            />
                        ))}
                    </div>

                    <div className="da-blueprint-zoom-control">
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label="－"
                            tooltip={BLUEPRINT_UI.zoomOutTooltip}
                            onClick={() =>
                                setCanvasZoom((prev) =>
                                    Math.max(0.6, Number((prev - 0.1).toFixed(2)))
                                )
                            }
                        />
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label="100%"
                            tooltip={BLUEPRINT_UI.zoomResetTooltip}
                            onClick={() => setCanvasZoom(1.0)}
                        />
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label="＋"
                            tooltip={BLUEPRINT_UI.zoomInTooltip}
                            onClick={() =>
                                setCanvasZoom((prev) =>
                                    Math.min(1.5, Number((prev + 0.1).toFixed(2)))
                                )
                            }
                        />
                    </div>
                </div>
            }
            footer={
                <>
                    <ButtonControl
                        variant="secondary"
                        label={BLUEPRINT_UI.cancelBtn}
                        onClick={() => {
                            void shellControllerRef.current?.requestClose();
                        }}
                    />
                    <ButtonControl
                        variant="primary"
                        label={BLUEPRINT_UI.saveBtn}
                        className={hasDirty ? 'is-dirty' : ''}
                        onClick={() => {
                            handleSaveWorkflow();
                        }}
                    />
                </>
            }
        >
            <div ref={canvasWrapperRef} className="da-blueprint-canvas-wrapper">
                <div
                    className="da-blueprint-canvas-inner"
                    style={{ transform: `scale(${canvasZoom})` }}
                >
                    {visibleNodes.length === 0 ? (
                        <div className="da-blueprint-empty">{BLUEPRINT_UI.emptyNodesText}</div>
                    ) : (
                        visibleNodes.map(({ nodeId, nodeData, meta }) => {
                            const isSelected = selectedNodeId === nodeId;
                            const isDirty = dirtyNodeIds.has(nodeId);
                            const cardClasses = [
                                'da-blueprint-mini-card',
                                isSelected ? 'is-active' : '',
                                isDirty ? 'has-changes' : '',
                            ]
                                .filter(Boolean)
                                .join(' ');

                            return (
                                <div
                                    key={nodeId}
                                    data-node-id={nodeId}
                                    className={cardClasses}
                                    onClick={() => {
                                        if (selectedNodeId !== nodeId) {
                                            setSelectedNodeId(nodeId);
                                        }
                                    }}
                                >
                                    <div className="da-blueprint-card-header">
                                        <div className="da-blueprint-card-header-left">
                                            <span
                                                className={`da-blueprint-node-badge ${meta.badgeClass}`}
                                            >
                                                {meta.badgeText}
                                            </span>
                                            <span className="da-blueprint-node-id">{`#${nodeId}`}</span>
                                        </div>
                                        {isDirty && (
                                            <span
                                                className="da-blueprint-dirty-dot"
                                                title={BLUEPRINT_UI.dirtyNodeTitle}
                                            />
                                        )}
                                    </div>
                                    <div className="da-blueprint-card-title">{meta.title}</div>
                                    <div className="da-blueprint-card-type">
                                        {nodeData.class_type}
                                    </div>
                                    <BlueprintCardVarList nodeData={nodeData} />
                                </div>
                            );
                        })
                    )}
                </div>
            </div>

            <div className="da-blueprint-inspector-panel">
                <div className="da-blueprint-inspector-header">
                    <h4>{BLUEPRINT_UI.inspectorTitle}</h4>
                </div>
                <div className="da-blueprint-inspector-body">
                    {!selectedNodeId || !selectedNode || !selectedNodeMeta ? (
                        <div className="da-blueprint-inspector-empty">
                            {BLUEPRINT_UI.inspectorEmptyHint}
                        </div>
                    ) : (
                        <>
                            <div className="da-blueprint-node-summary">
                                <div className="da-blueprint-node-summary-id">
                                    {'节点: '}
                                    <strong>{`${selectedNodeMeta.title} (#${selectedNodeId})`}</strong>
                                </div>
                                <div className="da-blueprint-node-summary-type">
                                    {'类型: '}
                                    <code>{selectedNode.class_type}</code>
                                </div>
                            </div>

                            <div className="da-blueprint-fields-container">
                                {Object.entries(selectedNode.inputs || {}).map(([key, val]) => {
                                    const composeKey = `${selectedNodeId}::${key}`;
                                    const isLinkRef =
                                        Array.isArray(val) &&
                                        val.length === 2 &&
                                        typeof val[0] === 'string' &&
                                        typeof val[1] === 'number';
                                    const wasObject = objectFieldKeys.has(composeKey);
                                    const isObjectVal = typeof val === 'object' && val !== null;
                                    const isLongText =
                                        (typeof val === 'string' &&
                                            (key.toLowerCase().includes('text') ||
                                                key.toLowerCase().includes('prompt') ||
                                                val.length > 50)) ||
                                        (isObjectVal && JSON.stringify(val).length > 50);

                                    const recommended = findRecommendedBlueprintVariable(
                                        workflowData,
                                        selectedNodeId,
                                        selectedNode,
                                        key
                                    );
                                    const displayValue =
                                        composeKey in fieldDraftMap
                                            ? fieldDraftMap[composeKey]
                                            : serializeFieldDisplayValue(val, isLongText);

                                    return (
                                        <div key={composeKey} className="da-blueprint-field-row">
                                            <label className="da-blueprint-field-label">
                                                {key}
                                            </label>

                                            {isLinkRef ? (
                                                <div className="da-blueprint-link-slot">
                                                    {`➔ 引用自节点 #${val[0]} (输出端 ${val[1]})`}
                                                </div>
                                            ) : typeof val === 'boolean' &&
                                              !(composeKey in fieldDraftMap) ? (
                                                <SwitchControl
                                                    value={val}
                                                    onChange={(checked) =>
                                                        updateNodeField(
                                                            selectedNodeId,
                                                            key,
                                                            checked
                                                        )
                                                    }
                                                />
                                            ) : (
                                                <div className="da-blueprint-field-control-group">
                                                    {isLongText ? (
                                                        <TextareaControl
                                                            value={displayValue}
                                                            rows={
                                                                displayValue.length > 80 ? 4 : 2
                                                            }
                                                            className="da-blueprint-textarea-field"
                                                            dataInputFieldKey={key}
                                                            onChange={(raw) => {
                                                                const nextVal = parseFieldInputValue(
                                                                    raw,
                                                                    wasObject || isObjectVal,
                                                                    true
                                                                );
                                                                updateNodeField(
                                                                    selectedNodeId,
                                                                    key,
                                                                    nextVal,
                                                                    raw
                                                                );
                                                            }}
                                                        />
                                                    ) : (
                                                        <TextInputControl
                                                            value={displayValue}
                                                            inputClassName="da-blueprint-input-field"
                                                            dataInputFieldKey={key}
                                                            onChange={(raw) => {
                                                                const nextVal = parseFieldInputValue(
                                                                    raw,
                                                                    wasObject || isObjectVal,
                                                                    false
                                                                );
                                                                updateNodeField(
                                                                    selectedNodeId,
                                                                    key,
                                                                    nextVal,
                                                                    raw
                                                                );
                                                            }}
                                                        />
                                                    )}

                                                    <ButtonControl
                                                        size="sm"
                                                        variant="secondary"
                                                        icon={renderIcon('tag', 13)}
                                                        className={`da-blueprint-var-btn${
                                                            recommended
                                                                ? ' da-blueprint-var-btn--has-rec'
                                                                : ''
                                                        }`}
                                                        tooltip={
                                                            recommended
                                                                ? formatUiText(
                                                                      BLUEPRINT_UI.recVarTooltipTemplate,
                                                                      {
                                                                          variable:
                                                                              recommended.variable,
                                                                          label: recommended.label,
                                                                      }
                                                                  )
                                                                : BLUEPRINT_UI.selectVarTooltip
                                                        }
                                                        ariaLabel={`为 ${key} 选择参数变量`}
                                                        onClick={(e) => {
                                                            e.stopPropagation();
                                                            const btn =
                                                                e.currentTarget as HTMLElement;
                                                            toggleVarDropdown(
                                                                btn,
                                                                key,
                                                                selectedNodeId,
                                                                recommended
                                                            );
                                                        }}
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        </>
                    )}
                </div>
            </div>
        </ModalShell>
    );
}

export class BlueprintModal implements Disposable {
    private isOpenState = false;
    private workflowData: WorkflowJsonObj = {};
    private portalHandle: ModalPortalHandle | null = null;

    /**
     * 打开蓝图可视化节点编辑器。
     *
     * @param workflowJsonStr 工作流 JSON 文本
     * @param onSave 保存工作流时的回调函数
     */
    public open(workflowJsonStr: string, onSave?: BlueprintSaveCallback): boolean {
        let parsed: WorkflowJsonObj = {};
        const trimmed = (workflowJsonStr || '').trim();
        if (trimmed) {
            const res = parseComfyWorkflowInput(trimmed);
            if (!res.ok) {
                reportRuntimeError(
                    '[BlueprintModal] 蓝图编辑器打开失败:',
                    '工作流配置解析失败，请前往「日志与统计」查看详情',
                    res.error,
                    'warn'
                );
                return false;
            }
            parsed = structuredClone(res.workflow) as WorkflowJsonObj;
        }

        this.close();
        this.workflowData = parsed;
        this.isOpenState = true;

        if (typeof document !== 'undefined') {
            this.portalHandle = mountModalPortal(() => (
                <BlueprintModalView
                    workflow={this.workflowData}
                    onSave={onSave}
                    onCloseModal={() => this.close()}
                />
            ));
        }

        return true;
    }

    /**
     * 基于工作流节点连线与语义分析识别最匹配的宏变量。
     */
    public findRecommendedVariable(
        nodeId: string,
        node: WorkflowNodeData,
        fieldKey: string
    ): (typeof COMFYUI_VARIABLE_DEFINITIONS)[number] | null {
        return findRecommendedBlueprintVariable(this.workflowData, nodeId, node, fieldKey);
    }

    /**
     * 关闭蓝图编辑器并释放 DOM。
     */
    public close(): void {
        if (!this.isOpenState && !this.portalHandle) {
            return;
        }
        this.isOpenState = false;
        this.portalHandle?.dispose();
        this.portalHandle = null;
        overlayStack.remove('blueprint-modal');
    }

    public isOpen(): boolean {
        return this.isOpenState;
    }

    public dispose(): void {
        this.close();
    }
}

let globalBlueprintModalInstance: BlueprintModal | null = null;

/**
 * 弹出 ComfyUI 蓝图可视化节点编辑器模态弹窗单例函数。
 *
 * @param workflowJsonStr 工作流 JSON 文本
 * @param onSave 保存回调
 */
export function openBlueprintModal(
    workflowJsonStr: string,
    onSave?: BlueprintSaveCallback
): boolean {
    if (!globalBlueprintModalInstance) {
        globalBlueprintModalInstance = new BlueprintModal();
    }
    return globalBlueprintModalInstance.open(workflowJsonStr, onSave);
}
