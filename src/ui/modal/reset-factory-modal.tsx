/**
 * 局部/全量恢复出厂设置独立模态弹窗 (ResetFactoryModal)。
 *
 * @remarks
 * 基于 Preact、`ModalShell` 与基础控件库构建，负责细粒度勾选并恢复出厂初始设置：
 * 1. 双层分类架构：划分为「核心配置与预设（11 项）」与「本地数据与缓存（2 项高危）」两大卡片；
 * 2. 复合选项映射：将四大提示词通道与提取/格式规则整合为复合项，并在执行时完整展开；
 * 3. 预设快捷操作：提供「全选 (不含本地数据)」、「仅预设配置」、「仅基础设置」、「清空选择」快捷动作；
 * 4. 通过 `ModalShell` 接入 OverlayStack 栈式管理，支持 Esc 键快捷取消与遮罩点击关闭。
 */

import type { VNode } from 'preact';
import { useCallback, useMemo, useRef, useState } from 'preact/hooks';
import type { Disposable } from '../types';
import { settingsStore, type ResetPartialOptions } from '../../store/settings-store';
import {
    ButtonControl,
    CardView,
    CheckboxControl,
    ModalShell,
    mountModalPortal,
    type ModalShellController,
} from '../framework';
import { overlayStack } from '../framework/overlay-stack';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';

const RESET_UI = uiCatalog.modals.resetFactory;

export interface ResetFactoryModalOptions {
    /** 恢复完成后的回调 */
    readonly onResetSuccess?: () => void;
    /** 弹窗关闭回调 */
    readonly onClose?: () => void;
}

/** 恢复出厂设置前端勾选键值（包含 11 项核心配置/预设与 2 项高危本地数据） */
export type ResetOptionKey =
    // 基础与界面设置
    | 'general'
    | 'providers'
    | 'ui'
    | 'themePresets'
    // 生图核心预设
    | 'drawingPresets'
    | 'promptPresets'
    | 'workflowPresets'
    | 'promptChannels'
    // 素材库档案与规则
    | 'characterPresets'
    | 'outfitPresets'
    | 'materialExtractionAndFormat'
    // AI 助手配置与预设
    | 'aiAssistant'
    // 本地持久化数据与缓存 (谨慎操作)
    | 'resetLocalLexicon'
    | 'resetLocalGallery';

interface ResetOptionDef {
    readonly key: ResetOptionKey;
    readonly label: string;
    readonly desc: string;
    readonly defaultChecked: boolean;
    readonly isDanger?: boolean;
}

interface ResetGroupDef {
    readonly title: string;
    readonly subtitle: string;
    readonly options: ResetOptionDef[];
}

const RESET_GROUPS: ResetGroupDef[] = [
    {
        title: RESET_UI.groups.core.title,
        subtitle: RESET_UI.groups.core.subtitle,
        options: [
            {
                key: 'general',
                label: RESET_UI.options.general.label,
                desc: RESET_UI.options.general.desc,
                defaultChecked: true,
            },
            {
                key: 'providers',
                label: RESET_UI.options.providers.label,
                desc: RESET_UI.options.providers.desc,
                defaultChecked: true,
            },
            {
                key: 'ui',
                label: RESET_UI.options.ui.label,
                desc: RESET_UI.options.ui.desc,
                defaultChecked: true,
            },
            {
                key: 'themePresets',
                label: RESET_UI.options.themePresets.label,
                desc: RESET_UI.options.themePresets.desc,
                defaultChecked: true,
            },
            {
                key: 'drawingPresets',
                label: RESET_UI.options.drawingPresets.label,
                desc: RESET_UI.options.drawingPresets.desc,
                defaultChecked: true,
            },
            {
                key: 'promptPresets',
                label: RESET_UI.options.promptPresets.label,
                desc: RESET_UI.options.promptPresets.desc,
                defaultChecked: true,
            },
            {
                key: 'workflowPresets',
                label: RESET_UI.options.workflowPresets.label,
                desc: RESET_UI.options.workflowPresets.desc,
                defaultChecked: true,
            },
            {
                key: 'promptChannels',
                label: RESET_UI.options.promptChannels.label,
                desc: RESET_UI.options.promptChannels.desc,
                defaultChecked: true,
            },
            {
                key: 'characterPresets',
                label: RESET_UI.options.characterPresets.label,
                desc: RESET_UI.options.characterPresets.desc,
                defaultChecked: true,
            },
            {
                key: 'outfitPresets',
                label: RESET_UI.options.outfitPresets.label,
                desc: RESET_UI.options.outfitPresets.desc,
                defaultChecked: true,
            },
            {
                key: 'materialExtractionAndFormat',
                label: RESET_UI.options.materialExtractionAndFormat.label,
                desc: RESET_UI.options.materialExtractionAndFormat.desc,
                defaultChecked: true,
            },
            {
                key: 'aiAssistant',
                label: RESET_UI.options.aiAssistant.label,
                desc: RESET_UI.options.aiAssistant.desc,
                defaultChecked: true,
            },
        ],
    },
    {
        title: RESET_UI.groups.localData.title,
        subtitle: RESET_UI.groups.localData.subtitle,
        options: [
            {
                key: 'resetLocalLexicon',
                label: RESET_UI.options.resetLocalLexicon.label,
                desc: RESET_UI.options.resetLocalLexicon.desc,
                defaultChecked: false,
                isDanger: true,
            },
            {
                key: 'resetLocalGallery',
                label: RESET_UI.options.resetLocalGallery.label,
                desc: RESET_UI.options.resetLocalGallery.desc,
                defaultChecked: false,
                isDanger: true,
            },
        ],
    },
];

