/**
 * 素材管理 - 当前聊天会话角色/服装启用与编辑面板。
 */

import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import type { Signal } from '@preact/signals';
import type {
    ActivationTriggerMode,
    CharacterPresetData,
    OutfitPresetData,
    PresetItem,
    SessionMaterialState,
} from '@types';
import {
    ButtonControl,
    CardView,
    FormFieldView,
    NumberInputControl,
    SelectControl,
    SegmentedControlView,
    SwitchControl,
} from '../../framework';
import type { PresetController } from '../../state';
import { splitKeywordTokens } from '../../../pipeline/material-definitions';
import { getResolvedSessionMaterials, type ResolvedSessionMaterialItem } from '../../../store';

export interface ActivationPanelProps {
    charController: PresetController<CharacterPresetData>;
    outfitController: PresetController<OutfitPresetData>;
    sessionMaterialSignal: Signal<SessionMaterialState>;
    hasActiveChat: boolean;
    onUpdateSessionConfig: (patch: { scanDepth?: number }) => void;
    onUpdateSessionRule: (
        kind: 'character' | 'outfit',
        materialId: string,
        patch: { enabled?: boolean; triggerMode?: ActivationTriggerMode }
    ) => void;
    onImportGlobalToSession: (kind: 'character' | 'outfit', globalId: string) => Promise<void> | void;
    onOpenSessionEditor: (
        kind: 'character' | 'outfit',
        mode: 'create' | 'edit',
        item?: PresetItem<CharacterPresetData | OutfitPresetData>
    ) => void;
    onExportSessionToGlobal: (kind: 'character' | 'outfit', sessionId: string) => Promise<void> | void;
    onDeleteSessionMaterial: (kind: 'character' | 'outfit', sessionId: string) => Promise<void> | void;
}

interface ActivationListCardProps<T extends CharacterPresetData | OutfitPresetData> {
    kind: 'character' | 'outfit';
    title: string;
    subtitle: string;
    emptyText: string;
    entries: ResolvedSessionMaterialItem<T>[];
    globalPresets: ReadonlyArray<PresetItem<T>>;
    selectPlaceholder: string;
    emptyPresetPlaceholder: string;
    createButtonLabel: string;
    extraMetaForItem?: (entry: ResolvedSessionMaterialItem<T>) => string | null;
    footerHint?: string;
    onUpdateRule: ActivationPanelProps['onUpdateSessionRule'];
    onImportGlobalToSession: ActivationPanelProps['onImportGlobalToSession'];
    onOpenSessionEditor: ActivationPanelProps['onOpenSessionEditor'];
    onExportSessionToGlobal: ActivationPanelProps['onExportSessionToGlobal'];
    onDeleteSessionMaterial: ActivationPanelProps['onDeleteSessionMaterial'];
}

