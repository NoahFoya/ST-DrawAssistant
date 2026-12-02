/**
 * 分场景使用引导弹窗 (OnboardingGuideModal)。
 *
 * @remarks
 * 基于 Preact JSX + Signals 实现：
 * 1. 按功能链路拆分为「插件设置」「服务端设置（6 个生图服务独立说明）」「提示词与词库」「素材与简写宏」「楼层与图库」「预设与工具」六大板块；
 * 2. 采用渐进分层阅读设计：每页由「3 步流程图」+ 双栏要点卡组成，排障与进阶细则收进默认折叠区且展开后随主滚动区自适应；
 * 3. 首次进入插件设置、各自服务端或提示词/素材页自动弹出一次对应引导；设置顶栏 ? 图标按当前全部 16 个功能页签精确直达所属板块；
 * 4. 接入 OverlayStack 集中层级管理，支持左右方向键切换板块、Esc 键、遮罩点击与「我知道了」退出。
 */

import { Fragment, render, type ComponentChildren, type VNode } from 'preact';
import { batch, computed, effect, signal, type ReadonlySignal, type Signal } from '@preact/signals';
import type { ProviderType } from '@types';
import type { Disposable } from '../types';
import { bindBackdropDismiss, overlayStack } from '../framework/overlay-stack';
import '../framework/preact-adapter';
import { renderIcon } from '../components/icons';
import { scrollChildIntoContainerView } from '../layout/viewport';

export type GuideSectionId =
    | 'plugin'
    | 'provider'
    | 'prompts'
    | 'materials'
    | 'gallery'
    | 'tools';

export interface OnboardingGuideModalOptions {
    /** 初始激活的引导板块（默认 'plugin'） */
    readonly section?: GuideSectionId;
    /** 当 section 为 'provider' 时的初始选中服务端（默认 'comfyui'） */
    readonly provider?: ProviderType;
    /** 关闭回调 */
    readonly onClose?: () => void;
    /** 点击底部「前往配置页」快捷跳转回调 */
    readonly onNavigateTarget?: (targetTabId: string) => void;
}

interface GuideCardSpec {
    readonly title: string;
    readonly badge?: string;
    readonly badgeMuted?: boolean;
    readonly highlight?: boolean;
    readonly spanFull?: boolean;
    readonly bullets: ReadonlyArray<{ readonly lead?: string; readonly body: string }>;
}

interface GuideDetailBlock {
    readonly summary: string;
    readonly badge?: string;
    readonly items: ReadonlyArray<{ readonly lead?: string; readonly body: string }>;
}

interface GuideFlowNode {
    readonly step: string;
    readonly title: string;
    readonly desc: string;
}

interface GuidePageContent {
    readonly kicker: string;
    readonly title: string;
    readonly subtitle: string;
    readonly cardLayout?: 'stack' | 'grid';
    readonly flowNodes: readonly GuideFlowNode[];
    readonly cards: readonly GuideCardSpec[];
    readonly details?: readonly GuideDetailBlock[];
    readonly targetTabId: string;
    readonly targetLabel: string;
}

interface GuideSectionMeta {
    readonly id: GuideSectionId;
    readonly num: string;
    readonly label: string;
}

interface GuideProviderMeta {
    readonly id: ProviderType;
    readonly label: string;
}

const GUIDE_SECTIONS: readonly GuideSectionMeta[] = [
    { id: 'plugin', num: '1', label: '插件设置' },
    { id: 'provider', num: '2', label: '服务端设置' },
    { id: 'prompts', num: '3', label: '提示词与词库' },
    { id: 'materials', num: '4', label: '素材与简写宏' },
    { id: 'gallery', num: '5', label: '楼层与图库' },
    { id: 'tools', num: '6', label: '预设与工具' },
];

const GUIDE_SECTION_ORDER: readonly GuideSectionId[] = GUIDE_SECTIONS.map((s) => s.id);

const GUIDE_PROVIDERS: readonly GuideProviderMeta[] = [
    { id: 'comfyui', label: 'ComfyUI' },
    { id: 'sdwebui', label: 'SD-WebUI' },
    { id: 'novelai', label: 'NovelAI' },
    { id: 'openai', label: 'OpenAI 兼容' },
    { id: 'gemini', label: 'Google Gemini' },
    { id: 'grok', label: 'xAI Grok' },
];

const PLUGIN_GUIDE_CONTENT: GuidePageContent = {
    kicker: 'ST-DrawAssistant 使用引导 · 插件设置引导',
    title: '3 步完成基础配置：连上服务 ➔ 识别指令 ➔ 本地出图',
    subtitle: '插件本身不内置画图模型，只需先连上外部本地或云端服务即可在对话里生成插画',
    cardLayout: 'grid',
    targetTabId: 'general',
    targetLabel: '前往「插件设置」',
    flowNodes: [
        {
            step: '步骤 01',
            title: '选定并测通服务',
            desc: '确认开启「启用插件」，选好「生图服务」后切到对应页填写地址或密钥测连接',
        },
        {
            step: '步骤 02',
            title: '配置触发与正则清理',
            desc: '按需微调生图开始/结束标记、自动出图、标点整理及历史标签全局清理开关',
        },
        {
            step: '步骤 03',
            title: '设定本地保存策略',
            desc: '默认按选定图片存储格式存浏览器本地，也可按需开启「同步转存至酒馆」',
        },
    ],
    cards: [
        {
            title: '运行前提与连接控制',
            highlight: true,
            badge: '必看前提',
            bullets: [
                {
                    lead: '默认推荐「浏览器直连」',
                    body: '本机跑图或常见云端接口直接用直连最快；仅当远端 HTTPS 酒馆访问本机/局域网 HTTP 服务被浏览器拦下时，才切到「酒馆代理」。',
                },
                {
                    lead: '超时与切换/重 roll 取消',
                    body: '大图或高清放大较慢时可在「请求超时」(30~600 秒) 调大上限；默认开启「切换聊天时取消任务」与「重 roll 时取消旧分支任务」，关闭后后台会继续出完并存入「本地图库」。',
                },
            ],
        },
        {
            title: '标记识别、交互与全局正则',
            badge: '交互核心',
            badgeMuted: true,
            bullets: [
                {
                    lead: '指令标记与出图数量',
                    body: '默认按 `image### 正向 | 负向 ###` 识别指令（支持多行与分块）；调整「出图数量」(1~10，默认 2) 与标记词后会自动通过变量发给 AI。',
                },
                {
                    lead: '标点整理与思考隐藏边界',
                    body: '「标点与空行自动整理」默认开启，「中文标点转英文逗号」默认关闭以留住中文自然语义；「思考标签显示」与三项历史清理会写入酒馆全局正则，仅隐藏插件专用标签且不影响通用思考链。',
                },
            ],
        },
    ],
    details: [
        {
            summary: '展开细节：酒馆代理白名单、TauriTavern 限制与图片存储格式差异',
            badge: '配置细节',
            items: [
                {
                    lead: '「酒馆代理」启用前提',
                    body: '需要在 SillyTavern `config.yaml` 打开 `enableCorsProxy: true`；若同时启用了 `privateAddressWhitelist`，访问本机或局域网服务时要把对应 IP 加进 `allowedRanges`。',
                },
                {
                    lead: 'TauriTavern 与局部重绘限制',
                    body: 'TauriTavern 桌面/移动外壳不提供 `/proxy/` 转发，请保持「浏览器直连」；ComfyUI 局部重绘需要上传图片表单，也仅支持「浏览器直连」。',
                },
                {
                    lead: '本地保存画质与同步存服务器',
                    body: '图片存在浏览器本机里不会撑大聊天记录；「图片存储格式」支持原图、无损 PNG 与 WebP / JPEG 多档压缩（共 6 档）并保留参数元数据；开启「同步转存至酒馆」可额外写入酒馆磁盘目录（网页端可用）。',
                },
                {
                    lead: '自动出图与隐藏按钮搭配',
                    body: '开启「AI 回复后自动出图」可免手动点击；开启「出图后隐藏按钮」可让楼层界面更清爽，后续改图通过右键、长按或大图预览菜单打开工作台。',
                },
            ],
        },
    ],
};

