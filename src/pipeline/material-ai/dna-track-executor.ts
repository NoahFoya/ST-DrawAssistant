/**
 * 近期楼层角色特征动态追踪主执行器 (`dna-track-executor.ts`)。
 *
 * @remarks
 * 负责读取并净化近期楼层（剥离思考链、绘图标签与档案块）、组装当前会话全部已有角色档案与相关服装、
 * 调度纯文本推理并校验增量操作，交由规划模块生成预览或写入日志。
 */

import {
    extractJsonFromLlmOutput,
    extractPairedTagBlocks,
    resolveMaterialAiTracking,
    resolvePromptTagPair,
    sanitizeDrawingText,
    serializeParts,
    validateDnaPatchPayload,
} from '../../domain';
import {
    getHostActiveCharacterCardInfo,
    getHostActiveChatId,
    getHostChatMessages,
    type HostChatMessageSliceItem,
} from '../../host/host-context';
import {
    aiChangeLogStore,
    settingsStore,
    type AiChangeFloorFingerprint,
    type AiChangeLogEntry,
} from '../../store';
import { logger } from '../../util/logger';
import { resolveActiveMaterialExtractionConfig } from '../material-definitions';
import { aiAssistantApi } from '../llm';
import { DNA_TRACK_TASK_ID, ensureMaterialTasksOnApi } from './register-material-tasks';
import { applyValidatedDnaOps, previewValidatedDnaOps } from './dna-track-planner';
import {
    acquireManualTrackingGuard,
    type RunDnaTrackOptions,
    type RunDnaTrackResult,
} from './dna-track-types';