const PRESET_QUICK_KEYS: readonly ResetOptionKey[] = [
    'themePresets',
    'drawingPresets',
    'promptPresets',
    'workflowPresets',
    'promptChannels',
    'characterPresets',
    'outfitPresets',
    'materialExtractionAndFormat',
];

const BASIC_QUICK_KEYS: readonly ResetOptionKey[] = ['general', 'providers', 'ui'];

function createInitialCheckedMap(): Record<ResetOptionKey, boolean> {
    const initial = {} as Record<ResetOptionKey, boolean>;
    for (const group of RESET_GROUPS) {
        for (const opt of group.options) {
            initial[opt.key] = opt.defaultChecked;
        }
    }
    return initial;
}

let activeModalInstance: Disposable | null = null;

function ResetFactoryModalView(props: {
    options: ResetFactoryModalOptions;
    onDisposeModal: () => void;
}): VNode {
    const { options, onDisposeModal } = props;
    const shellControllerRef = useRef<ModalShellController | null>(null);
    const submittingRef = useRef(false);

    const [checkedMap, setCheckedMap] = useState<Record<ResetOptionKey, boolean>>(
        createInitialCheckedMap
    );
    const [submitting, setSubmitting] = useState(false);

    const applyQuickSelect = useCallback((predicate: (key: ResetOptionKey) => boolean) => {
        setCheckedMap((prev) => {
            const next = { ...prev };
            for (const key of Object.keys(prev) as ResetOptionKey[]) {
                next[key] = predicate(key);
            }
            return next;
        });
    }, []);

    const { selectedCount, hasDanger } = useMemo(() => {
        let count = 0;
        let danger = false;
        for (const [key, checked] of Object.entries(checkedMap) as [ResetOptionKey, boolean][]) {
            if (checked) {
                count++;
                if (key === 'resetLocalLexicon' || key === 'resetLocalGallery') {
                    danger = true;
                }
            }
        }
        return { selectedCount: count, hasDanger: danger };
    }, [checkedMap]);

    const handleConfirm = useCallback(async () => {
        if (submittingRef.current) {
            return;
        }

        const isPromptChannels = Boolean(checkedMap.promptChannels);
        const isExtractionAndFormat = Boolean(checkedMap.materialExtractionAndFormat);

        const selectedOptions: ResetPartialOptions = {
            general: Boolean(checkedMap.general),
            providers: Boolean(checkedMap.providers),
            ui: Boolean(checkedMap.ui),
            themePresets: Boolean(checkedMap.themePresets),
            drawingPresets: Boolean(checkedMap.drawingPresets),
            promptPresets: Boolean(checkedMap.promptPresets),
            workflowPresets: Boolean(checkedMap.workflowPresets),
            promptStoryPresets: isPromptChannels,
            promptCharacterPresets: isPromptChannels,
            promptVocabPresets: isPromptChannels,
            promptMaterialPresets: isPromptChannels,
            characterPresets: Boolean(checkedMap.characterPresets),
            outfitPresets: Boolean(checkedMap.outfitPresets),
            materialExtractionPresets: isExtractionAndFormat,
            materialFormatPresets: isExtractionAndFormat,
            aiAssistant: Boolean(checkedMap.aiAssistant),
            resetLocalLexicon: Boolean(checkedMap.resetLocalLexicon),
            resetLocalGallery: Boolean(checkedMap.resetLocalGallery),
        };

        const activeCount = Object.values(selectedOptions).filter(Boolean).length;
        if (activeCount === 0) {
            Toast.warning('请至少勾选一个需要恢复的项目');
            return;
        }

        submittingRef.current = true;
        setSubmitting(true);
        try {
            await settingsStore.resetPartialToDefaults(selectedOptions);
            Toast.success('已成功恢复选定的配置与预设！');
            options.onResetSuccess?.();
            submittingRef.current = false;
            shellControllerRef.current?.forceClose();
        } catch (err) {
            submittingRef.current = false;
            setSubmitting(false);
            reportRuntimeError(
                '[ResetFactoryModal] 恢复出厂设置异常:',
                '恢复出厂设置失败，请前往「日志与统计」查看详情',
                err
            );
        }
    }, [checkedMap, options]);

    return (
        <ModalShell
            id="reset-factory-modal"
            size="md"
            title={RESET_UI.title}
            subtitle={RESET_UI.subtitle}
            backdropClassName="da-reset-factory-backdrop"
            panelClassName="da-reset-factory-panel"
            bodyClassName="da-reset-factory-body"
            closeButtonAriaLabel={RESET_UI.closeAriaLabel}
            closeOnBackdrop={!submitting}
            closeOnEscape={!submitting}
            onBeforeClose={() => !submittingRef.current}
            controllerRef={shellControllerRef}
            onClose={onDisposeModal}
            footerLeft={
                <span className="da-reset-factory-count">
                    {`${formatUiText(RESET_UI.selectedCountTemplate, { count: selectedCount })}${
                        hasDanger ? RESET_UI.dangerCountSuffix : ''
                    }`}
                </span>
            }
            footerRight={
                <>
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label={RESET_UI.cancelBtn}
                        disabled={submitting}
                        onClick={() => {
                            void shellControllerRef.current?.requestClose();
                        }}
                    />
                    <ButtonControl
                        variant="danger"
                        size="sm"
                        loading={submitting}
                        loadingText={RESET_UI.loadingText}
                        disabled={selectedCount === 0}
                        label={
                            selectedCount === 0
                                ? RESET_UI.emptySubmitBtn
                                : formatUiText(RESET_UI.submitTemplate, { count: selectedCount })
                        }
                        onClick={() => handleConfirm()}
                    />
                </>
            }
        >
            <div className="da-reset-factory-toolbar">
                <span className="da-reset-factory-toolbar__label">{RESET_UI.toolbarLabel}</span>
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={RESET_UI.quickAllBtn}
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() =>
                        applyQuickSelect(
                            (k) => k !== 'resetLocalLexicon' && k !== 'resetLocalGallery'
                        )
                    }
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={RESET_UI.quickPresetsBtn}
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() => applyQuickSelect((k) => PRESET_QUICK_KEYS.includes(k))}
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={RESET_UI.quickBasicBtn}
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() => applyQuickSelect((k) => BASIC_QUICK_KEYS.includes(k))}
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label={RESET_UI.quickClearBtn}
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() => applyQuickSelect(() => false)}
                />
            </div>

            {RESET_GROUPS.map((group) => (
                <CardView
                    key={group.title}
                    title={group.title}
                    subtitle={group.subtitle}
                    className="da-reset-factory-group da-card--padded"
                >
                    <div className="da-reset-factory-grid">
                        {group.options.map((opt) => (
                            <CheckboxControl
                                key={opt.key}
                                checked={checkedMap[opt.key]}
                                disabled={submitting}
                                className="da-reset-factory-option"
                                inputClassName="da-reset-factory-option__checkbox"
                                onChange={(checked) => {
                                    setCheckedMap((prev) => ({
                                        ...prev,
                                        [opt.key]: checked,
                                    }));
                                }}
                            >
                                <div className="da-reset-factory-option__text">
                                    <span
                                        className={
                                            opt.isDanger
                                                ? 'da-reset-factory-option__title da-reset-factory-option__title--danger'
                                                : 'da-reset-factory-option__title'
                                        }
                                    >
                                        {opt.label}
                                    </span>
                                    <span className="da-reset-factory-option__desc">{opt.desc}</span>
                                </div>
                            </CheckboxControl>
                        ))}
                    </div>
                </CardView>
            ))}
        </ModalShell>
    );
}

/**
 * 唤出局部/全量恢复出厂设置细分模态弹窗。
 *
 * @param options 配置参数
 * @returns 销毁句柄
 */
export function openResetFactoryModal(options: ResetFactoryModalOptions = {}): Disposable {
    if (typeof document === 'undefined') {
        return { dispose: () => {} };
    }

    if (activeModalInstance) {
        activeModalInstance.dispose();
        activeModalInstance = null;
    }

    let isDisposed = false;
    let portalDispose = () => {};

    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        portalDispose();
        overlayStack.remove('reset-factory-modal');
        if (activeModalInstance?.dispose === dispose) {
            activeModalInstance = null;
        }
        options.onClose?.();
    };

    const portal = mountModalPortal((handle) => {
        portalDispose = handle.dispose;
        return <ResetFactoryModalView options={options} onDisposeModal={dispose} />;
    });
    portalDispose = portal.dispose;

    const instance: Disposable = { dispose };
    activeModalInstance = instance;
    return instance;
}
