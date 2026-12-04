/**
 * 分场景使用引导弹窗 (OnboardingGuideModal)。
 *
 * @remarks
 * 基于 Preact JSX + Signals 实现：
 * 1. 按功能链路拆分为「插件设置」「服务端设置（6 个生图服务独立说明）」「提示词与词库」「素材与简写宏」「AI 助手」「楼层与图库」「预设与工具」七大板块；
 * 2. 采用渐进分层阅读设计：每页由「3 步流程图」+ 双栏要点卡组成，排障与进阶细则收进默认折叠区且展开后随主滚动区自适应；
 * 3. 首次进入插件设置、各自服务端或提示词/素材页自动弹出一次对应引导；设置顶栏 ? 图标按当前全部 17 个功能页签精确直达所属板块；
 * 4. 接入 OverlayStack 集中层级管理，支持左右方向键切换板块、Esc 键、遮罩点击与「我知道了」退出。
 */

import { Fragment, render, type ComponentChildren, type VNode } from 'preact';
import { batch, computed, effect, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type { ProviderType } from '@types';
import type { Disposable } from '../types';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import '../framework/preact-adapter';
import { renderIcon } from '../components/icons';
import { scrollChildIntoContainerView } from '../layout/viewport';
import { uiCatalog } from '../../config/ui-catalog';

export type GuideSectionId =
    | 'plugin'
    | 'provider'
    | 'prompts'
    | 'materials'
    | 'gallery'
    | 'tools'
    | 'ai-assistant';

export interface OnboardingGuideModalOptions {
    /** 初始激活的引导板块（默认 'plugin'） */
    readonly section?: GuideSectionId;
    /** 当 section 为 'provider' 时的初始选中服务端（默认 'comfyui'） */
    readonly provider?: ProviderType;
    /** 关闭回调 */
    readonly onClose?: () => void;
    /** 点击底部「前往配置页」快捷跳转回调 */
    readonly onNavigateTarget?: (targetTabId: string) => void;
}

interface GuideCardSpec {
    readonly title: string;
    readonly badge?: string;
    readonly badgeMuted?: boolean;
    readonly highlight?: boolean;
    readonly spanFull?: boolean;
    readonly bullets: ReadonlyArray<{ readonly lead?: string; readonly body: string }>;
}

interface GuideDetailBlock {
    readonly summary: string;
    readonly badge?: string;
    readonly items: ReadonlyArray<{ readonly lead?: string; readonly body: string }>;
}

interface GuideFlowNode {
    readonly step: string;
    readonly title: string;
    readonly desc: string;
}

interface GuidePageContent {
    readonly kicker: string;
    readonly title: string;
    readonly subtitle: string;
    readonly cardLayout?: 'stack' | 'grid';
    readonly flowNodes: readonly GuideFlowNode[];
    readonly cards: readonly GuideCardSpec[];
    readonly details?: readonly GuideDetailBlock[];
    readonly targetTabId: string;
    readonly targetLabel: string;
}

interface GuideSectionMeta {
    readonly id: GuideSectionId;
    readonly num: string;
    readonly label: string;
}

interface GuideProviderMeta {
    readonly id: ProviderType;
    readonly label: string;
}

const ONBOARDING_UI = uiCatalog.onboarding;
const ONBOARDING_LABELS = ONBOARDING_UI.labels;
const GUIDE_SECTIONS: readonly GuideSectionMeta[] = ONBOARDING_UI.sections as readonly GuideSectionMeta[];
const GUIDE_SECTION_ORDER: readonly GuideSectionId[] = GUIDE_SECTIONS.map((s) => s.id);
const GUIDE_PROVIDERS: readonly GuideProviderMeta[] = ONBOARDING_UI.providers as readonly GuideProviderMeta[];

const PLUGIN_GUIDE_CONTENT = ONBOARDING_UI.pages.plugin as GuidePageContent;
const PROVIDER_GUIDE_MAP = ONBOARDING_UI.pages.providers as Record<ProviderType, GuidePageContent>;
const PROMPTS_GUIDE_CONTENT = ONBOARDING_UI.pages.prompts as GuidePageContent;
const MATERIALS_GUIDE_CONTENT = ONBOARDING_UI.pages.materials as GuidePageContent;
const GALLERY_GUIDE_CONTENT = ONBOARDING_UI.pages.gallery as GuidePageContent;
const TOOLS_GUIDE_CONTENT = ONBOARDING_UI.pages.tools as GuidePageContent;
const AI_ASSISTANT_GUIDE_CONTENT = ONBOARDING_UI.pages['ai-assistant'] as GuidePageContent;

function renderFormattedText(rawText: string): ComponentChildren {
    const segments = rawText.split(/(`[^`]+`)/g);
    return segments.map((seg, idx) => {
        if (!seg) return null;
        if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
            return (
                <code key={`code_${idx}`} className="da-onboarding-inline-code">
                    {seg.slice(1, -1)}
                </code>
            );
        }
        return <Fragment key={`txt_${idx}`}>{seg}</Fragment>;
    });
}

interface OnboardingGuidePanelProps {
    activeSection: GuideSectionId;
    activeProvider: ProviderType;
    content: GuidePageContent;
    hasNavigateTarget: boolean;
    onSelectSection: (section: GuideSectionId, provider?: ProviderType) => void;
    onNavigateTarget: (targetTabId: string) => void;
    onDetailToggle: (detailsEl: HTMLDetailsElement) => void;
    onClose: () => void;
    registerBodyEl: (el: HTMLElement | null) => void;
}

function OnboardingGuidePanelView(props: OnboardingGuidePanelProps): VNode {
    const {
        activeSection,
        activeProvider,
        content,
        hasNavigateTarget,
        onSelectSection,
        onNavigateTarget,
        onDetailToggle,
        onClose,
        registerBodyEl,
    } = props;

    const cardsClass =
        content.cardLayout === 'grid'
            ? 'da-onboarding-cards da-onboarding-cards--grid'
            : 'da-onboarding-cards';

    return (
        <div className="da-onboarding-panel" onClick={(e) => e.stopPropagation()}>
            <div className="da-onboarding-header">
                <div className="da-onboarding-title-group">
                    <span className="da-onboarding-kicker">{content.kicker}</span>
                    <h3 className="da-onboarding-title">{content.title}</h3>
                    <p className="da-onboarding-subtitle">{content.subtitle}</p>
                </div>
                <button
                    type="button"
                    className="da-modal-close-btn da-onboarding-close-btn"
                    aria-label={ONBOARDING_LABELS.closeAriaLabel}
                    title={ONBOARDING_LABELS.closeTitle}
                    onClick={onClose}
                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 15) }}
                />
            </div>

            <div className="da-onboarding-sections">
                {GUIDE_SECTIONS.map((sec) => {
                    const isActive = sec.id === activeSection;
                    return (
                        <button
                            key={sec.id}
                            type="button"
                            className={`da-onboarding-section-pill${isActive ? ' is-active' : ''}`}
                            data-guide-section={sec.id}
                            aria-pressed={isActive ? 'true' : 'false'}
                            onClick={() => onSelectSection(sec.id)}
                        >
                            <span className="da-onboarding-section-num">{sec.num}</span>
                            <span className="da-onboarding-section-label">{sec.label}</span>
                        </button>
                    );
                })}
            </div>

            <div
                className={`da-onboarding-provider-bar${activeSection !== 'provider' ? ' is-hidden' : ''}`}
            >
                {GUIDE_PROVIDERS.map((prov) => {
                    const isActive = activeSection === 'provider' && prov.id === activeProvider;
                    return (
                        <button
                            key={prov.id}
                            type="button"
                            className={`da-onboarding-provider-pill${isActive ? ' is-active' : ''}`}
                            data-guide-provider={prov.id}
                            aria-pressed={isActive ? 'true' : 'false'}
                            onClick={() => onSelectSection('provider', prov.id)}
                        >
                            {prov.label}
                        </button>
                    );
                })}
            </div>

            <div className="da-onboarding-body" ref={registerBodyEl}>
                {content.flowNodes && content.flowNodes.length > 0 && (
                    <div className="da-onboarding-flow">
                        {content.flowNodes.map((node, idx) => (
                            <Fragment key={`flow_${node.step}_${idx}`}>
                                <div className="da-onboarding-flow-node">
                                    <span className="da-onboarding-flow-step">{node.step}</span>
                                    <div className="da-onboarding-flow-title">{node.title}</div>
                                    <div className="da-onboarding-flow-desc">{node.desc}</div>
                                </div>
                                {idx < content.flowNodes.length - 1 && (
                                    <div
                                        className="da-onboarding-flow-arrow"
                                        dangerouslySetInnerHTML={{
                                            __html: renderIcon('chevronRight', 14),
                                        }}
                                    />
                                )}
                            </Fragment>
                        ))}
                    </div>
                )}

                <div className={cardsClass}>
                    {content.cards.map((cardSpec, idx) => (
                        <section
                            key={`card_${idx}`}
                            className={[
                                'da-onboarding-card',
                                cardSpec.highlight ? 'da-onboarding-card--highlight' : '',
                                cardSpec.spanFull ? 'da-onboarding-card--span-full' : '',
                            ]
                                .filter(Boolean)
                                .join(' ')}
                        >
                            <div className="da-onboarding-card__header">
                                <h4 className="da-onboarding-card__title">{cardSpec.title}</h4>
                                {cardSpec.badge && (
                                    <span
                                        className={
                                            cardSpec.badgeMuted
                                                ? 'da-onboarding-card__badge da-onboarding-card__badge--muted'
                                                : 'da-onboarding-card__badge'
                                        }
                                    >
                                        {cardSpec.badge}
                                    </span>
                                )}
                            </div>
                            {cardSpec.bullets.length > 0 && (
                                <ul className="da-onboarding-card__list">
                                    {cardSpec.bullets.map((bullet, bIdx) => (
                                        <li key={`bullet_${bIdx}`}>
                                            {bullet.lead && <strong>{`${bullet.lead}：`}</strong>}
                                            {renderFormattedText(bullet.body)}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>
                    ))}
                </div>

                {content.details &&
                    content.details.length > 0 &&
                    content.details.map((detailSpec, dIdx) => (
                        <details
                            key={`${activeSection}_${activeProvider}_detail_${dIdx}`}
                            className="da-onboarding-details"
                            onToggle={(e) => onDetailToggle(e.currentTarget as HTMLDetailsElement)}
                        >
                            <summary className="da-onboarding-details__summary">
                                <span className="da-onboarding-details__summary-text">
                                    {detailSpec.summary}
                                </span>
                                {detailSpec.badge && (
                                    <span className="da-onboarding-card__badge da-onboarding-card__badge--muted">
                                        {detailSpec.badge}
                                    </span>
                                )}
                            </summary>
                            <ul className="da-onboarding-card__list da-onboarding-details__list">
                                {detailSpec.items.map((item, iIdx) => (
                                    <li key={`detail_item_${iIdx}`}>
                                        {item.lead && <strong>{`${item.lead}：`}</strong>}
                                        {renderFormattedText(item.body)}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    ))}
            </div>

            <div className="da-onboarding-footer">
                <span className="da-onboarding-footer__hint">{ONBOARDING_LABELS.footerHint}</span>
                <div className="da-onboarding-footer__actions">
                    {hasNavigateTarget && (
                        <button
                            type="button"
                            className="da-btn da-btn--secondary da-btn--sm da-onboarding-goto-btn"
                            onClick={() => onNavigateTarget(content.targetTabId)}
                        >
                            {content.targetLabel}
                        </button>
                    )}
                    <button
                        type="button"
                        className="da-btn da-btn--primary da-btn--sm da-onboarding-confirm-btn"
                        onClick={onClose}
                    >
                        {ONBOARDING_LABELS.confirmBtn}
                    </button>
                </div>
            </div>
        </div>
    );
}

export class OnboardingGuideModal implements Disposable {
    private isDisposed = false;
    private readonly activeSectionSignal: Signal<GuideSectionId>;
    private readonly activeProviderSignal: Signal<ProviderType>;
    private readonly currentContentSignal: ReadonlySignal<GuidePageContent>;

    private backdropEl?: HTMLElement;
    private bodyEl: HTMLElement | null = null;
    private disposeEffect?: () => void;
    private unbindBackdrop?: () => void;
    private keydownHandler?: (e: KeyboardEvent) => void;

    private readonly registerBodyEl = (el: HTMLElement | null): void => {
        this.bodyEl = el;
    };

    private readonly handleDetailToggle = (detailsEl: HTMLDetailsElement): void => {
        if (!detailsEl.open || !this.bodyEl) {
            return;
        }
        const scrollContainer = this.bodyEl;
        const doScroll = () => {
            scrollChildIntoContainerView(scrollContainer, detailsEl, 'smooth', 14);
        };
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(doScroll);
        } else {
            doScroll();
        }
    };

    public constructor(private readonly options: OnboardingGuideModalOptions = {}) {
        this.activeSectionSignal = signal<GuideSectionId>(options.section ?? 'plugin');
        this.activeProviderSignal = signal<ProviderType>(options.provider ?? 'comfyui');
        this.currentContentSignal = computed(() => {
            const section = this.activeSectionSignal.value;
            if (section === 'plugin') {
                return PLUGIN_GUIDE_CONTENT;
            }
            if (section === 'prompts') {
                return PROMPTS_GUIDE_CONTENT;
            }
            if (section === 'materials') {
                return MATERIALS_GUIDE_CONTENT;
            }
            if (section === 'gallery') {
                return GALLERY_GUIDE_CONTENT;
            }
            if (section === 'tools') {
                return TOOLS_GUIDE_CONTENT;
            }
            if (section === 'ai-assistant') {
                return AI_ASSISTANT_GUIDE_CONTENT;
            }
            return PROVIDER_GUIDE_MAP[this.activeProviderSignal.value] ?? PROVIDER_GUIDE_MAP.comfyui;
        });

        this.mountModal();
    }

    private mountModal(): void {
        if (typeof document === 'undefined') {
            return;
        }

        const backdrop = document.createElement('div');
        backdrop.className = 'da-modal-backdrop da-onboarding-backdrop st-da-root';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-label', ONBOARDING_LABELS.modalAriaLabel);
        this.backdropEl = backdrop;

        this.disposeEffect = effect(() => {
            render(
                <OnboardingGuidePanelView
                    activeSection={this.activeSectionSignal.value}
                    activeProvider={this.activeProviderSignal.value}
                    content={this.currentContentSignal.value}
                    hasNavigateTarget={Boolean(this.options.onNavigateTarget)}
                    onSelectSection={(sec, prov) => this.selectSection(sec, prov)}
                    onNavigateTarget={(targetTabId) => {
                        const onNavigate = this.options.onNavigateTarget;
                        this.handleClose();
                        onNavigate?.(targetTabId);
                    }}
                    onDetailToggle={this.handleDetailToggle}
                    onClose={() => this.handleClose()}
                    registerBodyEl={this.registerBodyEl}
                />,
                backdrop
            );
        });
        document.body.appendChild(backdrop);

        overlayStack.push(
            'onboarding-guide-modal',
            () => this.handleClose(),
            () => this.dispose()
        );

        this.unbindBackdrop = bindBackdropDismiss(backdrop, () => this.handleClose());

        this.keydownHandler = (e: KeyboardEvent) => {
            if (!overlayStack.isTop('onboarding-guide-modal')) {
                return;
            }
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                const curIdx = GUIDE_SECTION_ORDER.indexOf(this.activeSectionSignal.peek());
                const delta = e.key === 'ArrowLeft' ? -1 : 1;
                const nextIdx = curIdx + delta;
                if (nextIdx >= 0 && nextIdx < GUIDE_SECTION_ORDER.length) {
                    e.preventDefault();
                    this.selectSection(GUIDE_SECTION_ORDER[nextIdx]);
                }
            }
        };
        window.addEventListener('keydown', this.keydownHandler);
    }

    /**
     * 切换引导板块与（可选）服务端子项。
     */
    public selectSection(section: GuideSectionId, provider?: ProviderType): void {
        if (this.isDisposed) {
            return;
        }
        const nextProvider = provider ?? this.activeProviderSignal.peek();
        if (
            this.activeSectionSignal.peek() === section &&
            this.activeProviderSignal.peek() === nextProvider &&
            this.bodyEl?.childElementCount
        ) {
            return;
        }
        batch(() => {
            this.activeSectionSignal.value = section;
            this.activeProviderSignal.value = nextProvider;
        });
        if (this.bodyEl) {
            this.bodyEl.scrollTop = 0;
        }
    }

    /** 获取当前激活的引导板块 */
    public getActiveSection(): GuideSectionId {
        return this.activeSectionSignal.peek();
    }

    /** 获取当前选中的服务端类型 */
    public getActiveProvider(): ProviderType {
        return this.activeProviderSignal.peek();
    }

    private handleClose(): void {
        const onClose = this.options.onClose;
        this.dispose();
        onClose?.();
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;

        overlayStack.remove('onboarding-guide-modal');

        if (this.disposeEffect) {
            this.disposeEffect();
            this.disposeEffect = undefined;
        }

        if (this.unbindBackdrop) {
            this.unbindBackdrop();
            this.unbindBackdrop = undefined;
        }

        if (this.keydownHandler && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.keydownHandler);
            this.keydownHandler = undefined;
        }

        if (this.backdropEl) {
            render(null, this.backdropEl);
            if (this.backdropEl.parentNode) {
                this.backdropEl.parentNode.removeChild(this.backdropEl);
            }
            this.backdropEl = undefined;
        }
        this.bodyEl = null;
    }
}

/**
 * 打开七板块分场景使用引导弹窗。
 *
 * @param options 引导窗配置项
 * @returns 资源释放句柄
 */
export function openOnboardingGuideModal(
    options: OnboardingGuideModalOptions = {}
): OnboardingGuideModal {
    return new OnboardingGuideModal(options);
}