/** 生成楼层净化文本的全文 FNV-1a 指纹，用于检测内容改动 */
export function computeFloorTextFingerprint(text: string): string {
    const clean = text.trim();
    if (!clean) return '0:empty';
    let hash = 0x811c9dc5;
    for (let i = 0; i < clean.length; i += 1) {
        hash ^= clean.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return `fnv1a:${clean.length}:${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export interface TagPairSpec {
    readonly startTag: string;
    readonly endTag: string;
}

function stripPairedBlocks(
    text: string,
    startTag: string,
    endTag: string,
    extraStopTags: readonly string[]
): string {
    if (!text || !startTag || !endTag) return text;
    const matches = extractPairedTagBlocks(text, startTag, endTag, { extraStopTags });
    if (matches.length === 0) return text;
    let out = '';
    let cursor = 0;
    for (const m of matches) {
        out += text.slice(cursor, m.startIndex);
        cursor = m.endIndex;
    }
    out += text.slice(cursor);
    return out;
}

function cleanFloorMessageText(
    rawText: string,
    promptPair: TagPairSpec,
    archivePairs: readonly TagPairSpec[]
): string {
    const archiveStartTags = archivePairs.map((p) => p.startTag).filter(Boolean);
    let text = sanitizeDrawingText(rawText, {
        promptStartTag: promptPair.startTag,
        archiveStartTags,
    });
    if (!text) return '';
    const extraStops = [promptPair.startTag, ...archiveStartTags].filter(Boolean);
    text = stripPairedBlocks(text, promptPair.startTag, promptPair.endTag, extraStops);
    for (const pair of archivePairs) {
        text = stripPairedBlocks(text, pair.startTag, pair.endTag, extraStops);
    }
    return text.replace(/\n{3,}/g, '\n\n').trim();
}

function resolveDefaultArchiveTagPairs(
    archiveStartTags?: readonly string[]
): TagPairSpec[] {
    if (!archiveStartTags || archiveStartTags.length === 0) {
        return [
            { startTag: '<character>', endTag: '</character>' },
            { startTag: '<outfit>', endTag: '</outfit>' },
        ];
    }
    return archiveStartTags
        .map((startTag) => startTag.trim())
        .filter(Boolean)
        .map((startTag) => {
            const match = /^<([a-zA-Z_][\w:-]*)>$/.exec(startTag);
            return {
                startTag,
                endTag: match ? `</${match[1]}>` : '',
            };
        })
        .filter((pair) => Boolean(pair.endTag));
}

/** 校验审阅时的楼层指纹是否已因编辑、分支切换或清空而失效 */
export function hasStaleFloorFingerprints(params: {
    readonly expectedFingerprints: readonly AiChangeFloorFingerprint[];
    readonly hostMessages: readonly HostChatMessageSliceItem[];
    readonly promptStartTag: string;
    readonly promptEndTag?: string;
    readonly archiveStartTags?: readonly string[];
    readonly archiveTagPairs?: readonly TagPairSpec[];
}): boolean {
    const {
        expectedFingerprints,
        hostMessages,
        promptStartTag,
        promptEndTag,
        archiveStartTags,
        archiveTagPairs,
    } = params;
    if (expectedFingerprints.length === 0) {
        return false;
    }
    if (hostMessages.length === 0) {
        return true;
    }
    const promptPair: TagPairSpec = promptEndTag
        ? { startTag: promptStartTag, endTag: promptEndTag }
        : resolvePromptTagPair({ promptStartTag });
    const resolvedArchivePairs =
        archiveTagPairs && archiveTagPairs.length > 0
            ? archiveTagPairs
            : resolveDefaultArchiveTagPairs(archiveStartTags);
    const currentFingerprints = new Map<number, string>();
    for (const item of hostMessages) {
        if (!item.message || item.message.is_system) continue;
        if (item.message.extra && (item.message.extra as Record<string, unknown>).type === 'quiet') {
            continue;
        }
        const cleaned = cleanFloorMessageText(
            item.message.mes || '',
            promptPair,
            resolvedArchivePairs
        );
        if (cleaned) {
            currentFingerprints.set(item.index, computeFloorTextFingerprint(cleaned));
        }
    }
    return expectedFingerprints.some(
        (fp) => currentFingerprints.get(fp.index) !== fp.fingerprint
    );
}

function resolveArchiveTagPairs(
    settings: Pick<typeof settingsStore, 'getSettings'>
): TagPairSpec[] {
    try {
        const snapshot = settings.getSettings();
        const extraction = resolveActiveMaterialExtractionConfig(snapshot);
        return [
            { startTag: extraction.charStartTag, endTag: extraction.charEndTag },
            { startTag: extraction.outfitStartTag, endTag: extraction.outfitEndTag },
        ].filter((pair) => Boolean(pair.startTag && pair.endTag));
    } catch {
        return resolveDefaultArchiveTagPairs();
    }
}

function collectRecentCleanFloors(
    windowFloors: number,
    promptPair: TagPairSpec,
    archivePairs: readonly TagPairSpec[],
    explicitMessages?: readonly HostChatMessageSliceItem[],
    getChatMessagesFn: (from: number, to?: number) => HostChatMessageSliceItem[] = getHostChatMessages
): {
    readonly formattedText: string;
    readonly floorRange: { readonly from: number; readonly to: number };
    readonly fingerprints: AiChangeFloorFingerprint[];
} {
    const rawSlice = explicitMessages
        ? [...explicitMessages]
        : (() => {
              const all = getChatMessagesFn(0);
              const eligible = all.filter((item) => {
                  const msg = item.message;
                  if (!msg || msg.is_system) return false;
                  if (msg.extra && (msg.extra as Record<string, unknown>).type === 'quiet') {
                      return false;
                  }
                  return Boolean((msg.mes || '').trim());
              });
              return eligible.slice(-Math.max(1, Math.min(10, Math.round(windowFloors))));
          })();

    const lines: string[] = [];
    const fingerprints: AiChangeFloorFingerprint[] = [];
    let minIdx = Number.POSITIVE_INFINITY;
    let maxIdx = -1;

    for (const item of rawSlice) {
        const msg = item.message;
        if (!msg || msg.is_system) continue;
        if (msg.extra && (msg.extra as Record<string, unknown>).type === 'quiet') continue;

        const cleaned = cleanFloorMessageText(msg.mes || '', promptPair, archivePairs);
        if (!cleaned) continue;

        minIdx = Math.min(minIdx, item.index);
        maxIdx = Math.max(maxIdx, item.index);
        const speaker = (msg.name || (msg.is_user ? 'User' : 'Character')).trim();
        lines.push(`#${item.index} [${speaker}]: ${cleaned}`);
        fingerprints.push({
            index: item.index,
            fingerprint: computeFloorTextFingerprint(cleaned),
        });
    }

    if (lines.length === 0 || maxIdx < 0) {
        return {
            formattedText: '',
            floorRange: { from: 0, to: -1 },
            fingerprints: [],
        };
    }

    return {
        formattedText: lines.join('\n\n'),
        floorRange: { from: minIdx, to: maxIdx },
        fingerprints,
    };
}

