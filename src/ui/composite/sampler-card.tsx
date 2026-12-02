/**
 * 核心采样参数复合卡片 (SamplerCard)。
 *
 * @remarks
 * 基于 Preact JSX 为生图提供方（ComfyUI、SD-WebUI/Forge、NovelAI 等）提供核心采样控制：
 * 1. 采样算法 (Sampler) 与调度规则 (Scheduler) 选项列表，自动保留列表中未收录的当前值；
 * 2. 采样步数 (Steps) 与引导系数 (CFG Scale) 数值输入，支持按模型架构动态调整范围；
 * 3. 随机种子 (Seed) 控制器，支持 `-1` 动态随机与固定种子切换。
 */

import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { logger } from '../../util/logger';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import {
    BadgeView,
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SelectControl,
    TextInputControl,
} from '../framework/controls';
import {
    type RangeConfigItem,
    type SamplerRangeConfig,
    buildSelectOptionsWithCurrent,
    DEFAULT_OFFLINE_SAMPLERS,
    DEFAULT_OFFLINE_SCHEDULERS,
    SD_RANGE_CONFIG,
    FLUX_RANGE_CONFIG,
    NOVELAI_RANGE_CONFIG,
} from '../../domain/provider-specs/samplers';

export {
    type RangeConfigItem,
    type SamplerRangeConfig,
    SD_RANGE_CONFIG,
    FLUX_RANGE_CONFIG,
    NOVELAI_RANGE_CONFIG,
};

/** 采样算法与调度器动态能力描述 */
export interface SamplerCapabilities {
    /** 支持的采样算法选项列表 */
    readonly samplers: Array<{ value: string; label: string }>;
    /** 支持的调度器选项列表（若后端不支持独立调度器则可为空） */
    readonly schedulers?: Array<{ value: string; label: string }>;
}

/** 采样卡片当前数据状态 */
export interface SamplerCardData {
    /** 采样算法标识 */
    samplerName: string;
    /** 调度规则标识 */
    scheduler?: string;
    /** 采样步数 */
    steps: number;
    /** 提示词引导系数 */
    cfgScale: number;
    /** 随机种子 (-1 为动态随机，正整数为固定种子) */
    seed: number;
}

/** 采样卡片组件属性 */
export interface SamplerCardProps {
    /** 卡片主标题，默认 "采样参数" */
    title?: string;
    /** 卡片副标题说明 */
    subtitle?: string;
    /** 是否作为嵌入组件（不创建外层 Card 边框与标题） */
    embedded?: boolean;
    /** 当前采样参数数据 */
    data?: Partial<SamplerCardData>;
    /** 是否展示调度规则选择框，默认 true */
    showScheduler?: boolean;
    /** 采样算法候选列表 */
    samplers?: Array<{ value: string; label: string }>;
    /** 调度规则候选列表 */
    schedulers?: Array<{ value: string; label: string }>;
    /** 参数范围配置（默认使用 SD 传统配置） */
    rangeConfig?: SamplerRangeConfig;
    /** 是否处于未保存脏状态 */
    dirty?: boolean;
    /** 动态能力拉取处理函数 */
    onFetchCapabilities?: () => Promise<SamplerCapabilities>;
    /** 是否禁用采样算法选择 */
    disabledSampler?: boolean;
    /** 仅用于 UI 只读展示的锁定采样算法名（不覆写受控底层预设值） */
    lockedSamplerName?: string;
    /** 是否禁用调度器选择 */
    disabledScheduler?: boolean;
    /** 是否禁用步数输入 */
    disabledSteps?: boolean;
    /** 仅用于 UI 只读展示的锁定步数（不覆写受控底层预设值） */
    lockedSteps?: number;
    /** 采样算法字段悬浮提示覆盖 */
    samplerTooltip?: string;
    /** 调度器字段悬浮提示覆盖 */
    schedulerTooltip?: string;
    /** 步数字段悬浮提示覆盖 */
    stepsTooltip?: string;
    /** 附加 CSS 类名 */
    className?: string;
    /** 数据变更通知回调 */
    onChange?: (data: SamplerCardData) => void;
}

