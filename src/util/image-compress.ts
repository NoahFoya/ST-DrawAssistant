/**
 * 图像格式与存储画质压缩处理函数。
 *
 * @remarks
 * 支持六档图像存储格式处理：
 * - 'original': 返回原始 Blob，不执行图像重编码；
 * - 'png': 统一为无损 PNG（原图已是 PNG 时直接原样返回，非 PNG 时转为 PNG）；
 * - 'webp-high': 转码为高画质 WebP (quality: 0.9)；
 * - 'webp-medium': 转码为标准 WebP (quality: 0.8)；
 * - 'jpeg-high': 转码为高画质 JPEG (quality: 0.92，自动纯白铺底)；
 * - 'jpeg-medium': 转码为标准 JPEG (quality: 0.85，自动纯白铺底)。
 * 优先采用 OffscreenCanvas 与 createImageBitmap 在无 DOM 干扰下高效率转码；
 * 当环境不支持 OffscreenCanvas 时降级为 HTMLCanvasElement 或在异常时安全回退原始 Blob。
 */

import type { ImageStorageQuality } from '@types';
import { blobToBase64 } from './image-codec';
import { detectImageMimeFromHeader } from './image-metadata';

function computeScaledDimensions(
    width: number,
    height: number,
    maxEdge?: number
): { width: number; height: number } {
    if (!maxEdge || (width <= maxEdge && height <= maxEdge)) {
        return { width, height };
    }
    const ratio = Math.min(maxEdge / width, maxEdge / height);
    return {
        width: Math.max(1, Math.round(width * ratio)),
        height: Math.max(1, Math.round(height * ratio)),
    };
}

interface CanvasEncodeResult {
    readonly blob: Blob;
    readonly width: number;
    readonly height: number;
}

/**
 * 内部共用的 Canvas 图像格式转码与可选等比缩放实现。
 */
async function encodeImageWithCanvasDetailed(
    blob: Blob,
    options: {
        targetMime: 'image/png' | 'image/webp' | 'image/jpeg';
        quality?: number;
        maxEdge?: number;
        fillOpaqueBackground?: boolean;
    }
): Promise<CanvasEncodeResult> {
    const { targetMime, quality, maxEdge, fillOpaqueBackground } = options;

    try {
        if (typeof createImageBitmap === 'function' && typeof OffscreenCanvas !== 'undefined') {
            const bitmap = await createImageBitmap(blob);
            try {
                const { width, height } = computeScaledDimensions(
                    bitmap.width,
                    bitmap.height,
                    maxEdge
                );
                const canvas = new OffscreenCanvas(width, height);
                const ctx = canvas.getContext('2d');
                if (ctx) {
                    if (fillOpaqueBackground) {
                        ctx.fillStyle = '#ffffff';
                        ctx.fillRect(0, 0, width, height);
                    }
                    if (width === bitmap.width && height === bitmap.height) {
                        ctx.drawImage(bitmap, 0, 0);
                    } else {
                        ctx.drawImage(bitmap, 0, 0, width, height);
                    }
                    const converted = await canvas.convertToBlob({
                        type: targetMime,
                        ...(quality !== undefined ? { quality } : {}),
                    });
                    if (converted && converted.size > 0 && converted.type === targetMime) {
                        return { blob: converted, width, height };
                    }
                    return {
                        blob,
                        width: bitmap.width || width,
                        height: bitmap.height || height,
                    };
                }
            } finally {
                bitmap.close();
            }
        } else if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
            const canvas = document.createElement('canvas');
            const ctx = canvas.getContext('2d');
            if (!ctx || typeof canvas.toBlob !== 'function') {
                return { blob, width: 0, height: 0 };
            }
            const img = document.createElement('img');
            const url = URL.createObjectURL(blob);
            try {
                await new Promise<void>((resolve, reject) => {
                    const timeoutTimer = setTimeout(() => {
                        img.onload = null;
                        img.onerror = null;
                        reject(new Error('Image decode timed out'));
                    }, 10000);
                    img.onload = () => {
                        clearTimeout(timeoutTimer);
                        img.onload = null;
                        img.onerror = null;
                        resolve();
                    };
                    img.onerror = (err) => {
                        clearTimeout(timeoutTimer);
                        img.onload = null;
                        img.onerror = null;
                        reject(err);
                    };
                    img.src = url;
                });
                const sourceW = img.naturalWidth || 512;
                const sourceH = img.naturalHeight || 512;
                const { width, height } = computeScaledDimensions(sourceW, sourceH, maxEdge);
                canvas.width = width;
                canvas.height = height;
                if (fillOpaqueBackground) {
                    ctx.fillStyle = '#ffffff';
                    ctx.fillRect(0, 0, width, height);
                }
                if (width === sourceW && height === sourceH) {
                    ctx.drawImage(img, 0, 0);
                } else {
                    ctx.drawImage(img, 0, 0, width, height);
                }
                const resultBlob = await new Promise<Blob>((resolve) => {
                    canvas.toBlob(
                        (b) =>
                            resolve(
                                b && b.size > 0 && b.type === targetMime ? b : blob
                            ),
                        targetMime,
                        quality
                    );
                });
                return {
                    blob: resultBlob,
                    width: resultBlob === blob ? sourceW : width,
                    height: resultBlob === blob ? sourceH : height,
                };
            } finally {
                URL.revokeObjectURL(url);
            }
        }
    } catch {
        // 环境不支持或编码异常时保留原始 Blob
    }

    return { blob, width: 0, height: 0 };
}