const PROVIDER_GUIDE_MAP: Record<ProviderType, GuidePageContent> = {
    comfyui: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'ComfyUI 上手清单：开跨域 ➔ 测连接 ➔ 选工作流',
        subtitle: '90% 连不上是因为没加跨域参数；先确认工作流选 Checkpoint 还是 UNet',
        targetTabId: 'comfyui',
        targetLabel: '前往 ComfyUI 设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '启动器开启跨域',
                desc: '给 ComfyUI 加上 `--enable-cors-header *` 后重启服务端',
            },
            {
                step: '步骤 02',
                title: '测试连接并同步模型',
                desc: '填入 `http://127.0.0.1:8188`，点击卡片右上角拉取底模与采样器',
            },
            {
                step: '步骤 03',
                title: '匹配模型与工作流',
                desc: '单文件整合模型选 Checkpoint 工作流；Flux/Qwen 等分立模型选 UNet 并配齐 CLIP/VAE',
            },
        ],
        cards: [
            {
                title: '先做这两件事就能出图',
                highlight: true,
                badge: '快速跑通',
                bullets: [
                    {
                        lead: '浏览器先确认地址可访问',
                        body: '确认本机浏览器能直接打开 `http://127.0.0.1:8188`，再到插件里填好同地址点「测试连接/同步模型」。',
                    },
                    {
                        lead: '分清 Checkpoint 与 UNet 工作流',
                        body: 'SDXL / Illustrious / NoobAI / Pony 单文件整合底模选「默认 Checkpoint 模型文生图」（CLIP/VAE 留内置即可）；Flux / Qwen-Image / MOSS / Anima 等分立底模选「默认 UNet 模型文生图」并指定配套 CLIP 和 VAE。',
                    },
                    {
                        lead: '固定画风与局修绑定',
                        body: '固定画风起手式、负向词与 LoRA 请在当前页底部的「提示词预设」配置（支持多风格轮询）；想做局部重绘则需在生图预设内同时绑定局部重绘工作流。',
                    },
                ],
            },
        ],
        details: [
            {
                summary: '展开细节：不同启动方式跨域命令、导入自用工作流 (API) 与局部重绘排障',
                badge: '展开排障',
                items: [
                    {
                        lead: '秋叶绘世整合包启动器',
                        body: '在启动器「高级选项 / 启动参数」开启允许跨域访问，或在额外参数填入 `--enable-cors-header *`（同局域网手机平板访问请同步勾选开放远程连接）。',
                    },
                    {
                        lead: '官方便携包与桌面版 (Windows / Desktop)',
                        body: '便携包编辑 `run_nvidia_gpu.bat` 在 `main.py` 后加上 `--listen 127.0.0.1 --enable-cors-header *`（局域网访问将 `127.0.0.1` 改为 `0.0.0.0`）；Desktop 版在设置附加 `--enable-cors-header *`。',
                    },
                    {
                        lead: '导出并用好自己的工作流（记住 Export API）',
                        body: '新版网页点顶部 `工作流 (Workflow) → 导出 (API) / Export (API)`；旧版网页先开设置里的 `Enable Dev mode Options` 再点 `Save (API Format)`（普通 Save 导出的 JSON 无法运行）。导入底部管理区后点「格式化变量」或「打开蓝图」调整加载器。',
                    },
                    {
                        lead: 'WeiLin 节点、局部重绘与报错排查',
                        body: '自定义工作流含 `WeiLinPromptUI` 时将按 `<wlr:...>` 发送，需确保服务端安装 `ComfyUI-WeiLin` 插件；局部重绘需在底部导入含底图和蒙版节点的工作流并绑定，且连接方式须为「浏览器直连」；失败时报错弹窗会直接定位出问题的节点名称。',
                    },
                ],
            },
        ],
    },
    sdwebui: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'SD-WebUI / Forge 上手清单：开 API 与跨域即可直连',
        subtitle: '原生支持高清修复、LoRA 关键词触发以及画板局部重绘',
        targetTabId: 'sdwebui',
        targetLabel: '前往 SD-WebUI 设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '补充启动参数',
                desc: '启动脚本加入 `--api --cors-allow-origins=*` 后重启',
            },
            {
                step: '步骤 02',
                title: '同步底模与采样器',
                desc: '地址填 `http://127.0.0.1:7860` 并点击「测试连接/同步模型」',
            },
            {
                step: '步骤 03',
                title: '配置起手式与 LoRA',
                desc: '在底部「提示词预设」设置固定正负向起手词并可开多画风轮询',
            },
        ],
        cards: [
            {
                title: '常用参数建议',
                highlight: true,
                badge: '上手要点',
                bullets: [
                    {
                        lead: 'VAE 与 Clip Skip 怎么填',
                        body: '自带烘焙 VAE 的底模保持 `automatic` 即可；二次元 / Illustrious / Pony 模型推荐 `CLIP 跳过层数` 设 `2`，传统写实或标准 SDXL 模型多设 `1`。',
                    },
                    {
                        lead: 'LoRA 触发与局部重绘',
                        body: '底部「提示词预设」内支持把多个 LoRA 设为常驻或关键词自动挂载，切「使用轮询」可多画风随机抽签；直接对聊天图片右键/长按即可打开画板做局部重绘。',
                    },
                ],
            },
        ],
        details: [
            {
                summary: '展开细节：webui-user.bat 启动参数位置与高清修复推荐数值',
                badge: '参数细节',
                items: [
                    {
                        lead: '启动脚本修改位置',
                        body: '编辑 `webui-user.bat`，在 `set COMMANDLINE_ARGS=` 后同时加上 `--api` 和 `--cors-allow-origins=*`。',
                    },
                    {
                        lead: '高清修复 (Hires. fix) 参考搭配',
                        body: '想进一步精细五官细节可开启高清修复：二次元常用算法 `R-ESRGAN 4x+ Anime6B`，二次步数 `10~20`，重绘幅度建议 `0.35~0.50`。',
                    },
                ],
            },
        ],
    },
    novelai: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'NovelAI 上手清单：填好访问密钥即可出图',
        subtitle: '官方地址已内置，自动适配 V4 / V4.5 / V5 原生权重、[Base] / [Char] 多角色分块与 V3 经典参数',
        targetTabId: 'novelai',
        targetLabel: '前往 NovelAI 设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '填入 API Token',
                desc: '粘贴 NovelAI 账户后台生成的 Persistent API Token（无需拉取模型列表）',
            },
            {
                step: '步骤 02',
                title: '选定模型与采样',
                desc: '推荐 `NAI Diffusion V4.5 Full` + `k_euler_ancestral` + `karras` 调度器',
            },
            {
                step: '步骤 03',
                title: '配置画质与画师风格',
                desc: '在「模型与画质」中确认官方画质标签与官方负向预设（默认开启），并按需选用画师预设或「使用轮询」',
            },
        ],
        cards: [
            {
                title: '权重语法与画风说明',
                highlight: true,
                badge: '原样保留',
                bullets: [
                    {
                        lead: '原生权重语法直接传递',
                        body: '插件会直接保留提示词预设与正文中的权重语法：V4 / V4.5 / V5 推荐使用原生 `1.2::tag::` / `-1::tag::`，V3 经典模型推荐使用 `{tag}` / `[tag]`（每层约 1.05 倍率），不再对括号或画师串做强制改写。',
                    },
                    {
                        lead: '国内直连与账户额度查询',
                        body: '标准节点版酒馆可在「插件设置」切「酒馆代理」并查询账户额度；若使用不支持代理的 TauriTavern 外壳，请将顶部「服务商」切为「NovelAI 反代」或「第三方中转」并填入允许跨域的服务地址。',
                    },
                ],
            },
        ],
        details: [
            {
                summary: '展开细节：V3 / V4-V4.5 / V5 三代模型专属参数差异',
                badge: '型号区别',
                items: [
                    {
                        lead: 'V3 与 V4 / V4.5：多样性增强 (Variety+) 与经典增强',
                        body: 'V3 额外提供 `SMEA 采样增强`、`焦黑抑制 (Decrisper)` 与 `ddim_v3` 采样器；V3 / V4 / V4.5 均支持 `多样性增强 (Variety+)`，可改善复杂画师串与多角色场景下的构图僵硬感。',
                    },
                    {
                        lead: 'V5：推理档位 (Effort)、透明背景与默认调度',
                        body: 'V5 Full 支持切换 `High`（标准高质量）与 `Medium`（省流快速 14 步）；调度器默认建议选择「不指定」，并支持开启 `透明背景 (Straight Alpha)` 直接输出透明通道图像。',
                    },
                    {
                        lead: '关于 Full 与 Curated 模型',
                        body: '配合复杂画师串和多元构图优先选 `Full`；偏好标准简洁画面可选 `Curated`。',
                    },
                ],
            },
        ],
    },
    openai: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'OpenAI 兼容上手清单：支持官方与标准中转站',
        subtitle: '适配 GPT Image、DALL-E 3、硅基流动及 OneAPI 等常见兼容接口',
        targetTabId: 'openai',
        targetLabel: '前往 OpenAI 兼容设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '选择模板或自定地址',
                desc: '选 `OpenAI 官方`、`SiliconFlow` 或切「自定义服务」填 `/v1` 根地址与 Key',
            },
            {
                step: '步骤 02',
                title: '测试或手填模型名',
                desc: '点「测试连接/同步模型」，中转未开放列表时可直接在「自定义模型标识」手填',
            },
            {
                step: '步骤 03',
                title: '切换自然语言提示词',
                desc: '强烈建议同步前往「提示词 → 故事插画」选「中文自然语义」或「自然语言」',
            },
        ],
        cards: [
            {
                title: '搭配建议与模型参数',
                highlight: true,
                badge: '关键搭配',
                bullets: [
                    {
                        lead: '画幅自适应「自动 (由模型决定)」',
                        body: 'GPT Image 与标准兼容接口均支持「自动 (由模型决定)」尺寸比例，由模型依描写自动决定横竖构图。',
                    },
                    {
                        lead: '默认生图不绑定多余前后缀',
                        body: '已内置日系二次元、半写实厚涂、电影感摄影、唯美水彩 4 套风格预设，需要统一画风时在底部「提示词预设」选用或开启「使用轮询」即可。',
                    },
                ],
            },
        ],
        details: [
            {
                summary: '展开细节：GPT Image 与 DALL-E 3 参数区别及扩展 JSON',
                badge: '扩展参数',
                items: [
                    {
                        lead: 'GPT Image vs DALL-E 3 专有参数',
                        body: '`GPT Image` 支持画质档位、透明背景（需搭配 png/webp）及输出格式；`DALL-E 3` 支持 `standard/hd` 画质与 `vivid/natural` 风格切换。',
                    },
                    {
                        lead: '自定义请求参数 JSON',
                        body: '仅当第三方中转站要求传入额外键值字段时才需在底部填写标准 JSON，常规情况留空即可。',
                    },
                ],
            },
        ],
    },
    gemini: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'Google Gemini 上手清单：按模型自动匹配分辨率',
        subtitle: '对接官方或中转接口，支持 2.5 Flash、3.1 Flash、3 Pro 与 nano-banana 系列',
        targetTabId: 'gemini',
        targetLabel: '前往 Gemini 设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '填写地址与 API Key',
                desc: '选择官方直连或自定义中转/代理地址后点击「测试连接/同步模型」',
            },
            {
                step: '步骤 02',
                title: '选画幅比例与清晰度',
                desc: '选好「画幅比例」（可选「自动 (由模型决定)」）与界面显示出来的分辨率档位',
            },
            {
                step: '步骤 03',
                title: '改用自然语言故事预设',
                desc: '在「提示词 → 故事插画」启用「中文自然语义」或「自然语言」出图效果更佳',
            },
        ],
        cards: [
            {
                title: '型号能力与搭配要点',
                highlight: true,
                badge: '能力联动',
                bullets: [
                    {
                        lead: '清晰度会随模型自动显隐',
                        body: '各型号支持的能力不同，页面只展示当前模型真正支持的分辨率选项，未出现的模型名可用「自定义模型标识」填写。',
                    },
                    {
                        lead: '画风可控且默认纯净',
                        body: '默认配置不附加风格前后缀，想固定二次元、厚涂、实拍电影或水彩风格时，到底部「提示词预设」切换即可。',
                    },
                ],
            },
        ],
        details: [
            {
                summary: '展开细节：各型号分辨率档位支持对照与扩展 JSON',
                badge: '型号对照',
                items: [
                    {
                        lead: '分辨率支持清单',
                        body: '`2.5 Flash Image` 仅支持默认尺寸会自动隐藏清晰度栏；`3.1 Flash` 支持 `512px / 1K / 2K / 4K`；`3 Pro` 支持 `1K / 2K / 4K`；无需锁定具体分档时分辨率可选「自动」（省略该字段交由模型默认决定）。',
                    },
                    {
                        lead: '扩展请求参数 JSON',
                        body: '需要传入 `safetySettings` 等高级参数时，可在底部「自定义请求参数 JSON」补充标准 JSON。',
                    },
                ],
            },
        ],
    },
    grok: {
        kicker: 'ST-DrawAssistant 使用引导 · 服务端设置引导',
        title: 'xAI Grok Imagine 上手清单：支持原生比例与 1K / 2K',
        subtitle: '内置 grok-imagine-image 系列及经典 grok-2-image 模型',
        targetTabId: 'grok',
        targetLabel: '前往 xAI Grok 设置',
        flowNodes: [
            {
                step: '步骤 01',
                title: '填入 xAI Key',
                desc: '选用官方或自定义中转代理地址，填入 Bearer Key 并点击「测试连接/同步模型」',
            },
            {
                step: '步骤 02',
                title: '确认比例与分辨率',
                desc: 'Imagine 系列可选原生「画幅比例」（含「自动 (由模型决定)」）与 `1K / 2K` 清晰度',
            },
            {
                step: '步骤 03',
                title: '搭配自然语言故事预设',
                desc: '到「提示词 → 故事插画」切为「中文自然语义」或「自然语言」描述长句',
            },
        ],
        cards: [
            {
                title: '模型与画风说明',
                highlight: true,
                badge: '使用要点',
                bullets: [
                    {
                        lead: '参数随模型自动适配',
                        body: '`grok-imagine-image` 系列开放原生比例（支持「自动 (由模型决定)」）与 `1K / 2K` 分辨率档位；切回旧版 `grok-2-image` 时不支持的选项会自动隐藏。',
                    },
                    {
                        lead: '直接描述自然长句',
                        body: '默认不绑定前后缀，需要固定整体视觉画风可在底部「提示词预设」挑选风格，额外字段可填入最下方 JSON 扩展框。',
                    },
                ],
            },
        ],
    },
};

