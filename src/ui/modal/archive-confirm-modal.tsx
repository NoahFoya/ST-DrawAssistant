/**
 * 楼层角色与服装档案即时确认模态弹窗 (ArchiveConfirmModal)。
 *
 * @remarks
 * 基于 Preact 与共享 `MaterialPartsManager` 构建：
 * 1. 单/多对象统一检视：单条档案直接展开编辑；多条档案顶部提供 Tab 切换栏隔离展示与独立配置策略；
 * 2. 唯一名称冲突实时校验：已打开聊天时针对当前会话判重导入（可选导出至全局），未打开聊天时针对全局预设判重；
 * 3. 分层部位标签管理：复用 `MaterialPartsManager`（全部 / 基础 / 状态分层），报错高亮且禁止带错误语法提交。
 */

import { h, render, type VNode } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type {
    CharacterPartKey,
    CharacterPresetData,
    OutfitPartKey,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    findConflictingArchivePreset,
    buildMergedArchivePreset,
    type ExtractedArchiveItem,
    type ArchiveImportStrategy,
} from '../../pipeline/archive-extractor';
import {
    CHARACTER_PAINT_TAGS_TOOLTIP,
    CHARACTER_PART_DEFS,
    CHARACTER_TRIGGER_TOOLTIP,
    OUTFIT_PAINT_TAGS_TOOLTIP,
    OUTFIT_PART_DEFS,
    OUTFIT_TRIGGER_TOOLTIP,
    computeCharacterTokenStats,
    computeOutfitTokenStats,
    validateMaterialPartsMap,
} from '../../pipeline/material-definitions';
import { settingsStore, type SettingsStore } from '../../store/settings-store';
import { promptInjector } from '../../pipeline/prompt-injector';
import { bindDelegatedTagAutocomplete } from '../composite/tag-autocomplete';
import { renderIcon } from '../components/icons';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import { ButtonControl, CardView } from '../framework';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import type { Disposable } from '../types';
import {
    CHAR_PART_GROUPS,
    MaterialPartsManager,
    OUTFIT_PART_GROUPS,
} from '../views/materials/material-types';

export interface ArchiveConfirmModalOptions {
    /** 提取出的角色与服装档案列表 */
    readonly items: ExtractedArchiveItem[];
    /** 可选配置存储实例（默认使用全局 settingsStore） */
    readonly store?: SettingsStore;
    /** 确认导入完成后的回调，返回实际写入的档案条数 */
    readonly onConfirmed?: (savedCount: number) => void;
    /** 弹窗关闭回调 */
    readonly onClose?: () => void;
}

interface ModalSessionState {
    workingItems: ExtractedArchiveItem[];
    outfitRefInputs: string[];
    strategies: ArchiveImportStrategy[];
    activeIndex: number;
    nameErrorIndices: Set<number>;
    livePartErrorsByIndex: Record<number, Record<string, string>>;
    autoActivate: boolean;
    alsoExportGlobal: boolean;
    isSubmitting: boolean;
    renderTick: number;
}

let activeModalInstance: Disposable | null = null;

function getStrategyOptions(
    hasConflict: boolean
): Array<{ value: ArchiveImportStrategy; label: string }> {
    return hasConflict
        ? [
              { value: 'overwrite', label: '覆盖更新同名档案' },
              { value: 'fill_empty', label: '仅填补空字段' },
              { value: 'skip', label: '跳过不处理' },
          ]
        : [
              { value: 'import_new', label: '导入为新档案' },
              { value: 'skip', label: '跳过不导入' },
          ];
}

function parseOutfitRefList(raw: string): string[] {
    const out: string[] = [];
    for (const seg of raw.split(/[|,，]+/)) {
        const clean = seg.trim();
        if (clean && !out.includes(clean)) {
            out.push(clean);
        }
    }
    return out;
}

function findExistingConflict(
    store: SettingsStore,
    hasSessionTarget: boolean,
    item: ExtractedArchiveItem
): PresetItem<CharacterPresetData | OutfitPresetData> | undefined {
    if (hasSessionTarget) {
        const sessionState = store.sessionMaterials.getState();
        if (item.kind === 'character') {
            return findConflictingArchivePreset(
                item,
                Object.values(sessionState.sessionCharacters)
            );
        }
        return findConflictingArchivePreset(
            item,
            Object.values(sessionState.sessionOutfits)
        );
    }
    if (item.kind === 'character') {
        return findConflictingArchivePreset(
            item,
            store.getPresets<CharacterPresetData>('characters')
        );
    }
    return findConflictingArchivePreset(
        item,
        store.getPresets<OutfitPresetData>('outfits')
    );
}

