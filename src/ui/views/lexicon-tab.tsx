/**
 * 词库选项卡视图 (LexiconTab / createLexiconTabDescriptor)。
 *
 * @remarks
 * 纯本地联想词库管理界面（无预设管理器、无酒馆上下文注入设置）：
 * 1. 数据保存于浏览器 IndexedDB (`st_draw_assistant_lexicon`)，
 *    独立于「提示词 -> 词汇指导」，专门为编辑框输入联想提供数据源；
 * 2. 词汇文件 (`files`)：按需载入/卸载 Danbooru 分片及管理手动导入文件（委派 `LexiconFilesPanel`）；
 * 3. 自定义词汇 (`custom`)：数据网格编辑与快捷插入（委派 `LexiconCustomGrid`）。
 */

import type { VNode } from 'preact';
import { useRef } from 'preact/hooks';
import type { StatefulSettingsTabDescriptor } from '../types';
import { ButtonControl, SegmentedControlView } from '../framework';
import type { LocalLexiconStorage } from '../../store/local-lexicon-storage';
import { LexiconState, type LexiconSubTab } from '../state/lexicon-state';
import { formatUiText, uiCatalog } from '../../config/ui-catalog';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { LexiconFilesPanel } from './lexicon/lexicon-files-panel';
import { LexiconCustomGrid } from './lexicon/lexicon-custom-grid';

const LEXICON_UI = uiCatalog.promptsAndMaterials.lexiconTab;

export type { LexiconSubTab };

export interface LexiconTabProps {
    state: LexiconState;
}

export function LexiconTab(props: LexiconTabProps): VNode {
    const { state } = props;
    const containerRef = useRef<HTMLDivElement | null>(null);
    const fileInputRef = useRef<HTMLInputElement | null>(null);

    const files = state.filesMeta.value;
    const enabledFilesCount = files.filter((f) => f.enabled).length;
    const enabledFileWordsCount = files
        .filter((f) => f.enabled)
        .reduce((sum, f) => sum + (f.entryCount || 0), 0);
    const customWordsCount = state.customWords.value.length;
    const currentSubTab = state.subTab.value;

    return (
        <div ref={containerRef} className="da-lexicon-view-container">
            <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".csv,.tsv,.txt,.json"
                className="da-hidden"
                onChange={(e) => {
                    const input = e.currentTarget as HTMLInputElement;
                    const fileList = Array.from(input.files || []);
                    input.value = '';
                    if (fileList.length > 0) {
                        void state.importFiles(fileList);
                    }
                }}
            />

            {/* 1. 子页分栏导航栏 */}
            <div className="da-subtab-nav-bar da-lexicon-subtab-bar">
                <SegmentedControlView
                    size="lg"
                    value={currentSubTab}
                    options={[
                        {
                            label: formatUiText(LEXICON_UI.subTabs.filesTemplate, {
                                count: files.length,
                            }),
                            value: 'files',
                        },
                        {
                            label: formatUiText(LEXICON_UI.subTabs.customTemplate, {
                                count: customWordsCount,
                            }),
                            value: 'custom',
                        },
                    ]}
                    onChange={(val) => {
                        state.subTab.value = val as LexiconSubTab;
                    }}
                />
            </div>

            {/* 2. 顶部全景度量与索引就绪状态栏 */}
            <div className="da-lexicon-stat-banner">
                <div className="da-lexicon-stat-group">
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.filesLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {enabledFilesCount} 启用 / 共 {files.length}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.externalWordsLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {enabledFileWordsCount.toLocaleString()}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill">
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.customWordsLabel}</span>
                        <strong className="da-lexicon-stat-val">
                            {customWordsCount.toLocaleString()}
                        </strong>
                    </span>
                    <span className="da-lexicon-stat-pill da-lexicon-stat-pill--ready">
                        <span className="da-lexicon-stat-dot" />
                        <span className="da-lexicon-stat-label">{LEXICON_UI.stats.indexLabel}</span>
                        <strong className="da-lexicon-stat-val">{LEXICON_UI.stats.indexReadyText}</strong>
                    </span>
                </div>
                <div className="da-lexicon-stat-actions">
                    <ButtonControl
                        label={LEXICON_UI.stats.reindexLabel}
                        variant="secondary"
                        size="sm"
                        className="da-lexicon-reindex-btn"
                        tooltip={LEXICON_UI.stats.reindexTooltip}
                        onClick={() => void state.rebuildIndex()}
                    />
                </div>
            </div>

            {/* 3. 子页面卡片 */}
            {currentSubTab === 'files' && (
                <LexiconFilesPanel
                    state={state}
                    onTriggerFileImport={() => fileInputRef.current?.click()}
                />
            )}
            {currentSubTab === 'custom' && (
                <LexiconCustomGrid state={state} containerRef={containerRef} />
            )}
        </div>
    );
}

export function createLexiconTabDescriptor(
    storageInstance?: LocalLexiconStorage
): StatefulSettingsTabDescriptor<LexiconState> {
    return {
        id: 'lexicon',
        title: getTabDisplayTitle('lexicon'),
        className: 'da-view-lexicon',
        createState: () => new LexiconState(storageInstance),
        render: (state) => <LexiconTab state={state} />,
    };
}
