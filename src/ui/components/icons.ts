/**
 * 统一矢量图标定义模块 (Icons)。
 *
 * @remarks
 * 提供全插件统一规格的内联 SVG 矢量图标结构定义与字符串渲染 helper：
 * - 严格区分保存（`save`，软盘图标）与下载（`download`，下箭头指向托盘）；
 * - 预设导入导出使用文件语义图标（`fileImport` 导入、`fileExport` 导出当前、`batchExport` 批量导出）；
 * - 元信息统一使用圆圈感叹号（`info`，`!` 图标）；
 * - 收藏统一使用星标描边（`star`）与星标实心（`starFilled`）。
 */

export type IconSvgAttrs = Readonly<Record<string, string | number>>;
export type IconShapeTag = 'path' | 'circle' | 'rect' | 'line' | 'polyline' | 'polygon';
export type IconShape = readonly [tag: IconShapeTag, attrs: IconSvgAttrs];

export const ICON_SHAPES = {
    /** 软盘保存图标（用于保存预设/配置） */
    save: [
        ['path', { d: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z' }],
        ['polyline', { points: '17 21 17 13 7 13 7 21' }],
        ['polyline', { points: '7 3 7 8 15 8' }],
    ],
    /** 下箭头下载图标（用于下载图片/文件到本地） */
    download: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '7 10 12 15 17 10' }],
        ['line', { x1: 12, y1: 15, x2: 12, y2: 3 }],
    ],
    /** 上箭头上传图标 */
    upload: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '17 8 12 3 7 8' }],
        ['line', { x1: 12, y1: 3, x2: 12, y2: 15 }],
    ],
    /** 导入图标（托盘向上箭头，用于从本地载入预设文件） */
    import: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '17 8 12 3 7 8' }],
        ['line', { x1: 12, y1: 3, x2: 12, y2: 15 }],
    ],
    /** 导出图标（托盘向下箭头，用于将预设导出下载到本地） */
    export: [
        ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
        ['polyline', { points: '7 10 12 15 17 10' }],
        ['line', { x1: 12, y1: 15, x2: 12, y2: 3 }],
    ],
    /** 文件导入图标（向内箭头进入文件，与 SillyTavern fa-file-import 风格一致） */
    fileImport: [
        ['path', { d: 'M5 22h14a2 2 0 0 0 2-2V7.5L15.5 2H7a2 2 0 0 0-2 2v4' }],
        ['polyline', { points: '15 2 15 8 21 8' }],
        ['path', { d: 'M3 15h10' }],
        ['path', { d: 'm10 18 3-3-3-3' }],
    ],
    /** 文件导出图标（向外箭头离开文件，与 SillyTavern fa-file-export 风格一致） */
    fileExport: [
        ['path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-4' }],
        ['polyline', { points: '14 2 14 8 20 8' }],
        ['path', { d: 'M12 15h10' }],
        ['path', { d: 'm18 11 4 4-4 4' }],
    ],
    /** 批量导出图标（双层叠文件 + 向外导出箭头） */
    batchExport: [
        ['path', { d: 'M16 4h2a2 2 0 0 1 2 2v4' }],
        ['path', { d: 'M4 8V6a2 2 0 0 1 2-2h2' }],
        ['rect', { x: 8, y: 2, width: 8, height: 4, rx: 1, ry: 1 }],
        ['path', { d: 'M14 22H6a2 2 0 0 1-2-2V10' }],
        ['path', { d: 'M12 15h10' }],
        ['path', { d: 'm18 11 4 4-4 4' }],
    ],
    /** 元信息感叹号 `!` 图标（圆圈内感叹号） */
    info: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['line', { x1: 12, y1: 8, x2: 12, y2: 12 }],
        ['line', { x1: 12, y1: 16, x2: 12.01, y2: 16 }],
    ],
    /** 帮助问号 `?` 图标（圆圈内问号，用于使用引导与规则说明） */
    helpCircle: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['path', { d: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3' }],
        ['line', { x1: 12, y1: 17, x2: 12.01, y2: 17 }],
    ],
    /** 纯问号 `?` 图标（无外圈，用于外层已有方形/圆形边框的顶栏帮助按钮） */
    help: [
        ['path', { d: 'M9.1 8.6a3 3 0 0 1 5.8 1c0 2-2.9 2.9-2.9 3.9' }],
        ['line', { x1: 12, y1: 17.5, x2: 12.01, y2: 17.5 }],
    ],
    /** 未收藏描边星标 */
    star: [
        [
            'polygon',
            { points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2' },
        ],
    ],
    /** 已收藏实心星标 */
    starFilled: [
        [
            'polygon',
            {
                points: '12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2',
                fill: 'currentColor',
            },
        ],
    ],
    /** 新建/添加加号 */
    plus: [
        ['line', { x1: 12, y1: 5, x2: 12, y2: 19 }],
        ['line', { x1: 5, y1: 12, x2: 19, y2: 12 }],
    ],
    /** 减号 */
    minus: [['line', { x1: 5, y1: 12, x2: 19, y2: 12 }]],
    /** 确认对勾 */
    check: [['polyline', { points: '20 6 9 17 4 12' }]],
    /** 复制 */
    copy: [
        ['rect', { x: 9, y: 9, width: 13, height: 13, rx: 2, ry: 2 }],
        ['path', { d: 'M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1' }],
    ],
    /** 编辑/重命名 */
    edit: [
        ['path', { d: 'M11 5H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7' }],
        ['path', { d: 'M18.5 3.5a2.121 2.121 0 0 1 3 3L12 16l-4 1 1-4 9.5-9.5z' }],
    ],
    /** 外发/导出/外部链接 */
    external: [
        ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
        ['polyline', { points: '15 3 21 3 21 9' }],
        ['line', { x1: 10, y1: 14, x2: 21, y2: 3 }],
    ],
    /** 刷新/重置/重新生成 */
    refresh: [
        ['polyline', { points: '22 5 22 10 17 10' }],
        ['polyline', { points: '2 19 2 14 7 14' }],
        ['path', { d: 'M4.2 9.2a8.2 8.2 0 0 1 13.7-3.1L22 10M2 14l4.1 3.9A8.2 8.2 0 0 0 19.8 14.8' }],
    ],
    /** 撤销 */
    undo: [
        ['path', { d: 'M3 7v6h6' }],
        ['path', { d: 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13' }],
    ],
    /** 重做 */
    redo: [
        ['path', { d: 'M21 7v6h-6' }],
        ['path', { d: 'M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13' }],
    ],
    /** 删除垃圾桶 */
    trash: [
        ['polyline', { points: '4 7 6 7 20 7' }],
        ['path', { d: 'M19 7v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V7m3 0V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }],
    ],
    /** 关闭叉号 */
    close: [
        ['line', { x1: 18, y1: 6, x2: 6, y2: 18 }],
        ['line', { x1: 6, y1: 6, x2: 18, y2: 18 }],
    ],
    /** 参数调节/微调重绘控制 */
    sliders: [
        ['line', { x1: 4, y1: 21, x2: 4, y2: 14 }],
        ['line', { x1: 4, y1: 10, x2: 4, y2: 3 }],
        ['line', { x1: 12, y1: 21, x2: 12, y2: 12 }],
        ['line', { x1: 12, y1: 8, x2: 12, y2: 3 }],
        ['line', { x1: 20, y1: 21, x2: 20, y2: 16 }],
        ['line', { x1: 20, y1: 12, x2: 20, y2: 3 }],
        ['line', { x1: 2, y1: 14, x2: 6, y2: 14 }],
        ['line', { x1: 10, y1: 8, x2: 14, y2: 8 }],
        ['line', { x1: 18, y1: 16, x2: 22, y2: 16 }],
    ],
    /** 画笔/涂抹工具 */
    brush: [
        ['path', { d: 'm9.06 11.9 8.07-8.06a2.85 2.85 0 1 1 4.03 4.03l-8.06 8.08' }],
        [
            'path',
            {
                d: 'M7.07 14.94c-1.66 0-3 1.35-3 3.02 0 1.33-2.5 1.52-2 2.02 1.08 1.1 2.49 2.02 4 2.02 2.2 0 4-1.8 4-4.04a3.01 3.01 0 0 0-3-3.02z',
            },
        ],
    ],
    /** 橡皮擦 */
    eraser: [
        ['path', { d: 'm7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21' }],
        ['path', { d: 'M22 21H7' }],
        ['path', { d: 'm5 11 9 9' }],
    ],
    /** 搜索放大镜 */
    search: [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }],
    ],
    /** 放大 */
    zoomIn: [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }],
        ['line', { x1: 11, y1: 8, x2: 11, y2: 14 }],
        ['line', { x1: 8, y1: 11, x2: 14, y2: 11 }],
    ],
    /** 缩小 */
    zoomOut: [
        ['circle', { cx: 11, cy: 11, r: 8 }],
        ['line', { x1: 21, y1: 21, x2: 16.65, y2: 16.65 }],
        ['line', { x1: 8, y1: 11, x2: 14, y2: 11 }],
    ],
    /** 图像图标 */
    image: [
        ['rect', { x: 3, y: 3, width: 18, height: 18, rx: 2, ry: 2 }],
        ['circle', { cx: 8.5, cy: 8.5, r: 1.5 }],
        ['polyline', { points: '21 15 16 10 5 21' }],
    ],
    /** 调色盘/绘画 */
    palette: [
        ['circle', { cx: 13.5, cy: 6.5, r: '.5', fill: 'currentColor' }],
        ['circle', { cx: 17.5, cy: 10.5, r: '.5', fill: 'currentColor' }],
        ['circle', { cx: 8.5, cy: 7.5, r: '.5', fill: 'currentColor' }],
        ['circle', { cx: 6.5, cy: 12.5, r: '.5', fill: 'currentColor' }],
        [
            'path',
            {
                d: 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z',
            },
        ],
    ],
    /** 星光/生成 */
    sparkles: [
        [
            'path',
            {
                d: 'm12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z',
            },
        ],
        ['path', { d: 'M5 3v4' }],
        ['path', { d: 'M19 17v4' }],
        ['path', { d: 'M3 5h4' }],
        ['path', { d: 'M17 19h4' }],
    ],
    /** 警告三角 */
    alertTriangle: [
        ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
        ['line', { x1: 12, y1: 9, x2: 12, y2: 13 }],
        ['line', { x1: 12, y1: 17, x2: 12.01, y2: 17 }],
    ],
    /** 警告图标别名 */
    warning: [
        ['path', { d: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z' }],
        ['line', { x1: 12, y1: 9, x2: 12, y2: 13 }],
        ['line', { x1: 12, y1: 17, x2: 12.01, y2: 17 }],
    ],
    /** 时钟/排队等待 */
    clock: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['polyline', { points: '12 6 12 12 16 14' }],
    ],
    /** 禁用/空圆斜杠 */
    ban: [
        ['circle', { cx: 12, cy: 12, r: 10 }],
        ['line', { x1: 4.93, y1: 4.93, x2: 19.07, y2: 19.07 }],
    ],
    /** 标签 */
    tag: [
        ['path', { d: 'M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z' }],
        ['line', { x1: 7, y1: 7, x2: 7.01, y2: 7 }],
    ],
    /** 左箭头 */
    chevronLeft: [['polyline', { points: '15 18 9 12 15 6' }]],
    /** 右箭头 */
    chevronRight: [['polyline', { points: '9 18 15 12 9 6' }]],
    /** 下拉箭头 */
    chevronDown: [['polyline', { points: '6 9 12 15 18 9' }]],
    /** 上拉/上移箭头 */
    chevronUp: [['polyline', { points: '18 15 12 9 6 15' }]],
    /** 上下双箭头（展开全部） */
    chevronsUpDown: [
        ['polyline', { points: '7 15 12 20 17 15' }],
        ['polyline', { points: '7 9 12 4 17 9' }],
    ],
    /** 向内双箭头（折叠全部） */
    chevronsDownUp: [
        ['polyline', { points: '7 20 12 15 17 20' }],
        ['polyline', { points: '7 4 12 9 17 4' }],
    ],
    /** 排序/按顺序重排 */
    arrowUpDown: [
        ['polyline', { points: '7 10 12 5 17 10' }],
        ['line', { x1: 12, y1: 5, x2: 12, y2: 19 }],
        ['polyline', { points: '17 14 12 19 7 14' }],
    ],
    /** 开关/批量启用禁用 */
    toggleRight: [
        ['rect', { x: 1, y: 5, width: 22, height: 14, rx: 7, ry: 7 }],
        ['circle', { cx: 16, cy: 12, r: 3 }],
    ],
    /** 竖向拖动手柄 (6 点阵) */
    grip: [
        ['circle', { cx: 9, cy: 6, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 9, cy: 12, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 9, cy: 18, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 15, cy: 6, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 15, cy: 12, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 15, cy: 18, r: 1.5, fill: 'currentColor' }],
    ],
    /** 明文眼睛 */
    eye: [
        ['path', { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' }],
        ['circle', { cx: 12, cy: 12, r: 3 }],
    ],
    /** 密文眼睛划线 */
    eyeOff: [
        [
            'path',
            {
                d: 'M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24',
            },
        ],
        ['line', { x1: 1, y1: 1, x2: 23, y2: 23 }],
    ],
    /** 更多操作（三点水平省略号） */
    more: [
        ['circle', { cx: 12, cy: 12, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 19, cy: 12, r: 1.5, fill: 'currentColor' }],
        ['circle', { cx: 5, cy: 12, r: 1.5, fill: 'currentColor' }],
    ],
} as const satisfies Record<string, ReadonlyArray<IconShape>>;

export type IconName = keyof typeof ICON_SHAPES;

function serializeShape([tag, attrs]: IconShape): string {
    const attrText = Object.entries(attrs)
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ');
    return `<${tag} ${attrText}></${tag}>`;
}

/**
 * 生成指定尺寸的 SVG 矢量图标字符串（供命令式 DOM 与调试台使用）。
 *
 * @param name 图标名称
 * @param size 像素宽高尺寸，默认 14
 */
export function renderIcon(name: IconName, size = 14): string {
    const body = ICON_SHAPES[name].map(serializeShape).join('');
    return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

/** 默认 14×14 规格的标准矢量图标字典 */
export const ICONS: Readonly<Record<IconName, string>> = Object.freeze(
    (Object.keys(ICON_SHAPES) as IconName[]).reduce(
        (acc, key) => {
            acc[key] = renderIcon(key, 14);
            return acc;
        },
        {} as Record<IconName, string>
    )
);