export function SamplerCard(props: SamplerCardProps): VNode {
    const rangeConfig = props.rangeConfig ?? SD_RANGE_CONFIG;
    const stepsCfg = rangeConfig.steps ?? { min: 1, max: 100, step: 1, defaultValue: 25 };
    const cfgScaleCfg = rangeConfig.cfgScale ?? {
        min: 0.0,
        max: 20.0,
        step: 0.1,
        defaultValue: 7.0,
    };

    const resolveFromProps = (): SamplerCardData => ({
        samplerName: props.data?.samplerName ?? 'euler',
        scheduler: props.data?.scheduler ?? 'normal',
        steps: props.data?.steps ?? stepsCfg.defaultValue ?? 25,
        cfgScale: props.data?.cfgScale ?? cfgScaleCfg.defaultValue ?? 7.0,
        seed: props.data?.seed ?? -1,
    });

    const [localData, setLocalData] = useState<SamplerCardData>(() => resolveFromProps());
    const [fetchedSamplers, setFetchedSamplers] = useState<Array<{
        value: string;
        label: string;
    }> | null>(null);
    const [fetchedSchedulers, setFetchedSchedulers] = useState<Array<{
        value: string;
        label: string;
    }> | null>(null);
    const [isRefreshing, setIsRefreshing] = useState(false);

    const mountedRef = useRef(true);
    const capGenRef = useRef(0);

    useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
            capGenRef.current += 1;
        };
    }, []);

    const propKey = `${props.data?.samplerName ?? ''}:${props.data?.scheduler ?? ''}:${props.data?.steps ?? ''}:${props.data?.cfgScale ?? ''}:${props.data?.seed ?? ''}`;
    const prevPropKeyRef = useRef(propKey);
    useEffect(() => {
        if (prevPropKeyRef.current !== propKey) {
            prevPropKeyRef.current = propKey;
            setLocalData(resolveFromProps());
        }
    }, [propKey]);

    const prevPropsSamplersRef = useRef(props.samplers);
    useEffect(() => {
        if (prevPropsSamplersRef.current !== props.samplers) {
            prevPropsSamplersRef.current = props.samplers;
            setFetchedSamplers(null);
        }
    }, [props.samplers]);

    const prevPropsSchedulersRef = useRef(props.schedulers);
    useEffect(() => {
        if (prevPropsSchedulersRef.current !== props.schedulers) {
            prevPropsSchedulersRef.current = props.schedulers;
            setFetchedSchedulers(null);
        }
    }, [props.schedulers]);

    const baseSamplers =
        fetchedSamplers ??
        (props.samplers && props.samplers.length > 0 ? props.samplers : DEFAULT_OFFLINE_SAMPLERS);
    const baseSchedulers =
        fetchedSchedulers ??
        (props.schedulers && props.schedulers.length > 0
            ? props.schedulers
            : DEFAULT_OFFLINE_SCHEDULERS);

    const displaySamplerName = props.lockedSamplerName ?? localData.samplerName;
    const displaySteps = props.lockedSteps ?? localData.steps;

    const samplerOptions = useMemo(
        () => buildSelectOptionsWithCurrent(baseSamplers, displaySamplerName),
        [baseSamplers, displaySamplerName]
    );
    const schedulerOptions = useMemo(
        () => buildSelectOptionsWithCurrent(baseSchedulers, localData.scheduler ?? 'normal'),
        [baseSchedulers, localData.scheduler]
    );

    const updateData = (patch: Partial<SamplerCardData>) => {
        const next: SamplerCardData = { ...localData, ...patch };
        setLocalData(next);
        try {
            props.onChange?.({ ...next });
        } catch (err) {
            logger.error(
                '[SamplerCard] onChange 回调执行异常:',
                err instanceof Error ? err.message : String(err)
            );
        }
    };

    const handleRefreshCapabilities = async () => {
        if (!props.onFetchCapabilities) return;
        const reqGen = ++capGenRef.current;
        setIsRefreshing(true);
        try {
            const res = await props.onFetchCapabilities();
            if (!mountedRef.current || reqGen !== capGenRef.current) return;
            if (res.samplers && res.samplers.length > 0) {
                setFetchedSamplers([...res.samplers]);
            }
            if (res.schedulers && res.schedulers.length > 0) {
                setFetchedSchedulers([...res.schedulers]);
            }
        } catch (err) {
            if (mountedRef.current && reqGen === capGenRef.current) {
                logger.error(
                    '[SamplerCard] 刷新采样能力失败:',
                    err instanceof Error ? err.message : String(err)
                );
            }
        } finally {
            if (mountedRef.current && reqGen === capGenRef.current) {
                setIsRefreshing(false);
            }
        }
    };

    const samplerCopy = uiCatalog.providers.shared.samplerCard;
    const showScheduler = props.showScheduler ?? true;
    const seedBadgeText =
        localData.seed === -1
            ? samplerCopy.seedRandomBadge
            : formatUiText(samplerCopy.seedFixedBadgeTemplate, { seed: localData.seed });
    const seedBadgeVariant = localData.seed === -1 ? 'info' : 'neutral';

    const content = (
        <>
            <FormFieldView
                label={samplerCopy.fields.samplerName.label}
                tooltip={props.samplerTooltip ?? samplerCopy.fields.samplerName.tooltip}
            >
                <SelectControl
                    value={displaySamplerName}
                    disabled={props.disabledSampler}
                    options={samplerOptions}
                    onChange={(val) => updateData({ samplerName: val })}
                />
            </FormFieldView>

            {showScheduler && (
                <FormFieldView
                    label={samplerCopy.fields.scheduler.label}
                    tooltip={props.schedulerTooltip ?? samplerCopy.fields.scheduler.tooltip}
                >
                    <SelectControl
                        value={localData.scheduler ?? 'normal'}
                        disabled={props.disabledScheduler}
                        options={schedulerOptions}
                        onChange={(val) => updateData({ scheduler: val })}
                    />
                </FormFieldView>
            )}

            <FormFieldView
                label={samplerCopy.fields.steps.label}
                tooltip={props.stepsTooltip ?? samplerCopy.fields.steps.tooltip}
            >
                <NumberInputControl
                    value={displaySteps}
                    min={stepsCfg.min}
                    max={stepsCfg.max}
                    step={stepsCfg.step}
                    precision={0}
                    disabled={props.disabledSteps}
                    onChange={(val) => updateData({ steps: Math.round(val) })}
                />
            </FormFieldView>

            <FormFieldView
                label={samplerCopy.fields.cfgScale.label}
                tooltip={samplerCopy.fields.cfgScale.tooltip}
            >
                <NumberInputControl
                    value={localData.cfgScale}
                    min={cfgScaleCfg.min}
                    max={cfgScaleCfg.max}
                    step={cfgScaleCfg.step}
                    precision={1}
                    onChange={(val) => updateData({ cfgScale: val })}
                />
            </FormFieldView>

            <FormFieldView
                label={samplerCopy.fields.seed.label}
                tooltip={samplerCopy.fields.seed.tooltip}
            >
                <div className="da-sampler-card__seed-control">
                    <div className="da-sampler-card__seed-input-wrapper">
                        <TextInputControl
                            value={String(localData.seed)}
                            placeholder={samplerCopy.fields.seed.placeholder}
                            onChange={(val) => {
                                const parsed = parseInt(val.trim(), 10);
                                const nextSeed = Number.isNaN(parsed) || parsed < 0 ? -1 : parsed;
                                updateData({ seed: nextSeed });
                            }}
                        />
                    </div>
                    <div className="da-sampler-card__seed-actions">
                        <ButtonControl
                            label={samplerCopy.seedRandomButtonLabel}
                            variant="secondary"
                            size="sm"
                            tooltip={samplerCopy.seedRandomButtonTooltip}
                            onClick={() => {
                                const generated = Math.floor(Math.random() * 2147483647) + 1;
                                updateData({ seed: generated });
                            }}
                        />
                        <ButtonControl
                            label={samplerCopy.seedResetButtonLabel}
                            variant="secondary"
                            size="sm"
                            tooltip={samplerCopy.seedResetButtonTooltip}
                            onClick={() => updateData({ seed: -1 })}
                        />
                    </div>
                </div>
            </FormFieldView>

            {props.onFetchCapabilities && (
                <div className="da-sampler-card__actions-row">
                    <ButtonControl
                        label={samplerCopy.refreshButtonLabel}
                        variant="secondary"
                        size="sm"
                        loading={isRefreshing}
                        onClick={() => void handleRefreshCapabilities()}
                    />
                </div>
            )}
        </>
    );

    if (props.embedded) {
        const cls = [
            'da-sampler-card',
            'da-sampler-card--embedded',
            props.dirty ? 'is-dirty' : '',
            props.className || '',
        ]
            .filter(Boolean)
            .join(' ');
        return <div className={cls}>{content}</div>;
    }

    return (
        <CardView
            title={props.title ?? samplerCopy.defaultTitle}
            subtitle={props.subtitle ?? samplerCopy.defaultSubtitle}
            dirty={props.dirty}
            className={props.className}
            badges={<BadgeView text={seedBadgeText} variant={seedBadgeVariant} />}
        >
            {content}
        </CardView>
    );
}
