/**
 * 宿主运行环境识别与传输代理诊断工具 (`host-transport-diagnostics.ts`)。
 *
 * @remarks
 * 作为 `http-transport.ts` 的无网络请求基础模块：
 * 1. 管理宿主环境适配器注册与 SillyTavern / TauriTavern 环境检测；
 * 2. 提供标准化 `HttpError`、错误摘要提取与分场景连接排错建议。
 */

import type { ProviderType, TransportMode } from '@types';
import { logger } from './logger';

/** 宿主运行环境能力信息 */
export interface HostRuntimeInfo {
    /** 是否检测到 SillyTavern 上下文 */
    readonly hasSillyTavern: boolean;
    /** 是否运行在 TauriTavern 桌面或移动端外壳中 */
    readonly isTauriTavern: boolean;
    /** TauriTavern 平台标识（如 android / windows），仅在 TauriTavern 下有值 */
    readonly tauriPlatform?: string;
    /** TauriTavern 设备形态（desktop / mobile），仅在 TauriTavern 下有值 */
    readonly tauriKind?: string;
    /** 可读宿主描述文案 */
    readonly hostLabel: string;
    /** 当前页面协议（如 http: / https:） */
    readonly pageProtocol: string;
    /** 当前页面 Origin */
    readonly pageOrigin: string;
    /** 当前宿主是否具备 SillyTavern `/proxy/` 代理能力 */
    readonly supportsRelayProxy: boolean;
}

/** 传输与代理诊断信息构造选项 */
export interface HttpErrorOptions {
    /** 是否属于宿主代理或传输边界故障（如未开代理、TauriTavern 不支持、HTML 回退、私网拦截等） */
    readonly isTransportDiagnostic?: boolean;
    /** 是否属于接口鉴权失败（含 SillyTavern 将 401 改写为 400 Unauthorized 的场景） */
    readonly isAuthError?: boolean;
    /** 响应头集合，供调用方读取限流重置或重试间隔信息 */
    readonly headers?: Headers;
}

/** HTTP 请求异常结构 */
export class HttpError extends Error {
    public readonly status: number;
    public readonly statusText: string;
    public readonly details?: unknown;
    public readonly url: string;
    public readonly isTransportDiagnostic: boolean;
    public readonly isAuthError: boolean;
    public readonly headers?: Headers;

    public constructor(
        status: number,
        statusText: string,
        url: string,
        details?: unknown,
        options?: HttpErrorOptions
    ) {
        super(`HTTP ${status} ${statusText}: ${url}`);
        this.name = 'HttpError';
        this.status = status;
        this.statusText = statusText;
        this.url = url;
        this.details = details;
        this.isTransportDiagnostic = Boolean(options?.isTransportDiagnostic);
        this.isAuthError = Boolean(options?.isAuthError);
        this.headers = options?.headers;
    }
}

interface TauriWindowProbe {
    readonly __TAURI_RUNNING__?: unknown;
    readonly __TAURITAVERN__?: unknown;
    readonly __TAURITAVERN_HOST__?: {
        readonly platform?: unknown;
        readonly kind?: unknown;
    };
}

/** 宿主环境能力与 CSRF 请求头读取接口（由 host 层在启动时注入） */
export interface HostEnvironmentProvider {
    hasHostContext(): boolean;
    getRequestHeaders(): Record<string, string>;
}

let hostEnvironmentProvider: HostEnvironmentProvider | null = null;

/** 注册宿主环境适配器（通常由 `src/host` 模块自动或随入口初始化注册） */
export function registerHostEnvironmentProvider(
    provider: HostEnvironmentProvider | null
): void {
    hostEnvironmentProvider = provider;
}