const PROMPTS_GUIDE_CONTENT: GuidePageContent = {
    kicker: 'ST-DrawAssistant 使用引导 · 提示词与词库引导',
    title: '彻底分清三层规则：发给 AI 的提示词、服务页画风与本地词库',
    subtitle: '仅默认开启「故事插画」，不绑死画风词；已有外部绘画世界书也可在启用设置全部关闭共存',
    cardLayout: 'grid',
    targetTabId: 'prompts',
    targetLabel: '前往「提示词」设置',
    flowNodes: [
        {
            step: '步骤 01',
            title: '选合拍的故事模板',
            desc: '二次元标签模型选「标准标签 / NovelAI」，自然语言模型切「中文自然语义 / 自然语言」',
        },
        {
            step: '步骤 02',
            title: '在服务页定好画风',
            desc: '到对应生图服务页底部「提示词预设」设置固定画质与画风起手式（支持多画风轮询）',
        },
        {
            step: '步骤 03',
            title: '按需开关扩展或全关',
            desc: '自有绘画世界书可在「启用设置」全关；编辑提示词时检索英文标签请前往左侧「词库」',
        },
    ],
    cards: [
        {
            title: '「提示词」内部分工与外部世界书共存',
            highlight: true,
            badge: '发给 AI',
            bullets: [
                {
                    lead: '默认仅开启「故事插画」',
                    body: '教 AI 什么时候写、怎么按生图标记输出画面描述（提供标准标签、NovelAI、中文自然语义与自然语言等模式）。若想只用外部绘画世界书，到「提示词 → 启用设置」全部关掉即可，插件仍会自动抓图。',
                },
                {
                    lead: '其余三项按需启用',
                    body: '「词汇指导」补充常见 Danbooru 标签词表参考；「素材创作」引导 AI 按结构化标签生成新角色和服装档案；「素材注入」配合「素材管理」板块把启用清单与简写规则带入对话。',
                },
            ],
        },
        {
            title: '与服务页「提示词预设」、左侧「词库」的明确边界',
            badge: '防混必看',
            badgeMuted: true,
            bullets: [
                {
                    lead: '固定画风与画质起手式放在各服务页',
                    body: '内置「故事插画」刻意不带画质词，防止不同题材产生画风偏移；需要固定画风起手式、负向词、LoRA 与「使用轮询」，请前往所用生图服务页底部的「提示词预设」配置。',
                },
                {
                    lead: '左侧「词库」绝不发送给 AI',
                    body: '左侧「词库」只在你自己编辑提示词或重绘输入框时提供英文标签搜索与手打联想补全，不会注入聊天上下文占用对话 Token。',
                },
            ],
        },
    ],
    details: [
        {
            summary: '展开细节：变量替换规则、酒馆世界书导入导出与出图拼接顺序',
            badge: '进阶说明',
            items: [
                {
                    lead: '动态占位变量自动注入',
                    body: '插件在发给大模型前会自动替换 `{{出图数量}}`、`{{生图开始标记}}`、`{{生图结束标记}}` 以及来自「素材管理」板块的启用列表变量。',
                },
                {
                    lead: '酒馆世界书导入与导出备份',
                    body: '在「提示词」内可直接从已有 SillyTavern 世界书挑选条目导入改写，或将配置好的提示词预设导出成文件分享与备份。',
                },
                {
                    lead: '出图前组合与清理顺序',
                    body: '实际请求画图接口前，插件会把服务页「提示词预设」的正负向起手缀词与 AI 写的画面内容拼接起来，再按插件设置完成标点与空行整理与简写宏展开，并原样保留手写权重语法与画师串。',
                },
            ],
        },
    ],
};

