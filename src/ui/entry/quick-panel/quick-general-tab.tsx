/**
 * 悬浮球快捷面板 - 插件基础与显示设置页 (`general`)。
 *
 * @remarks
 * 直接复用 `general-schemas.tsx` 中的共享字段定义与 `SchemaFieldsView (density="compact")`，
 * 确保主设置页与快捷面板选项、禁用联动和文案完全同步。
 */

import type { VNode } from 'preact';
import type {
    ImageDisplayMode,
    ImageStorageQuality,
    ProviderType,
    ThinkingDisplayMode,
    TransportMode,
} from '@types';
import { resolveStoryImageCount } from '../../../domain';
import { detectHostRuntime } from '../../../util/http-client';
import { SchemaFieldsView } from '../../framework';
import {
    buildGeneralCardsSchema,
    buildGeneralFormModel,
    type GeneralFormModel,
} from '../../composite/general-schemas';
import type { QuickPanelState } from '../../state/quick-panel-state';
import { QuickSection, type QuickPanelSubViewProps } from './quick-shared';

function handleQuickGeneralFieldChange<K extends keyof GeneralFormModel>(
    state: QuickPanelState,
    key: K,
    val: GeneralFormModel[K]
): void {
    switch (key) {
        case 'enabled':
            state.setEnabled(Boolean(val));
            break;
        case 'activeProvider':
            state.setSetting('activeProvider', val as ProviderType);
            break;
        case 'transport':
            state.setSetting('transport', val as TransportMode);
            break;
        case 'cancelOnChatChange':
            state.setSetting('cancelOnChatChange', Boolean(val));
            break;
        case 'cancelOnSwipe':
            state.setSetting('cancelOnSwipe', Boolean(val));
            break;
        case 'storyImageCount':
            state.setSetting(
                'storyImageCount',
                resolveStoryImageCount({ storyImageCount: Number(val) })
            );
            break;
        case 'autoGenerate':
            state.setSetting('autoGenerate', Boolean(val));
            break;
        case 'hideButtonOnDone':
            state.updateUiFloorHideOnDone(Boolean(val));
            break;
        case 'imageActionPanelEnabled':
            state.updateUiImageActionPanelEnabled(Boolean(val));
            break;
        case 'lightboxEnabled':
            state.updateUiLightboxEnabled(Boolean(val));
            break;
        case 'cleanPromptPunctuation':
            state.setSetting('cleanPromptPunctuation', Boolean(val));
            break;
        case 'normalizeChinesePunctuation':
            state.setSetting('normalizeChinesePunctuation', Boolean(val));
            break;
        case 'thinkingDisplayMode':
            state.setThinkingDisplayMode(val as ThinkingDisplayMode);
            break;
        case 'cleanHistoryThinking':
            state.setCleanHistoryThinking(Boolean(val));
            break;
        case 'cleanHistoryMarkup':
            state.setCleanHistoryMarkup(Boolean(val));
            break;
        case 'cleanHistoryArchive':
            state.setCleanHistoryArchive(Boolean(val));
            break;
        case 'align':
            state.updateUiImageDisplay({ align: val as 'center' | 'flex-start' | 'flex-end' });
            break;
        case 'objectFit':
            state.updateUiImageDisplay({ objectFit: val as 'contain' | 'cover' | 'none' });
            break;
        case 'rounded':
            state.updateUiImageDisplay({ rounded: Boolean(val) });
            break;
        case 'displayMode':
            state.updateUiImageDisplay({ displayMode: val as ImageDisplayMode });
            break;
        case 'imageQuality':
            state.setSetting('imageQuality', val as ImageStorageQuality);
            break;
        case 'saveToServer':
            state.setSetting('saveToServer', Boolean(val));
            break;
    }
}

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
                        onFieldChange={(key, val) => handleQuickGeneralFieldChange(state, key, val)}
                    />
                </QuickSection>
            ))}
        </div>
    );
}
