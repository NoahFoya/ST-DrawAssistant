/**
 * 日志与统计专属选项卡视图 (LogsStatsTab)。
 *
 * @remarks
 * 基于 Preact JSX 与 LogsStatsState 声明式构建：
 * 1. 运行数据统计看板 (StatCard)；
 * 2. 本地存储空间监控与分级清理卡片 (StorageBar)；
 * 3. 实时运行与排障终端卡片 (CardView + LogTerminal)。
 */

import type { VNode } from 'preact';
import {
    createPreactSettingsView,
    CardView,
    type StatefulSettingsView,
} from '../framework';
import {
    StatCard,
    StorageBar,
    LogTerminal,
} from '../composite';
import { LogsStatsState } from '../state';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { uiCatalog } from '../../config/ui-catalog';
import { ConfirmDialog } from '../feedback/confirm-dialog';

export function LogsStatsTab(props: { vm: LogsStatsState }): VNode {
    const { vm } = props;
    const statsData = vm.statsData.value;
    const storageData = vm.storageSummary.value;
    const isLoading = vm.isLoading.value;
    const logsCopy = uiCatalog.workspaceTools.logsStatsTab;

    return (
        <>
            <div className="da-logs-stats-grid">
                <StatCard
                    title={logsCopy.statCardTitle}
                    subtitle={logsCopy.statCardDefaultSubtitle}
                    data={statsData}
                    loading={isLoading}
                    onRefresh={() => vm.refreshMetrics()}
                />

                <StorageBar
                    title={logsCopy.storageCardTitle}
                    subtitle={logsCopy.storageCardDefaultSubtitle}
                    className="da-storage-bar"
                    data={storageData}
                    confirmHandler={(msg) => ConfirmDialog.confirm(msg)}
                    onRefresh={() => vm.refreshMetrics()}
                    onCleanFailed={() => vm.cleanFailedRecords()}
                    onCleanUnfavorited={() => vm.cleanUnfavoritedRecords()}
                    onClearAll={() => vm.clearAllImageRecords()}
                />
            </div>

            <CardView
                title={logsCopy.terminalCardTitle}
                subtitle={logsCopy.terminalCardSubtitle}
                className="da-card--padded da-terminal-card"
            >
                <LogTerminal
                    maxLines={400}
                    filterMode="all"
                    autoSubscribeGlobalLogger={true}
                />
            </CardView>
        </>
    );
}

export function createLogsStatsTabView(): StatefulSettingsView<LogsStatsState> {
    const vm = new LogsStatsState();
    return createPreactSettingsView<LogsStatsState>({
        id: 'logs',
        title: getTabDisplayTitle('logs'),
        className: 'da-tab-pane da-view-logs-stats',
        state: vm,
        render: () => <LogsStatsTab vm={vm} />,
        onActivate: () => vm.activate(),
        onDeactivate: () => vm.deactivate(),
        onDispose: () => vm.dispose(),
    });
}
