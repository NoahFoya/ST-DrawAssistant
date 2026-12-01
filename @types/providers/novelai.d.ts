/**
 * NovelAI 绘图服务提供方私有配置模型。
 *
 * @remarks
 * 包含 NovelAI 官方服务、官方反代及第三方兼容服务的连接信息、API 密钥与生图参数预设引用。
 */

import type { CommonServiceProfile, ProviderAssetCache } from '../provider';

/** NovelAI 服务商标识：官方服务、官方反代或用户自填地址的第三方中转接口 */
export type NovelAIServiceId = 'novelai-official' | 'novelai-proxy' | 'custom';

/** NovelAI 官方内置负向预设档位（跨代语义值，发送请求时按 V3 与 V4+ 架构映射为对应枚举整数） */
export type NovelAIUcPreset = 'heavy' | 'light' | 'human' | 'furry' | 'none';

/** NovelAI V5 推理档位（high 标准高质量 / medium 快速降步档） */
export type NovelAIV5Effort = 'high' | 'medium';

/** NovelAI 绘图服务提供方私有配置 */
export interface NovelAIProviderConfig {
    /** 当前服务商生效的基础接口地址（官方服务商时恒为官方地址） */
    readonly serverUrl: string;
    /** 当前服务商生效的访问认证密钥 */
    readonly apiKey: string;
    /** 当前选用的服务商标识 */
    readonly serviceId?: NovelAIServiceId;
    /** 当前服务商生效的模型资产缓存 */
    readonly assetCache?: ProviderAssetCache;
    /** 各服务商切换时暂存的连接信息与模型缓存 */
    readonly serviceProfiles?: Partial<Record<NovelAIServiceId, CommonServiceProfile>>;
    /** 当前激活的生图参数预设标识符 */
    readonly activeDrawingPresetId?: string;
}