function buildRecentChangesText(entries: readonly AiChangeLogEntry[]): string {
    const activeEntries = entries.filter((entry) =>
        entry.ops.some((op) => op.status === 'active')
    );
    const recent = activeEntries.slice(-5);
    if (recent.length === 0) return '';
    return recent
        .map((entry) => {
            const activeReasons = entry.ops
                .filter((op) => op.status === 'active')
                .map((op) => `${op.targetName}: ${op.reason}`)
                .slice(0, 4);
            return `- 批次 #${entry.floorRange.from}-#${entry.floorRange.to} (${entry.summary}) [${activeReasons.join('；')}]`;
        })
        .join('\n');
}

function buildCardInfoText(): string {
    const info = getHostActiveCharacterCardInfo();
    if (!info) return '';
    const lines: string[] = [];
    if (info.name) lines.push(`角色名：${info.name}`);
    if (info.userName) lines.push(`用户名：${info.userName}`);
    if (info.personality) lines.push(`性格摘要：${info.personality.slice(0, 400)}`);
    if (info.description) lines.push(`外貌与设定摘要：${info.description.slice(0, 800)}`);
    if (info.scenario) lines.push(`场景前提：${info.scenario.slice(0, 400)}`);
    return lines.join('\n');
}

/** 执行近期楼层角色特征动态追踪 */
export async function runDnaTrackRecentFloorsTask(
    options: RunDnaTrackOptions = {}
): Promise<RunDnaTrackResult> {
    if (options.signal?.aborted) {
        throw options.signal.reason ?? new DOMException('追踪已取消', 'AbortError');
    }
    const aiApi = options.aiApi ?? aiAssistantApi;
    ensureMaterialTasksOnApi(aiApi);
    const settings = options.settings ?? settingsStore;
    const sessionStore = options.sessionMaterials ?? settingsStore.sessionMaterials;
    const changeLog = options.changeLog ?? aiChangeLogStore;
    const chatId = options.getChatId?.() ?? getHostActiveChatId() ?? '__memory__';
    const releaseManualGuard =
        options.source === 'manual' ? acquireManualTrackingGuard(chatId) : () => {};

    try {
        const trackingCfg = resolveMaterialAiTracking(settings.get('materialConfig'));
        const promptPair = resolvePromptTagPair(
            'getSettings' in settings && typeof settings.getSettings === 'function'
                ? settings.getSettings()
                : { promptStartTag: settings.get('promptStartTag') }
        );
        const archivePairs =
            'getSettings' in settings && typeof settings.getSettings === 'function'
                ? resolveArchiveTagPairs(settings as Pick<typeof settingsStore, 'getSettings'>)
                : resolveDefaultArchiveTagPairs();

        const { formattedText, floorRange, fingerprints } = collectRecentCleanFloors(
            trackingCfg.windowFloors,
            promptPair,
            archivePairs,
            options.explicitMessages,
            options.getChatMessages
        );

        if (!formattedText) {
            return {
                status: 'skipped',
                skipReason: 'empty_floors',
                summary: '当前没有可分析的有效故事对话楼层',
                floorRange,
                floorFingerprints: [],
                ops: [],
                rejectedCount: 0,
            };
        }

        // DNA 追踪严格仅针对当前会话已有角色档案；会话为空时跳过大模型调用
        const resolved = sessionStore.getResolvedMaterials();
        const sessionCharacters = resolved.characters;
        if (sessionCharacters.length === 0) {
            return {
                status: 'skipped',
                skipReason: 'no_session_characters',
                summary: '当前会话暂无已有角色档案，已跳过追踪请求',
                floorRange,
                floorFingerprints: fingerprints,
                ops: [],
                rejectedCount: 0,
            };
        }

        aiApi.assertTaskReady(DNA_TRACK_TASK_ID);

        if (options.signal?.aborted) {
            throw options.signal.reason ?? new DOMException('追踪已取消', 'AbortError');
        }

        const activeOutfitIds = new Set<string>();
        for (const c of sessionCharacters) {
            for (const oid of c.item.data.boundOutfitIds || []) {
                activeOutfitIds.add(oid);
            }
        }
        const relevantOutfits = resolved.outfits.filter(
            (o) => activeOutfitIds.has(o.id) || o.rule.enabled
        );

        const sessionMaterialsPayload = {
            characters: sessionCharacters.map((c) => ({
                id: c.id,
                name: c.item.data.name || c.item.name,
                aliases: c.item.data.aliases,
                description: c.item.data.description,
                boundOutfitIds: c.item.data.boundOutfitIds,
                parts: serializeParts('character', c.item.data.parts),
            })),
            outfits: (relevantOutfits.length > 0 ? relevantOutfits : resolved.outfits).map((o) => ({
                id: o.id,
                name: o.item.data.name || o.item.name,
                aliases: o.item.data.aliases,
                description: o.item.data.description,
                parts: serializeParts('outfit', o.item.data.parts),
            })),
        };

        const cardInfo = trackingCfg.includeCardInfo ? buildCardInfoText() : '';
        const recentChanges = buildRecentChangesText(changeLog.listEntries());
        const instruction = `允许新建服装档案：${
            trackingCfg.allowNewOutfits ? '是' : '否'
        }；仅追踪当前会话已有角色档案（严禁新建角色）。`;

        const scopeChannel = options.source === 'manual' ? 'manual' : 'auto';
        const response = await aiApi.executeTask(
            DNA_TRACK_TASK_ID,
            {
                taskInstruction: instruction,
                markers: {
                    card_info: cardInfo,
                    session_materials: JSON.stringify(sessionMaterialsPayload, null, 2),
                    recent_changes: recentChanges,
                    recent_floors: formattedText,
                },
                extraVars: {
                    'task.allow_new_outfits': String(trackingCfg.allowNewOutfits),
                    'task.window_floors': String(trackingCfg.windowFloors),
                },
            },
            {
                signal: options.signal,
                jsonMode: true,
                scopeKey: `task:dna_track:${scopeChannel}:${chatId}`,
            }
        );

        if (options.signal?.aborted) {
            throw options.signal.reason ?? new DOMException('追踪已取消', 'AbortError');
        }

        const extracted = extractJsonFromLlmOutput<unknown>(response.text);
        if (!extracted.ok) {
            throw new Error(extracted.error);
        }

        const validated = validateDnaPatchPayload(extracted.data, {
            allowNewOutfits: trackingCfg.allowNewOutfits,
        });
        if (validated.rejected.length > 0) {
            logger.debug('[DnaTrackTask] 已忽略部分越界或不合法追踪操作:', validated.rejected);
        }

        if (validated.ops.length === 0) {
            return {
                status: 'noop',
                summary: validated.summary,
                floorRange,
                floorFingerprints: fingerprints,
                ops: [],
                rejectedCount: validated.rejected.length,
            };
        }

        if (options.dryRun) {
            const plannedPreviews = previewValidatedDnaOps(validated.ops, sessionStore);
            return {
                status: plannedPreviews.length > 0 ? 'preview' : 'noop',
                summary: validated.summary,
                floorRange,
                floorFingerprints: fingerprints,
                plannedPreviews,
                ops: validated.ops,
                rejectedCount: validated.rejected.length,
            };
        }

        if (options.signal?.aborted) {
            throw options.signal.reason ?? new DOMException('追踪已取消', 'AbortError');
        }

        const entry = await applyValidatedDnaOps({
            ops: validated.ops,
            summary: validated.summary,
            source: options.source ?? 'manual',
            floorRange,
            floorFingerprints: fingerprints,
            sessionMaterials: sessionStore,
            changeLog,
            getChatId: () => chatId,
            schedulePromptSync: options.schedulePromptSync,
        });

        if (!entry) {
            return {
                status: 'noop',
                summary: validated.summary,
                floorRange,
                floorFingerprints: fingerprints,
                ops: validated.ops,
                rejectedCount: validated.rejected.length,
            };
        }

        return {
            status: 'applied',
            summary: validated.summary,
            floorRange,
            floorFingerprints: fingerprints,
            entry,
            ops: validated.ops,
            rejectedCount: validated.rejected.length,
        };
    } finally {
        releaseManualGuard();
    }
}
