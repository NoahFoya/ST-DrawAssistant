/**
 * NovelAI 响应 ZIP 归档纯二进制解包器 (zip-extractor.ts)。
 *
 * @remarks
 * 无网络与宿主依赖：兼容官方原生 STORE (method = 0) 与第三方流式 Data Descriptor + Deflate (method = 8) ZIP，
 * 优先解析 Central Directory 读取真实大小与偏移，并通过浏览器原生 `DecompressionStream('deflate-raw')` 解压。
 */

import { detectImageMimeFromBytes } from '../../util/image-metadata';

interface ZipEntryRecord {
    fileName: string;
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    dataStart: number;
}

const IMAGE_ENTRY_EXT_REGEX = /\.(png|jpe?g|webp|gif|bmp|avif)$/i;

function inferMimeFromFileName(fileName: string, fallback: string): string {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
    if (lower.endsWith('.webp')) return 'image/webp';
    if (lower.endsWith('.gif')) return 'image/gif';
    if (lower.endsWith('.bmp')) return 'image/bmp';
    if (lower.endsWith('.avif')) return 'image/avif';
    if (lower.endsWith('.png')) return 'image/png';
    return fallback;
}

function findEocdOffset(bytes: Uint8Array, view: DataView): number {
    const minOffset = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOffset; i--) {
        if (
            bytes[i] === 0x50 &&
            bytes[i + 1] === 0x4b &&
            bytes[i + 2] === 0x05 &&
            bytes[i + 3] === 0x06
        ) {
            const cdSize = view.getUint32(i + 12, true);
            const cdOffset = view.getUint32(i + 16, true);
            const commentLen = view.getUint16(i + 20, true);
            if (i + 22 + commentLen <= bytes.length && cdOffset <= i && cdSize <= i - cdOffset) {
                return i;
            }
        }
    }
    return -1;
}

function parseCentralDirectoryEntries(bytes: Uint8Array, view: DataView): ZipEntryRecord[] {
    const eocdOffset = findEocdOffset(bytes, view);
    if (eocdOffset < 0) {
        return [];
    }

    const totalEntries = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);
    if (cdOffset + cdSize > eocdOffset || totalEntries === 0) {
        return [];
    }

    const entries: ZipEntryRecord[] = [];
    const decoder = new TextDecoder('utf-8');
    let offset = cdOffset;

    for (let i = 0; i < totalEntries && offset + 46 <= cdOffset + cdSize; i++) {
        if (
            bytes[offset] !== 0x50 ||
            bytes[offset + 1] !== 0x4b ||
            bytes[offset + 2] !== 0x01 ||
            bytes[offset + 3] !== 0x02
        ) {
            break;
        }

        const compressionMethod = view.getUint16(offset + 10, true);
        const compressedSize = view.getUint32(offset + 20, true);
        const uncompressedSize = view.getUint32(offset + 24, true);
        const fileNameLen = view.getUint16(offset + 28, true);
        const extraLen = view.getUint16(offset + 30, true);
        const commentLen = view.getUint16(offset + 32, true);
        const localHeaderOffset = view.getUint32(offset + 42, true);

        const nameStart = offset + 46;
        const nameEnd = nameStart + fileNameLen;
        if (nameEnd > bytes.length) {
            break;
        }
        const fileName = decoder.decode(bytes.subarray(nameStart, nameEnd));

        if (
            localHeaderOffset + 30 <= bytes.length &&
            bytes[localHeaderOffset] === 0x50 &&
            bytes[localHeaderOffset + 1] === 0x4b &&
            bytes[localHeaderOffset + 2] === 0x03 &&
            bytes[localHeaderOffset + 3] === 0x04
        ) {
            const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
            const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
            const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
            if (dataStart + compressedSize <= bytes.length) {
                entries.push({
                    fileName,
                    compressionMethod,
                    compressedSize,
                    uncompressedSize,
                    dataStart,
                });
            }
        }

        offset = nameEnd + extraLen + commentLen;
    }

    return entries;
}