/** 识别当前前端页面的宿主环境与代理能力 */
export function detectHostRuntime(): HostRuntimeInfo {
    if (typeof window === 'undefined') {
        return {
            hasSillyTavern: false,
            isTauriTavern: false,
            hostLabel: '非浏览器环境',
            pageProtocol: '',
            pageOrigin: '',
            supportsRelayProxy: true,
        };
    }

    const hasSillyTavern = Boolean(hostEnvironmentProvider?.hasHostContext());
    const tauriWin = window as unknown as TauriWindowProbe;
    const tauriHostObj = tauriWin.__TAURITAVERN_HOST__;
    const tauriPlatform =
        tauriHostObj && typeof tauriHostObj.platform === 'string'
            ? tauriHostObj.platform
            : undefined;
    const tauriKind =
        tauriHostObj && typeof tauriHostObj.kind === 'string'
            ? tauriHostObj.kind
            : undefined;
    const isTauriTavern = Boolean(
        tauriWin.__TAURI_RUNNING__ || tauriWin.__TAURITAVERN__ || tauriHostObj
    );
    const pageProtocol = window.location?.protocol || '';
    const pageOrigin = window.location?.origin || '';

    let hostLabel = '独立浏览器环境';
    if (isTauriTavern) {
        const suffix = [tauriPlatform, tauriKind].filter(Boolean).join('/');
        hostLabel = suffix ? `TauriTavern (${suffix})` : 'TauriTavern';
    } else if (hasSillyTavern) {
        hostLabel = 'SillyTavern Web 宿主';
    }

    return {
        hasSillyTavern,
        isTauriTavern,
        tauriPlatform,
        tauriKind,
        hostLabel,
        pageProtocol,
        pageOrigin,
        supportsRelayProxy: !isTauriTavern,
    };
}

/** 获取 SillyTavern 宿主环境的认证凭据与 CSRF Token 请求头 */
export function getHostRequestHeaders(): Record<string, string> {
    if (typeof window === 'undefined' || !hostEnvironmentProvider) {
        return {};
    }
    try {
        return hostEnvironmentProvider.getRequestHeaders() ?? {};
    } catch (err) {
        logger.warn('获取宿主 CSRF 请求头凭据异常:', err);
        return {};
    }
}

/** 生成针对 TauriTavern 环境选错「酒馆代理」时的显式提示文案 */
export function getTauriRelayUnsupportedMessage(targetUrl?: string): string {
    const targetSuffix = targetUrl ? ` [${targetUrl}]` : '';
    return `当前宿主为 TauriTavern，未提供 SillyTavern /proxy/ 代理转发接口，无法通过「酒馆代理」访问外部服务${targetSuffix}。请到「插件设置 -> 连接方式」切换为「浏览器直连」；若目标服务不支持跨域请求，请为后端开启跨域响应头或填写允许跨域的中转服务地址。`;
}

/** 从 HttpError.details 或纯文本中提取简洁可读的错误摘要 */
export function extractBriefErrorDetail(details: unknown, maxLen = 260): string | undefined {
    if (!details) return undefined;
    if (typeof details === 'string') {
        const cleaned = details.replace(/\s+/g, ' ').trim();
        return cleaned ? cleaned.slice(0, maxLen) : undefined;
    }
    if (typeof details === 'object' && !Array.isArray(details)) {
        const rec = details as Record<string, unknown>;
        const nestedErr =
            typeof rec.error === 'object' && rec.error !== null
                ? (rec.error as Record<string, unknown>)
                : undefined;
        const candidate =
            (typeof rec.error === 'string' && rec.error) ||
            (typeof nestedErr?.message === 'string' && nestedErr.message) ||
            (typeof rec.message === 'string' && rec.message) ||
            (typeof rec.detail === 'string' && rec.detail) ||
            (typeof rec.msg === 'string' && rec.msg);
        if (typeof candidate === 'string' && candidate.trim()) {
            return candidate.trim().slice(0, maxLen);
        }
    }
    return undefined;
}

/**
 * 统一解析生图请求抛出的 HttpError：
 * - 若属于代理/宿主传输边界诊断错误，优先返回完整原因与排错方案，避免被上层包装吞没；
 * - 若属于服务端业务响应错误，则交由各提供方解析器提取上游错误详情并执行通用回退。
 */
export function resolveHttpErrorMessage(
    err: HttpError,
    extractUpstreamDetail?: (details: unknown) => string | undefined | null
): string {
    if (err.isTransportDiagnostic && err.statusText) {
        return err.statusText;
    }
    const upstream = extractUpstreamDetail?.(err.details) ?? extractBriefErrorDetail(err.details);
    if (upstream) {
        return upstream;
    }
    if (err.statusText && err.statusText.trim()) {
        return `HTTP ${err.status} ${err.statusText.trim()}`;
    }
    return `HTTP ${err.status}`;
}

