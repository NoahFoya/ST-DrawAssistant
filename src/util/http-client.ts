/**
 * HTTP 客户端与图像编解码工具聚合入口 (`http-client.ts`)。
 *
 * @remarks
 * 保持既有公开导出接口，内部按职责与单向依赖链拆分为：
 * - `host-transport-diagnostics.ts`：宿主运行环境检测、`HttpError` 与排错建议；
 * - `http-transport.ts`：HTTP 请求客户端、中止信号合成、代理编码与 Ping 连通性检测；
 * - `image-codec.ts`：Base64 / DataURL / Blob 图像编解码与魔数校验。
 */

export {
    HttpError,
    buildTransportTroubleshootingLines,
    detectHostRuntime,
    extractBriefErrorDetail,
    getHostRequestHeaders,
    registerHostEnvironmentProvider,
    resolveHttpErrorMessage,
    type HostEnvironmentProvider,
    type HostRuntimeInfo,
    type HttpErrorOptions,
} from './host-transport-diagnostics';

export {
    HttpClient,
    buildRelayProxyUrl,
    composeAbortSignals,
    createTimeoutAbortSignal,
    decodeRelayDisplayUrl,
    httpClient,
    releaseResponseAbortCleanup,
    sleepWithSignal,
    type ComposedAbortSignalHandle,
    type HttpRequestOptions,
    type PingOptions,
    type PingResult,
    type TimeoutAbortSignalHandle,
} from './http-transport';

export {
    base64ToBlob,
    blobToBase64,
    dataUrlToBlob,
    ensureValidImageBlob,
    imageInputToBase64,
    imageInputToBlob,
    type ImageInputOptions,
} from './image-codec';
