/**
 * 通用格式化、选择器转义与带前缀 ID 生成辅助函数 (`format.ts`)。
 */

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

/** 转义 HTML 文本特殊字符，防止片段拼接导致标签注入 */
export function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** 转义 CSS 属性选择器中的字符串值，在缺乏 `CSS.escape` 时回退反斜杠与双引号转义 */
export function escapeCssAttrValue(value: string): string {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(value);
    }
    return value.replace(/["\\]/g, '\\$&');
}

/** 将字节数格式化为紧凑可读的存储容量文案（保留 1 位小数） */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return '0 B';
    }
    const unitIndex = Math.max(
        0,
        Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
    );
    const val = bytes / Math.pow(1024, unitIndex);
    return `${val.toFixed(1)} ${BYTE_UNITS[unitIndex]}`;
}

/** 将时间戳格式化为 `HH:MM:SS` */
export function formatTimeHms(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 将时间戳格式化为 `MM-DD` */
export function formatMonthDay(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 将时间戳格式化为 `MM-DD HH:MM` */
export function formatMonthDayTime(ts: number): string {
    const d = new Date(ts);
    return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 生成带业务前缀的短唯一标识符（Base36 时间戳 + 随机串） */
export function createScopedId(
    prefix: string,
    randomLen = 4,
    timestampMs = Date.now()
): string {
    const normalized = prefix.endsWith('_') ? prefix : `${prefix}_`;
    return `${normalized}${timestampMs.toString(36)}_${Math.random().toString(36).slice(2, 2 + randomLen)}`;
}
