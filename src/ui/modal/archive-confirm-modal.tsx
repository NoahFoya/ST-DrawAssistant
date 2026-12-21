/**
 * 楼层角色与服装档案即时确认模态弹窗 (ArchiveConfirmModal)。
 *
 * @remarks
 * 基于 Preact、ModalShell 与共享 `MaterialProfileEditor` 构建：
 * 1. 单/多对象统一检视：单条档案直接展开编辑；多条档案顶部提供 Tab 切换栏隔离展示与独立配置策略；
 * 2. 唯一名称冲突实时校验：已打开聊天时针对当前会话判重导入（可选导出至全局），未打开聊天时针对全局预设判重；
 * 3. 分层部位标签管理：复用 `MaterialPartsManager`（全部 / 基础 / 状态分层），报错高亮且禁止带错误语法提交。
 */

import type { VNode } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    findConflictingArchivePreset,
    buildMergedArchivePreset,
    type ExtractedArchiveItem,
    type ArchiveImportStrategy,
} from '../../pipeline/archive-extractor';
import { validateMaterialPartsMap } from '../../domain';
import { settingsStore, type SettingsStore } from '../../store/settings-store';
import { materialImageStorage } from '../../store/material-image-storage';
import { createBlobObjectUrl, revokeBlobObjectUrl } from '../../util/browser-io';
import {
    ButtonControl,
    CardView,
    CheckboxControl,
    ModalShell,
    SelectControl,
    TextInputControl,
    createSingletonModal,
    type ModalShellController,
} from '../framework';
import { Toast } from '../feedback/toast';
import { reportRuntimeError } from '../feedback/error-feedback';
import {
    StandaloneAvatarPool,
    acquireAvatarDraftHolds,
    cleanupUnusedMaterialAvatars,
    releaseAvatarDraftHold,
} from '../state/material-avatar-service';
import { MaterialProfileEditor } from '../views/materials/material-profile-editor';
import { uiCatalog } from '../../config/ui-catalog';

const ARCHIVE_CONFIRM_UI = uiCatalog.modals.archiveConfirm;

export interface ArchiveConfirmModalOptions {
    /** 提取出的角色与服装档案列表 */
    readonly items: ExtractedArchiveItem[];
    /** 可选配置存储实例（默认使用全局 settingsStore） */
    readonly store?: SettingsStore;
    /** 有活跃聊天时是否默认勾选「同时导出/覆盖至全局预设库」 */
    readonly defaultAlsoExportGlobal?: boolean;
    /** 确认导入完成后的回调，返回实际写入的档案条数与目标范围 */
    readonly onConfirmed?: (
        savedCount: number,
        meta?: { readonly savedToGlobal: boolean; readonly savedToSession: boolean }
    ) => void;
    /** 弹窗关闭回调 */
    readonly onClose?: () => void;
    /** 临时上传或画廊图像 Blob：仅在用户点击确认保存后才写入 MaterialImageStorage 并绑定 avatarId */
    readonly deferredAvatarBlob?: Blob;
}