async function encodeImageWithCanvas(
    blob: Blob,
    options: {
        targetMime: 'image/png' | 'image/webp' | 'image/jpeg';
        quality?: number;
        maxEdge?: number;
        fillOpaqueBackground?: boolean;
    }
): Promise<Blob> {
    const res = await encodeImageWithCanvasDetailed(blob, options);
    return res.blob;
}

/**
 * 依据配置策略处理图像 Blob 存储画质与格式。
 *
 * @param blob 原始图像二进制数据
 * @param quality 存储画质策略
 * @returns 转码压缩后或原始的 Blob 数据
 */
export async function applyImageStorageQuality(
    blob: Blob,
    quality: ImageStorageQuality = 'original'
): Promise<Blob> {
    if (quality === 'original' || !blob) {
        return blob;
    }

    if (quality === 'png') {
        let isAlreadyPng = blob.type === 'image/png';
        if (!isAlreadyPng && typeof blob.arrayBuffer === 'function') {
            try {
                const header = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
                isAlreadyPng = detectImageMimeFromHeader(header) === 'image/png';
            } catch {
                // 忽略魔数读取异常
            }
        }
        if (isAlreadyPng) {
            return blob;
        }
        return encodeImageWithCanvas(blob, { targetMime: 'image/png' });
    }

    if (quality === 'jpeg-high' || quality === 'jpeg-medium') {
        const qualityValue = quality === 'jpeg-high' ? 0.92 : 0.85;
        return encodeImageWithCanvas(blob, {
            targetMime: 'image/jpeg',
            quality: qualityValue,
            fillOpaqueBackground: true,
        });
    }

    const qualityValue = quality === 'webp-high' ? 0.9 : 0.8;
    return encodeImageWithCanvas(blob, { targetMime: 'image/webp', quality: qualityValue });
}

/**
 * 将上传的素材预览图等比缩放至最大边长限制并转码为高画质 WebP Blob。
 *
 * @param blob 原始图片 Blob
 * @param maxEdge 允许的最大边长（像素），默认 1024
 */
export async function compressMaterialAvatar(blob: Blob, maxEdge = 1024): Promise<Blob> {
    if (!blob) {
        return blob;
    }
    return encodeImageWithCanvas(blob, {
        targetMime: 'image/webp',
        quality: 0.86,
        maxEdge,
    });
}

export interface PrepareVisionImageOptions {
    /** 最大边长限制（像素），默认 1024 */
    readonly maxEdge?: number;
    /** 转码质量（0-1），默认 0.85 */
    readonly quality?: number;
    /** 目标视觉 API 兼容格式（默认 'image/jpeg'，不用 WebP） */
    readonly targetMime?: 'image/jpeg' | 'image/png';
}

export interface PreparedVisionImage {
    readonly blob: Blob;
    readonly mimeType: string;
    readonly base64: string;
    readonly dataUrl: string;
    readonly width: number;
    readonly height: number;
}

/**
 * 将任意素材图或本地图片标准化为多模态视觉接口兼容的 JPEG/PNG 编码与 Base64 分片数据。
 */
export async function prepareImageForVisionApi(
    blob: Blob,
    options: PrepareVisionImageOptions = {}
): Promise<PreparedVisionImage> {
    if (!blob) {
        throw new Error('缺少待识别的图像数据');
    }
    const maxEdge = options.maxEdge ?? 1024;
    const quality = options.quality ?? 0.85;
    const targetMime = options.targetMime ?? 'image/jpeg';

    const encoded = await encodeImageWithCanvasDetailed(blob, {
        targetMime,
        quality,
        maxEdge,
        fillOpaqueBackground: targetMime === 'image/jpeg',
    });

    let resolvedMime = '';
    if (typeof encoded.blob.arrayBuffer === 'function') {
        try {
            const head = new Uint8Array(await encoded.blob.slice(0, 12).arrayBuffer());
            resolvedMime = detectImageMimeFromHeader(head) || '';
        } catch {
            // 忽略文件头魔数读取异常
        }
    }
    if (!resolvedMime) {
        throw new Error('无法识别图片格式，请上传有效的 PNG、JPEG、WebP 或 GIF 图片');
    }
    const mimeType = resolvedMime;
    const base64 = await blobToBase64(encoded.blob, false);
    const dataUrl = `data:${mimeType};base64,${base64}`;

    return {
        blob: encoded.blob,
        mimeType,
        base64,
        dataUrl,
        width: encoded.width,
        height: encoded.height,
    };
}
