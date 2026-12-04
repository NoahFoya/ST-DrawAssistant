/**
 * 角色（16 项）与服装（10 项）标准部位键名、分层状态常量及纯类型守卫。
 *
 * @remarks
 * 作为 `domain` 层共享唯一规范源，供 `pipeline/material-definitions.ts`、
 * `domain/llm/*` 提示词规格生成及结构化增量校验复用，避免下层反向依赖 `pipeline`。
 */

import type {
    CharacterPartKey,
    CharacterPartState,
    OutfitPartKey,
    OutfitPartState,
} from '@types';

/** 角色全部 16 个标准部位英文键名（按解剖从头到足顺序排列） */
export const CHARACTER_PART_KEYS: readonly CharacterPartKey[] = Object.freeze([
    'appearance',
    'hair',
    'face',
    'features',
    'accessories',
    'neck_shoulders',
    'breasts',
    'upper_back',
    'abdomen',
    'arms',
    'hands',
    'hips',
    'genitals',
    'anus',
    'legs',
    'feet',
]);

/** 服装全部 10 个标准穿戴部位英文键名 */
export const OUTFIT_PART_KEYS: readonly OutfitPartKey[] = Object.freeze([
    'style',
    'headwear',
    'outerwear',
    'top',
    'bottom',
    'bra',
    'panties',
    'legwear',
    'shoes',
    'accessories',
]);

/** 角色部位固定状态后缀集合 */
export const CHARACTER_PART_STATES: readonly CharacterPartState[] = Object.freeze([
    'covered',
    'exposed',
    'nude',
]);

/** 服装部位固定状态后缀集合 */
export const OUTFIT_PART_STATES: readonly OutfitPartState[] = Object.freeze([
    'intact',
    'disheveled',
]);

export const CHARACTER_PART_KEY_SET: ReadonlySet<string> = new Set<string>(CHARACTER_PART_KEYS);
export const OUTFIT_PART_KEY_SET: ReadonlySet<string> = new Set<string>(OUTFIT_PART_KEYS);
export const CHARACTER_PART_STATE_SET: ReadonlySet<string> = new Set<string>(CHARACTER_PART_STATES);
export const OUTFIT_PART_STATE_SET: ReadonlySet<string> = new Set<string>(OUTFIT_PART_STATES);

/** 判断值是否为合法角色部位键 */
export function isCharacterPartKey(value: unknown): value is CharacterPartKey {
    return typeof value === 'string' && CHARACTER_PART_KEY_SET.has(value);
}

/** 判断值是否为合法服装部位键 */
export function isOutfitPartKey(value: unknown): value is OutfitPartKey {
    return typeof value === 'string' && OUTFIT_PART_KEY_SET.has(value);
}

/** 判断值是否为合法角色部位状态后缀 */
export function isCharacterPartState(value: unknown): value is CharacterPartState {
    return typeof value === 'string' && CHARACTER_PART_STATE_SET.has(value);
}

/** 判断值是否为合法服装部位状态后缀 */
export function isOutfitPartState(value: unknown): value is OutfitPartState {
    return typeof value === 'string' && OUTFIT_PART_STATE_SET.has(value);
}
