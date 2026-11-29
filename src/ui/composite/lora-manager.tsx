/**
 * LoRA 动态管理复合组件 (LoraManager)。
 *
 * @remarks
 * 基于 Preact JSX 实现生图任务中 LoRA 模型的检索联想选择、挂载与三权重（Model / CLIP / Trigger）配置：
 * 1. 顶部能力说明：标注各后端自动适配策略与 WeiLin 触发词权重适用条件；
 * 2. 检索联想添加栏：仅支持从已同步的服务端模型列表中联想筛选并选择，不支持手动添加未知模型；
 * 3. 无数量上限：不限制挂载的 LoRA 数量；
 * 4. 条目卡片列表：展示统一静态权重摘要、启用/停用开关、常驻/关键词触发切换、移除按钮及三列权重步进器。
 */

import { render, type VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Disposable } from '../types';
import type { ActivationTriggerMode } from '@types';
import {
    BadgeView,
    ButtonControl,
    CardView,
    NumberInputControl,
    SegmentedControlView,
    SwitchControl,
} from '../framework/controls';
import { PreactUIComponent } from '../framework/preact-adapter';
import { renderIcon } from '../components/icons';
import { overlayStack } from '../framework/overlay-stack';
import { computeAnchoredPosition, viewportService } from '../layout/viewport';
import { collectKeywordRegexErrors } from '../../pipeline/material-definitions';
import { DEFAULT_LORA_WEIGHTS, formatLoraWeightSummary } from '../../domain/lora/lora-syntax';
import { attachTagAutocomplete } from './tag-autocomplete';

/** 单个已挂载 LoRA 条目数据模型 */
export interface LoraEntryItem {
    readonly id: string;
    /** 启用状态，关闭时条目停用，生图处理时忽略该项 */
    enabled: boolean;
    /** 模型文件名或标识符 (如 "anime_v2.safetensors") */
    modelName: string;
    /** 基础模型权重，默认 0.80 */
    modelWeight: number;
    /** 文本编码器权重，默认 0.80 */
    clipWeight: number;
    /** 触发权重，默认 1.00（仅在选用含 ComfyUI-WeiLin 节点的工作流时生效） */
    triggerWeight?: number;
    /** 触发方式：'always' 常驻挂载（默认） | 'keyword' 关键词命中当次生图提示词时挂载 */
    triggerMode?: ActivationTriggerMode;
    /** 以中英文逗号或换行分隔的触发关键词（不以 | 拆词，以保留 /pattern/flags 正则，仅 triggerMode === 'keyword' 时生效） */
    keywords?: string;
}

/** LoRA 管理器组件配置选项 */
export interface LoraManagerOptions {
    /** 卡片主标题，默认 "LoRA 模型管理" */
    title?: string;
    /** 卡片副标题说明 */
    subtitle?: string;
    /** 是否以嵌入式无外框模式渲染（用于独立模态弹窗内部，消除双层卡片嵌套），默认 false */
    embedded?: boolean;
    /** 外部注入的已载入可用 LoRA 模型文件名列表 */
    availableModels?: string[];
    /** 初始挂载的 LoRA 列表条目 */
    initialItems?: LoraEntryItem[];
    /** 条目变更回调通知 */
    onChange?(items: LoraEntryItem[]): void;
}

interface LoraItemRowViewProps {
    item: LoraEntryItem;
    availableModels: readonly string[];
    onUpdate: (id: string, patch: Partial<LoraEntryItem>) => void;
    onDelete: (id: string) => void;
    registerKeywordRef: (id: string, el: HTMLTextAreaElement | null) => void;
}