function parseLocalHeaderEntries(bytes: Uint8Array, view: DataView): ZipEntryRecord[] {
    const entries: ZipEntryRecord[] = [];
    const decoder = new TextDecoder('utf-8');
    let offset = 0;

    while (offset <= bytes.length - 30) {
        if (
            bytes[offset] === 0x50 &&
            bytes[offset + 1] === 0x4b &&
            bytes[offset + 2] === 0x03 &&
            bytes[offset + 3] === 0x04
        ) {
            const compressionMethod = view.getUint16(offset + 8, true);
            const compressedSize = view.getUint32(offset + 18, true);
            const uncompressedSize = view.getUint32(offset + 22, true);
            const fileNameLength = view.getUint16(offset + 26, true);
            const extraFieldLength = view.getUint16(offset + 28, true);
            const nameStart = offset + 30;
            const dataStart = nameStart + fileNameLength + extraFieldLength;

            if (compressedSize > 0 && dataStart + compressedSize <= bytes.length) {
                const fileName = decoder.decode(bytes.subarray(nameStart, nameStart + fileNameLength));
                entries.push({
                    fileName,
                    compressionMethod,
                    compressedSize,
                    uncompressedSize,
                    dataStart,
                });
                offset = dataStart + compressedSize;
                continue;
            }
        }
        offset++;
    }

    return entries;
}

function selectZipImageEntry(bytes: Uint8Array): ZipEntryRecord {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let entries = parseCentralDirectoryEntries(bytes, view);
    if (entries.length === 0) {
        entries = parseLocalHeaderEntries(bytes, view);
    }

    const candidates = entries.filter((entry) => {
        if (!entry.fileName || entry.fileName.endsWith('/')) {
            return false;
        }
        if (entry.fileName.startsWith('__MACOSX/') || entry.fileName.includes('/__MACOSX/')) {
            return false;
        }
        return entry.compressedSize > 0;
    });

    if (candidates.length === 0) {
        throw new Error('NovelAI 响应 ZIP 解包失败：未找到有效图像条目');
    }

    return candidates.find((entry) => IMAGE_ENTRY_EXT_REGEX.test(entry.fileName)) ?? candidates[0];
}

const MAX_INFLATED_ZIP_BYTES = 64 * 1024 * 1024;

async function inflateRawBytes(compressed: Uint8Array): Promise<Uint8Array> {
    if (typeof DecompressionStream === 'undefined') {
        throw new Error('当前浏览器运行环境不支持原生 DecompressionStream("deflate-raw") 解压 Deflate ZIP');
    }
    const copied = new Uint8Array(compressed);
    const stream = new Blob([copied]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            if (!value || value.byteLength === 0) {
                continue;
            }
            totalBytes += value.byteLength;
            if (totalBytes > MAX_INFLATED_ZIP_BYTES) {
                await reader.cancel().catch(() => {});
                throw new Error('NovelAI 响应 ZIP 解压内容超过 64 MiB 上限，已中止解包');
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const output = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return output;
}

/**
 * 异步解包 NovelAI 返回的 ZIP 响应，提取首张有效图像 Blob。
 */
export async function extractImageFromZip(buffer: ArrayBuffer, mimeType = 'image/png'): Promise<Blob> {
    const bytes = new Uint8Array(buffer);
    const entry = selectZipImageEntry(bytes);
    const payloadSlice = bytes.subarray(entry.dataStart, entry.dataStart + entry.compressedSize);

    let outputBytes: Uint8Array;
    if (entry.compressionMethod === 0) {
        outputBytes = payloadSlice.slice();
    } else if (entry.compressionMethod === 8) {
        outputBytes = await inflateRawBytes(payloadSlice);
    } else {
        throw new Error(`NovelAI 响应 ZIP 使用了不支持的压缩方法 (method=${entry.compressionMethod})`);
    }

    if (outputBytes.length === 0) {
        throw new Error('NovelAI 响应 ZIP 解压结果为空 (0 字节)');
    }

    const resolvedMime =
        detectImageMimeFromBytes(outputBytes) ?? inferMimeFromFileName(entry.fileName, mimeType);
    const safeBytes = new Uint8Array(outputBytes);
    return new Blob([safeBytes], { type: resolvedMime });
}
