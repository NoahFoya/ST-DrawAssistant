/**
 * 素材管理 - 当前会话启用设置与双向同步子面板。
 */

import type { VNode } from 'preact';
import type { Signal } from '@preact/signals';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    OutfitPresetData,
    SessionMaterialState,
} from '@types';
import {
    BadgeView,
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SegmentedControlView,
    SwitchControl,
} from '../../framework';
import type { PresetController } from '../../state';
import { isHostContextAvailable } from '../../../host';
import { matchesOutfitId, splitKeywordTokens } from '../../../pipeline/material-definitions';
import {
    resolveEffectiveSessionMaterials,
    sessionMaterialStore,
    type ResolvedSessionMaterialItem,
} from '../../../store';

export interface ActivationPanelProps {
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    sessionMaterialSignal: Signal<SessionMaterialState>;
    onUpdateSessionConfig: (patch: {
        scanDepth?: number;
        includeBoundOutfits?: boolean;
    }) => void;
    onUpdateSessionRule: (
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ) => void;
    onPullGlobalToSession: (kind: 'character' | 'outfit', globalId: string) => void;
    onPushSessionToGlobal: (
        kind: 'character' | 'outfit',
        sessionId: string,
        mode?: 'overwrite' | 'save_as_new'
    ) => void;
    onDeleteSessionOnly: (kind: 'character' | 'outfit', sessionId: string) => Promise<void>;
    onSyncAllGlobalsToSession: (options?: {
        enableMissing?: boolean;
        refreshOverrides?: boolean;
    }) => void;
}

interface ActivationListCardProps<T> {
    kind: 'character' | 'outfit';
    title: string;
    subtitle: string;
    emptyText: string;
    entries: ResolvedSessionMaterialItem<T>[];
    extraMetaForItem?: (entry: ResolvedSessionMaterialItem<T>) => string | null;
    footerHint?: string;
    onUpdateRule: ActivationPanelProps['onUpdateSessionRule'];
    onPullGlobalToSession: ActivationPanelProps['onPullGlobalToSession'];
    onPushSessionToGlobal: ActivationPanelProps['onPushSessionToGlobal'];
    onDeleteSessionOnly: ActivationPanelProps['onDeleteSessionOnly'];
}

function renderOriginBadge(origin: ResolvedSessionMaterialItem<unknown>['origin']): VNode | null {
    if (origin === 'override') {
        return <BadgeView variant="info" text="会话已改" />;
    }
    if (origin === 'session') {
        return <BadgeView variant="primary" text="会话独占" />;
    }
    return null;
}