function LoraItemRowView(props: LoraItemRowViewProps): VNode {
    const { item, availableModels, onUpdate, onDelete, registerKeywordRef } = props;
    const kwInputRef = useRef<HTMLTextAreaElement | null>(null);

    useLayoutEffect(() => {
        const el = kwInputRef.current;
        registerKeywordRef(item.id, el);
        if (!el) return;
        const ac = attachTagAutocomplete(el, {
            mode: 'lexicon-only',
            stripMacrosOnBlur: false,
        });
        return () => {
            ac.dispose();
            registerKeywordRef(item.id, null);
        };
    }, [item.id, registerKeywordRef]);

    const isMissing =
        Boolean(item.modelName) &&
        availableModels.length > 0 &&
        !availableModels.includes(item.modelName);
    const triggerMode: ActivationTriggerMode =
        item.triggerMode === 'keyword' ? 'keyword' : 'always';
    const isKeywordMode = triggerMode === 'keyword';
    const errors = isKeywordMode
        ? collectKeywordRegexErrors(item.keywords, { allowPipe: false })
        : [];
    const firstError = errors[0] ?? null;

    const rootClasses = [
        'da-lora-item',
        !item.enabled ? 'is-disabled' : '',
        isMissing ? 'is-missing' : '',
    ]
        .filter(Boolean)
        .join(' ');

    return (
        <div
            className={rootClasses}
            title={
                isMissing
                    ? '服务端未检测到此模型，请确认文件位置或重新同步模型列表'
                    : undefined
            }
        >
            <div className="da-lora-item__row--header">
                <div className="da-lora-item__identity">
                    <div className="da-lora-item__switch-box">
                        <SwitchControl
                            value={item.enabled}
                            onChange={(enabled) => onUpdate(item.id, { enabled })}
                        />
                    </div>
                    <div className="da-lora-item__title-wrap">
                        <div className="da-lora-item__name-line">
                            <span
                                className="da-lora-item__name"
                                title={item.modelName || ''}
                            >
                                {item.modelName || '(未命名模型)'}
                            </span>
                            <span
                                className="da-lora-item__missing-dot"
                                title="服务端未检测到此模型，请确认文件位置或重新同步模型列表"
                                style={{ display: isMissing ? 'inline-block' : 'none' }}
                            />
                        </div>
                        <code className="da-lora-item__tag-preview">
                            {formatLoraWeightSummary(item)}
                        </code>
                    </div>
                </div>

                <div className="da-lora-item__actions">
                    <SegmentedControlView
                        value={triggerMode}
                        disabled={!item.enabled}
                        className="da-lora-item__trigger-seg"
                        options={[
                            { label: '常驻', value: 'always' },
                            { label: '关键词', value: 'keyword' },
                        ]}
                        onChange={(val) =>
                            onUpdate(item.id, {
                                triggerMode: val === 'keyword' ? 'keyword' : 'always',
                            })
                        }
                    />
                    <button
                        type="button"
                        className="da-lora-item__delete-badge da-lora-item__remove-btn"
                        aria-label="移除该 LoRA"
                        title="移除该 LoRA"
                        onClick={(e) => {
                            e.stopPropagation();
                            onDelete(item.id);
                        }}
                    >
                        移除
                    </button>
                </div>
            </div>

            <div
                className={`da-lora-item__row--keywords${isKeywordMode ? '' : ' da-hidden'}`}
            >
                <div className="da-lora-kw-field">
                    <label className="da-lora-param-label">
                        触发关键词 (当次生图提示词命中任一词或正则时挂载该 LoRA)
                    </label>
                    <textarea
                        ref={kwInputRef}
                        className={`da-textarea da-lora-kw-input${firstError ? ' is-invalid' : ''}`}
                        rows={2}
                        placeholder="输入触发关键词或 /正则/i（支持 Tag 联想，多个用英文逗号分隔）..."
                        value={item.keywords || ''}
                        disabled={!item.enabled}
                        aria-invalid={firstError ? 'true' : 'false'}
                        onInput={(e) => {
                            onUpdate(item.id, {
                                keywords: (e.currentTarget as HTMLTextAreaElement).value,
                            });
                        }}
                    />
                    <div
                        className={`da-lora-kw-error${firstError ? '' : ' da-hidden'}`}
                    >
                        {firstError || ''}
                    </div>
                </div>
            </div>

            <div className="da-lora-item__row--params">
                <div className="da-lora-param-group">
                    <span className="da-lora-param-label">模型权重</span>
                    <NumberInputControl
                        value={item.modelWeight ?? DEFAULT_LORA_WEIGHTS.modelWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { modelWeight: val })}
                    />
                </div>
                <div className="da-lora-param-group">
                    <span className="da-lora-param-label">CLIP 权重</span>
                    <NumberInputControl
                        value={item.clipWeight ?? DEFAULT_LORA_WEIGHTS.clipWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { clipWeight: val })}
                    />
                </div>
                <div className="da-lora-param-group">
                    <span
                        className="da-lora-param-label"
                        title="仅在使用包含 ComfyUI-WeiLin 节点的工作流时生效"
                    >
                        触发词权重 (仅 WeiLin)
                    </span>
                    <NumberInputControl
                        value={item.triggerWeight ?? DEFAULT_LORA_WEIGHTS.triggerWeight}
                        min={-2.0}
                        max={2.0}
                        step={0.05}
                        precision={2}
                        disabled={!item.enabled}
                        onChange={(val) => onUpdate(item.id, { triggerWeight: val })}
                    />
                </div>
            </div>
        </div>
    );
}