const MATERIALS_GUIDE_CONTENT: GuidePageContent = {
    kicker: 'ST-DrawAssistant 使用引导 · 素材建档与宏引导',
    title: '角色与服装分层建档：用简写宏省字数，还能从对话自动收录',
    subtitle: '长期保持多角色外貌和穿搭稳定不串角，按当前聊天独立隔离启用并支持双向同步',
    cardLayout: 'grid',
    targetTabId: 'materials',
    targetLabel: '前往「素材管理」',
    flowNodes: [
        {
            step: '步骤 01',
            title: '录入角色与服装档案',
            desc: '按分组填入外貌（纯身体，不含衣物）与服装标签，可在组标题右侧直接切换分层',
        },
        {
            step: '步骤 02',
            title: '按聊天管理会话素材',
            desc: '打开聊天后在「启用设置」从全局预设库添加或新建当前会话角色/服装，开关仅控制注入',
        },
        {
            step: '步骤 03',
            title: '简写宏与自动解析收录',
            desc: 'AI 写出 `$名称-宏-状态$` 并在出图前自动展开；开解析设置可弹窗一键导入当前会话',
        },
    ],
    cards: [
        {
            title: '分层建档规则、状态语法与简写宏',
            highlight: true,
            badge: '角色一致',
            bullets: [
                {
                    lead: '素材建档按状态分层',
                    body: '在「素材管理」与档案弹窗中，每个分组标题右侧均可在「全部 / 基础 / 状态」间切换编辑（角色区分 `遮蔽` / `暴露` / `全裸` 纯身体态，服装区分 `完好` / `凌乱` 穿脱态），底层按 `基础|[状态]标签` 自动合并去重；自创角色没有模型原生触发词时留空即可。',
                },
                {
                    lead: '动态变量与 `$名称-宏-状态$` 自动展开',
                    body: '启用的会话角色/服装会通过 `{{角色启用列表}}` 与 `{{服装启用列表}}` 发给 AI，角色所绑服装也会一并随角色注入；当前会话内未启用的条目仍可用 `$名称-宏-状态$` 调用。AI 在标签模式（含 NovelAI `[Char]` 区块）写入 `$名称-宏-状态$`，自然语言模式于第一部分角色说明行写入（生图前自动展开），未收录角色按 `角色名(来源或身份)` 书写。',
                },
            ],
        },
        {
            title: '会话隔离、预设互导与「解析设置」',
            badge: '效率联动',
            badgeMuted: true,
            bullets: [
                {
                    lead: '打开聊天后隔离管理会话素材',
                    body: '全局「角色管理 / 服装管理」只持久化保存预设基线；进入 SillyTavern 聊天后，在「启用设置」或快捷面板从预设库添加到会话，或在会话内独立新建、编辑、导出覆盖回全局预设库。',
                },
                {
                    lead: '开启「解析设置」自动弹窗收录',
                    body: '搭配打开「提示词 → 素材创作」和「素材管理 → 解析设置」后，每当 AI 回复里吐出新角色或新服装的结构化标签块，页面会自动弹窗引导你核对导入当前会话，并可选同步导出至全局预设库。',
                },
            ],
        },
    ],
    details: [
        {
            summary: '展开细节：重绘框混用宏词与历史档案标签清理省 Token 技巧',
            badge: '进阶技巧',
            items: [
                {
                    lead: '手动修改与重绘框内同样展开宏',
                    body: '不仅 AI 写的指令会展开，你在楼层或图库打开「图像编辑面板」手写 `$名称-宏-状态$`，发送生图前也会一并还原成全套设定词，同时保留你在前后的手动补充词。',
                },
                {
                    lead: '搭配「清理历史档案标签」避免上下文膨胀',
                    body: '开启 AI 自动吐出 `<character>`/`<outfit>` 建档时，建议保持「插件设置 → 清理历史档案标签」开启：已录入插件库的素材完全保留，但历史消息里的结构化 XML 块不再重复占用后续多轮对话 Token。',
                },
            ],
        },
    ],
};

