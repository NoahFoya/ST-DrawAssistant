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
        title: '核心配置与预设',
        subtitle: '选定项目将恢复为默认值并重载对应内置默认预设',
        options: [
            {
                key: 'general',
                label: '全局基础设置',
                desc: '生图总开关、通信传输模式、任务超时、生图标记与卡片联动规则',
                defaultChecked: true,
            },
            {
                key: 'providers',
                label: '生图后端服务配置',
                desc: 'SD-WebUI / ComfyUI / NovelAI / OpenAI / Gemini / Grok 服务的连接地址与参数',
                defaultChecked: true,
            },
            {
                key: 'ui',
                label: '界面交互与排版设置',
                desc: '悬浮球外观与绘图动效、大图预览、楼层按钮、图片编辑面板与图片显示设置',
                defaultChecked: true,
            },
            {
                key: 'themePresets',
                label: '界面主题预设',
                desc: '重置本地主题预设并恢复默认配色方案',
                defaultChecked: true,
            },
            {
                key: 'drawingPresets',
                label: '生图参数预设',
                desc: '本地采样器、CFG、步数、分辨率等默认生图参数预设',
                defaultChecked: true,
            },
            {
                key: 'promptPresets',
                label: '提示词模板预设',
                desc: '正向/负向提示词模板与默认 LoRA 挂载规则',
                defaultChecked: true,
            },
            {
                key: 'workflowPresets',
                label: 'ComfyUI 工作流预设',
                desc: '本地 ComfyUI 工作流 API 图结构与节点映射',
                defaultChecked: true,
            },
            {
                key: 'promptChannels',
                label: '提示词四大通道预设',
                desc: '故事插画、词汇指导、素材创作与素材注入通道模板与启用状态',
                defaultChecked: true,
            },
            {
                key: 'characterPresets',
                label: '角色档案库',
                desc: '本地示例角色档案、基础特征与各部位标签模板',
                defaultChecked: true,
            },
            {
                key: 'outfitPresets',
                label: '服装档案库',
                desc: '本地示例服装档案、基础特征与各部位标签模板',
                defaultChecked: true,
            },
            {
                key: 'materialExtractionAndFormat',
                label: '楼层提取与格式预设',
                desc: '楼层素材提取规则、起止标记、宏映射规则与部位宏定义',
                defaultChecked: true,
            },
        ],
    },
    {
        title: '本地持久化数据与缓存 (谨慎操作)',
        subtitle: '包含本地已持久化的词库与图库数据，清空后无法撤销，请谨慎操作',
        options: [
            {
                key: 'resetLocalLexicon',
                label: '清空本机联想词库',
                desc: '清空所有已导入的词库文件与自定义词汇表（默认不勾选）',
                defaultChecked: false,
                isDanger: true,
            },
            {
                key: 'resetLocalGallery',
                label: '清空本机生成图库与图片缓存',
                desc: '清空浏览器本机保存的历史图片与参数记录（默认不勾选）',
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
            title="恢复出厂设置"
            subtitle="勾选需要重置的项目。选定分类将清空自建项并重新载入官方推荐静态文件，未勾选项完整保留。"
            backdropClassName="da-reset-factory-backdrop"
            panelClassName="da-reset-factory-panel"
            bodyClassName="da-reset-factory-body"
            closeButtonAriaLabel="关闭弹窗"
            closeOnBackdrop={!submitting}
            closeOnEscape={!submitting}
            onBeforeClose={() => !submittingRef.current}
            controllerRef={shellControllerRef}
            onClose={onDisposeModal}
            footerLeft={
                <span className="da-reset-factory-count">
                    {`已勾选 ${selectedCount} 项${hasDanger ? ' (含高危本地数据)' : ''}`}
                </span>
            }
            footerRight={
                <>
                    <ButtonControl
                        variant="secondary"
                        size="sm"
                        label="取消"
                        disabled={submitting}
                        onClick={() => {
                            void shellControllerRef.current?.requestClose();
                        }}
                    />
                    <ButtonControl
                        variant="danger"
                        size="sm"
                        loading={submitting}
                        loadingText="正在恢复..."
                        disabled={selectedCount === 0}
                        label={selectedCount === 0 ? '请勾选项目' : `恢复所选 (${selectedCount})`}
                        onClick={() => handleConfirm()}
                    />
                </>
            }
        >
            <div className="da-reset-factory-toolbar">
                <span className="da-reset-factory-toolbar__label">快捷勾选:</span>
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label="全选 (不含本地数据)"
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
                    label="仅预设配置"
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() => applyQuickSelect((k) => PRESET_QUICK_KEYS.includes(k))}
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label="仅基础设置"
                    className="da-reset-factory-quick-btn"
                    disabled={submitting}
                    onClick={() => applyQuickSelect((k) => BASIC_QUICK_KEYS.includes(k))}
                />
                <ButtonControl
                    variant="secondary"
                    size="sm"
                    label="清空选择"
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