/**
 * 业务复合组件：LoRA 动态管理器 (LoraManager)。
 */
export class LoraManager extends PreactUIComponent implements Disposable {
    private readonly options: LoraManagerOptions;
    private readonly items: LoraEntryItem[] = [];
    private readonly keywordInputs = new Map<string, HTMLTextAreaElement>();
    private readonly disposables: Disposable[] = [];

    private availableModels: string[];
    private readonly isEmbedded: boolean;

    private filterKeyword = '';
    private inputText = '';
    private selectedAddModelName = '';
    private highlightedIndex = 0;
    private isDropdownOpen = false;

    private comboboxContainerEl: HTMLElement | null = null;
    private comboboxInputEl: HTMLInputElement | null = null;
    private comboboxDropdownHost: HTMLElement | null = null;

    private readonly registerKeywordRef = (
        id: string,
        el: HTMLTextAreaElement | null
    ): void => {
        if (el) {
            this.keywordInputs.set(id, el);
        } else {
            this.keywordInputs.delete(id);
        }
    };

    constructor(options: LoraManagerOptions = {}) {
        const isEmbedded = Boolean(options.embedded);
        super(
            'div',
            isEmbedded ? 'da-lora-manager da-lora-manager--embedded' : 'da-preact-slot'
        );
        this.options = options;
        this.availableModels = [...(options.availableModels ?? [])];
        this.isEmbedded = isEmbedded;

        if (options.initialItems && options.initialItems.length > 0) {
            for (const item of options.initialItems) {
                this.items.push({ ...item });
            }
        }

        this.bindGlobalEvents();
        this.mountPreact();
    }

    private bindGlobalEvents(): void {
        const onDocumentClick = (e: MouseEvent) => {
            const targetNode = e.target as Node | null;
            if (
                this.isDropdownOpen &&
                targetNode &&
                !this.comboboxContainerEl?.contains(targetNode) &&
                !this.comboboxDropdownHost?.contains(targetNode)
            ) {
                this.closeDropdown();
            }
        };

        const onScrollCapture = (e: Event) => {
            if (!this.isDropdownOpen) return;
            if (
                e.target === this.comboboxDropdownHost ||
                this.comboboxDropdownHost?.contains(e.target as Node)
            ) {
                return;
            }
            this.positionDropdown();
        };

        const onResize = () => {
            if (this.isDropdownOpen) {
                this.positionDropdown();
            }
        };

        if (typeof document !== 'undefined') {
            document.addEventListener('click', onDocumentClick);
        }
        if (typeof window !== 'undefined') {
            window.addEventListener('scroll', onScrollCapture, true);
        }
        const unbindViewport = viewportService.subscribe(onResize);
        const unbindEscape = overlayStack.registerEscapeGuard(() => {
            if (!this.isDropdownOpen) {
                return false;
            }
            this.closeDropdown();
            return true;
        });

        this.disposables.push({
            dispose: () => {
                if (typeof document !== 'undefined') {
                    document.removeEventListener('click', onDocumentClick);
                }
                if (typeof window !== 'undefined') {
                    window.removeEventListener('scroll', onScrollCapture, true);
                }
                unbindViewport();
                unbindEscape();
            },
        });
    }