const GALLERY_GUIDE_CONTENT: GuidePageContent = {
    kicker: 'ST-DrawAssistant 使用引导 · 楼层互动、重绘与图库',
    title: '出图只是起点：放大对比历史版本、面板调词与局部重绘',
    subtitle: '聊天楼层与「本地图库」全线互通，支持查看原图生成参数、双模式重绘以及涂抹局修',
    cardLayout: 'grid',
    targetTabId: 'gallery',
    targetLabel: '前往「本地图库」',
    flowNodes: [
        {
            step: '步骤 01',
            title: '楼层生成与放大对比',
            desc: '手动点生图或自动出图；点击图片放大看大图并左右翻页对比该楼层历史版本',
        },
        {
            step: '步骤 02',
            title: '右键/长按进编辑面板',
            desc: '桌面右键、手机长按(500ms)或点编辑角标改词重画，支持进画板涂抹局部重绘',
        },
        {
            step: '步骤 03',
            title: '本地图库检索与备份',
            desc: '按收藏/服务/关键词筛选，打开「生图信息与参数」弹窗，或批量导出与清理',
        },
    ],
    cards: [
        {
            title: '楼层互动、看大图与「图像编辑面板」',
            highlight: true,
            badge: '楼层互动',
            bullets: [
                {
                    lead: '手自动生图与跨应用拖拽分享',
                    body: '未开自动出图时点击楼层「点击生图」即可生成；桌面端可直接把楼层图片拖拽分享到 QQ 等桌面聊天窗口，下载原图还可完整保留 ComfyUI 等嵌入式生成参数。',
                },
                {
                    lead: '放大预览与历史对比栈',
                    body: '点击成图打开大图预览，同一楼层或图库条目多次重绘的图像会按时间进入对比序列（「历史对比保留上限」可在插件设置调节，设为 0 则关闭）。',
                },
                {
                    lead: '双模式重绘与独立种子策略',
                    body: '在「图像编辑面板」左侧修改正负向提示词（自带词库补全），右侧独立切换「复现原参数」或「按当前配置」重绘、选择「锁定原种子」或「随机新种子」，还能复制图片或一键下载原图。',
                },
            ],
        },
        {
            title: '局部重绘画板 (Inpaint) 与本机图库管理',
            badge: '精修收纳',
            badgeMuted: true,
            bullets: [
                {
                    lead: '画板涂抹局部重绘',
                    body: '使用 ComfyUI 或 SD-WebUI 时，点图像编辑面板底部「局部重绘」即可涂抹蒙版仅修补画面局部（ComfyUI 需在预设绑定局部重绘工作流并保持浏览器直连）。',
                },
                {
                    lead: '本地图库检索与详情查看',
                    body: '在「本地图库」切换全部 / 已收藏 / 未收藏快筛、搜索提示词/模型/种子或按服务排序；点击卡片可打开「生图信息与参数」弹窗或直接再次发起重绘。',
                },
                {
                    lead: '批量管理与元数据 JSON 导出',
                    body: '点「批量管理」支持全选当前页导出元数据 JSON 档案或批量删除，配合「日志与统计」里的分级清理快速释放空间。',
                },
            ],
        },
    ],
    details: [
        {
            summary: '展开细节：看懂「复现原参数」与「按当前配置」两种重绘模式的差异',
            badge: '重绘原理',
            items: [
                {
                    lead: '「复现原参数」忠实复现微调',
                    body: '优先沿用原图当时保存的生图服务、预设、工作流、宽高尺寸、采样器与步数，只套用你这次新编辑的提示词或调整种子；若原工作流已被删改，界面会清楚给出阻塞提示。',
                },
                {
                    lead: '「按当前配置」切新服务/新画风重制',
                    body: '直接按你此刻「插件设置」激活的服务、工作流与画风重画当前内容，适合把过去的老图用刚换的新大模型重出一张。',
                },
            ],
        },
    ],
};