function ActivationListCard<T extends CharacterPresetData | OutfitPresetData>(
    props: ActivationListCardProps<T>
): VNode {
    const {
        kind,
        title,
        subtitle,
        emptyText,
        entries,
        globalPresets,
        selectPlaceholder,
        emptyPresetPlaceholder,
        createButtonLabel,
        extraMetaForItem,
        footerHint,
        onUpdateRule,
        onImportGlobalToSession,
        onOpenSessionEditor,
        onExportSessionToGlobal,
        onDeleteSessionMaterial,
    } = props;

    const [selectedGlobalId, setSelectedGlobalId] = useState<string>('');

    return (
        <CardView className="da-card--padded" title={title} subtitle={subtitle}>
            <div className="da-activation-import-bar">
                <div className="da-activation-import-bar__select">
                    <SelectControl
                        value={selectedGlobalId}
                        isPlaceholder={!selectedGlobalId}
                        disabled={globalPresets.length === 0}
                        options={[
                            {
                                label:
                                    globalPresets.length === 0
                                        ? emptyPresetPlaceholder
                                        : selectPlaceholder,
                                value: '',
                            },
                            ...globalPresets.map((preset) => ({
                                label: preset.name || preset.data?.name || preset.id,
                                value: preset.id,
                            })),
                        ]}
                        onChange={(val) => setSelectedGlobalId(val)}
                    />
                </div>
                <div className="da-activation-import-bar__buttons">
                    <ButtonControl
                        size="sm"
                        variant="secondary"
                        label="添加至会话"
                        disabled={!selectedGlobalId}
                        tooltip="从全局预设库拷入或覆盖至当前聊天会话"
                        onClick={() => {
                            if (!selectedGlobalId) return;
                            const targetId = selectedGlobalId;
                            setSelectedGlobalId('');
                            void onImportGlobalToSession(kind, targetId);
                        }}
                    />
                    <ButtonControl
                        size="sm"
                        variant="primary"
                        label={createButtonLabel}
                        tooltip="仅在当前聊天会话新建独立档案，不直接写入全局预设库"
                        onClick={() => onOpenSessionEditor(kind, 'create')}
                    />
                </div>
            </div>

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
                            <div key={entry.id} className="da-activation-item-block">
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

                                        <div className="da-activation-row__actions">
                                            <ButtonControl
                                                size="sm"
                                                variant="ghost"
                                                label="编辑"
                                                tooltip="在独立弹窗中编辑当前会话档案，不影响全局预设"
                                                onClick={() =>
                                                    onOpenSessionEditor(kind, 'edit', entry.item)
                                                }
                                            />
                                            <ButtonControl
                                                size="sm"
                                                variant="ghost"
                                                label="导出预设"
                                                tooltip="将当前会话档案导出或覆盖至全局预设库，并保留会话条目"
                                                onClick={() =>
                                                    void onExportSessionToGlobal(kind, entry.id)
                                                }
                                            />
                                            <ButtonControl
                                                size="sm"
                                                variant="danger"
                                                label="移除"
                                                tooltip="仅从当前聊天会话中移除此档案，不影响全局预设库"
                                                onClick={() =>
                                                    void onDeleteSessionMaterial(kind, entry.id)
                                                }
                                            />
                                        </div>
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
        hasActiveChat,
        onUpdateSessionConfig,
        onUpdateSessionRule,
        onImportGlobalToSession,
        onOpenSessionEditor,
        onExportSessionToGlobal,
        onDeleteSessionMaterial,
    } = props;

    if (!hasActiveChat) {
        return (
            <div className="da-activation-panel">
                <CardView
                    className="da-card--padded"
                    title="当前会话启用设置"
                    subtitle="角色启用与服装启用按 SillyTavern 聊天记录隔离管理"
                >
                    <div className="da-empty-hint da-activation-no-chat-hint">
                        当前未打开聊天会话。请先进入任意 SillyTavern 聊天记录，再读取、添加或调整当前会话的角色与服装；全局「角色管理」与「服装管理」仍可照常维护预设模板。
                    </div>
                </CardView>
            </div>
        );
    }

    const globalChars = charController.presets.value;
    const globalOutfits = outfitController.presets.value;
    const sessionState = sessionMaterialSignal.value;

    const resolved = getResolvedSessionMaterials(sessionState);

    const outfitOwnersMap = new Map<string, string[]>();
    for (const c of resolved.characters) {
        for (const bid of c.item.data?.boundOutfitIds || []) {
            const cleanBid = (bid || '').trim();
            if (!cleanBid) continue;
            const list = outfitOwnersMap.get(cleanBid) || [];
            if (!list.includes(c.item.name)) {
                list.push(c.item.name);
            }
            outfitOwnersMap.set(cleanBid, list);
        }
    }

    return (
        <div className="da-activation-panel">
            <CardView
                className="da-card--padded"
                title="当前会话设置"
                subtitle="以下设置仅保存在当前聊天记录元数据中。开关仅决定是否将该条目注入上下文，未启用的会话条目仍可在对话中通过 $名称-宏-状态$ 直接调用。"
            >
                <FormFieldView
                    label="扫描近 N 层对话"
                    width="w-120"
                    tooltip="自动检测最近 N 条聊天消息中出现的角色或服装名称/别名（设为 0 则仅保留常驻条目）。"
                >
                    <NumberInputControl
                        value={sessionState.scanDepth ?? 2}
                        min={0}
                        max={100}
                        step={1}
                        onChange={(val) => onUpdateSessionConfig({ scanDepth: val })}
                    />
                </FormFieldView>
            </CardView>

            <ActivationListCard<CharacterPresetData>
                kind="character"
                title={`角色启用列表 (${resolved.characters.length})`}
                subtitle="角色启用并触发注入时，其绑定的服装会一并放入角色的 {{outfits}} 中注入，无需在服装列表额外启用。"
                emptyText="当前会话暂无角色档案。可从上方全局角色预设添加到会话，或点击「+ 新建会话角色」。"
                entries={resolved.characters}
                globalPresets={globalChars}
                selectPlaceholder="选择全局角色预设添加到当前会话..."
                emptyPresetPlaceholder="全局角色预设库为空"
                createButtonLabel="+ 新建会话角色"
                extraMetaForItem={(entry) => {
                    const boundCount = (entry.item.data?.boundOutfitIds || []).filter((id) =>
                        Boolean(id && id.trim())
                    ).length;
                    return boundCount > 0 ? `绑定 ${boundCount} 套服装` : null;
                }}
                onUpdateRule={onUpdateSessionRule}
                onImportGlobalToSession={onImportGlobalToSession}
                onOpenSessionEditor={onOpenSessionEditor}
                onExportSessionToGlobal={onExportSessionToGlobal}
                onDeleteSessionMaterial={onDeleteSessionMaterial}
            />

            <ActivationListCard<OutfitPresetData>
                kind="outfit"
                title={`服装启用列表 (${resolved.outfits.length})`}
                subtitle="独立管理当前会话服装是否注入「服装启用列表」上下文。未被单独启用的绑定服装，只要关联角色被启用注入，仍会随角色一并注入。"
                emptyText="当前会话暂无服装档案。可从上方全局服装预设添加到会话，或点击「+ 新建会话服装」。"
                entries={resolved.outfits}
                globalPresets={globalOutfits}
                selectPlaceholder="选择全局服装预设添加到当前会话..."
                emptyPresetPlaceholder="全局服装预设库为空"
                createButtonLabel="+ 新建会话服装"
                extraMetaForItem={(entry) => {
                    const owners = outfitOwnersMap.get(entry.id) || [];
                    return owners.length > 0 ? `已绑至 ${owners.join('、')}` : null;
                }}
                onUpdateRule={onUpdateSessionRule}
                onImportGlobalToSession={onImportGlobalToSession}
                onOpenSessionEditor={onOpenSessionEditor}
                onExportSessionToGlobal={onExportSessionToGlobal}
                onDeleteSessionMaterial={onDeleteSessionMaterial}
            />
        </div>
    );
}
