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
    looksLikeCloudflareOrHtmlChallenge,
    registerHostEnvironmentProvider,
    resolveHttpErrorMessage,
    validateHttpEndpointUrl,
    type HostEnvironmentProvider,
    type HostRuntimeInfo,
    type HtmlOrChallengeCheck,
    type HttpEndpointValidationResult,
    type HttpErrorOptions,
} from './host-transport-diagnostics';

export {
    HttpClient,
    buildRelayProxyUrl,
    composeAbortSignals,
    computeRemainingTimeoutMs,
    createTimeoutAbortSignal,
    decodeRelayDisplayUrl,
    formatUnexpectedBodyPreview,
    httpClient,
    parseJsonResponseSafely,
    probeTargetWithPostFallback,
    releaseResponseAbortCleanup,
    sleepWithSignal,
    unwrapBinaryResponseEncoding,
    type BinaryUnwrapResult,
    type ComposedAbortSignalHandle,
    type HttpRequestOptions,
    type PingMethod,
    type PingOptions,
    type PingResult,
    type PostFallbackProbeOptions,
    type TimeoutAbortSignalHandle,
} from './http-transport';

export {
    base64ToBlob,
    blobToBase64,
    dataUrlToBlob,
    decodeBase64ToBytes,
    ensureValidImageBlob,
    imageInputToBase64,
    imageInputToBlob,
    resolveValidatedSourceImage,
    type ImageInputOptions,
} from './image-codec';