    /** 获取当前关键词联想匹配的可用模型列表 */
    private getFilteredModels(): string[] {
        if (this.availableModels.length === 0) {
            return [];
        }
        const kwLower = this.filterKeyword.toLowerCase();
        if (!kwLower) {
            return this.availableModels;
        }
        return this.availableModels.filter((m) => m.toLowerCase().includes(kwLower));
    }

    /** 动态计算下拉浮层相对于输入框及动态可视视口的自适应位置 */
    private positionDropdown(): void {
        const dropdownEl = this.comboboxDropdownHost?.firstElementChild as HTMLElement | null;
        if (!this.isDropdownOpen || !this.comboboxInputEl || !dropdownEl || typeof window === 'undefined') {
            return;
        }
        const rect = this.comboboxInputEl.getBoundingClientRect();
        const desiredWidth = Math.max(220, rect.width || 300);
        const pos = computeAnchoredPosition({
            anchorRect: rect,
            floatingWidth: desiredWidth,
            floatingHeight: 220,
            preferredPlacement: 'bottom',
            align: 'start',
            gap: 4,
            margin: 8,
            maxWidth: desiredWidth,
            maxHeight: 220,
        });

        dropdownEl.style.width = `${Math.min(desiredWidth, pos.maxWidth)}px`;
        dropdownEl.style.maxHeight = `${pos.maxHeight}px`;
        dropdownEl.style.left = `${pos.left}px`;
        dropdownEl.style.top = `${pos.top}px`;
    }

    private ensureDropdownHost(): HTMLElement | null {
        if (typeof document === 'undefined') return null;
        if (!this.comboboxDropdownHost) {
            this.comboboxDropdownHost = document.createElement('div');
            document.body.appendChild(this.comboboxDropdownHost);
        }
        return this.comboboxDropdownHost;
    }

    private renderDropdownPortal(): void {
        const host = this.comboboxDropdownHost ?? (this.isDropdownOpen ? this.ensureDropdownHost() : null);
        if (!host) return;

        if (!this.isDropdownOpen) {
            render(
                <div
                    className="da-lora-combobox__dropdown st-da-root"
                    role="listbox"
                    style={{ display: 'none' }}
                />,
                host
            );
            return;
        }

        const matched = this.getFilteredModels();
        if (this.highlightedIndex >= matched.length) {
            this.highlightedIndex = 0;
        }

        render(
            <div
                className="da-lora-combobox__dropdown st-da-root da-lora-combobox__dropdown--open"
                role="listbox"
                style={{ display: 'block' }}
            >
                {matched.length === 0 ? (
                    <div className="da-lora-combobox__empty">
                        {this.availableModels.length === 0
                            ? '未同步服务端模型列表'
                            : '无匹配的已同步 LoRA 模型'}
                    </div>
                ) : (
                    matched.map((modelName, idx) => {
                        const isActive =
                            idx === this.highlightedIndex ||
                            modelName === this.selectedAddModelName;
                        let selectedOnMousedown = false;
                        return (
                            <button
                                key={modelName}
                                type="button"
                                role="option"
                                className={`da-lora-combobox__option${isActive ? ' is-active' : ''}`}
                                aria-selected={isActive ? 'true' : 'false'}
                                onMouseDown={(e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    selectedOnMousedown = true;
                                    this.selectModelFromDropdown(modelName);
                                }}
                                onClick={(e) => {
                                    e.stopPropagation();
                                    if (!selectedOnMousedown) {
                                        this.selectModelFromDropdown(modelName);
                                    }
                                    selectedOnMousedown = false;
                                }}
                            >
                                {modelName}
                            </button>
                        );
                    })
                )}
            </div>,
            host
        );

        this.positionDropdown();
    }