function findEarlierBatchDuplicateIdx(
    workingItems: readonly ExtractedArchiveItem[],
    strategies: readonly ArchiveImportStrategy[],
    idx: number
): number {
    const current = workingItems[idx];
    const key = current?.name.trim().toLowerCase();
    if (!key) return -1;
    for (let i = 0; i < idx; i++) {
        if (strategies[i] === 'skip') continue;
        const other = workingItems[i];
        if (other.kind === current.kind && other.name.trim().toLowerCase() === key) {
            return i;
        }
    }
    return -1;
}

function reconcileStrategiesAfterMutation(
    state: ModalSessionState,
    store: SettingsStore,
    hasSessionTarget: boolean
): void {
    state.workingItems.forEach((item, idx) => {
        if (state.strategies[idx] === 'skip') return;
        const hasConflict = Boolean(findExistingConflict(store, hasSessionTarget, item));
        if (hasConflict && state.strategies[idx] === 'import_new') {
            state.strategies[idx] = 'overwrite';
        } else if (!hasConflict && state.strategies[idx] !== 'import_new') {
            state.strategies[idx] = 'import_new';
        }
    });
}

interface ArchiveConfirmViewProps {
    readonly state: ModalSessionState;
    readonly store: SettingsStore;
    readonly hasSessionTarget: boolean;
    readonly onFlush: () => void;
    readonly onRequestClose: () => void;
    readonly onSubmit: () => void;
}

