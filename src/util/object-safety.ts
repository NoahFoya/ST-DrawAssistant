/**
 * 公共纯对象检查、原型属性防护与存储配额异常识别工具。
 */

/** 对象合并与深拷贝时必须跳过的危险原型链属性名 */
export const FORBIDDEN_MERGE_KEYS: ReadonlySet<string> = new Set([
    '__proto__',
    'constructor',
    'prototype',
]);

/** 判断值是否为普通键值对象（排除 null、数组与自定义类实例） */
export function isPlainObject(item: unknown): item is Record<string, unknown> {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return false;
    }
    const proto = Object.getPrototypeOf(item);
    return proto === null || proto === Object.prototype;
}

/** 识别浏览器 IndexedDB / WebStorage 配额溢出异常 */
export function isQuotaExceededError(err: unknown): boolean {
    if (!err || typeof err !== 'object') {
        return false;
    }
    const record = err as { name?: unknown; message?: unknown };
    const name = typeof record.name === 'string' ? record.name : '';
    const msg = typeof record.message === 'string' ? record.message : '';
    return (
        name === 'QuotaExceededError' ||
        name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
        /quota\s*exceeded|exceeded.*quota/i.test(msg)
    );
}
