/**
 * 素材管理 - 角色管理子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type {
    CharacterPresetData,
    OutfitPresetData,
    CharacterPartKey,
    PresetItem,
} from '@types';
import {
    CardView,
    ButtonControl,
    SelectControl,
} from '../../framework';
import { PresetToolbar, type PresetActionType } from '../../composite';
import type { PresetController } from '../../state';
import {
    CHARACTER_PART_DEFS,
    normalizeCharacterData,
    computeCharacterTokenStats,
    matchesOutfitId,
} from '../../../pipeline/material-definitions';
import { ICONS } from '../../components/icons';
import {
    CHAR_PART_GROUPS,
    AvatarBox,
    MaterialPartsManager,
} from './material-types';

export interface CharacterPanelProps {
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    avatarUrlsSignal: Signal<Record<string, string>>;
    charGroupExpanded: Signal<Record<string, boolean>>;
    selectedOutfitToBind: Signal<string>;
    onAction: (action: PresetActionType, id?: string) => Promise<boolean>;
    onImportFiles?: (files: File[]) => void;
    onUploadAvatar: (file: File) => Promise<string>;
    onRemoveAvatar: () => void;
    onEnsureAvatarLoaded: (avatarId: string) => void;
    onPartsValidationChange?: (errors: Record<string, string>) => void;
}

export function CharacterPanel(props: CharacterPanelProps): VNode {
    const {
        charController,
        outfitController,
        avatarUrlsSignal,
        charGroupExpanded,
        selectedOutfitToBind,
        onAction,
        onImportFiles,
        onUploadAvatar,
        onRemoveAvatar,
        onEnsureAvatarLoaded,
        onPartsValidationChange,
    } = props;

    const activeId = charController.activePresetId.value;
    const rawDraft = charController.draftConfig.value;
    const draft = normalizeCharacterData(rawDraft);
    const isDirty = charController.isDirty.value;
    const dirtySet = charController.dirtyFields.value;

    const allOutfits = outfitController.presets.value;
    const boundIds = draft.boundOutfitIds;

    const isOutfitBound = (outfit: PresetItem<OutfitPresetData>): boolean =>
        matchesOutfitId(boundIds, outfit.id);

    const unboundOutfits = allOutfits.filter((o) => !isOutfitBound(o));
    const effectiveOutfitToAdd = unboundOutfits.some(
        (o) => o.id === selectedOutfitToBind.value
    )
        ? selectedOutfitToBind.value
        : unboundOutfits[0]?.id || '';

    const handleAddBoundOutfit = () => {
        if (!effectiveOutfitToAdd || boundIds.includes(effectiveOutfitToAdd)) return;
        charController.updateDraft('boundOutfitIds', [
            ...boundIds,
            effectiveOutfitToAdd,
        ]);
        selectedOutfitToBind.value = '';
    };

    const handleRemoveBoundOutfit = (refToRemove: string) => {
        charController.updateDraft(
            'boundOutfitIds',
            boundIds.filter((id) => id !== refToRemove)
        );
    };

    const invalidBoundCount = boundIds.filter(
        (refId) => !allOutfits.some((o) => o.id === refId.trim())
    ).length;

    const handleCleanInvalidBoundOutfits = () => {
        const validBoundIds = boundIds.filter((refId) =>
            allOutfits.some((o) => o.id === refId.trim())
        );
        charController.updateDraft('boundOutfitIds', validBoundIds);
    };

    const updatePart = (partKey: CharacterPartKey, val: string) => {
        charController.updateDraft('parts', {
            ...draft.parts,
            [partKey]: val,
        });
    };

    const tokenStats = computeCharacterTokenStats(draft);

    return (
        <div className="da-material-subpanel">
            <div className="da-material-preset-bar">
                <PresetToolbar
                    presets={charController.toolbarItems.value}
                    activePresetId={activeId}
                    dirty={isDirty}
                    onAction={(action, id) => onAction(action, id)}
                    onImportFiles={onImportFiles}
                />
            </div>

            {/* 1. 基本属性卡片 */}
            <CardView title="基本属性" dirty={isDirty}>
                <div className="da-material-identity-layout">
                    {/* 第一行：居中紧凑参考图 (3:4 比例，缩小尺寸居顶居中) */}
                    <div className="da-material-avatar-center-wrap">
                        <AvatarBox
                            kind="character"
                            avatarId={draft.avatarId}
                            displayTitle={draft.name}
                            avatarUrl={draft.avatarId ? avatarUrlsSignal.value[draft.avatarId] || '' : ''}
                            onUploadAvatar={onUploadAvatar}
                            onRemoveAvatar={onRemoveAvatar}
                            onEnsureAvatarLoaded={onEnsureAvatarLoaded}
                        />
                    </div>

                    {/* 第二行：名称与别名并排 */}
                    <div className="da-material-identity-row-2">
                        <div className="da-material-single-field">
                            <label className="da-material-compact-label">
                                名称 <span className="da-required-mark">*</span>
                            </label>
                            <input
                                type="text"
                                className="da-input da-material-title-input da-char-name-input"
                                value={draft.name}
                                placeholder="例如: 爱丽丝"
                                onInput={(e) =>
                                    charController.updateDraft(
                                        'name',
                                        (e.currentTarget as HTMLInputElement).value
                                    )
                                }
                            />
                        </div>

                        <div className="da-material-single-field">
                            <label className="da-material-compact-label">
                                别名 (以 | 分隔)
                            </label>
                            <input
                                type="text"
                                className="da-input da-material-title-input da-char-aliases-input"
                                value={draft.aliases}
                                placeholder="以 | 分隔，例如: alice|爱丽丝"
                                onInput={(e) =>
                                    charController.updateDraft(
                                        'aliases',
                                        (e.currentTarget as HTMLInputElement).value
                                    )
                                }
                            />
                        </div>
                    </div>

                    {/* 第三行：角色描述全宽 */}
                    <div className="da-material-single-field">
                        <label className="da-material-compact-label">角色描述</label>
                        <textarea
                            className="da-char-description-textarea"
                            value={draft.description}
                            placeholder="填写角色性格背景、外貌气质与剧情定位，会随素材通道发给 AI 参考..."
                            onInput={(e) =>
                                charController.updateDraft(
                                    'description',
                                    (e.currentTarget as HTMLTextAreaElement).value
                                )
                            }
                        />
                    </div>
                </div>
            </CardView>

            {/* 2. 绘画标签卡片 (按头部与外貌、上身与躯干、下身与局部自然分组) */}
            <CardView
                title="绘画标签"
                tooltip="各部位支持 通用tags|[covered]tags|[exposed]tags|[nude]tags 状态分层格式：\n- 最左侧无前缀为全状态共用的通用 Tags；\n- [covered]（被遮蔽状态，不含服装）/ [exposed] / [nude] 各自独立，调用 $名称-宏-状态$ 时按需展开。"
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
                    {/* 角色专属触发词置顶全宽 */}
                    <div className="da-material-single-field">
                        <div className="da-material-compact-label-row">
                            <label className="da-material-compact-label">角色触发词 (Trigger Tags)</label>
                            <span
                                className="da-help-icon"
                                data-tooltip="若为动漫/游戏等知名角色，填写模型认识的角色与作品标签（如 hatsune_miku, vocaloid）或专用触发词；原创角色没有专属触发词时留空即可，生图会以下方外貌细节为准。"
                                role="button"
                                tabIndex={0}
                                aria-label="查看角色触发词填写规范"
                            >
                                ?
                            </span>
                        </div>
                        <input
                            type="text"
                            className="da-input da-material-title-input da-char-trigger-input da-material-tag-input"
                            value={draft.trigger}
                            placeholder="例如: hatsune_miku, vocaloid（原创角色无需专属标签，留空即可）"
                            onInput={(e) =>
                                charController.updateDraft(
                                    'trigger',
                                    (e.currentTarget as HTMLInputElement).value
                                )
                            }
                        />
                    </div>

                    {/* 角色部位分层管理与 3 组自然折叠面板 */}
                    <MaterialPartsManager
                        kind="character"
                        groups={CHAR_PART_GROUPS}
                        defs={CHARACTER_PART_DEFS}
                        parts={draft.parts}
                        expandedSignal={charGroupExpanded}
                        dirtySet={dirtySet}
                        onChangePart={updatePart}
                        onValidationChange={onPartsValidationChange}
                    />
                </div>
            </CardView>

            {/* 3. 专属服装卡片 */}
            <CardView title={`专属服装 (${boundIds.length} 套)`}>
                <div className="da-character-outfits-section">
                    <div className="da-char-outfit-toolbar">
                        <div className="da-char-outfit-toolbar__left">
                            <label className="da-char-outfit-toolbar__label">可用服装：</label>
                            <SelectControl
                                className="da-char-outfit-select"
                                disabled={unboundOutfits.length === 0}
                                isPlaceholder={unboundOutfits.length === 0}
                                value={effectiveOutfitToAdd}
                                onChange={(val) => {
                                    selectedOutfitToBind.value = val;
                                }}
                                options={
                                    unboundOutfits.length === 0
                                        ? [
                                              {
                                                  value: '',
                                                  label:
                                                      allOutfits.length === 0
                                                          ? '服装库暂无可用服装'
                                                          : '已添加全部可用服装',
                                              },
                                          ]
                                        : unboundOutfits.map((o) => ({
                                              value: o.id,
                                              label: o.data?.name || o.name,
                                          }))
                                }
                            />
                        </div>
                        <div className="da-char-outfit-toolbar__actions">
                            <ButtonControl
                                label="添加服装"
                                variant="secondary"
                                size="sm"
                                disabled={!effectiveOutfitToAdd}
                                onClick={handleAddBoundOutfit}
                            />
                            {invalidBoundCount > 0 && (
                                <ButtonControl
                                    label={`清理失效服装 (${invalidBoundCount})`}
                                    variant="danger"
                                    size="sm"
                                    onClick={handleCleanInvalidBoundOutfits}
                                />
                            )}
                        </div>
                    </div>

                    <div className="da-char-outfit-list">
                        {boundIds.length === 0 ? (
                            <div className="da-empty-hint">
                                暂未添加专属服装
                            </div>
                        ) : (
                            boundIds.map((refId) => {
                                const outfitPreset = allOutfits.find(
                                    (o) => o.id === refId.trim()
                                );
                                const isValid = Boolean(outfitPreset);
                                const displayName = outfitPreset
                                    ? outfitPreset.data?.name || outfitPreset.name
                                    : refId;
                                const description = outfitPreset?.data?.description || '';

                                return (
                                    <div
                                        key={refId}
                                        className={`da-char-outfit-card ${
                                            isValid ? 'is-valid' : 'is-invalid'
                                        }`}
                                    >
                                        <div className="da-char-outfit-card__info">
                                            <span className="da-char-outfit-card__name">
                                                {displayName}
                                            </span>
                                            {!isValid && (
                                                <span
                                                    className="da-status-badge da-status-badge--invalid"
                                                    title="引用的服装在服装库中不存在"
                                                >
                                                    失效
                                                </span>
                                            )}
                                            {description && (
                                                <span className="da-char-outfit-card__description">
                                                    {description}
                                                </span>
                                            )}
                                        </div>
                                        <button
                                            type="button"
                                            className="da-wi-icon-btn da-wi-icon-btn--danger"
                                            title="移除此服装"
                                            onClick={() => handleRemoveBoundOutfit(refId)}
                                            dangerouslySetInnerHTML={{ __html: ICONS.trash }}
                                        />
                                    </div>
                                );
                            })
                        )}
                    </div>
                </div>
            </CardView>
        </div>
    );
}