    /** 从联想下拉列表中选中某个合法模型 */
    private selectModelFromDropdown(modelName: string): void {
        if (!this.availableModels.includes(modelName)) {
            return;
        }
        this.selectedAddModelName = modelName;
        this.inputText = modelName;
        this.filterKeyword = '';
        this.isDropdownOpen = false;
        this.requestUpdate();
    }

    /** 触发添加操作（仅允许添加存在于 availableModels 中的有效模型，添加后自动清空输入框） */
    private handleQuickAdd(): void {
        const modelName = this.selectedAddModelName.trim();
        if (!modelName || !this.availableModels.includes(modelName)) {
            return;
        }
        this.addItem({ modelName });
        this.selectedAddModelName = '';
        this.inputText = '';
        this.filterKeyword = '';
        this.highlightedIndex = 0;
        this.isDropdownOpen = false;
        this.requestUpdate();
    }

    private closeDropdown(): void {
        if (!this.isDropdownOpen) return;
        this.isDropdownOpen = false;
        this.requestUpdate();
    }

    protected renderContent(): VNode {
        const count = this.items.length;
        const activeCount = this.items.filter((it) => it.enabled !== false).length;
        const canAdd =
            Boolean(this.selectedAddModelName) &&
            this.availableModels.includes(this.selectedAddModelName);
        const placeholder =
            this.availableModels.length > 0
                ? `输入关键词联想或点击下拉选择 LoRA 模型 (共 ${this.availableModels.length} 个)...`
                : '暂未同步服务端 LoRA 列表，请先在服务连接卡片中测试并同步';

        const innerContent = (
            <>
                <div className="da-lora-add-bar">
                    <div className="da-lora-capability-note">
                        <span
                            className="da-lora-capability-note__icon"
                            dangerouslySetInnerHTML={{ __html: renderIcon('info', 14) }}
                        />
                        <span className="da-lora-capability-note__text">
                            <strong>Model / CLIP 权重</strong>由当前引擎与工作流自动注入（SD-WebUI
                            转 <code>{'<lora:...>'}</code>，ComfyUI 原生工作流自动拼接内置节点）。若需使用
                            <strong>触发词权重 (Trigger)</strong>等更精细的 LoRA 控制，需安装{' '}
                            <strong>ComfyUI-WeiLin</strong> 插件并选用含 WeiLin 节点的工作流。
                        </span>
                    </div>

                    <div className="da-lora-add-bar__row">
                        <div
                            ref={(el) => {
                                this.comboboxContainerEl = el;
                            }}
                            className={`da-lora-combobox${this.isDropdownOpen ? ' is-open' : ''}`}
                        >
                            <div className="da-input-wrapper da-lora-combobox__box">
                                <input
                                    ref={(el) => {
                                        this.comboboxInputEl = el;
                                    }}
                                    type="text"
                                    className="da-input da-lora-combobox__input"
                                    autoComplete="off"
                                    role="combobox"
                                    aria-autocomplete="list"
                                    aria-expanded={this.isDropdownOpen ? 'true' : 'false'}
                                    placeholder={placeholder}
                                    value={this.inputText}
                                    disabled={this.availableModels.length === 0}
                                    onInput={(e) => {
                                        const rawVal = (e.currentTarget as HTMLInputElement).value;
                                        this.inputText = rawVal;
                                        this.filterKeyword = rawVal.trim();
                                        this.highlightedIndex = 0;
                                        this.selectedAddModelName = this.availableModels.includes(
                                            this.filterKeyword
                                        )
                                            ? this.filterKeyword
                                            : '';
                                        if (this.availableModels.length > 0) {
                                            this.isDropdownOpen = true;
                                        }
                                        this.requestUpdate();
                                    }}
                                    onFocus={() => {
                                        if (this.availableModels.length > 0) {
                                            this.isDropdownOpen = true;
                                            this.requestUpdate();
                                        }
                                    }}
                                    onKeyDown={(e) => {
                                        const matched = this.getFilteredModels();
                                        if (e.key === 'ArrowDown') {
                                            e.preventDefault();
                                            if (!this.isDropdownOpen) {
                                                if (this.availableModels.length > 0) {
                                                    this.isDropdownOpen = true;
                                                }
                                            } else if (matched.length > 0) {
                                                this.highlightedIndex =
                                                    (this.highlightedIndex + 1) % matched.length;
                                                this.selectedAddModelName =
                                                    matched[this.highlightedIndex] ?? '';
                                            }
                                            this.requestUpdate();
                                        } else if (e.key === 'ArrowUp') {
                                            e.preventDefault();
                                            if (matched.length > 0) {
                                                this.highlightedIndex =
                                                    (this.highlightedIndex - 1 + matched.length) %
                                                    matched.length;
                                                this.selectedAddModelName =
                                                    matched[this.highlightedIndex] ?? '';
                                            }
                                            this.requestUpdate();
                                        } else if (e.key === 'Enter') {
                                            if (this.isDropdownOpen && matched.length > 0) {
                                                e.preventDefault();
                                                const picked =
                                                    matched[this.highlightedIndex] ?? matched[0];
                                                if (picked) {
                                                    this.selectModelFromDropdown(picked);
                                                }
                                            }
                                        } else if (e.key === 'Escape') {
                                            if (this.isDropdownOpen) {
                                                e.preventDefault();
                                                e.stopPropagation();
                                                this.closeDropdown();
                                            }
                                        }
                                    }}
                                />
                                <button
                                    type="button"
                                    className="da-lora-combobox__clear"
                                    title="清空输入"
                                    style={{
                                        display:
                                            this.inputText.length > 0 ? 'inline-flex' : 'none',
                                    }}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        this.inputText = '';
                                        this.filterKeyword = '';
                                        this.selectedAddModelName = '';
                                        this.highlightedIndex = 0;
                                        this.requestUpdate();
                                        this.comboboxInputEl?.focus();
                                    }}
                                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 12) }}
                                />
                                <button
                                    type="button"
                                    className="da-lora-combobox__toggle"
                                    title="展开/收起候选模型列表"
                                    disabled={this.availableModels.length === 0}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        if (this.availableModels.length === 0) return;
                                        this.isDropdownOpen = !this.isDropdownOpen;
                                        this.requestUpdate();
                                        if (this.isDropdownOpen) {
                                            this.comboboxInputEl?.focus();
                                        }
                                    }}
                                    dangerouslySetInnerHTML={{
                                        __html: renderIcon('chevronDown', 14),
                                    }}
                                />
                            </div>
                        </div>

                        <ButtonControl
                            label="添加"
                            variant="secondary"
                            size="sm"
                            disabled={!canAdd}
                            onClick={() => this.handleQuickAdd()}
                        />
                    </div>
                </div>

                <div className="da-lora-list">
                    {this.items.map((item) => (
                        <LoraItemRowView
                            key={item.id}
                            item={item}
                            availableModels={this.availableModels}
                            onUpdate={(id, patch) => this.handleItemUpdate(id, patch)}
                            onDelete={(id) => this.removeItem(id)}
                            registerKeywordRef={this.registerKeywordRef}
                        />
                    ))}
                </div>

                <div
                    className="da-lora-list__empty"
                    style={{ display: count === 0 ? 'block' : 'none' }}
                >
                    暂无已挂载 LoRA 模型，可从上方下拉框选择并添加
                </div>
            </>
        );

        this.renderDropdownPortal();

        if (this.isEmbedded) {
            return innerContent;
        }
        return (
            <CardView
                title={this.options.title ?? 'LoRA 模型管理'}
                subtitle={this.options.subtitle ?? '检索并配置生图 LoRA 模型及权重'}
                className="da-lora-manager"
                badges={
                    <BadgeView
                        text={`已启用 ${activeCount} / 共 ${count} 项`}
                        variant="info"
                    />
                }
            >
                {innerContent}
            </CardView>
        );
    }

    /** 获取已绑定的可用模型列表 */
    public getAvailableModels(): string[] {
        return this.availableModels;
    }

    /** 受控更新可用模型列表并同步刷新添加栏与各条目资产选项 */
    public setAvailableModels(models: string[]): void {
        this.availableModels = [...models];
        this.filterKeyword = '';
        this.inputText = '';
        this.selectedAddModelName = '';
        this.highlightedIndex = 0;
        if (this.availableModels.length === 0) {
            this.isDropdownOpen = false;
        }
        this.requestUpdate();
    }

    /** 添加新的 LoRA 条目（不设数量上限） */
    public addItem(partial?: Partial<LoraEntryItem>): void {
        const newItem: LoraEntryItem = {
            id: partial?.id ?? `lora_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
            enabled: partial?.enabled ?? true,
            modelName: partial?.modelName ?? '',
            modelWeight: partial?.modelWeight ?? DEFAULT_LORA_WEIGHTS.modelWeight,
            clipWeight: partial?.clipWeight ?? DEFAULT_LORA_WEIGHTS.clipWeight,
            triggerWeight: partial?.triggerWeight ?? DEFAULT_LORA_WEIGHTS.triggerWeight,
            triggerMode: partial?.triggerMode === 'keyword' ? 'keyword' : 'always',
            keywords: partial?.keywords ?? '',
        };

        this.items.push(newItem);
        this.requestUpdate();
        this.notifyChange();
    }

    /** 移除指定 LoRA 条目 */
    public removeItem(id: string): void {
        const index = this.items.findIndex((it) => it.id === id);
        if (index === -1) return;

        this.items.splice(index, 1);
        this.requestUpdate();
        this.notifyChange();
    }

    /** 处理条目内部字段更新 */
    private handleItemUpdate(id: string, patch: Partial<LoraEntryItem>): void {
        const item = this.items.find((it) => it.id === id);
        if (!item) return;

        Object.assign(item, patch);
        this.requestUpdate();
        this.notifyChange();
    }

    /** 获取当前全量已挂载条目快照 */
    public getItems(): LoraEntryItem[] {
        return this.items.map((it) => ({ ...it }));
    }

    /** 校验所有关键词触发条目中的正则语法合法性 */
    public validateKeywordRules(): Array<{
        readonly id: string;
        readonly modelName: string;
        readonly errors: string[];
    }> {
        const invalid: Array<{ id: string; modelName: string; errors: string[] }> = [];
        for (const item of this.items) {
            const errors =
                item.triggerMode === 'keyword'
                    ? collectKeywordRegexErrors(item.keywords, { allowPipe: false })
                    : [];
            if (errors.length > 0) {
                invalid.push({
                    id: item.id,
                    modelName: item.modelName || '(未命名模型)',
                    errors,
                });
            }
        }
        return invalid;
    }

    /** 聚焦指定条目的关键词输入框 */
    public focusItemKeywords(id: string): void {
        const item = this.items.find((it) => it.id === id);
        const inputEl = this.keywordInputs.get(id);
        if (item?.triggerMode === 'keyword' && inputEl && !inputEl.disabled) {
            inputEl.focus();
        }
    }

    /** 全量设置已挂载条目 */
    public setItems(items: LoraEntryItem[]): void {
        this.items.length = 0;
        for (const it of items) {
            this.items.push({ ...it });
        }
        this.requestUpdate();
        this.notifyChange();
    }

    /** 触发外部变更通知 */
    private notifyChange(): void {
        this.options.onChange?.(this.getItems());
    }

    /** 级联销毁与解绑所有事件 */
    protected override onDispose(): void {
        for (const d of this.disposables) {
            d.dispose();
        }
        this.disposables.length = 0;
        this.isDropdownOpen = false;
        if (this.comboboxDropdownHost) {
            render(null, this.comboboxDropdownHost);
            this.comboboxDropdownHost.remove();
            this.comboboxDropdownHost = null;
        }
    }
}