function ArchiveConfirmView(props: ArchiveConfirmViewProps): VNode {
    const { state, store, hasSessionTarget, onFlush, onRequestClose, onSubmit } = props;
    const { workingItems, strategies, activeIndex } = state;

    const bodyRef = useRef<HTMLDivElement | null>(null);
    useEffect(() => {
        const el = bodyRef.current;
        if (!el) return;
        const delegation = bindDelegatedTagAutocomplete(
            el,
            '.da-material-tag-textarea, .da-material-tag-input',
            { mode: 'lexicon-only' }
        );
        return () => {
            delegation.dispose();
        };
    }, []);

    const activeCharCount = workingItems.filter(
        (item, i) => item.kind === 'character' && strategies[i] !== 'skip'
    ).length;
    const activeOutfitCount = workingItems.filter(
        (item, i) => item.kind === 'outfit' && strategies[i] !== 'skip'
    ).length;
    const skippedCount = strategies.filter((s) => s === 'skip').length;
    const summaryParts = [
        `待应用 ${workingItems.length - skippedCount}/${workingItems.length} 项（角色 ${activeCharCount}，服装 ${activeOutfitCount}）`,
    ];
    if (skippedCount > 0) {
        summaryParts.push(`已跳过 ${skippedCount}`);
    }

    return (
        <div
            className="da-modal-shell da-archive-confirm-panel"
            role="dialog"
            aria-modal="true"
            aria-label="核对并导入档案"
        >
            <div className="da-archive-confirm-header">
                <div className="da-archive-confirm-title-group">
                    <h3 className="da-archive-confirm-title">检测到角色 / 服装档案</h3>
                    <p className="da-archive-confirm-subtitle">
                        {hasSessionTarget
                            ? '核对并编辑提取出的基本属性、绘画标签与服装关联，确认后导入当前聊天会话。'
                            : '当前未打开聊天会话：核对并编辑提取档案后，将直接保存至全局预设库。'}
                    </p>
                </div>
                <button
                    type="button"
                    className="da-archive-confirm-close"
                    aria-label="关闭弹窗"
                    onClick={onRequestClose}
                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 16) }}
                />
            </div>

            {workingItems.length > 1 && (
                <div className="da-archive-confirm-tabs" role="tablist">
                    {workingItems.map((item, idx) => {
                        const isActive = idx === activeIndex;
                        const isSkipped = strategies[idx] === 'skip';
                        const existing = findExistingConflict(store, hasSessionTarget, item);
                        const batchDupIdx = existing
                            ? -1
                            : findEarlierBatchDuplicateIdx(workingItems, strategies, idx);
                        const tabStateClass = isSkipped
                            ? 'is-skipped'
                            : existing || batchDupIdx !== -1
                              ? 'is-conflict'
                              : 'is-new';
                        const tabStateLabel = isSkipped
                            ? '跳过'
                            : existing
                              ? '同名'
                              : batchDupIdx !== -1
                                ? '重名'
                                : '新增';
                        return (
                            <button
                                key={idx}
                                type="button"
                                role="tab"
                                aria-selected={isActive}
                                className={`da-archive-confirm-tab${isActive ? ' is-active' : ''}`}
                                onClick={() => {
                                    state.activeIndex = idx;
                                    if (bodyRef.current) {
                                        bodyRef.current.scrollTop = 0;
                                    }
                                    onFlush();
                                }}
                            >
                                <span className="da-archive-confirm-tab__name">
                                    {item.name.trim() ||
                                        (item.kind === 'character' ? '未命名角色' : '未命名服装')}
                                </span>
                                <span className={`da-archive-confirm-tab__state ${tabStateClass}`}>
                                    {tabStateLabel}
                                </span>
                            </button>
                        );
                    })}
                </div>
            )}

            <div ref={bodyRef} className="da-archive-confirm-body da-material-subpanel">
                {workingItems.map((item, idx) => {
                    const isActive = idx === activeIndex;
                    const strategy = strategies[idx];
                    const isSkipped = strategy === 'skip';
                    const existing = findExistingConflict(store, hasSessionTarget, item);
                    const batchDupIdx = existing
                        ? -1
                        : findEarlierBatchDuplicateIdx(workingItems, strategies, idx);
                    const hasConflict = Boolean(existing);
                    const isChar = item.kind === 'character';
                    const tokenStats = isChar
                        ? computeCharacterTokenStats({
                              name: item.name,
                              trigger: item.trigger,
                              parts: item.parts as CharacterPresetData['parts'],
                          })
                        : computeOutfitTokenStats({
                              name: item.name,
                              trigger: item.trigger,
                              parts: item.parts as OutfitPresetData['parts'],
                          });

                    return (
                        <div
                            key={idx}
                            data-tab-index={String(idx)}
                            className={`da-archive-tab-pane${isActive ? ' is-active' : ''}${
                                isSkipped ? ' is-skipped' : ''
                            }`}
                        >
                            {/* 顶部对象类型与冲突策略条 */}
                            <div className="da-archive-item-toolbar">
                                <div className="da-archive-confirm-card__badges">
                                    <span className="da-badge da-badge--primary">
                                        {isChar ? '角色档案' : '服装档案'}
                                    </span>
                                    {hasConflict ? (
                                        <span className="da-badge da-badge--warning">
                                            {hasSessionTarget
                                                ? '当前会话已存在同名档案'
                                                : '预设库已存在同名档案'}
                                            : {existing!.data?.name || existing!.name}
                                        </span>
                                    ) : batchDupIdx !== -1 ? (
                                        <span className="da-badge da-badge--warning">
                                            与本批第 {batchDupIdx + 1} 项重名
                                        </span>
                                    ) : (
                                        <span className="da-badge da-badge--success">新增档案</span>
                                    )}
                                </div>

                                <div className="da-archive-strategy-wrap">
                                    <label className="da-archive-strategy-label">导入策略</label>
                                    <div className="da-select-wrapper da-archive-strategy-select-wrap">
                                        <select
                                            className="da-select da-archive-strategy-select"
                                            value={strategy}
                                            onChange={(e) => {
                                                state.strategies[idx] = (
                                                    e.currentTarget as HTMLSelectElement
                                                ).value as ArchiveImportStrategy;
                                                reconcileStrategiesAfterMutation(
                                                    state,
                                                    store,
                                                    hasSessionTarget
                                                );
                                                onFlush();
                                            }}
                                        >
                                            {getStrategyOptions(hasConflict).map((opt) => (
                                                <option key={opt.value} value={opt.value}>
                                                    {opt.label}
                                                </option>
                                            ))}
                                        </select>
                                        <span
                                            className="da-select__arrow"
                                            aria-hidden="true"
                                            dangerouslySetInnerHTML={{
                                                __html: renderIcon('chevronDown', 12),
                                            }}
                                        />
                                    </div>
                                </div>
                            </div>

                            {/* 1. 基本属性卡片 */}
                            <CardView title="基本属性">
                                <div className="da-archive-meta-card-body">
                                    <div className="da-archive-confirm-grid-2">
                                        <div className="da-material-single-field">
                                            <label className="da-material-compact-label">
                                                名称 <span className="da-required-mark">*</span>
                                            </label>
                                            <input
                                                type="text"
                                                className={`da-input da-material-title-input da-archive-name-input${
                                                    state.nameErrorIndices.has(idx)
                                                        ? ' is-invalid'
                                                        : ''
                                                }`}
                                                value={item.name}
                                                placeholder="输入唯一名称"
                                                onInput={(e) => {
                                                    item.name = (
                                                        e.currentTarget as HTMLInputElement
                                                    ).value;
                                                    state.nameErrorIndices.delete(idx);
                                                    reconcileStrategiesAfterMutation(
                                                        state,
                                                        store,
                                                        hasSessionTarget
                                                    );
                                                    onFlush();
                                                }}
                                            />
                                        </div>

                                        <div className="da-material-single-field">
                                            <label className="da-material-compact-label">
                                                别名（以 | 分隔）
                                            </label>
                                            <input
                                                type="text"
                                                className="da-input da-material-title-input da-archive-aliases-input"
                                                value={item.aliases}
                                                placeholder="例如: alice|爱丽丝"
                                                onInput={(e) => {
                                                    item.aliases = (
                                                        e.currentTarget as HTMLInputElement
                                                    ).value;
                                                    onFlush();
                                                }}
                                            />
                                        </div>
                                    </div>

                                    <div className="da-material-single-field">
                                        <label className="da-material-compact-label">
                                            {isChar ? '角色描述' : '服装描述'}
                                        </label>
                                        <textarea
                                            className="da-char-description-textarea da-archive-desc-input"
                                            value={item.description}
                                            placeholder={
                                                isChar
                                                    ? '填写角色性格背景、外貌气质与剧情定位，会随素材通道发给 AI 参考...'
                                                    : '填写服装风格、面料剪裁与整体款式说明，会随素材通道发给 AI 参考...'
                                            }
                                            onInput={(e) => {
                                                item.description = (
                                                    e.currentTarget as HTMLTextAreaElement
                                                ).value;
                                                onFlush();
                                            }}
                                        />
                                    </div>
                                </div>
                            </CardView>

                            {/* 2. 绘画标签卡片 */}
                            <CardView
                                title="绘画标签"
                                tooltip={
                                    isChar
                                        ? CHARACTER_PAINT_TAGS_TOOLTIP
                                        : OUTFIT_PAINT_TAGS_TOOLTIP
                                }
                                actions={
                                    <div className="da-card-header-stats">
                                        <span className="da-token-stat-pill">
                                            触发词: ~{tokenStats.trigger}
                                        </span>
                                        <span className="da-token-stat-pill">
                                            总体: ~{tokenStats.total}
                                        </span>
                                    </div>
                                }
                            >
                                <div className="da-material-tags-stack">
                                    <div className="da-material-single-field">
                                        <div className="da-material-compact-label-row">
                                            <label className="da-material-compact-label">
                                                {isChar ? '角色触发词' : '服装触发词'}
                                            </label>
                                            <span
                                                className="da-help-icon"
                                                data-tooltip={
                                                    isChar
                                                        ? CHARACTER_TRIGGER_TOOLTIP
                                                        : OUTFIT_TRIGGER_TOOLTIP
                                                }
                                                role="button"
                                                tabIndex={0}
                                                aria-label={
                                                    isChar
                                                        ? '查看角色触发词填写规范'
                                                        : '查看服装触发词填写规范'
                                                }
                                            >
                                                ?
                                            </span>
                                        </div>
                                        <input
                                            type="text"
                                            className="da-input da-material-title-input da-archive-trigger-input da-material-tag-input"
                                            value={item.trigger}
                                            placeholder={
                                                isChar
                                                    ? '官方角色与作品标签或专用触发词，原创角色留空'
                                                    : '官方服饰或套装专用触发词，通用或自设服装留空'
                                            }
                                            onInput={(e) => {
                                                item.trigger = (
                                                    e.currentTarget as HTMLInputElement
                                                ).value;
                                                onFlush();
                                            }}
                                        />
                                    </div>

                                    {isChar ? (
                                        <MaterialPartsManager
                                            kind="character"
                                            groups={CHAR_PART_GROUPS}
                                            defs={CHARACTER_PART_DEFS}
                                            parts={item.parts as Record<CharacterPartKey, string>}
                                            expandAllByDefault
                                            extraTextareaClass="da-archive-part-textarea"
                                            onChangePart={(partKey, nextVal) => {
                                                item.parts[partKey] = nextVal;
                                                onFlush();
                                            }}
                                            onValidationChange={(errs) => {
                                                state.livePartErrorsByIndex[idx] = errs;
                                            }}
                                        />
                                    ) : (
                                        <MaterialPartsManager
                                            kind="outfit"
                                            groups={OUTFIT_PART_GROUPS}
                                            defs={OUTFIT_PART_DEFS}
                                            parts={item.parts as Record<OutfitPartKey, string>}
                                            expandAllByDefault
                                            extraTextareaClass="da-archive-part-textarea"
                                            onChangePart={(partKey, nextVal) => {
                                                item.parts[partKey] = nextVal;
                                                onFlush();
                                            }}
                                            onValidationChange={(errs) => {
                                                state.livePartErrorsByIndex[idx] = errs;
                                            }}
                                        />
                                    )}
                                </div>
                            </CardView>

                            {/* 3. 绑定服装卡片（仅角色档案显示） */}
                            {isChar && (
                                <CardView
                                    title="绑定服装"
                                    subtitle="填写需随本角色一并注入的服装名称（以 , 或 | 分隔）；同批提取或库内已有同名服装将自动关联。"
                                >
                                    <div className="da-archive-meta-card-body">
                                        <div className="da-material-single-field">
                                            <label className="da-material-compact-label">
                                                绑定服装列表（以 , 或 | 分隔）
                                            </label>
                                            <input
                                                type="text"
                                                className="da-input da-material-title-input da-archive-outfits-input"
                                                value={state.outfitRefInputs[idx] ?? ''}
                                                placeholder="例如: 学院制服, 居家常服"
                                                onInput={(e) => {
                                                    const rawVal = (
                                                        e.currentTarget as HTMLInputElement
                                                    ).value;
                                                    state.outfitRefInputs[idx] = rawVal;
                                                    item.boundOutfitIds =
                                                        parseOutfitRefList(rawVal);
                                                    onFlush();
                                                }}
                                            />
                                        </div>
                                    </div>
                                </CardView>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="da-archive-confirm-footer">
                <div className="da-archive-footer-left">
                    <span className="da-archive-summary-text">{summaryParts.join(' · ')}</span>
                    {hasSessionTarget && (
                        <div className="da-archive-footer-checks">
                            <label className="da-archive-auto-activate-label">
                                <input
                                    type="checkbox"
                                    className="da-checkbox da-archive-auto-activate-checkbox"
                                    checked={state.autoActivate}
                                    onChange={(e) => {
                                        state.autoActivate = (
                                            e.currentTarget as HTMLInputElement
                                        ).checked;
                                        onFlush();
                                    }}
                                />
                                <span>导入后允许注入上下文（关键词触发）</span>
                            </label>

                            <label className="da-archive-auto-activate-label">
                                <input
                                    type="checkbox"
                                    className="da-checkbox da-archive-export-global-checkbox"
                                    checked={state.alsoExportGlobal}
                                    onChange={(e) => {
                                        state.alsoExportGlobal = (
                                            e.currentTarget as HTMLInputElement
                                        ).checked;
                                        onFlush();
                                    }}
                                />
                                <span>同时导出/覆盖至全局预设库</span>
                            </label>
                        </div>
                    )}
                </div>

                <div className="da-archive-footer-right">
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label="暂不导入"
                        onClick={onRequestClose}
                    />
                    <button
                        type="button"
                        className="da-btn da-btn--primary da-btn--sm da-archive-confirm-submit"
                        disabled={state.isSubmitting}
                        onClick={onSubmit}
                    >
                        确认应用
                    </button>
                </div>
            </div>
        </div>
    );
}

/**
 * 弹出角色与服装档案即时确认对话框。
 *
 * @param options 弹窗配置项
 * @returns 资源释放句柄
 */
export function openArchiveConfirmModal(options: ArchiveConfirmModalOptions): Disposable {
    if (
        typeof document === 'undefined' ||
        !Array.isArray(options.items) ||
        options.items.length === 0
    ) {
        return { dispose: () => {} };
    }

    if (activeModalInstance) {
        activeModalInstance.dispose();
        activeModalInstance = null;
    }

    const store = options.store ?? settingsStore;
    const hasSessionTarget = store.sessionMaterials.hasHostMetadataBacking();
    let isDisposed = false;

    const workingItems = structuredClone(options.items);
    const state: ModalSessionState = {
        workingItems,
        outfitRefInputs: workingItems.map((item) => item.boundOutfitIds.join(', ')),
        strategies: workingItems.map((item) =>
            findExistingConflict(store, hasSessionTarget, item) ? 'overwrite' : 'import_new'
        ),
        activeIndex: 0,
        nameErrorIndices: new Set<number>(),
        livePartErrorsByIndex: {},
        autoActivate: true,
        alsoExportGlobal: false,
        isSubmitting: false,
        renderTick: 0,
    };

    const backdrop = document.createElement('div');
    backdrop.className = 'da-modal-backdrop st-da-root da-archive-confirm-backdrop';

    let unbindBackdrop = () => {};
    const dispose = () => {
        if (isDisposed) return;
        isDisposed = true;
        unbindBackdrop();
        overlayStack.remove('archive-confirm-modal');
        render(null, backdrop);
        backdrop.remove();
        if (activeModalInstance?.dispose === dispose) {
            activeModalInstance = null;
        }
        options.onClose?.();
    };

    const flushRender = () => {
        if (isDisposed) return;
        state.renderTick += 1;
        render(
            h(ArchiveConfirmView, {
                state,
                store,
                hasSessionTarget,
                onFlush: flushRender,
                onRequestClose: dispose,
                onSubmit: handleConfirmSubmit,
            }),
            backdrop
        );
    };

    const handleConfirmSubmit = () => {
        if (state.isSubmitting || isDisposed) return;

        const autoCheckEl = backdrop.querySelector<HTMLInputElement>(
            '.da-archive-auto-activate-checkbox'
        );
        if (autoCheckEl) {
            state.autoActivate = autoCheckEl.checked;
        }
        const exportCheckEl = backdrop.querySelector<HTMLInputElement>(
            '.da-archive-export-global-checkbox'
        );
        if (exportCheckEl) {
            state.alsoExportGlobal = exportCheckEl.checked;
        }

        const missingIdx = state.workingItems.findIndex(
            (item, idx) => state.strategies[idx] !== 'skip' && !item.name.trim()
        );
        if (missingIdx !== -1) {
            state.activeIndex = missingIdx;
            state.nameErrorIndices.add(missingIdx);
            flushRender();
            const targetInput = backdrop.querySelector<HTMLInputElement>(
                `.da-archive-tab-pane[data-tab-index="${missingIdx}"] .da-archive-name-input`
            );
            targetInput?.focus();
            Toast.warning('请先填写档案名称后再确认导入');
            return;
        }

        const dupIdx = state.workingItems.findIndex(
            (_, idx) =>
                state.strategies[idx] !== 'skip' &&
                findEarlierBatchDuplicateIdx(state.workingItems, state.strategies, idx) !== -1
        );
        if (dupIdx !== -1) {
            state.activeIndex = dupIdx;
            state.nameErrorIndices.add(dupIdx);
            flushRender();
            const targetInput = backdrop.querySelector<HTMLInputElement>(
                `.da-archive-tab-pane[data-tab-index="${dupIdx}"] .da-archive-name-input`
            );
            targetInput?.focus();
            Toast.warning('同批次存在重名档案，请修改名称或将重复项设为跳过后再确认导入');
            return;
        }

        const syntaxErrorIdx = state.workingItems.findIndex((item, idx) => {
            if (state.strategies[idx] === 'skip') return false;
            const liveErrs = state.livePartErrorsByIndex[idx] || {};
            if (Object.keys(liveErrs).length > 0) return true;
            return (
                Object.keys(validateMaterialPartsMap(item.kind, item.parts)).length > 0
            );
        });
        if (syntaxErrorIdx !== -1) {
            state.activeIndex = syntaxErrorIdx;
            flushRender();
            Toast.warning('当前档案存在部位标签语法错误，请先修正红色高亮字段');
            return;
        }

        state.isSubmitting = true;
        flushRender();

        try {
            let savedCount = 0;

            const ordered = state.workingItems
                .map((item, idx) => ({ item, idx }))
                .sort((a, b) => {
                    if (a.item.kind === b.item.kind) return a.idx - b.idx;
                    return a.item.kind === 'outfit' ? -1 : 1;
                });

            for (const { item, idx } of ordered) {
                const strategy = state.strategies[idx];
                if (strategy === 'skip') continue;

                const cleanItem: ExtractedArchiveItem = {
                    ...item,
                    name: item.name.trim(),
                    aliases: item.aliases.trim(),
                    trigger: item.trigger.trim(),
                    description: item.description.trim(),
                };
                const category = cleanItem.kind === 'character' ? 'characters' : 'outfits';
                const existingPreset = findExistingConflict(store, hasSessionTarget, cleanItem);

                if (hasSessionTarget) {
                    const sessionState = store.sessionMaterials.getState();
                    const existingOutfits =
                        cleanItem.kind === 'character'
                            ? Object.values(sessionState.sessionOutfits)
                            : undefined;
                    const merged = buildMergedArchivePreset(
                        cleanItem,
                        existingPreset,
                        strategy,
                        existingOutfits
                    );
                    const saved = store.sessionMaterials.upsertSessionMaterial(
                        cleanItem.kind,
                        merged,
                        {
                            enable: state.autoActivate,
                            triggerMode: 'keyword',
                        }
                    );
                    if (state.alsoExportGlobal) {
                        const globalConflict =
                            cleanItem.kind === 'character'
                                ? findConflictingArchivePreset(
                                      cleanItem,
                                      store.getPresets<CharacterPresetData>('characters')
                                  )
                                : findConflictingArchivePreset(
                                      cleanItem,
                                      store.getPresets<OutfitPresetData>('outfits')
                                  );
                        const linkedGlobalId =
                            sessionState.syncMeta?.[`${cleanItem.kind}:${saved.id}`]?.globalId ||
                            globalConflict?.id;
                        store.sessionMaterials.exportSessionToGlobal(cleanItem.kind, saved.id, {
                            mode: linkedGlobalId ? 'overwrite' : 'save_as_new',
                            targetGlobalId: linkedGlobalId,
                        });
                    }
                    savedCount++;
                    continue;
                }

                const existingOutfits =
                    cleanItem.kind === 'character'
                        ? store.getPresets<OutfitPresetData>('outfits')
                        : undefined;
                const merged = buildMergedArchivePreset(
                    cleanItem,
                    existingPreset,
                    strategy,
                    existingOutfits
                );
                store.savePreset(category, merged);
                savedCount++;
            }

            if (savedCount > 0) {
                void promptInjector.scheduleSyncToHost();
                Toast.success(
                    hasSessionTarget
                        ? `已成功导入 ${savedCount} 项档案至当前会话`
                        : `已成功保存 ${savedCount} 项全局档案预设`
                );
            }
            options.onConfirmed?.(savedCount);
            dispose();
        } catch (err: unknown) {
            reportRuntimeError(
                '[ArchiveConfirmModal] 保存角色/服装档案异常:',
                '保存档案失败，请前往「日志与统计」查看详情',
                err
            );
        } finally {
            state.isSubmitting = false;
            if (!isDisposed) {
                flushRender();
            }
        }
    };

    overlayStack.push('archive-confirm-modal', dispose, dispose);
    unbindBackdrop = bindBackdropDismiss(backdrop, dispose);

    flushRender();
    document.body.appendChild(backdrop);

    const handle: Disposable = { dispose };
    activeModalInstance = handle;
    return handle;
}