function getStrategyOptions(
    hasConflict: boolean
): Array<{ value: ArchiveImportStrategy; label: string }> {
    return hasConflict
        ? [
              { value: 'overwrite', label: ARCHIVE_CONFIRM_UI.strategies.overwrite },
              { value: 'fill_empty', label: ARCHIVE_CONFIRM_UI.strategies.fillEmpty },
              { value: 'skip', label: ARCHIVE_CONFIRM_UI.strategies.skipConflict },
          ]
        : [
              { value: 'import_new', label: ARCHIVE_CONFIRM_UI.strategies.importNew },
              { value: 'skip', label: ARCHIVE_CONFIRM_UI.strategies.skipNew },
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

function reconcileStrategies(
    items: readonly ExtractedArchiveItem[],
    prevStrategies: readonly ArchiveImportStrategy[],
    store: SettingsStore,
    hasSessionTarget: boolean
): ArchiveImportStrategy[] {
    return items.map((item, idx) => {
        const prev = prevStrategies[idx];
        if (prev === 'skip') return 'skip';
        const hasConflict = Boolean(findExistingConflict(store, hasSessionTarget, item));
        if (hasConflict && prev === 'import_new') {
            return 'overwrite';
        }
        if (!hasConflict && prev !== 'import_new') {
            return 'import_new';
        }
        return prev;
    });
}

interface ArchiveConfirmViewProps {
    readonly initialItems: ExtractedArchiveItem[];
    readonly store: SettingsStore;
    readonly hasSessionTarget: boolean;
    readonly defaultAlsoExportGlobal?: boolean;
    readonly deferredAvatarBlob?: Blob;
    readonly onConfirmed?: (
        savedCount: number,
        meta?: { readonly savedToGlobal: boolean; readonly savedToSession: boolean }
    ) => void;
    readonly onClose: () => void;
}

function ArchiveConfirmView(props: ArchiveConfirmViewProps): VNode {
    const {
        initialItems,
        store,
        hasSessionTarget,
        defaultAlsoExportGlobal,
        deferredAvatarBlob,
        onConfirmed,
        onClose,
    } = props;

    const [workingItems, setWorkingItems] = useState<ExtractedArchiveItem[]>(() =>
        structuredClone(initialItems)
    );
    const [outfitRefInputs, setOutfitRefInputs] = useState<string[]>(() =>
        initialItems.map((item) => item.boundOutfitIds.join(', '))
    );
    const [strategies, setStrategies] = useState<ArchiveImportStrategy[]>(() =>
        initialItems.map((item) =>
            findExistingConflict(store, hasSessionTarget, item) ? 'overwrite' : 'import_new'
        )
    );
    const [activeIndex, setActiveIndex] = useState(0);
    const [nameErrorIndices, setNameErrorIndices] = useState<Set<number>>(() => new Set());
    const [autoActivate, setAutoActivate] = useState(true);
    const [alsoExportGlobal, setAlsoExportGlobal] = useState(Boolean(defaultAlsoExportGlobal));
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [clearedDeferredIndices, setClearedDeferredIndices] = useState<Set<number>>(
        () => new Set()
    );
    const [deferredPreviewUrl, setDeferredPreviewUrl] = useState('');

    useEffect(() => {
        if (!deferredAvatarBlob) {
            setDeferredPreviewUrl('');
            return;
        }
        const objUrl = createBlobObjectUrl(deferredAvatarBlob);
        setDeferredPreviewUrl(objUrl || '');
        return () => {
            if (objUrl) {
                revokeBlobObjectUrl(objUrl);
            }
        };
    }, [deferredAvatarBlob]);

    const livePartErrorsRef = useRef<Record<number, Record<string, string>>>({});
    const modalCtrlRef = useRef<ModalShellController | null>(null);
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const nameInputRefs = useRef<Record<number, HTMLInputElement | null>>({});
    const pendingFocusTabRef = useRef<number | null>(null);
    const avatarHoldTokenRef = useRef(Symbol('archive-confirm-avatar-hold'));
    const candidateCleanupIdsRef = useRef(new Set<string>());
    const draftAvatarIdsRef = useRef<string[]>([]);

    const avatarPool = useMemo(
        () =>
            new StandaloneAvatarPool({
                store,
                getExtraReferencedIds: () => draftAvatarIdsRef.current,
            }),
        [store]
    );

    const resolveEffectiveAvatarId = useCallback(
        (
            item: ExtractedArchiveItem,
            strategy: ArchiveImportStrategy,
            existing: PresetItem<CharacterPresetData | OutfitPresetData> | undefined
        ): string => {
            const existingAvatarId = (existing?.data?.avatarId || '').trim();
            if (item.avatarId !== undefined) {
                const cleanDraftAvatar = item.avatarId.trim();
                if (strategy === 'fill_empty' && existingAvatarId) {
                    return existingAvatarId;
                }
                return cleanDraftAvatar;
            }
            return strategy !== 'import_new' ? existingAvatarId : '';
        },
        []
    );

    const releaseReplacedDraftAvatar = useCallback(
        (prevUploaded: string | undefined, nextItems: readonly ExtractedArchiveItem[]) => {
            const cleanPrev = (prevUploaded || '').trim();
            const nextDraftIds = nextItems
                .map((it) => (it.avatarId || '').trim())
                .filter(Boolean);
            draftAvatarIdsRef.current = nextDraftIds;
            acquireAvatarDraftHolds(avatarHoldTokenRef.current, nextDraftIds);
            if (cleanPrev && !nextDraftIds.includes(cleanPrev)) {
                avatarPool.releaseAvatarIfUnused(cleanPrev);
            }
        },
        [avatarPool]
    );

    useEffect(() => {
        const draftIds: string[] = [];
        const visibleIds: string[] = [];
        workingItems.forEach((item, idx) => {
            if (item.avatarId) {
                draftIds.push(item.avatarId);
            }
            const existing = findExistingConflict(store, hasSessionTarget, item);
            const effId = resolveEffectiveAvatarId(item, strategies[idx], existing);
            if (effId) {
                visibleIds.push(effId);
            }
        });
        draftAvatarIdsRef.current = draftIds;
        acquireAvatarDraftHolds(avatarHoldTokenRef.current, draftIds);
        avatarPool.syncIds(visibleIds);
    }, [workingItems, strategies, store, hasSessionTarget, avatarPool, resolveEffectiveAvatarId]);

    useEffect(() => {
        const holdToken = avatarHoldTokenRef.current;
        const cleanupSet = candidateCleanupIdsRef.current;
        return () => {
            draftAvatarIdsRef.current = [];
            releaseAvatarDraftHold(holdToken);
            cleanupUnusedMaterialAvatars(cleanupSet, { store });
            avatarPool.dispose();
        };
    }, [avatarPool, store]);

    useLayoutEffect(() => {
        if (pendingFocusTabRef.current === null) return;
        const idx = pendingFocusTabRef.current;
        if (activeIndex !== idx) return;
        pendingFocusTabRef.current = null;
        nameInputRefs.current[idx]?.focus();
    }, [activeIndex, workingItems]);

    const focusInvalidNameInput = useCallback((idx: number) => {
        setActiveIndex(idx);
        setNameErrorIndices((prev) => {
            const next = new Set(prev);
            next.add(idx);
            return next;
        });
        pendingFocusTabRef.current = idx;
        nameInputRefs.current[idx]?.focus();
    }, []);

    const updateWorkingItem = useCallback(
        (
            idx: number,
            updater: (item: ExtractedArchiveItem) => ExtractedArchiveItem,
            reconcile = false
        ) => {
            setWorkingItems((prevItems) => {
                const nextItems = prevItems.map((it, i) => (i === idx ? updater(it) : it));
                if (reconcile) {
                    setStrategies((prevStrats) =>
                        reconcileStrategies(nextItems, prevStrats, store, hasSessionTarget)
                    );
                }
                return nextItems;
            });
        },
        [store, hasSessionTarget]
    );

    const canUseDeferredAvatar = useCallback(
        (
            idx: number,
            item: ExtractedArchiveItem,
            strategy: ArchiveImportStrategy,
            existing: PresetItem<CharacterPresetData | OutfitPresetData> | undefined
        ): boolean => {
            if (!deferredAvatarBlob || clearedDeferredIndices.has(idx)) {
                return false;
            }
            if (item.avatarId !== undefined) {
                return false;
            }
            if (strategy === 'fill_empty' && (existing?.data?.avatarId || '').trim()) {
                return false;
            }
            return true;
        },
        [deferredAvatarBlob, clearedDeferredIndices]
    );

    const handleConfirmSubmit = async () => {
        if (isSubmitting) return;

        const missingIdx = workingItems.findIndex(
            (item, idx) => strategies[idx] !== 'skip' && !item.name.trim()
        );
        if (missingIdx !== -1) {
            focusInvalidNameInput(missingIdx);
            Toast.warning('请先填写档案名称后再确认导入');
            return;
        }

        const dupIdx = workingItems.findIndex(
            (_, idx) =>
                strategies[idx] !== 'skip' &&
                findEarlierBatchDuplicateIdx(workingItems, strategies, idx) !== -1
        );
        if (dupIdx !== -1) {
            focusInvalidNameInput(dupIdx);
            Toast.warning('同批次存在重名档案，请修改名称或将重复项设为跳过后再确认导入');
            return;
        }

        const syntaxErrorIdx = workingItems.findIndex((item, idx) => {
            if (strategies[idx] === 'skip') return false;
            const liveErrs = livePartErrorsRef.current[idx] || {};
            if (Object.keys(liveErrs).length > 0) return true;
            return (
                Object.keys(validateMaterialPartsMap(item.kind, item.parts)).length > 0
            );
        });
        if (syntaxErrorIdx !== -1) {
            setActiveIndex(syntaxErrorIdx);
            Toast.warning('当前档案存在部位标签语法错误，请先修正红色高亮字段');
            return;
        }

        setIsSubmitting(true);

        try {
            let savedCount = 0;

            const ordered = workingItems
                .map((item, idx) => ({ item, idx }))
                .sort((a, b) => {
                    if (a.item.kind === b.item.kind) return a.idx - b.idx;
                    return a.item.kind === 'outfit' ? -1 : 1;
                });

            let committedDeferredAvatarId: string | undefined;
            if (deferredAvatarBlob) {
                const needsDeferredSave = ordered.some(({ item, idx }) => {
                    const strategy = strategies[idx];
                    if (strategy === 'skip') return false;
                    const existing = findExistingConflict(store, hasSessionTarget, item);
                    return canUseDeferredAvatar(idx, item, strategy, existing);
                });
                if (needsDeferredSave) {
                    committedDeferredAvatarId = await materialImageStorage.saveAvatar(
                        deferredAvatarBlob
                    );
                    if (committedDeferredAvatarId) {
                        candidateCleanupIdsRef.current.add(committedDeferredAvatarId);
                    }
                }
            }

            let droppedLocalOutfitTotal = 0;

            for (const { item, idx } of ordered) {
                const strategy = strategies[idx];
                if (strategy === 'skip') continue;

                const existingPreset = findExistingConflict(store, hasSessionTarget, {
                    ...item,
                    name: item.name.trim(),
                });
                const resolvedItemAvatarId =
                    item.avatarId !== undefined
                        ? item.avatarId
                        : committedDeferredAvatarId &&
                            canUseDeferredAvatar(idx, item, strategy, existingPreset)
                          ? committedDeferredAvatarId
                          : undefined;

                const cleanItem: ExtractedArchiveItem = {
                    ...item,
                    name: item.name.trim(),
                    aliases: item.aliases.trim(),
                    trigger: item.trigger.trim(),
                    description: item.description.trim(),
                    ...(resolvedItemAvatarId !== undefined
                        ? { avatarId: resolvedItemAvatarId }
                        : {}),
                };
                const category = cleanItem.kind === 'character' ? 'characters' : 'outfits';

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
                            enable: autoActivate,
                            triggerMode: 'keyword',
                        }
                    );
                    if (alsoExportGlobal) {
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
                        const exportRes = store.sessionMaterials.exportSessionToGlobal(
                            cleanItem.kind,
                            saved.id,
                            {
                                mode: linkedGlobalId ? 'overwrite' : 'save_as_new',
                                targetGlobalId: linkedGlobalId,
                            }
                        );
                        if (exportRes?.droppedLocalOutfitCount) {
                            droppedLocalOutfitTotal += exportRes.droppedLocalOutfitCount;
                        }
                    }
                    savedCount++;
                    if (saved.data?.avatarId) {
                        candidateCleanupIdsRef.current.delete(saved.data.avatarId);
                    }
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
                if (merged.data?.avatarId) {
                    candidateCleanupIdsRef.current.delete(merged.data.avatarId);
                }
                savedCount++;
            }

            if (savedCount > 0) {
                const droppedSuffix =
                    droppedLocalOutfitTotal > 0
                        ? `（同步全局时已忽略 ${droppedLocalOutfitTotal} 套仅会话服装绑定，如需同步请先单独导出对应服装）`
                        : '';
                const baseMsg = hasSessionTarget
                    ? `已成功导入 ${savedCount} 项档案至当前会话`
                    : `已成功保存 ${savedCount} 项全局档案预设`;
                if (droppedSuffix) {
                    Toast.warning(`${baseMsg}${droppedSuffix}`);
                } else {
                    Toast.success(baseMsg);
                }
            }
            modalCtrlRef.current?.forceClose();
            onConfirmed?.(savedCount, {
                savedToGlobal: savedCount > 0 && (!hasSessionTarget || alsoExportGlobal),
                savedToSession: savedCount > 0 && hasSessionTarget,
            });
        } catch (err: unknown) {
            reportRuntimeError(
                '[ArchiveConfirmModal] 保存角色/服装档案异常:',
                '保存档案失败，请前往「日志与统计」查看详情',
                err
            );
        } finally {
            setIsSubmitting(false);
        }
    };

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

    const tabsBar =
        workingItems.length > 1 ? (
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
                                setActiveIndex(idx);
                                if (bodyRef.current) {
                                    bodyRef.current.scrollTop = 0;
                                }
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
        ) : undefined;

    return (
        <ModalShell
            id="archive-confirm-modal"
            title={ARCHIVE_CONFIRM_UI.title}
            subtitle={
                hasSessionTarget
                    ? ARCHIVE_CONFIRM_UI.subtitleSession
                    : ARCHIVE_CONFIRM_UI.subtitleGlobal
            }
            size="lg"
            backdropClassName="da-archive-confirm-backdrop"
            panelClassName="da-archive-confirm-panel"
            bodyClassName="da-material-subpanel"
            ariaLabel={ARCHIVE_CONFIRM_UI.ariaLabel}
            bodyRef={bodyRef}
            controllerRef={modalCtrlRef}
            headerExtra={tabsBar}
            onClose={onClose}
            footerLeft={
                <div className="da-archive-footer-left">
                    <span className="da-archive-summary-text">{summaryParts.join(' · ')}</span>
                    {hasSessionTarget && (
                        <div className="da-archive-footer-checks">
                            <CheckboxControl
                                checked={autoActivate}
                                inputClassName="da-archive-auto-activate-checkbox"
                                label={ARCHIVE_CONFIRM_UI.autoActivateLabel}
                                onChange={(checked) => setAutoActivate(checked)}
                            />
                            <CheckboxControl
                                checked={alsoExportGlobal}
                                inputClassName="da-archive-export-global-checkbox"
                                label={ARCHIVE_CONFIRM_UI.alsoExportGlobalLabel}
                                onChange={(checked) => setAlsoExportGlobal(checked)}
                            />
                        </div>
                    )}
                </div>
            }
            footerRight={
                <>
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label={ARCHIVE_CONFIRM_UI.cancelBtn}
                        onClick={() => void modalCtrlRef.current?.requestClose()}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        className="da-archive-confirm-submit"
                        label={ARCHIVE_CONFIRM_UI.confirmBtn}
                        disabled={isSubmitting}
                        onClick={() => void handleConfirmSubmit()}
                    />
                </>
            }
        >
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
                const effectiveAvatarId = resolveEffectiveAvatarId(item, strategy, existing);
                const avatarUrl = effectiveAvatarId
                    ? avatarPool.avatarUrlsSignal.value[effectiveAvatarId] || ''
                    : canUseDeferredAvatar(idx, item, strategy, existing)
                      ? deferredPreviewUrl
                      : '';

                return (
                    <div
                        key={idx}
                        data-tab-index={String(idx)}
                        className={`da-archive-tab-pane${isActive ? ' is-active' : ''}${
                            isSkipped ? ' is-skipped' : ''
                        }`}
                    >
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
                                <SelectControl
                                    className="da-archive-strategy-select-wrap"
                                    selectClassName="da-archive-strategy-select"
                                    value={strategy}
                                    options={getStrategyOptions(hasConflict)}
                                    onChange={(nextStrategy) => {
                                        setStrategies((prevStrats) => {
                                            const replaced = prevStrats.map((s, i) =>
                                                i === idx
                                                    ? (nextStrategy as ArchiveImportStrategy)
                                                    : s
                                            );
                                            return reconcileStrategies(
                                                workingItems,
                                                replaced,
                                                store,
                                                hasSessionTarget
                                            );
                                        });
                                    }}
                                />
                            </div>
                        </div>

                        <MaterialProfileEditor
                            kind={item.kind}
                            draft={{
                                ...item,
                                avatarId: effectiveAvatarId,
                            }}
                            avatar={{
                                avatarId: effectiveAvatarId,
                                displayTitle: item.name,
                                avatarUrl,
                                onEnsureAvatarLoaded: (id) => avatarPool.ensureAvatarLoaded(id),
                                onUploadAvatar: async (file) => {
                                    setClearedDeferredIndices((prev) => {
                                        const next = new Set(prev);
                                        next.add(idx);
                                        return next;
                                    });
                                    const newId = await avatarPool.uploadStandaloneAvatar(
                                        file,
                                        avatarHoldTokenRef.current
                                    );
                                    candidateCleanupIdsRef.current.add(newId);
                                    const prevUploaded = item.avatarId;
                                    updateWorkingItem(idx, (cur) => ({
                                        ...cur,
                                        avatarId: newId,
                                    }));
                                    releaseReplacedDraftAvatar(
                                        prevUploaded,
                                        workingItems.map((it, i) =>
                                            i === idx ? { ...it, avatarId: newId } : it
                                        )
                                    );
                                    return newId;
                                },
                                onRemoveAvatar: () => {
                                    setClearedDeferredIndices((prev) => {
                                        const next = new Set(prev);
                                        next.add(idx);
                                        return next;
                                    });
                                    const prevUploaded = item.avatarId;
                                    updateWorkingItem(idx, (cur) => ({
                                        ...cur,
                                        avatarId: '',
                                    }));
                                    releaseReplacedDraftAvatar(
                                        prevUploaded,
                                        workingItems.map((it, i) =>
                                            i === idx ? { ...it, avatarId: '' } : it
                                        )
                                    );
                                },
                            }}
                            nameInvalid={nameErrorIndices.has(idx)}
                            nameInputRef={(el) => {
                                nameInputRefs.current[idx] = el;
                            }}
                            nameInputClassName="da-archive-name-input"
                            aliasesInputClassName="da-archive-aliases-input"
                            descTextareaClassName="da-archive-desc-input"
                            triggerInputClassName="da-archive-trigger-input"
                            partTextareaClassName="da-archive-part-textarea"
                            expandPartsByDefault
                            onChangeField={(field, nextVal) => {
                                if (field === 'name') {
                                    setNameErrorIndices((prev) => {
                                        if (!prev.has(idx)) return prev;
                                        const next = new Set(prev);
                                        next.delete(idx);
                                        return next;
                                    });
                                }
                                updateWorkingItem(
                                    idx,
                                    (cur) => ({ ...cur, [field]: nextVal }),
                                    field === 'name'
                                );
                            }}
                            onChangePart={(partKey, nextVal) => {
                                updateWorkingItem(idx, (cur) => ({
                                    ...cur,
                                    parts: { ...cur.parts, [partKey]: nextVal },
                                }));
                            }}
                            onPartsValidationChange={(errs) => {
                                livePartErrorsRef.current[idx] = errs;
                            }}
                            boundOutfitsCard={
                                isChar ? (
                                    <CardView
                                        title={ARCHIVE_CONFIRM_UI.boundOutfitsCard.title}
                                        subtitle={ARCHIVE_CONFIRM_UI.boundOutfitsCard.subtitle}
                                    >
                                        <div className="da-archive-meta-card-body">
                                            <div className="da-material-single-field">
                                                <label className="da-material-compact-label">
                                                    {ARCHIVE_CONFIRM_UI.boundOutfitsCard.fieldLabel}
                                                </label>
                                                <TextInputControl
                                                    value={outfitRefInputs[idx] ?? ''}
                                                    inputClassName="da-material-title-input da-archive-outfits-input"
                                                    placeholder={
                                                        ARCHIVE_CONFIRM_UI.boundOutfitsCard
                                                            .placeholder
                                                    }
                                                    onChange={(rawVal) => {
                                                        setOutfitRefInputs((prev) =>
                                                            prev.map((v, i) =>
                                                                i === idx ? rawVal : v
                                                            )
                                                        );
                                                        updateWorkingItem(idx, (cur) => ({
                                                            ...cur,
                                                            boundOutfitIds:
                                                                parseOutfitRefList(rawVal),
                                                        }));
                                                    }}
                                                />
                                            </div>
                                        </div>
                                    </CardView>
                                ) : undefined
                            }
                        />
                    </div>
                );
            })}
        </ModalShell>
    );
}

/**
 * 弹出角色与服装档案即时确认对话框。
 *
 * @param options 弹窗配置项
 * @returns 资源释放句柄
 */
export const openArchiveConfirmModal = createSingletonModal<ArchiveConfirmModalOptions>({
    canOpen: (options) => Array.isArray(options.items) && options.items.length > 0,
    render: (options, controls) => {
        const store = options.store ?? settingsStore;
        const hasSessionTarget = store.sessionMaterials.hasHostMetadataBacking();
        return (
            <ArchiveConfirmView
                initialItems={options.items}
                store={store}
                hasSessionTarget={hasSessionTarget}
                defaultAlsoExportGlobal={options.defaultAlsoExportGlobal}
                deferredAvatarBlob={options.deferredAvatarBlob}
                onConfirmed={options.onConfirmed}
                onClose={() => controls.close(true)}
            />
        );
    },
});
