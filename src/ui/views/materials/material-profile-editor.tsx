/**
 * 角色/服装档案通用编辑视图 (`MaterialProfileEditor`) 与绑定服装选择器 (`BoundOutfitsSelectorCard`)。
 *
 * @remarks
 * 统一「角色管理」「服装管理」「会话档案编辑弹窗」与「楼层提取确认弹窗」的表单结构、标签联想与按钮规格：
 * 1. 基本属性卡片：可选 3:4 参考图、名称（含必填星标与 .is-invalid）、别名与统一描述文本域；
 * 2. 绘画标签卡片：触发词、实时 Token 估算与 `MaterialPartsManager` 多层部位编辑；
 * 3. 在编辑器根容器统一绑定/释放 `bindDelegatedTagAutocomplete(..., { mode: 'lexicon-only' })`，消除多处重复注册；
 * 4. 绑定服装管理复用统一的 `ButtonControl`（`variant="danger" size="sm" className="da-btn--icon"`）。
 */

import type { ComponentChildren, Ref, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import type { Signal } from '@preact/signals';
import type {
    CharacterPartKey,
    CharacterPresetData,
    OutfitPartKey,
    OutfitPresetData,
    PresetItem,
} from '@types';
import {
    CHAR_PART_GROUPS,
    CHARACTER_PART_DEFS,
    OUTFIT_PART_DEFS,
    OUTFIT_PART_GROUPS,
    matchesOutfitId,
} from '../../../domain';
import {
    computeCharacterTokenStats,
    computeOutfitTokenStats,
} from '../../../pipeline/material-definitions';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';
import { bindDelegatedTagAutocomplete } from '../../composite/tag-autocomplete';
import {
    ButtonControl,
    CardView,
    SelectControl,
    TextInputControl,
    TextareaControl,
} from '../../framework';
import {
    AvatarBox,
    MaterialPartsManager,
} from './material-types';

const PROFILE_EDITOR_UI = uiCatalog.promptsAndMaterials.materialsTab.profileEditor;

export interface MaterialProfileDraftFields {
    readonly name: string;
    readonly aliases: string;
    readonly description: string;
    readonly trigger: string;
    readonly avatarId?: string;
    readonly parts: Record<string, string>;
}

export interface MaterialProfileAvatarConfig {
    readonly avatarId: string;
    readonly displayTitle: string;
    readonly avatarUrl: string;
    readonly onUploadAvatar: (file: File) => Promise<string>;
    readonly onRemoveAvatar: () => void;
    readonly onEnsureAvatarLoaded?: (avatarId: string) => void;
    readonly onVisionGenerate?: () => void;
}

export interface MaterialProfileEditorProps {
    readonly kind: 'character' | 'outfit';
    readonly draft: MaterialProfileDraftFields;
    readonly dirtySet?: Set<string>;
    readonly basicCardDirty?: boolean;
    readonly tagsCardDirty?: boolean;
    readonly nameInvalid?: boolean;
    readonly nameInputRef?: Ref<HTMLInputElement>;
    readonly nameInputClassName?: string;
    readonly aliasesInputClassName?: string;
    readonly descTextareaClassName?: string;
    readonly triggerInputClassName?: string;
    readonly partTextareaClassName?: string;
    readonly avatar?: MaterialProfileAvatarConfig;
    readonly groupExpandedSignal?: Signal<Record<string, boolean>>;
    readonly expandPartsByDefault?: boolean;
    readonly onChangeField: (
        field: 'name' | 'aliases' | 'description' | 'trigger',
        value: string
    ) => void;
    readonly onChangePart: (partKey: string, value: string) => void;
    readonly onPartsValidationChange?: (errors: Record<string, string>) => void;
    readonly boundOutfitsCard?: ComponentChildren;
    readonly className?: string;
}

/**
 * 共享角色/服装档案核心表单编辑区（基本属性 + 绘画标签 + 可选绑定服装卡）。
 */
export function MaterialProfileEditor(props: MaterialProfileEditorProps): VNode {
    const {
        kind,
        draft,
        dirtySet,
        basicCardDirty,
        tagsCardDirty,
        nameInvalid,
        nameInputRef,
        nameInputClassName,
        aliasesInputClassName,
        descTextareaClassName,
        triggerInputClassName,
        partTextareaClassName,
        avatar,
        groupExpandedSignal,
        expandPartsByDefault,
        onChangeField,
        onChangePart,
        onPartsValidationChange,
        boundOutfitsCard,
        className,
    } = props;

    const isChar = kind === 'character';
    const editorRef = useRef<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
        const el = editorRef.current;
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

    const tokenStats = isChar
        ? computeCharacterTokenStats({
              name: draft.name,
              trigger: draft.trigger,
              parts: draft.parts as CharacterPresetData['parts'],
          })
        : computeOutfitTokenStats({
              name: draft.name,
              trigger: draft.trigger,
              parts: draft.parts as OutfitPresetData['parts'],
          });

    const resolvedBasicDirty =
        basicCardDirty ??
        Boolean(
            dirtySet &&
                (dirtySet.has('name') ||
                    dirtySet.has('aliases') ||
                    dirtySet.has('description') ||
                    dirtySet.has('avatarId'))
        );

    const hasDirtyPart = Boolean(
        dirtySet &&
            Array.from(dirtySet).some((key) => key === 'parts' || key.startsWith('parts.'))
    );
    const resolvedTagsDirty =
        tagsCardDirty ?? Boolean(dirtySet?.has('trigger') || hasDirtyPart);

    const rootClasses = ['da-material-profile-editor', 'da-material-subpanel', className || '']
        .filter(Boolean)
        .join(' ');

    const identityLayoutClasses = [
        'da-material-identity-layout',
        avatar ? '' : 'da-material-identity-layout--no-avatar',
    ]
        .filter(Boolean)
        .join(' ');

    const descClasses = ['da-material-description-textarea', descTextareaClassName || '']
        .filter(Boolean)
        .join(' ');

    return (
        <div ref={editorRef} className={rootClasses}>
            {/* 1. 基本属性卡片 */}
            <CardView
                title={PROFILE_EDITOR_UI.basicCard.title}
                subtitle={
                    isChar
                        ? PROFILE_EDITOR_UI.basicCard.characterSubtitle
                        : PROFILE_EDITOR_UI.basicCard.outfitSubtitle
                }
                dirty={resolvedBasicDirty}
            >
                <div className={identityLayoutClasses}>
                    {avatar && (
                        <div className="da-material-avatar-center-wrap">
                            <AvatarBox
                                kind={kind}
                                avatarId={avatar.avatarId}
                                displayTitle={avatar.displayTitle}
                                avatarUrl={avatar.avatarUrl}
                                onUploadAvatar={avatar.onUploadAvatar}
                                onRemoveAvatar={avatar.onRemoveAvatar}
                                onEnsureAvatarLoaded={avatar.onEnsureAvatarLoaded}
                            />
                            {avatar.onVisionGenerate && (
                                <ButtonControl
                                    size="sm"
                                    variant="secondary"
                                    icon="sparkles"
                                    label={PROFILE_EDITOR_UI.basicCard.avatarVisionBtn}
                                    tooltip={PROFILE_EDITOR_UI.basicCard.avatarVisionTooltip}
                                    className="da-material-avatar-vision-btn"
                                    onClick={avatar.onVisionGenerate}
                                />
                            )}
                        </div>
                    )}

                    <div className="da-material-identity-row-2">
                        <div className="da-material-single-field">
                            <label className="da-material-compact-label">
                                {PROFILE_EDITOR_UI.basicCard.nameLabel} <span className="da-required-mark">*</span>
                            </label>
                            <TextInputControl
                                value={draft.name}
                                dirty={Boolean(dirtySet?.has('name'))}
                                invalid={nameInvalid}
                                inputRef={nameInputRef}
                                inputClassName={[
                                    'da-material-title-input',
                                    nameInputClassName || '',
                                ]
                                    .filter(Boolean)
                                    .join(' ')}
                                placeholder={
                                    isChar
                                        ? PROFILE_EDITOR_UI.basicCard.characterNamePlaceholder
                                        : PROFILE_EDITOR_UI.basicCard.outfitNamePlaceholder
                                }
                                onChange={(val) => onChangeField('name', val)}
                            />
                        </div>

                        <div className="da-material-single-field">
                            <label className="da-material-compact-label">
                                {PROFILE_EDITOR_UI.basicCard.aliasesLabel}
                            </label>
                            <TextInputControl
                                value={draft.aliases}
                                dirty={Boolean(dirtySet?.has('aliases'))}
                                inputClassName={[
                                    'da-material-title-input',
                                    aliasesInputClassName || '',
                                ]
                                    .filter(Boolean)
                                    .join(' ')}
                                placeholder={
                                    isChar
                                        ? PROFILE_EDITOR_UI.basicCard.characterAliasesPlaceholder
                                        : PROFILE_EDITOR_UI.basicCard.outfitAliasesPlaceholder
                                }
                                onChange={(val) => onChangeField('aliases', val)}
                            />
                        </div>
                    </div>

                    <div className="da-material-single-field">
                        <label className="da-material-compact-label">
                            {isChar
                                ? PROFILE_EDITOR_UI.basicCard.characterDescLabel
                                : PROFILE_EDITOR_UI.basicCard.outfitDescLabel}
                        </label>
                        <TextareaControl
                            value={draft.description}
                            dirty={Boolean(dirtySet?.has('description'))}
                            className={descClasses}
                            rows={3}
                            placeholder={
                                isChar
                                    ? PROFILE_EDITOR_UI.basicCard.characterDescPlaceholder
                                    : PROFILE_EDITOR_UI.basicCard.outfitDescPlaceholder
                            }
                            onChange={(val) => onChangeField('description', val)}
                        />
                    </div>
                </div>
            </CardView>

            {/* 2. 绘画标签卡片 */}
            <CardView
                title={PROFILE_EDITOR_UI.tagsCard.title}
                subtitle={PROFILE_EDITOR_UI.tagsCard.subtitle}
                dirty={resolvedTagsDirty}
                tooltip={
                    isChar
                        ? PROFILE_EDITOR_UI.tagsCard.characterTooltip
                        : PROFILE_EDITOR_UI.tagsCard.outfitTooltip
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
                                {isChar
                                    ? PROFILE_EDITOR_UI.tagsCard.characterTriggerLabel
                                    : PROFILE_EDITOR_UI.tagsCard.outfitTriggerLabel}
                            </label>
                            <span
                                className="da-help-icon"
                                data-tooltip={
                                    isChar
                                        ? PROFILE_EDITOR_UI.tagsCard.characterTriggerTooltip
                                        : PROFILE_EDITOR_UI.tagsCard.outfitTriggerTooltip
                                }
                                role="button"
                                tabIndex={0}
                                aria-label={
                                    isChar
                                        ? PROFILE_EDITOR_UI.tagsCard.characterTriggerAriaLabel
                                        : PROFILE_EDITOR_UI.tagsCard.outfitTriggerAriaLabel
                                }
                            >
                                ?
                            </span>
                        </div>
                        <TextInputControl
                            value={draft.trigger || ''}
                            dirty={Boolean(dirtySet?.has('trigger'))}
                            inputClassName={[
                                'da-material-title-input',
                                'da-material-tag-input',
                                triggerInputClassName || '',
                            ]
                                .filter(Boolean)
                                .join(' ')}
                            placeholder={
                                isChar
                                    ? PROFILE_EDITOR_UI.tagsCard.characterTriggerPlaceholder
                                    : PROFILE_EDITOR_UI.tagsCard.outfitTriggerPlaceholder
                            }
                            onChange={(val) => onChangeField('trigger', val)}
                        />
                    </div>

                    {isChar ? (
                        <MaterialPartsManager<CharacterPartKey>
                            kind="character"
                            groups={CHAR_PART_GROUPS}
                            defs={CHARACTER_PART_DEFS}
                            parts={draft.parts as Record<CharacterPartKey, string>}
                            expandedSignal={groupExpandedSignal}
                            dirtySet={dirtySet}
                            expandAllByDefault={expandPartsByDefault}
                            extraTextareaClass={partTextareaClassName}
                            onChangePart={(key, val) => onChangePart(key, val)}
                            onValidationChange={onPartsValidationChange}
                        />
                    ) : (
                        <MaterialPartsManager<OutfitPartKey>
                            kind="outfit"
                            groups={OUTFIT_PART_GROUPS}
                            defs={OUTFIT_PART_DEFS}
                            parts={draft.parts as Record<OutfitPartKey, string>}
                            expandedSignal={groupExpandedSignal}
                            dirtySet={dirtySet}
                            expandAllByDefault={expandPartsByDefault}
                            extraTextareaClass={partTextareaClassName}
                            onChangePart={(key, val) => onChangePart(key, val)}
                            onValidationChange={onPartsValidationChange}
                        />
                    )}
                </div>
            </CardView>

            {boundOutfitsCard}
        </div>
    );
}

export interface BoundOutfitsSelectorCardProps {
    readonly title: string;
    readonly subtitle?: string;
    readonly selectLabel: string;
    readonly emptySelectLabel: string;
    readonly allBoundSelectLabel: string;
    readonly emptyListHint: string;
    readonly invalidBadgeText: string;
    readonly invalidBadgeTitle?: string;
    readonly boundIds: readonly string[];
    readonly availableOutfits: readonly PresetItem<OutfitPresetData>[];
    readonly selectedOutfitId: string;
    readonly dirty?: boolean;
    readonly onSelectOutfit: (id: string) => void;
    readonly onAddOutfit: (id: string) => void;
    readonly onRemoveOutfit: (refId: string) => void;
    readonly onCleanInvalidOutfits?: () => void;
}

/**
 * 共享角色绑定服装管理卡片（复用于全局角色管理与会话角色独立编辑弹窗）。
 */
export function BoundOutfitsSelectorCard(props: BoundOutfitsSelectorCardProps): VNode {
    const {
        title,
        subtitle,
        selectLabel,
        emptySelectLabel,
        allBoundSelectLabel,
        emptyListHint,
        invalidBadgeText,
        invalidBadgeTitle,
        boundIds,
        availableOutfits,
        selectedOutfitId,
        dirty,
        onSelectOutfit,
        onAddOutfit,
        onRemoveOutfit,
        onCleanInvalidOutfits,
    } = props;

    const unboundOutfits = availableOutfits.filter((o) => !matchesOutfitId(boundIds, o.id));
    const effectiveOutfitToAdd = unboundOutfits.some((o) => o.id === selectedOutfitId)
        ? selectedOutfitId
        : unboundOutfits[0]?.id || '';

    const invalidBoundCount = boundIds.filter(
        (refId) => !availableOutfits.some((o) => o.id === refId.trim())
    ).length;

    return (
        <CardView title={title} subtitle={subtitle} dirty={dirty}>
            <div className="da-character-outfits-section">
                <div className="da-char-outfit-toolbar">
                    <div className="da-char-outfit-toolbar__left">
                        <label className="da-char-outfit-toolbar__label">{selectLabel}</label>
                        <SelectControl
                            className="da-char-outfit-select"
                            disabled={unboundOutfits.length === 0}
                            isPlaceholder={unboundOutfits.length === 0}
                            value={effectiveOutfitToAdd}
                            onChange={onSelectOutfit}
                            options={
                                unboundOutfits.length === 0
                                    ? [
                                          {
                                              value: '',
                                              label:
                                                  availableOutfits.length === 0
                                                      ? emptySelectLabel
                                                      : allBoundSelectLabel,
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
                            label={PROFILE_EDITOR_UI.boundOutfitsCard.addButtonLabel}
                            variant="secondary"
                            size="sm"
                            disabled={!effectiveOutfitToAdd}
                            onClick={() => {
                                if (effectiveOutfitToAdd) {
                                    onAddOutfit(effectiveOutfitToAdd);
                                }
                            }}
                        />
                        {onCleanInvalidOutfits && invalidBoundCount > 0 && (
                            <ButtonControl
                                label={formatUiText(
                                    PROFILE_EDITOR_UI.boundOutfitsCard.cleanupButtonTemplate,
                                    { count: invalidBoundCount }
                                )}
                                variant="danger"
                                size="sm"
                                onClick={onCleanInvalidOutfits}
                            />
                        )}
                    </div>
                </div>

                <div className="da-char-outfit-list">
                    {boundIds.length === 0 ? (
                        <div className="da-empty-hint">{emptyListHint}</div>
                    ) : (
                        boundIds.map((refId) => {
                            const outfitPreset = availableOutfits.find(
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
                                                title={invalidBadgeTitle}
                                            >
                                                {invalidBadgeText}
                                            </span>
                                        )}
                                        {description && (
                                            <span className="da-char-outfit-card__description">
                                                {description}
                                            </span>
                                        )}
                                    </div>
                                    <ButtonControl
                                        variant="danger"
                                        size="sm"
                                        className="da-btn--icon"
                                        icon="trash"
                                        tooltip={PROFILE_EDITOR_UI.boundOutfitsCard.removeTooltip}
                                        ariaLabel={PROFILE_EDITOR_UI.boundOutfitsCard.removeTooltip}
                                        onClick={() => onRemoveOutfit(refId)}
                                    />
                                </div>
                            );
                        })
                    )}
                </div>
            </div>
        </CardView>
    );
}
