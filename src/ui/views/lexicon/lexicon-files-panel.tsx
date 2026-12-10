/**
 * 词库视图「词汇文件」子面板 (`LexiconFilesPanel`)。
 *
 * @remarks
 * 展示手动导入文件与按需载入/卸载的官方 Danbooru 词库分片列表，支持单文件启停、清理与批量导入触发。
 */

import type { VNode } from 'preact';
import type { LocalLexiconFileMeta } from '@types';
import { ButtonControl, CardView, SwitchControl } from '../../framework';
import type { LexiconState } from '../../state/lexicon-state';
import { formatUiText, uiCatalog } from '../../../config/ui-catalog';

const LEXICON_UI = uiCatalog.promptsAndMaterials.lexiconTab;

export interface LexiconFilesPanelProps {
    state: LexiconState;
    onTriggerFileImport: () => void;
}

export function LexiconFilesPanel(props: LexiconFilesPanelProps): VNode {
    const { state, onTriggerFileImport } = props;
    const files = state.filesMeta.value;
    const manifest = state.presetManifest.value;
    const manifestLoading = state.presetManifestLoading.value;
    const manifestError = state.presetManifestError.value;
    const busySet = state.busyPresetPackIds.value;

    const loadedPresetMap = new Map<string, LocalLexiconFileMeta>();
    for (const f of files) {
        if (f.presetPackId) {
            loadedPresetMap.set(f.presetPackId, f);
        }
    }

    const presetPacks = manifest?.packs ?? [];
    const renderedPresetIds = new Set(presetPacks.map((p) => p.id));
    const customOrExtraFiles = files.filter(
        (f) => !f.presetPackId || !renderedPresetIds.has(f.presetPackId)
    );
    const isAllEmpty =
        !manifestLoading && customOrExtraFiles.length === 0 && presetPacks.length === 0;
    const hasUnloadedPresetPacks = presetPacks.some((p) => !loadedPresetMap.has(p.id));
    const hasLoadedPresetPacks = presetPacks.some((p) => loadedPresetMap.has(p.id));
    const isAnyPackBusy = busySet.size > 0;

    return (
        <CardView
            className="da-card--padded"
            title={formatUiText(LEXICON_UI.filesCard.titleTemplate, { count: files.length })}
            subtitle={LEXICON_UI.filesCard.subtitle}
            actions={
                <div className="da-extra-fields-toolbar">
                    {presetPacks.length > 0 && hasUnloadedPresetPacks && (
                        <ButtonControl
                            label={LEXICON_UI.filesCard.loadAllBtn}
                            variant="secondary"
                            size="sm"
                            disabled={isAnyPackBusy}
                            onClick={() => void state.loadAllPresetPacks()}
                        />
                    )}
                    {presetPacks.length > 0 && hasLoadedPresetPacks && (
                        <ButtonControl
                            label={LEXICON_UI.filesCard.unloadAllBtn}
                            variant="secondary"
                            size="sm"
                            disabled={isAnyPackBusy}
                            onClick={() => void state.unloadAllPresetPacks()}
                        />
                    )}
                    {files.length > 0 && (
                        <ButtonControl
                            label={LEXICON_UI.filesCard.clearAllBtn}
                            variant="danger"
                            size="sm"
                            className="da-lexicon-clear-files-btn"
                            onClick={() => void state.clearAllFiles(files.length)}
                        />
                    )}
                    <ButtonControl
                        label={LEXICON_UI.filesCard.importFileBtn}
                        variant="primary"
                        size="sm"
                        tooltip={LEXICON_UI.filesCard.importFileTooltip}
                        className="da-lexicon-import-file-btn"
                        onClick={onTriggerFileImport}
                    />
                </div>
            }
        >
            {manifestError && !manifest && (
                <div className="da-empty-hint da-lexicon-preset-error-bar">
                    <span>本地词库清单读取失败：{manifestError}</span>
                    <ButtonControl
                        label={LEXICON_UI.filesCard.retryBtn}
                        variant="secondary"
                        size="sm"
                        onClick={() => void state.ensurePresetManifestLoaded(true)}
                    />
                </div>
            )}

            {manifestLoading && !manifest && (
                <div className="da-empty-hint">{LEXICON_UI.filesCard.loadingText}</div>
            )}

            {isAllEmpty ? (
                <div className="da-empty-hint da-lexicon-empty-hint">
                    {LEXICON_UI.filesCard.emptyHint}
                </div>
            ) : (
                <div className="da-lexicon-files-list">
                    {customOrExtraFiles.map((file) => (
                        <div
                            key={file.id}
                            className="da-lexicon-file-row"
                            data-file-id={file.id}
                        >
                            <div className="da-lexicon-file-row__left">
                                <SwitchControl
                                    value={Boolean(file.enabled)}
                                    onChange={(checked) => {
                                        void state.setFileEnabled(file.id, checked);
                                    }}
                                />
                                <span className="da-lexicon-file-name">
                                    <strong>{file.fileName}</strong>
                                </span>
                                <span className="da-lexicon-file-meta">
                                    {formatUiText(LEXICON_UI.filesCard.entryCountTemplate, {
                                        count: file.entryCount.toLocaleString(),
                                    })}
                                </span>
                            </div>
                            <div className="da-lexicon-file-row__right">
                                <ButtonControl
                                    label="✕"
                                    variant="danger"
                                    size="sm"
                                    className="da-lexicon-delete-file-btn"
                                    onClick={() =>
                                        void state.deleteFile(file.id, file.fileName)
                                    }
                                />
                            </div>
                        </div>
                    ))}

                    {presetPacks.map((pack) => {
                        const loadedMeta = loadedPresetMap.get(pack.id);
                        const isLoaded = Boolean(loadedMeta);
                        const isBusy = busySet.has(pack.id);

                        return (
                            <div
                                key={pack.id}
                                className={`da-lexicon-file-row${
                                    isLoaded ? '' : ' da-lexicon-file-row--unloaded'
                                }`}
                                data-preset-pack-id={pack.id}
                                {...(loadedMeta ? { 'data-file-id': loadedMeta.id } : {})}
                            >
                                <div className="da-lexicon-file-row__left">
                                    <SwitchControl
                                        value={isLoaded && Boolean(loadedMeta?.enabled)}
                                        disabled={!isLoaded || isBusy}
                                        onChange={(checked) => {
                                            if (loadedMeta) {
                                                void state.setFileEnabled(
                                                    loadedMeta.id,
                                                    checked
                                                );
                                            }
                                        }}
                                    />
                                    <span className="da-lexicon-file-name">
                                        <strong>{pack.displayName}</strong>
                                    </span>
                                    <span className="da-lexicon-file-meta">
                                        {formatUiText(LEXICON_UI.filesCard.entryCountTemplate, {
                                            count: pack.entryCount.toLocaleString(),
                                        })}
                                    </span>
                                </div>
                                <div className="da-lexicon-file-row__right">
                                    {isLoaded ? (
                                        <ButtonControl
                                            label={LEXICON_UI.filesCard.unloadPackBtn}
                                            variant="danger"
                                            size="sm"
                                            loading={isBusy}
                                            loadingText={LEXICON_UI.filesCard.unloadingPackText}
                                            disabled={isBusy}
                                            className="da-lexicon-preset-unload-btn"
                                            onClick={() => void state.unloadPresetPack(pack)}
                                        />
                                    ) : (
                                        <ButtonControl
                                            label={LEXICON_UI.filesCard.loadPackBtn}
                                            variant="primary"
                                            size="sm"
                                            loading={isBusy}
                                            loadingText={LEXICON_UI.filesCard.loadingPackText}
                                            disabled={isBusy}
                                            className="da-lexicon-preset-load-btn"
                                            onClick={() => void state.loadPresetPack(pack)}
                                        />
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}
        </CardView>
    );
}
