/**
 * 运行时静态 JSON / 文本资源统一读取辅助 (`static-config-reader`)。
 *
 * @remarks
 * 由 `StaticPresetLoader` 与 `StaticLexiconLoader` 共用，统一处理：
 * 1. 基于 `import.meta.url` 或自定义基准 URL 定位 `config/presets/` 与 `config/lexicon/`；
 * 2. Node `file:` 协议动态回退与浏览器端 `fetch` 读取及错误包装。
 */

interface NodeFsPromisesLike {
    readFile(path: URL, encoding: 'utf-8'): Promise<string>;
}

/** 静态配置资源读取选项 */
export interface StaticConfigReadOptions {
    readonly baseUrl?: string;
    readonly fetcher?: typeof fetch;
}

/**
 * 依据运行位置（打包产物 `dist/index.js` 或源码 `src/store/*.ts`）解析 `config/<subDir>/<fileName>` URL。
 */
export function resolveStaticConfigUrl(
    subDir: 'presets' | 'lexicon',
    fileName: string,
    baseUrl?: string,
    fallbackMetaUrl?: string
): URL {
    const anchorUrl = baseUrl || fallbackMetaUrl || import.meta.url;
    const normalized = anchorUrl.replace(/\\/g, '/');
    let pathname: string;
    try {
        pathname = new URL(normalized).pathname;
    } catch {
        pathname = normalized.replace(/[?#].*$/, '');
    }
    const relativePrefix = /\/src\/store\/[^/]+$/i.test(pathname)
        ? `../../config/${subDir}/`
        : `../config/${subDir}/`;
    return new URL(`${relativePrefix}${fileName}`, anchorUrl);
}

/**
 * 读取单个静态配置文件文本内容，并委托 `createError` 构造对应加载异常类。
 */
export async function readStaticConfigText(
    subDir: 'presets' | 'lexicon',
    fileName: string,
    options: StaticConfigReadOptions | undefined,
    createError: (fileName: string, message: string, cause?: unknown) => Error,
    fallbackMetaUrl?: string
): Promise<string> {
    const targetUrl = resolveStaticConfigUrl(subDir, fileName, options?.baseUrl, fallbackMetaUrl);
    const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
    const kindLabel = subDir === 'presets' ? '预设' : '词库';

    if (!options?.fetcher && targetUrl.protocol === 'file:') {
        if (!isNode) {
            throw createError(
                fileName,
                `浏览器环境中无法通过 file: 协议读取${kindLabel}文件，请检查扩展加载环境`
            );
        }

        try {
            const nodeFsModuleId = 'node:fs/promises';
            const fsPromises = (await import(
                /* webpackIgnore: true */ nodeFsModuleId
            )) as unknown as NodeFsPromisesLike;
            return await fsPromises.readFile(targetUrl, 'utf-8');
        } catch (err) {
            throw createError(
                fileName,
                err instanceof Error ? err.message : String(err),
                err
            );
        }
    }

    const fetchFn = options?.fetcher ?? globalThis.fetch;
    if (typeof fetchFn !== 'function') {
        throw createError(fileName, '当前环境缺少 fetch 实现');
    }

    let response: Response;
    try {
        response = await fetchFn(targetUrl.href, { cache: 'no-cache' });
    } catch (err) {
        throw createError(
            fileName,
            `网络请求异常: ${err instanceof Error ? err.message : String(err)}`,
            err
        );
    }

    if (!response.ok) {
        throw createError(fileName, `HTTP ${response.status} ${response.statusText}`);
    }

    try {
        return await response.text();
    } catch (err) {
        throw createError(
            fileName,
            `${subDir === 'lexicon' ? '响应内容读取' : 'JSON 解析'}失败: ${err instanceof Error ? err.message : String(err)}`,
            err
        );
    }
}