const TOOLS_GUIDE_CONTENT: GuidePageContent = {
    kicker: 'ST-DrawAssistant 使用引导 · 预设管理、悬浮球与维护工具',
    title: '把常用高频入口装进口袋：预设集中找、悬浮球随时调、维护一键清',
    subtitle: '涵盖 V1.7.0 新增「预设管理」总览与内置库、悬浮球快捷面板、主题换肤、日志清理及关于工具箱',
    cardLayout: 'grid',
    targetTabId: 'presets',
    targetLabel: '前往「预设管理」',
    flowNodes: [
        {
            step: '步骤 01',
            title: '进「预设管理」统一总览',
            desc: '一处浏览全部 12 类本地预设与内置模板库，点「前往编辑」直达目标位置编辑',
        },
        {
            step: '步骤 02',
            title: '启用「悬浮球」快捷面板',
            desc: '在聊天页单击悬浮球直接展开 4 栏速调面板，高频改动不必进出大弹窗',
        },
        {
            step: '步骤 03',
            title: '按需使用「日志与统计」与「关于」',
            desc: '日志页负责空间分级清理与终端排障；关于页管诊断复制、备份与友情链接',
        },
    ],
    cards: [
        {
            title: '预设管理中心与内置预设库 (V1.7.0 新增)',
            highlight: true,
            spanFull: true,
            badge: '统一总览',
            bullets: [
                {
                    lead: '本地预设总览（12 类全收录）',
                    body: '把分散在各服务端、提示词、素材管理与主题设置里的全部 12 类本地预设汇总到同一列表，当前哪套生效一眼看清，点击右侧「前往编辑」直达对应页面或编辑区，更多操作收拢在行末「···」菜单中。',
                },
                {
                    lead: '内置预设库一键载入与卸载',
                    body: '单独收拢官方预置的故事插画、画风起手式、工作流与主题模板，支持查看简介并按条目或分类一键载入与卸载（卸载仅移除官方条目，保留自建预设）。',
                },
            ],
        },
        {
            title: '悬浮球快捷面板与主题设置',
            badge: '高效手边用',
            badgeMuted: true,
            bullets: [
                {
                    lead: '单击速调 vs 双击进主设置',
                    body: '到「悬浮球」打开「快捷面板」后，在聊天界面单击悬浮球即可弹出 4 栏（插件/服务/提示词/素材）速调高频开关；双击直达完整设置。支持拖放停靠、重置位置、上传圆形头像与换 4 种绘图动效（含禁用共 5 项）。',
                },
                {
                    lead: '主题与外观自定义',
                    body: '可在「主题设置」或弹窗右上角快速下拉切换内置主题，也支持自定义主强调色、渐变色、玻璃背板与文字对比度。',
                },
            ],
        },
        {
            title: '日志清理与关于页工具箱',
            badge: '维护排障',
            badgeMuted: true,
            bullets: [
                {
                    lead: '「日志与统计」统计、清理与终端',
                    body: '查看各生图服务的生成次数与耗时；在存储监控条按「清理失败 / 清理未收藏 / 清空全部」分级释放浏览器空间（已收藏原图会保留）；下方实时终端可快速定位异常接口详情。',
                },
                {
                    lead: '「关于」诊断报告、备份与友情链接',
                    body: '支持复制系统诊断报告（方便提交 Issue）、整套配置 JSON 导入导出备份、恢复出厂设置、检查在线更新与更新日志；最下方「友情链接与常用工具」内置「魔法咒语解析」等公开实用网页，并支持自定义增删改。',
                },
            ],
        },
    ],
    details: [
        {
            summary: '展开细节：换机导出迁移、只清理未收藏原图及反馈 Issue 的正确姿势',
            badge: '运维指南',
            items: [
                {
                    lead: '换设备迁移优先用「关于 → 导出完整配置 (JSON)」',
                    body: '备份文件包含各项设置、提示词模板、素材档案、主题和自建友情链接（注意妥善保管含 API Key 的配置文件）；导入后即可迅速还原整套环境。',
                },
                {
                    lead: '瘦身图库不用怕误删重要作品',
                    body: '清理本地图库前先点亮心仪作品的小红星收藏，再到「日志与统计 → 本地存储空间」选「清理未收藏」，就能只删掉临时废片。',
                },
                {
                    lead: '提交报错反馈贴上这两份信息最管用',
                    body: '先在「关于」点「复制系统诊断报告」，再到「日志与统计」把实时终端末尾的红色报错内容复制下来一起附上，排查原因能快很多。',
                },
            ],
        },
    ],
};

