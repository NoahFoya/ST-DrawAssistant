/**
 * 悬浮球快捷面板 - 插件基础与显示设置页 (`general`)。
 *
 * @remarks
 * 直接复用 `general-schemas.tsx` 中的共享字段定义与 `SchemaFieldsView (density="compact")`，
 * 确保主设置页与快捷面板选项、禁用联动和文案完全同步。
 */

import type { VNode } from 'preact';
import { detectHostRuntime } from '../../../util/http-client';
import { SchemaFieldsView } from '../../framework';
import {
    buildGeneralCardsSchema,
    buildGeneralFormModel,
} from '../../composite/general-schemas';
import { QuickSection, type QuickPanelSubViewProps } from './quick-shared';

export function QuickGeneralTab(props: QuickPanelSubViewProps): VNode {
    const { state, settings } = props;
    const model = buildGeneralFormModel(settings);
    const cards = buildGeneralCardsSchema({
        density: 'compact',
        hostRuntime: detectHostRuntime(),
    });

    return (
        <div className="da-fqp-tab-content" data-tab="general">
            {cards.map((card) => (
                <QuickSection key={card.id || card.title} title={card.title}>
                    <SchemaFieldsView
                        density="compact"
                        fields={card.fields}
                        model={model}
                        onFieldChange={(key, val) => state.applyGeneralFieldChange(key, val)}
                    />
                </QuickSection>
            ))}
        </div>
    );
}
