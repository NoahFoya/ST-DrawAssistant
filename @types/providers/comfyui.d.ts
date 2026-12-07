/**
 * ComfyUI 绘图服务提供方私有配置模型。
 *
 * @remarks
 * 包含 ComfyUI 节点图执行引擎的专有连接、工作流模板与生图参数预设配置。
 */

import type { ProviderStoredConfig } from '../provider';

/** ComfyUI 绘图服务提供方私有配置 */
export interface ComfyUIProviderConfig
    extends Pick<ProviderStoredConfig, 'activeDrawingPresetId' | 'assetCache'> {
    /** 服务端基础接口地址 */
    readonly serverUrl: string;
}