/** 按当前连接通道、宿主环境与生图服务生成对应上下文的连接排查指引 */
export function buildTransportTroubleshootingLines(options: {
    readonly transport: TransportMode;
    readonly providerType?: ProviderType;
    readonly hostRuntime?: HostRuntimeInfo;
}): string[] {
    const runtime = options.hostRuntime ?? detectHostRuntime();
    const providerType = options.providerType;
    const isLocalSelfHosted = providerType === 'comfyui' || providerType === 'sdwebui';

    if (options.transport === 'relay') {
        if (runtime.isTauriTavern) {
            return [
                '1. 当前宿主为 TauriTavern，原生不提供 SillyTavern /proxy/ 转发接口，无法使用「酒馆代理」；',
                '2. 请前往「插件设置 -> 连接方式」切换为「浏览器直连」；',
                isLocalSelfHosted
                    ? '3. 切换直连后，请确认本机生图服务已启动且启用跨域参数（ComfyUI 加 --enable-cors-header *；SD-WebUI 加 --api --cors-allow-origins=*）。'
                    : '3. 若切为浏览器直连后遇跨域拦截，请改用支持跨域的中转服务地址或在桌面端/支持跨域的客户端运行。',
            ];
        }

        const lines = [
            '1. 确认已在 SillyTavern 根目录 config.yaml 中设置 enableCorsProxy: true 并重启酒馆（或启动命令附加 --corsProxy）；',
            '2. 若目标地址为本机或局域网（127.0.0.1 / 192.168.x.x）且出现 500 错误，请检查 config.yaml 中 privateAddressWhitelist：关闭或将目标 IP 加入 allowedRanges，并查看酒馆终端报错日志；',
        ];
        if (isLocalSelfHosted) {
            lines.push(
                providerType === 'comfyui'
                    ? '3. 注意 ComfyUI 局部重绘因需表单上传文件不支持「酒馆代理」，如需重绘或降低延迟请配置 --enable-cors-header * 并切回「浏览器直连」。'
                    : '3. 请确认 SD-WebUI / Forge 已启动且带 --api 参数，并可在酒馆所在机器直接访问上方地址。'
            );
        } else {
            lines.push(
                '3. 请核对服务端地址（Base URL）、API Key 是否有效，以及酒馆后台所在网络能否正常连通目标接口。'
            );
        }
        return lines;
    }

    if (isLocalSelfHosted) {
        return [
            '1. 请确认本地/局域网生图服务（ComfyUI / SD-WebUI / Forge）已启动，并在浏览器直接打开上方地址确认可访问；',
            '2. 浏览器直连须配置跨域启动参数并重启服务：ComfyUI 添加 --enable-cors-header *（局域网另加 --listen 0.0.0.0），SD-WebUI 添加 --api --cors-allow-origins=*；',
            runtime.supportsRelayProxy
                ? '3. 若酒馆位于远程 HTTPS 域名而本地服务为 HTTP，请在「插件设置」切换为「酒馆代理」（需开启 enableCorsProxy: true）。'
                : '3. 当前 TauriTavern 宿主不支持「酒馆代理」，跨主机或远程场景请使用「浏览器直连」并确保服务端正确返回 CORS 响应头或配置 HTTPS。',
        ];
    }

    return [
        '1. 请核对上方服务商地址 (Base URL) 与 API Key 是否有效（注意官方与第三方中转密钥不可混用）；',
        '2. 若浏览器控制台出现 CORS 跨域或网络拦截错误，请确认服务商支持浏览器直连或更换支持跨域的自定义反代地址；',
        runtime.supportsRelayProxy
            ? '3. 若直连受浏览器跨域限制，可尝试在「插件设置」切换为「酒馆代理」（需酒馆开启 enableCorsProxy: true）。'
            : '3. 当前 TauriTavern 宿主不支持「酒馆代理」，请使用支持跨域的中转接口配合「浏览器直连」。',
    ];
}
