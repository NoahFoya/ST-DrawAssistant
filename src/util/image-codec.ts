/**
 * 图像二进制编解码、URL/DataURL 转换与魔数有效性校验工具 (`image-codec.ts`)。
 *
 * @remarks
 * 基于 `httpClient` 与字节魔数嗅探器提供 Base64 / DataURL / Blob 互转，
 * 并统一校验返回图像载体，避免将伪装的 HTML 或 JSON 错误页当成有效图像入库。
 */

import type { TransportMode } from '@types';
import { httpClient } from './http-transport';
import { detectImageMimeFromHeader } from './image-metadata';

/** 将 Base64 字符串解码为原始字节数组 */
export function decodeBase64ToBytes(b64: string): Uint8Array {
    const rawSegment = b64.includes(',') ? b64.split(',')[1] : b64;
    const normalized = rawSegment
        .replace(/\s+/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const binaryStr = atob(normalized);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
        bytes[i] = binaryStr.charCodeAt(i);
    }
    return bytes;
}

/** 将 Base64 编码的图像字符串转换为 Blob 二进制对象 */
export function base64ToBlob(b64: string, mimeType = 'image/png'): Blob {
    const bytes = decodeBase64ToBytes(b64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new Blob([copy.buffer], { type: mimeType });
}

/** 将 Data URL 字符串解码还原为 Blob 对象 */
export function dataUrlToBlob(dataUrl: string): Blob | null {
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
        return null;
    }

    const commaIdx = dataUrl.indexOf(',');
    if (commaIdx === -1) {
        return null;
    }

    const header = dataUrl.slice(0, commaIdx);
    const body = dataUrl.slice(commaIdx + 1).trim();
    if (!body) {
        return null;
    }

    const mimeMatch = header.match(/^data:([^;,]+)/i);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/webp';
    const isBase64 = /;base64/i.test(header);

    try {
        if (!isBase64) {
            return new Blob([decodeURIComponent(body)], { type: mimeType });
        }
        return base64ToBlob(body, mimeType);
    } catch {
        return null;
    }
}

/** 将 Blob 二进制对象转换为 Base64 编码字符串 */
export async function blobToBase64(blob: Blob, withPrefix = false): Promise<string> {
    const mimeType = blob.type || 'image/png';

    if (typeof blob.arrayBuffer === 'function') {
        const buffer = await blob.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        let binary = '';
        const chunkSize = 8192;
        for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
        }
        const base64 = btoa(binary);
        return withPrefix ? `data:${mimeType};base64,${base64}` : base64;
    }

    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
            const res = (reader.result as string) || '';
            if (!res) {
                resolve('');
                return;
            }
            if (withPrefix) {
                resolve(res);
            } else {
                const commaIdx = res.indexOf(',');
                resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
            }
        };
        reader.onerror = () => reject(reader.error || new Error('读取 Blob 转换 Base64 失败'));
        reader.readAsDataURL(blob);
    });
}

/** 图像输入转换配置项 */
export interface ImageInputOptions {
    /** 中止信号 */
    signal?: AbortSignal;
    /** 超时时间（毫秒），默认 60000 */
    timeoutMs?: number;
    /** 传输通道（direct | relay） */
    transport?: TransportMode;
    /** 指定转换 MIME 类型，默认为 'image/png' */
    mimeType?: string;
}

