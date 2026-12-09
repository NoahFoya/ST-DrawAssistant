/**
 * 插件设置选项卡视图 (GeneralTab)。
 *
 * @remarks
 * 基于 Preact JSX 与 `SchemaForm` 渲染通用配置卡片；
 * 表单字段、标签文案与联级显隐规则与 `QuickGeneralTab` 共享自 `general-schemas.tsx`。
 * 当插件总开关处于关闭状态时，从属配置项自动联动置灰。
 */

import type { VNode } from 'preact';
import type { StatelessSettingsTabDescriptor } from '../types';
import { getTabDisplayTitle } from '../../config/tab-descriptors';
import { SchemaForm } from '../framework';
import {
    buildGeneralCardsSchema,
    buildGeneralFormModel,
} from '../composite/general-schemas';
import { settingsStore } from '../../store/settings-store';
import { GeneralSettingsActions } from '../state/general-settings-actions';
import { detectHostRuntime } from '../../util/http-client';

export function GeneralTab(): VNode {
    const model = buildGeneralFormModel(settingsStore.signals.settings.value);
    const cards = buildGeneralCardsSchema({
        density: 'standard',
        hostRuntime: detectHostRuntime(),
    });
    return (
        <SchemaForm
            cards={cards}
            model={model}
            onFieldChange={(key, val) => GeneralSettingsActions.applyFieldChange(key, val)}
        />
    );
}

export function createGeneralTabDescriptor(): StatelessSettingsTabDescriptor {
    return {
        id: 'general',
        title: getTabDisplayTitle('general'),
        render: () => <GeneralTab />,
    };
}