function ActivationListCard<T extends { aliases?: string }>(
    props: ActivationListCardProps<T>
): VNode {
    const {
        kind,
        title,
        subtitle,
        emptyText,
        entries,
        extraMetaForItem,
        footerHint,
        onUpdateRule,
        onPullGlobalToSession,
        onPushSessionToGlobal,
        onDeleteSessionOnly,
    } = props;

    return (
        <CardView className="da-card--padded" title={title} subtitle={subtitle}>
            {entries.length === 0 ? (
                <div className="da-empty-hint da-empty-hint--compact">{emptyText}</div>
            ) : (
                <div className="da-activation-list">
                    {entries.map((entry) => {
                        const enabled = Boolean(entry.rule?.enabled);
                        const triggerMode: ActivationTriggerMode =
                            entry.rule?.triggerMode === 'always' ? 'always' : 'keyword';
                        const aliases = splitKeywordTokens(entry.item.data?.aliases);
                        const extraMeta = extraMetaForItem?.(entry);

                        return (
                            <div key={`${entry.origin}:${entry.id}`} className="da-activation-item-block">
                                <div className="da-activation-row">
                                    <div className="da-activation-row__left">
                                        <SwitchControl
                                            value={enabled}
                                            onChange={(checked) =>
                                                onUpdateRule(kind, entry.id, {
                                                    enabled: checked,
                                                    triggerMode,
                                                })
                                            }
                                        />
                                        <span className="da-activation-name">
                                            {entry.item.name || '(未命名)'}
                                            {aliases.length > 0 && (
                                                <span className="da-activation-aliases">
                                                    {' '}
                                                    ({aliases.join(' / ')})
                                                </span>
                                            )}
                                        </span>
                                        {renderOriginBadge(entry.origin)}
                                        {extraMeta && (
                                            <span className="da-activation-meta-note">{extraMeta}</span>
                                        )}
                                    </div>

                                    <div className="da-activation-row__right">
                                        <SegmentedControlView
                                            size="sm"
                                            value={triggerMode}
                                            options={[
                                                { value: 'keyword', label: '关键词' },
                                                { value: 'always', label: '常驻' },
                                            ]}
                                            onChange={(val) =>
                                                onUpdateRule(kind, entry.id, {
                                                    triggerMode:
                                                        val === 'always' ? 'always' : 'keyword',
                                                })
                                            }
                                        />

                                        {(entry.origin === 'override' || entry.origin === 'session') && (
                                            <div className="da-activation-row__actions">
                                                {entry.origin === 'override' && (
                                                    <>
                                                        <ButtonControl
                                                            size="sm"
                                                            variant="ghost"
                                                            label="写回全局"
                                                            tooltip="将当前会话中对此档案的改动同步覆盖到全局素材库"
                                                            onClick={() =>
                                                                onPushSessionToGlobal(
                                                                    kind,
                                                                    entry.id,
                                                                    'overwrite'
                                                                )
                                                            }
                                                        />
                                                        <ButtonControl
                                                            size="sm"
                                                            variant="ghost"
                                                            label="拉取全局"
                                                            tooltip="放弃当前会话覆写，重新拉取全局素材库最新基线"
                                                            onClick={() =>
                                                                onPullGlobalToSession(kind, entry.id)
                                                            }
                                                        />
                                                    </>
                                                )}

                                                {entry.origin === 'session' && (
                                                    <>
                                                        {entry.syncMeta?.globalId ? (
                                                            <ButtonControl
                                                                size="sm"
                                                                variant="ghost"
                                                                label="同步至全局"
                                                                tooltip="将该会话档案写回关联的全局档案；若原全局档案已删除则会重新建档"
                                                                onClick={() =>
                                                                    onPushSessionToGlobal(
                                                                        kind,
                                                                        entry.id,
                                                                        'overwrite'
                                                                    )
                                                                }
                                                            />
                                                        ) : (
                                                            <ButtonControl
                                                                size="sm"
                                                                variant="ghost"
                                                                label="加入全局"
                                                                tooltip="将该会话独占档案保存到全局素材库，便于后续其他聊天复用"
                                                                onClick={() =>
                                                                    onPushSessionToGlobal(
                                                                        kind,
                                                                        entry.id,
                                                                        'save_as_new'
                                                                    )
                                                                }
                                                            />
                                                        )}
                                                        <ButtonControl
                                                            size="sm"
                                                            variant="danger"
                                                            label="移除"
                                                            tooltip="仅从当前聊天会话中移除此独占档案，不影响其他聊天"
                                                            onClick={() =>
                                                                onDeleteSessionOnly(kind, entry.id)
                                                            }
                                                        />
                                                    </>
                                                )}
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
            {footerHint && <div className="da-activation-bound-hint">{footerHint}</div>}
        </CardView>
    );
}

export function ActivationPanel(props: ActivationPanelProps): VNode {
    const {
        charController,
        outfitController,
        sessionMaterialSignal,
        onUpdateSessionConfig,
        onUpdateSessionRule,
        onPullGlobalToSession,
        onPushSessionToGlobal,
        onDeleteSessionOnly,
        onSyncAllGlobalsToSession,
    } = props;

    const sessionState = sessionMaterialSignal.value;
    const globalCharacters = charController.presets.value;
    const globalOutfits = outfitController.presets.value;
    const resolved = resolveEffectiveSessionMaterials({
        globalCharacters,
        globalOutfits,
        sessionState,
    });

    const inHost = isHostContextAvailable();
    const hasHostMetadata = sessionMaterialStore.hasHostMetadataBacking();
    const activeChatId = sessionMaterialStore.getActiveChatId();
    const statusBadge = hasHostMetadata
        ? { variant: 'success' as const, text: '当前聊天已隔离绑定' }
        : inHost
          ? {
                variant: 'warning' as const,
                text: activeChatId ? '宿主缺少元数据（暂存内存）' : '未打开聊天（暂存内存）',
            }
          : { variant: 'neutral' as const, text: '本地会话隔离' };
    const overrideCount =
        resolved.characters.filter((c) => c.origin === 'override').length +
        resolved.outfits.filter((o) => o.origin === 'override').length;
    const sessionOnlyCount =
        resolved.characters.filter((c) => c.origin === 'session').length +
        resolved.outfits.filter((o) => o.origin === 'session').length;

    const includeBoundOutfits = sessionState.includeBoundOutfits !== false;
    const allBoundOutfitIds: string[] = [];
    for (const c of resolved.characters) {
        for (const bid of c.item.data?.boundOutfitIds || []) {
            if (bid && bid.trim()) {
                allBoundOutfitIds.push(bid.trim());
            }
        }
    }
    const isBoundOutfit = (entry: ResolvedSessionMaterialItem<OutfitPresetData>): boolean =>
        matchesOutfitId(allBoundOutfitIds, entry.id);

    const visibleOutfits = includeBoundOutfits
        ? resolved.outfits.filter((o) => !isBoundOutfit(o))
        : resolved.outfits;
    const hiddenBoundCount = includeBoundOutfits
        ? resolved.outfits.length - visibleOutfits.length
        : 0;

    return (
        <div className="da-material-subpanel">
            <CardView
                title="当前会话启用设置"
                subtitle="启用规则与会话衍生档案直接保存在当前聊天的酒馆元数据中，切换或删除聊天自动跟随隔离。"
                titleBadges={
                    <>
                        <BadgeView variant={statusBadge.variant} text={statusBadge.text} />
                        {overrideCount > 0 && (
                            <BadgeView variant="info" text={`会话已改 ${overrideCount}`} />
                        )}
                        {sessionOnlyCount > 0 && (
                            <BadgeView variant="primary" text={`会话独占 ${sessionOnlyCount}`} />
                        )}
                    </>
                }
                actions={
                    <div className="da-activation-sync-bar">
                        <ButtonControl
                            size="sm"
                            variant="secondary"
                            label="同步全局新增"
                            tooltip="将全局素材库中尚未加入本会话的角色与服装按关键词触发纳入当前会话；已修改项保持不变"
                            onClick={() =>
                                onSyncAllGlobalsToSession({
                                    enableMissing: true,
                                    refreshOverrides: false,
                                })
                            }
                        />
                    </div>
                }
            >
                <FormFieldView
                    label="扫描近 N 层对话"
                    width="w-120"
                    tooltip="设置触发「关键词」时向前检索最近几层对话消息。设为 0 表示仅注入设为「常驻」的角色与服装。"
                >
                    <NumberInputControl
                        value={sessionState.scanDepth ?? 2}
                        min={0}
                        max={100}
                        step={1}
                        onChange={(val) => onUpdateSessionConfig({ scanDepth: val })}
                    />
                </FormFieldView>

                <FormFieldView
                    label="角色关联服装同生共启"
                    width="w-toggle"
                    tooltip="开启后，当某个角色在本会话触发注入时，该角色绑定的专属服装档案也会自动随角色一并注入。"
                >
                    <SwitchControl
                        value={includeBoundOutfits}
                        onChange={(checked) =>
                            onUpdateSessionConfig({ includeBoundOutfits: checked })
                        }
                    />
                </FormFieldView>
            </CardView>

            <ActivationListCard
                kind="character"
                title="角色启用列表"
                subtitle="选择在本会话中参与上下文识别或常驻注入的角色；支持会话修改写回全局或拉取全局覆盖。"
                emptyText="当前还没有角色档案，请先在「角色管理」子页签创建、提取或导入角色。"
                entries={resolved.characters}
                extraMetaForItem={(entry) => {
                    const count = entry.item.data?.boundOutfitIds?.length ?? 0;
                    return count > 0 ? `绑定 ${count} 套服装` : null;
                }}
                onUpdateRule={onUpdateSessionRule}
                onPullGlobalToSession={onPullGlobalToSession}
                onPushSessionToGlobal={onPushSessionToGlobal}
                onDeleteSessionOnly={onDeleteSessionOnly}
            />

            <ActivationListCard
                kind="outfit"
                title={includeBoundOutfits ? '通用服装启用列表' : '全部服装启用列表'}
                subtitle={
                    includeBoundOutfits
                        ? '已绑定至具体角色的专属服装将随角色一并启用；此处仅管理未绑定角色的通用服装。'
                        : '当前已关闭「角色关联服装同生共启」，所有服装均可在此独立控制在本会话的启用与同步。'
                }
                emptyText={
                    resolved.outfits.length === 0
                        ? '当前还没有服装档案，请先在「服装管理」子页签创建、提取或导入服装。'
                        : '全部服装均已绑定到具体角色，将随对应角色在聊天中被触发或常驻启用。'
                }
                entries={visibleOutfits}
                extraMetaForItem={(entry) =>
                    !includeBoundOutfits && isBoundOutfit(entry) ? '已绑定角色' : null
                }
                footerHint={
                    hiddenBoundCount > 0
                        ? `另有 ${hiddenBoundCount} 套角色绑定专属服装将随所属角色同步触发；如需单独开关，可关闭上方「角色关联服装同生共启」。`
                        : undefined
                }
                onUpdateRule={onUpdateSessionRule}
                onPullGlobalToSession={onPullGlobalToSession}
                onPushSessionToGlobal={onPushSessionToGlobal}
                onDeleteSessionOnly={onDeleteSessionOnly}
            />
        </div>
    );
}
