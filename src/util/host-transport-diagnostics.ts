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

function normalizeStructuredErrorCandidate(val: unknown, maxLen: number): string | undefined {
    if (typeof val === 'string') {
        const cleaned = val.replace(/\s+/g, ' ').trim();
        return cleaned ? cleaned.slice(0, maxLen) : undefined;
    }
    if (Array.isArray(val) && val.length > 0) {
        const parts = val
            .map((item) => {
                if (typeof item === 'string') return item.trim();
                if (item && typeof item === 'object') {
                    const rec = item as Record<string, unknown>;
                    return (
                        (typeof rec.msg === 'string' && rec.msg.trim()) ||
                        (typeof rec.message === 'string' && rec.message.trim()) ||
                        ''
                    );
                }
                return '';
            })
            .filter(Boolean);
        if (parts.length > 0) {
            return parts.join('; ').slice(0, maxLen);
        }
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
        const rec = val as Record<string, unknown>;
        const nested =
            (typeof rec.message === 'string' && rec.message.trim()) ||
            (typeof rec.msg === 'string' && rec.msg.trim());
        if (nested) {
            return nested.slice(0, maxLen);
        }
    }
    return undefined;
}

/** 从 HttpError.details、HTML 错页或网关 JSON 中提取简洁可读的错误摘要 */
export function extractBriefErrorDetail(details: unknown, maxLen = 260): string | undefined {
    if (!details) return undefined;
    if (typeof details === 'string') {
        const trimmed = details.trim();
        if (!trimmed) return undefined;
        if (looksLikeHtmlDocument(trimmed)) {
            const title = extractHtmlTitle(trimmed);
            return title ? `[网页错误: ${title.slice(0, maxLen)}]` : '[网页错误页面]';
        }
        if (/^\s*(?:<svg[\s>]|<\?xml\b)/i.test(trimmed)) {
            return '[SVG/XML 响应内容]';
        }
        const cleaned = trimmed.replace(/\s+/g, ' ');
        return cleaned ? cleaned.slice(0, maxLen) : undefined;
    }
    if (typeof details === 'object' && !Array.isArray(details)) {
        const rec = details as Record<string, unknown>;
        const rawCandidates = [
            rec.error,
            rec.message,
            rec.detail,
            rec.msg,
            rec.errors,
            rec.error_msg,
        ];
        for (const raw of rawCandidates) {
            const normalized = normalizeStructuredErrorCandidate(raw, maxLen);
            if (normalized) {
                return normalized;
            }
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
    readonly directOnly?: boolean;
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

    if (options.directOnly) {
        return [
            '1. 请核对上方服务商地址 (Base URL) 与 API Key 是否有效（注意官方与第三方中转密钥不可混用）；',
            '2. 本功能固定从浏览器直接发起请求，不经过酒馆代理队列；',
            '3. 若浏览器控制台出现 CORS 跨域或网络拦截错误，请确认服务商支持跨域直连或更换支持 CORS 的反代地址。',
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

/** HTTP 接口地址前置校验结果 */
export type HttpEndpointValidationResult =
    | { readonly ok: true; readonly normalizedUrl: string }
    | { readonly ok: false; readonly message: string };

/** 统一校验并规范化 HTTP/HTTPS 服务接口地址（去空白、去末尾斜杠、检查协议头） */
export function validateHttpEndpointUrl(
    rawUrl: string,
    options: {
        readonly emptyMessage?: string;
        readonly example?: string;
        readonly label?: string;
    } = {}
): HttpEndpointValidationResult {
    const label = options.label || '服务';
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        return {
            ok: false,
            message: options.emptyMessage || `请先配置${label}地址`,
        };
    }
    const normalized = trimmed.replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(normalized)) {
        const exampleHint = options.example
            ? `（例如 ${options.example}）`
            : '（例如 https://api.example.com）';
        return {
            ok: false,
            message: `${label}地址须以 http:// 或 https:// 开头${exampleHint}`,
        };
    }
    try {
        const parsed = new URL(normalized);
        if (
            (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
            !parsed.hostname
        ) {
            return {
                ok: false,
                message: `${label}地址格式无效：请填写有效的 http:// 或 https:// 地址`,
            };
        }
    } catch {
        return {
            ok: false,
            message: `${label}地址格式无效：请检查域名或端口书写是否正确`,
        };
    }
    return {
        ok: true,
        normalizedUrl: normalized,
    };
}

/** 从 HTML 前缀中提取页面标题 */
export function extractHtmlTitle(text: string): string | undefined {
    const match = text.match(/<title>([^<]{1,120})<\/title>/i);
    const cleaned = match?.[1]?.trim();
    return cleaned || undefined;
}

/** 判断文本前缀是否呈现 HTML 文档结构 */
export function looksLikeHtmlDocument(text: string): boolean {
    const trimmed = text.trimStart();
    if (!trimmed) {
        return false;
    }
    return (
        /^<!doctype\s+html/i.test(trimmed) ||
        /^<html[\s>]/i.test(trimmed) ||
        /^<head[\s>]/i.test(trimmed) ||
        /^<meta[\s>]/i.test(trimmed) ||
        /<title>[^<]*tauritavern/i.test(trimmed) ||
        /<meta[^>]+name=["']theme-color["']/i.test(trimmed)
    );
}

/** HTML / WAF 拦截检查结果 */
export interface HtmlOrChallengeCheck {
    readonly isHtml: boolean;
    readonly isWafChallenge: boolean;
    readonly title?: string;
}

/** 识别响应是否属于 HTML 网页或 Cloudflare / WAF 安全拦截质询页 */
export function looksLikeCloudflareOrHtmlChallenge(
    rawText: string,
    contentType?: string,
    headers?: Headers
): HtmlOrChallengeCheck {
    const normalizedCt = (
        contentType ||
        (typeof headers?.get === 'function' ? headers.get('content-type') : '') ||
        ''
    )
        .trim()
        .toLowerCase()
        .split(';')[0];
    const isHtml =
        normalizedCt === 'text/html' ||
        normalizedCt === 'application/xhtml+xml' ||
        looksLikeHtmlDocument(rawText);
    const title = isHtml ? extractHtmlTitle(rawText) : undefined;
    const cfMitigated =
        typeof headers?.get === 'function' ? headers.get('cf-mitigated')?.trim() : '';
    const hasWafPattern =
        /just a moment|attention required|checking your browser|enable javascript and cookies|cf-browser-verification|\/cdn-cgi\/challenge-platform|cloudflare/i.test(
            rawText
        ) || (typeof title === 'string' && /just a moment|attention required/i.test(title));

    return {
        isHtml,
        isWafChallenge: Boolean(cfMitigated) || (isHtml && hasWafPattern),
        title,
    };
}