function renderFormattedText(rawText: string): ComponentChildren {
    const segments = rawText.split(/(`[^`]+`)/g);
    return segments.map((seg, idx) => {
        if (!seg) return null;
        if (seg.startsWith('`') && seg.endsWith('`') && seg.length > 2) {
            return (
                <code key={`code_${idx}`} className="da-onboarding-inline-code">
                    {seg.slice(1, -1)}
                </code>
            );
        }
        return <Fragment key={`txt_${idx}`}>{seg}</Fragment>;
    });
}

interface OnboardingGuidePanelProps {
    activeSection: GuideSectionId;
    activeProvider: ProviderType;
    content: GuidePageContent;
    hasNavigateTarget: boolean;
    onSelectSection: (section: GuideSectionId, provider?: ProviderType) => void;
    onNavigateTarget: (targetTabId: string) => void;
    onDetailToggle: (detailsEl: HTMLDetailsElement) => void;
    onClose: () => void;
    registerBodyEl: (el: HTMLElement | null) => void;
}

function OnboardingGuidePanelView(props: OnboardingGuidePanelProps): VNode {
    const {
        activeSection,
        activeProvider,
        content,
        hasNavigateTarget,
        onSelectSection,
        onNavigateTarget,
        onDetailToggle,
        onClose,
        registerBodyEl,
    } = props;

    const cardsClass =
        content.cardLayout === 'grid'
            ? 'da-onboarding-cards da-onboarding-cards--grid'
            : 'da-onboarding-cards';

    return (
        <div className="da-onboarding-panel" onClick={(e) => e.stopPropagation()}>
            <div className="da-onboarding-header">
                <div className="da-onboarding-title-group">
                    <span className="da-onboarding-kicker">{content.kicker}</span>
                    <h3 className="da-onboarding-title">{content.title}</h3>
                    <p className="da-onboarding-subtitle">{content.subtitle}</p>
                </div>
                <button
                    type="button"
                    className="da-modal-close-btn da-onboarding-close-btn"
                    aria-label="关闭使用引导"
                    title="关闭引导 (Esc)"
                    onClick={onClose}
                    dangerouslySetInnerHTML={{ __html: renderIcon('close', 15) }}
                />
            </div>

            <div className="da-onboarding-sections">
                {GUIDE_SECTIONS.map((sec) => {
                    const isActive = sec.id === activeSection;
                    return (
                        <button
                            key={sec.id}
                            type="button"
                            className={`da-onboarding-section-pill${isActive ? ' is-active' : ''}`}
                            data-guide-section={sec.id}
                            aria-pressed={isActive ? 'true' : 'false'}
                            onClick={() => onSelectSection(sec.id)}
                        >
                            <span className="da-onboarding-section-num">{sec.num}</span>
                            <span className="da-onboarding-section-label">{sec.label}</span>
                        </button>
                    );
                })}
            </div>

            <div
                className={`da-onboarding-provider-bar${activeSection !== 'provider' ? ' is-hidden' : ''}`}
            >
                {GUIDE_PROVIDERS.map((prov) => {
                    const isActive = activeSection === 'provider' && prov.id === activeProvider;
                    return (
                        <button
                            key={prov.id}
                            type="button"
                            className={`da-onboarding-provider-pill${isActive ? ' is-active' : ''}`}
                            data-guide-provider={prov.id}
                            aria-pressed={isActive ? 'true' : 'false'}
                            onClick={() => onSelectSection('provider', prov.id)}
                        >
                            {prov.label}
                        </button>
                    );
                })}
            </div>

            <div className="da-onboarding-body" ref={registerBodyEl}>
                {content.flowNodes && content.flowNodes.length > 0 && (
                    <div className="da-onboarding-flow">
                        {content.flowNodes.map((node, idx) => (
                            <Fragment key={`flow_${node.step}_${idx}`}>
                                <div className="da-onboarding-flow-node">
                                    <span className="da-onboarding-flow-step">{node.step}</span>
                                    <div className="da-onboarding-flow-title">{node.title}</div>
                                    <div className="da-onboarding-flow-desc">{node.desc}</div>
                                </div>
                                {idx < content.flowNodes.length - 1 && (
                                    <div
                                        className="da-onboarding-flow-arrow"
                                        dangerouslySetInnerHTML={{
                                            __html: renderIcon('chevronRight', 14),
                                        }}
                                    />
                                )}
                            </Fragment>
                        ))}
                    </div>
                )}

                <div className={cardsClass}>
                    {content.cards.map((cardSpec, idx) => (
                        <section
                            key={`card_${idx}`}
                            className={[
                                'da-onboarding-card',
                                cardSpec.highlight ? 'da-onboarding-card--highlight' : '',
                                cardSpec.spanFull ? 'da-onboarding-card--span-full' : '',
                            ]
                                .filter(Boolean)
                                .join(' ')}
                        >
                            <div className="da-onboarding-card__header">
                                <h4 className="da-onboarding-card__title">{cardSpec.title}</h4>
                                {cardSpec.badge && (
                                    <span
                                        className={
                                            cardSpec.badgeMuted
                                                ? 'da-onboarding-card__badge da-onboarding-card__badge--muted'
                                                : 'da-onboarding-card__badge'
                                        }
                                    >
                                        {cardSpec.badge}
                                    </span>
                                )}
                            </div>
                            {cardSpec.bullets.length > 0 && (
                                <ul className="da-onboarding-card__list">
                                    {cardSpec.bullets.map((bullet, bIdx) => (
                                        <li key={`bullet_${bIdx}`}>
                                            {bullet.lead && <strong>{`${bullet.lead}：`}</strong>}
                                            {renderFormattedText(bullet.body)}
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>
                    ))}
                </div>

                {content.details &&
                    content.details.length > 0 &&
                    content.details.map((detailSpec, dIdx) => (
                        <details
                            key={`${activeSection}_${activeProvider}_detail_${dIdx}`}
                            className="da-onboarding-details"
                            onToggle={(e) => onDetailToggle(e.currentTarget as HTMLDetailsElement)}
                        >
                            <summary className="da-onboarding-details__summary">
                                <span className="da-onboarding-details__summary-text">
                                    {detailSpec.summary}
                                </span>
                                {detailSpec.badge && (
                                    <span className="da-onboarding-card__badge da-onboarding-card__badge--muted">
                                        {detailSpec.badge}
                                    </span>
                                )}
                            </summary>
                            <ul className="da-onboarding-card__list da-onboarding-details__list">
                                {detailSpec.items.map((item, iIdx) => (
                                    <li key={`detail_item_${iIdx}`}>
                                        {item.lead && <strong>{`${item.lead}：`}</strong>}
                                        {renderFormattedText(item.body)}
                                    </li>
                                ))}
                            </ul>
                        </details>
                    ))}
            </div>

            <div className="da-onboarding-footer">
                <span className="da-onboarding-footer__hint">可随时点击顶栏 ? 图标重看</span>
                <div className="da-onboarding-footer__actions">
                    {hasNavigateTarget && (
                        <button
                            type="button"
                            className="da-btn da-btn--secondary da-btn--sm da-onboarding-goto-btn"
                            onClick={() => onNavigateTarget(content.targetTabId)}
                        >
                            {content.targetLabel}
                        </button>
                    )}
                    <button
                        type="button"
                        className="da-btn da-btn--primary da-btn--sm da-onboarding-confirm-btn"
                        onClick={onClose}
                    >
                        我知道了
                    </button>
                </div>
            </div>
        </div>
    );
}

export class OnboardingGuideModal implements Disposable {
    private isDisposed = false;
    private readonly activeSectionSignal: Signal<GuideSectionId>;
    private readonly activeProviderSignal: Signal<ProviderType>;
    private readonly currentContentSignal: ReadonlySignal<GuidePageContent>;

    private backdropEl?: HTMLElement;
    private bodyEl: HTMLElement | null = null;
    private disposeEffect?: () => void;
    private unbindBackdrop?: () => void;
    private keydownHandler?: (e: KeyboardEvent) => void;

    private readonly registerBodyEl = (el: HTMLElement | null): void => {
        this.bodyEl = el;
    };

    private readonly handleDetailToggle = (detailsEl: HTMLDetailsElement): void => {
        if (!detailsEl.open || !this.bodyEl) {
            return;
        }
        const scrollContainer = this.bodyEl;
        const doScroll = () => {
            scrollChildIntoContainerView(scrollContainer, detailsEl, 'smooth', 14);
        };
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
            window.requestAnimationFrame(doScroll);
        } else {
            doScroll();
        }
    };

    public constructor(private readonly options: OnboardingGuideModalOptions = {}) {
        this.activeSectionSignal = signal<GuideSectionId>(options.section ?? 'plugin');
        this.activeProviderSignal = signal<ProviderType>(options.provider ?? 'comfyui');
        this.currentContentSignal = computed(() => {
            const section = this.activeSectionSignal.value;
            if (section === 'plugin') {
                return PLUGIN_GUIDE_CONTENT;
            }
            if (section === 'prompts') {
                return PROMPTS_GUIDE_CONTENT;
            }
            if (section === 'materials') {
                return MATERIALS_GUIDE_CONTENT;
            }
            if (section === 'gallery') {
                return GALLERY_GUIDE_CONTENT;
            }
            if (section === 'tools') {
                return TOOLS_GUIDE_CONTENT;
            }
            return PROVIDER_GUIDE_MAP[this.activeProviderSignal.value] ?? PROVIDER_GUIDE_MAP.comfyui;
        });

        this.mountModal();
    }

    private mountModal(): void {
        if (typeof document === 'undefined') {
            return;
        }

        const backdrop = document.createElement('div');
        backdrop.className = 'da-modal-backdrop da-onboarding-backdrop st-da-root';
        backdrop.setAttribute('role', 'dialog');
        backdrop.setAttribute('aria-modal', 'true');
        backdrop.setAttribute('aria-label', 'ST-DrawAssistant 使用引导');
        this.backdropEl = backdrop;

        this.disposeEffect = effect(() => {
            render(
                <OnboardingGuidePanelView
                    activeSection={this.activeSectionSignal.value}
                    activeProvider={this.activeProviderSignal.value}
                    content={this.currentContentSignal.value}
                    hasNavigateTarget={Boolean(this.options.onNavigateTarget)}
                    onSelectSection={(sec, prov) => this.selectSection(sec, prov)}
                    onNavigateTarget={(targetTabId) => {
                        const onNavigate = this.options.onNavigateTarget;
                        this.handleClose();
                        onNavigate?.(targetTabId);
                    }}
                    onDetailToggle={this.handleDetailToggle}
                    onClose={() => this.handleClose()}
                    registerBodyEl={this.registerBodyEl}
                />,
                backdrop
            );
        });
        document.body.appendChild(backdrop);

        overlayStack.push(
            'onboarding-guide-modal',
            () => this.handleClose(),
            () => this.dispose()
        );

        this.unbindBackdrop = bindBackdropDismiss(backdrop, () => this.handleClose());

        this.keydownHandler = (e: KeyboardEvent) => {
            if (!overlayStack.isTop('onboarding-guide-modal')) {
                return;
            }
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                const curIdx = GUIDE_SECTION_ORDER.indexOf(this.activeSectionSignal.peek());
                const delta = e.key === 'ArrowLeft' ? -1 : 1;
                const nextIdx = curIdx + delta;
                if (nextIdx >= 0 && nextIdx < GUIDE_SECTION_ORDER.length) {
                    e.preventDefault();
                    this.selectSection(GUIDE_SECTION_ORDER[nextIdx]);
                }
            }
        };
        window.addEventListener('keydown', this.keydownHandler);
    }

    /**
     * 切换引导板块与（可选）服务端子项。
     */
    public selectSection(section: GuideSectionId, provider?: ProviderType): void {
        if (this.isDisposed) {
            return;
        }
        const nextProvider = provider ?? this.activeProviderSignal.peek();
        if (
            this.activeSectionSignal.peek() === section &&
            this.activeProviderSignal.peek() === nextProvider &&
            this.bodyEl?.childElementCount
        ) {
            return;
        }
        batch(() => {
            this.activeSectionSignal.value = section;
            this.activeProviderSignal.value = nextProvider;
        });
        if (this.bodyEl) {
            this.bodyEl.scrollTop = 0;
        }
    }

    /** 获取当前激活的引导板块 */
    public getActiveSection(): GuideSectionId {
        return this.activeSectionSignal.peek();
    }

    /** 获取当前选中的服务端类型 */
    public getActiveProvider(): ProviderType {
        return this.activeProviderSignal.peek();
    }

    private handleClose(): void {
        const onClose = this.options.onClose;
        this.dispose();
        onClose?.();
    }

    public dispose(): void {
        if (this.isDisposed) {
            return;
        }
        this.isDisposed = true;

        overlayStack.remove('onboarding-guide-modal');

        if (this.disposeEffect) {
            this.disposeEffect();
            this.disposeEffect = undefined;
        }

        if (this.unbindBackdrop) {
            this.unbindBackdrop();
            this.unbindBackdrop = undefined;
        }

        if (this.keydownHandler && typeof window !== 'undefined') {
            window.removeEventListener('keydown', this.keydownHandler);
            this.keydownHandler = undefined;
        }

        if (this.backdropEl) {
            render(null, this.backdropEl);
            if (this.backdropEl.parentNode) {
                this.backdropEl.parentNode.removeChild(this.backdropEl);
            }
            this.backdropEl = undefined;
        }
        this.bodyEl = null;
    }
}

/**
 * 打开六板块分场景使用引导弹窗。
 *
 * @param options 引导窗配置项
 * @returns 资源释放句柄
 */
export function openOnboardingGuideModal(
    options: OnboardingGuideModalOptions = {}
): OnboardingGuideModal {
    return new OnboardingGuideModal(options);
}