/** 判断输入字符串是否为宿主本地同源静态资源路径（避开 JPEG Raw Base64 的 /9j/ 前缀） */
function isHostRelativeAssetPath(input: string): boolean {
    if (!input.startsWith('/') || input.startsWith('//') || input.startsWith('/9j/')) {
        return false;
    }
    return (
        /^\/(?:images|user\/images|assets|api|backgrounds|characters)\//.test(input) ||
        /^(?:\/[^/?#\s]+)+\.(?:png|jpe?g|webp|gif|bmp|avif)(?:[?#].*)?$/i.test(input)
    );
}

/** 将 Blob 二进制或 Base64 / URL 图像输入转换为不含前缀的 Base64 字符串 */
export async function imageInputToBase64(
    input: Blob | string,
    options?: ImageInputOptions
): Promise<string> {
    if (typeof input === 'string') {
        if (
            input.startsWith('blob:') ||
            input.startsWith('http:') ||
            input.startsWith('https:') ||
            isHostRelativeAssetPath(input)
        ) {
            const fetchedBlob = await imageInputToBlob(input, options);
            return blobToBase64(fetchedBlob);
        }
        return input.includes(',') ? input.split(',')[1] : input;
    }
    return blobToBase64(input);
}

/** 将 Blob 或 Base64 / URL 图像输入转换为二进制 Blob 对象 */
export async function imageInputToBlob(
    input: Blob | string,
    mimeTypeOrOptions: string | ImageInputOptions = 'image/png',
    extraOptions?: ImageInputOptions
): Promise<Blob> {
    if (input instanceof Blob) {
        return input;
    }
    const opts: ImageInputOptions =
        typeof mimeTypeOrOptions === 'string'
            ? { ...extraOptions, mimeType: mimeTypeOrOptions }
            : mimeTypeOrOptions;
    const mimeType = opts.mimeType ?? 'image/png';

    if (typeof input === 'string') {
        if (input.startsWith('http:') || input.startsWith('https:')) {
            const resp = await httpClient.fetch(input, {
                method: 'GET',
                signal: opts.signal,
                timeoutMs: opts.timeoutMs ?? 60000,
                transport: opts.transport,
                retries: 0,
            });
            return await resp.blob();
        }
        if (isHostRelativeAssetPath(input)) {
            const resp = await httpClient.fetchHost(input, {
                method: 'GET',
                signal: opts.signal,
                timeoutMs: opts.timeoutMs ?? 60000,
                retries: 0,
            });
            return await resp.blob();
        }
        if (input.startsWith('blob:')) {
            const resp = await fetch(input, { signal: opts.signal });
            if (!resp.ok) {
                throw new Error(`图像资源拉取失败: HTTP ${resp.status}`);
            }
            return await resp.blob();
        }
        return base64ToBlob(input, mimeType);
    }
    throw new Error('不支持的图像输入格式');
}

function isDisguisedErrorPayload(bytes: Uint8Array, declaredMime: string): boolean {
    const lowerMime = declaredMime.trim().toLowerCase().split(';')[0];
    if (
        lowerMime &&
        (lowerMime === 'image/svg+xml' ||
            (!lowerMime.startsWith('image/') &&
                (lowerMime.startsWith('text/') ||
                    lowerMime.includes('json') ||
                    lowerMime.includes('xml'))))
    ) {
        return true;
    }

    const headText = new TextDecoder('utf-8')
        .decode(bytes.subarray(0, 128))
        .trimStart()
        .toLowerCase();

    return (
        headText.startsWith('<!doctype') ||
        headText.startsWith('<html') ||
        headText.startsWith('<head') ||
        headText.startsWith('<body') ||
        headText.startsWith('<svg') ||
        headText.startsWith('<?xml') ||
        headText.startsWith('{"error"') ||
        headText.startsWith('{"message"') ||
        headText.startsWith('{"detail"') ||
        headText.startsWith('{"statuscode"') ||
        (headText.startsWith('[') && /["'](?:error|message|detail)["']/.test(headText))
    );
}

/** 校验图像 Blob 非空且非 HTML/JSON 错误页，并在字节魔数明确时修正标准图像 MIME 类型 */
export async function ensureValidImageBlob(
    blob: Blob | null | undefined,
    sourceName = '生图服务'
): Promise<Blob> {
    if (!blob || blob.size === 0) {
        throw new Error(`${sourceName} 返回了空图像数据 (0 字节)`);
    }

    const headBuffer = await blob.slice(0, 128).arrayBuffer();
    const headBytes = new Uint8Array(headBuffer);
    const detectedMime = detectImageMimeFromHeader(headBytes);

    if (!detectedMime && isDisguisedErrorPayload(headBytes, blob.type || '')) {
        throw new Error(`${sourceName} 返回非图像错误响应 (${blob.type || 'unknown'})`);
    }

    if (detectedMime && blob.type !== detectedMime) {
        return blob.slice(0, blob.size, detectedMime);
    }

    return blob;
}

/** 拉取、校验参考图输入并返回与实际字节魔数一致的 Base64 与 MIME 类型 */
export async function resolveValidatedSourceImage(
    input: Blob | string,
    options: ImageInputOptions = {}
): Promise<{ readonly base64: string; readonly mimeType: string }> {
    const rawBlob = await imageInputToBlob(input, options);
    const validBlob = await ensureValidImageBlob(rawBlob, '参考图像');
    const base64 = await blobToBase64(validBlob);
    return {
        base64,
        mimeType: validBlob.type || options.mimeType || 'image/png',
    };
}
