# 更新日志 (Changelog)

本文档面向仓库开发者，记录 `ST-DrawAssistant` 各版本的模块演进、接口变更与关键问题修复；面向插件用户的精简更新说明内置于 [config/changelog.json](./config/changelog.json)。

---

## [1.8.0] - 2026-12-21

### 新增特性
- **「AI 助手」三层独立设置、受控内部门面 API 与浏览器直连大模型接入**：新增第 17 个主设置选项卡 [ai-assistant-tab.tsx](./src/ui/views/ai-assistant-tab.tsx)（拆分为「模型设置 (`models`)」「提示词预设 (`prompts`)」「启用设置 (`bindings`)」三个子页签）及第七板块「使用引导」；在 [src/provider/llm/](./src/provider/llm/index.ts) 实现纯文本推理模型 (`text`) 与多模态推理模型 (`vision`) 固定浏览器直连客户端，支持 OpenAI 兼容（`/chat/completions`，含能力缓存及 `max_tokens` ➔ `max_completion_tokens` / `temperature` / `reasoning_effort` / `response_format` 有界兼容重试）与 Google Gemini 原生（`/models/{model}:generateContent` 分页拉取模型列表，兼容 Gemini 2.5 `thinkingBudget` 与 Gemini 3+ `thinkingLevel` 且为 3 Pro / Gemini 4+ 设定 `LOW` 下限）；[src/pipeline/llm/index.ts](./src/pipeline/llm/index.ts) 对外严格限定导出并隐藏内部服务与注册表实例，区分插件内业务消费门面 `aiAssistantApi`（任务启停判定 `isTaskEnabled` / `isTaskReady` / `getTaskReadiness` / `assertTaskReady` / `executeTask` 及 `TaskDisabledError` / `TaskChannelNotReadyError` / `TaskPresetNotBoundError`）与设置工作台专用门面 `aiAssistantWorkbenchApi`，由 [secret-vault.ts](./src/store/secret-vault.ts) 使用独立键 `LOCAL_AI_SECRETS_KEY` 隔离保存接口 API Key。
- **统一自由提示词预设池、参数归属与精简启用设置**：新增 [prompt-preset.ts](./src/domain/llm/prompt-preset.ts)、[prompt-compiler.ts](./src/domain/llm/prompt-compiler.ts)、[ai-task-registry.ts](./src/pipeline/llm/ai-task-registry.ts)、[prompts-panel.tsx](./src/ui/views/ai-assistant/prompts-panel.tsx) 与 [bindings-panel.tsx](./src/ui/views/ai-assistant/bindings-panel.tsx)；「提示词预设」重构为「模型请求参数」+「提示词列表」双标准卡片（支持上下文占位标记插入、拖拽排序、右置开关及 JSON 导入导出/全删空，配合 `seededTaskIds` 防重载复活）；「启用设置」对标提示词通道列表样式，支持开关独立启停 (`taskEnabled`)、选择纯预设名称并在下方精简预览已启用功能的实时编译消息；「模型设置」合并已拉取列表与模型标识为单一搜索输入框；面向 `material-ai` 对外仅注册 `archive_from_image`（图像识别建档与完善）与 `dna_track_recent_floors`（楼层 DNA 追踪）2 项功能。
- **参考图 AI 识图生成与统一暂存确认流**：新增视觉压缩助手 `prepareImageForVisionApi()`（[image-compress.ts](./src/util/image-compress.ts)）、[archive-vision-task.ts](./src/pipeline/material-ai/archive-vision-task.ts) 与 [ai-vision-archive-modal.tsx](./src/ui/modal/ai-vision-archive-modal.tsx)，清理角色/服装页冗余顶部双按钮与会话弹窗内双模式分支，统一简化为**参考图正下方唯一「AI 识图生成」按钮**（同步保留 [image-info-modal.tsx](./src/ui/media/image-info-modal.tsx)「AI 识图生成」入口）；允许无图状态打开弹窗（同步上传写回参考图，无图禁用生成），支持「仅角色 / 仅服装 / 全部」三选范围与补充提示，严格锁定已有档案 `Name` 不被 AI 改写并重构 Schema 输出纯中文 `description` 与基础层 `common` / 状态层标签，最终统一经 [archive-confirm-modal.tsx](./src/ui/modal/archive-confirm-modal.tsx) 暂存修改与确认存档（全局页触发有会话时默认勾选同步全局，会话编辑弹窗确认保存后自动安全关闭；临时画廊图像在确认前不写入 `MaterialImageStorage`）。
- **近期楼层标签级动态追踪与可撤回日志（整合至「素材管理 → 启用设置」）**：抽离角色 16 部位与服装 10 部位领域规格至 [part-specs.ts](./src/domain/material/part-specs.ts)，新增 [dna-patch-schema.ts](./src/domain/material/dna-patch-schema.ts)（仅放行 8 类标签级白名单操作并严格保护 `name` / `trigger` / `avatarId`）、权重无关标签键归一化 `normalizeTagKey()`（[material-tag-parser.ts](./src/domain/material/material-tag-parser.ts)）、聊天元数据持久化日志 [ai-change-log-store.ts](./src/store/ai-change-log-store.ts)（最多保留 50 批次、支持 `updateOpStatuses` 批量写入与 `conflict` 冲突保护的单条及整批撤回）、[ai-change-review-modal.tsx](./src/ui/modal/ai-change-review-modal.tsx)、`ToastAction` 通知撤销按钮（[toast.ts](./src/ui/feedback/toast.ts)）及宿主防抖调度控制器 [floor-tracker-controller.ts](./src/pipeline/material-ai/floor-tracker-controller.ts)（支持 `manual` / `confirm` / `auto` 三模式），并在 [tracking-section.tsx](./src/ui/views/materials/tracking-section.tsx) 提供配置与变更历史回退入口。
- **「插件设置」四组重排与会话级独立素材管理**：将 [general.json](./config/ui/general.json) 与 [general-schemas.tsx](./src/ui/composite/general-schemas.tsx) 规划为 **「核心设置 (`general-core`) / 生图设置 (`general-generation`) / 楼层交互 (`general-floor-interact`) / 图像显示和存储 (`general-display-storage`)」** 四张共享卡片（悬浮球快捷面板 `QuickGeneralTab` 同步适配），将「思考标签显示」与三项历史全局正则清理统一归入「楼层交互」；新增 [session-material-store.ts](./src/store/session-material-store.ts) 与 [session-material-controller.ts](./src/ui/state/session-material-controller.ts)，将对话期间的角色/服装档案与启用规则按聊天隔离持久化于 `chatMetadata`，支持与全局 12 类预设库无副作用互导（`exportMaterialItemToGlobal`），并统一全局库、当前会话与楼层提取三端的分层部位编辑器 (`MaterialPartsManager`) 与参考图预览。
- **声明式 UI 基础件、统一模态外壳与 Grok 2.0 画质**：引入统一模态外壳 [modal-shell.tsx](./src/ui/framework/modal-shell.tsx) 与 `.st-da-root` CSS 作用域隔离，新增 [media-asset-resolver.ts](./src/ui/media/media-asset-resolver.ts)（`MediaAssetResolver` 与作用域隔离 `ScopedUrlPool`）、[icon.tsx](./src/ui/components/icon.tsx)（`<Icon />` 声明式矢量组件）、[prompt-highlight-field.tsx](./src/ui/components/prompt-highlight-field.tsx)、[singleton-modal.ts](./src/ui/framework/singleton-modal.ts)、[anchored-popover.tsx](./src/ui/framework/anchored-popover.tsx)、[provider-drawing-schemas.ts](./src/ui/composite/provider-drawing-schemas.ts) 与 [general-settings-actions.ts](./src/ui/state/general-settings-actions.ts)，全量 UI 静态文案归档至 `config/ui/*.json`（[ui-catalog.ts](./src/config/ui-catalog.ts) + [tab-descriptors.ts](./src/config/tab-descriptors.ts) + [scripts/sync-ui-docs.mjs](./scripts/sync-ui-docs.mjs) 防漂移校验），并将抽屉入口、全部次级弹窗及局部重绘弹窗统一为纯声明式 Preact JSX 视图；[grok-specs.ts](./src/domain/provider-specs/grok-specs.ts) 新增 `grok-imagine-image-2.0` 与 `quality` 档位。

### 变更与重构
- **版本基线、配置白名单治理与宿主接口统一**：升级版本基线至 `1.8.0`，改由 [settings-repository.ts](./src/store/settings-repository.ts) 通过 `pickKnownSettingsKeys` 与现行结构直接过滤水合（AI 追踪配置独立归位 `materialConfig.aiTracking`，支持 `ResetPartialOptions.aiAssistant`）；将 [manifest.json](./manifest.json) 最低兼容版本调整为 `1.13.3`（保留 [src/index.ts](./src/index.ts) 顶层自启兼容并包裹 AI 追踪故障隔离 `runAiTrackerSafely()`），由 [host-event-bridge.ts](./src/host/host-event-bridge.ts) 与 [session-lifecycle.ts](./src/pipeline/session-lifecycle.ts) 统一协调会话生命周期。
- **参考图所有权与 `SecretVault` 单一存储边界**：将草稿持有表 `activeAvatarDraftHolds` 与参考图生命周期管理集中至 [material-image-storage.ts](./src/store/material-image-storage.ts) 与 [material-avatar-service.ts](./src/ui/state/material-avatar-service.ts)，停止在修改或删除持久化预设/会话档案时自动删除底层头像 Blob，防止多聊天引用失效；重构 `SecretVault` 与 `SecretSyncScope`（`restoreSecretsDeep()` 自动补建缺失嵌套节点），明确同步至酒馆宿主、预设导出与无参 `exportSettings()` 默认清空密钥（「关于」完整迁移备份按 `exportSettings(true)` 保留已填密钥）。
- **生图模型清单精简、ComfyUI 按需查询与传输加固**：精简退市云端模型并保留历史预设兼容回退，明确 Gemini/Grok 参考图编辑 `mode: 'img2img'` 与 `transparent+jpeg` 拦截；[comfyui-provider.ts](./src/provider/comfyui/comfyui-provider.ts) 优先按 12 类核心节点限流并行查询 `/object_info/{node_class}` 并在失败时回退全量 `/object_info`；[http-client.ts](./src/util/http-client.ts) 拆分为 `http-transport.ts`、`host-transport-diagnostics.ts` 与 `image-codec.ts`，补全流读取中止清理与集中超时中止组合。
- **纯领域下沉、计算共享与模块化拆分**：新增 [preset-catalog-registry.ts](./src/domain/preset/preset-catalog-registry.ts) 与 `src/domain/material/{material-normalizer,material-tag-parser,material-format-renderer}.ts`，`detectComfyLoaderKind` 下沉 [comfyui-workflow.ts](./src/domain/provider-specs/comfyui-workflow.ts)，合并预设导入导出至 [preset-transfer-service.ts](./src/pipeline/preset-transfer-service.ts)，[provider-asset-presets.ts](./src/ui/state/provider-asset-presets.ts) 委托复用 `PresetController (selectionMode: 'local')`；[prompt-pipeline.ts](./src/pipeline/prompt-pipeline.ts) 单次生图复用 `MacroResolutionContext`，[prompt-injector.ts](./src/pipeline/prompt-injector.ts) 共享 `cleanedMessagesCache`，由 [src/index.ts](./src/index.ts) 集中订阅 `'session-materials:updated'` 与 `shouldSyncPromptInjectorOnSettingsUpdate()`；同步拆分 `official-preset-sync`、`settings-transfer`、`generation-task-runner`、`update-remote-client`、`floor-*`、`lexicon/*`、`framework/controls/*` 及 `material-ai/*`。
- **AI 助手提示词占位标记改版与控件居中对齐**：升级 [prompt-preset.ts](./src/domain/llm/prompt-preset.ts)、[prompt-compiler.ts](./src/domain/llm/prompt-compiler.ts)、[ai-task-registry.ts](./src/pipeline/llm/ai-task-registry.ts)、[ai-assistant-state.ts](./src/ui/state/ai-assistant-state.ts) 与 [prompts-panel.tsx](./src/ui/views/ai-assistant/prompts-panel.tsx)，重设计提示词占位标记整理与渲染交互（同步更新 `archive-from-image.ts`、`dna-track-recent-floors.ts` 与 `schema-spec-builder.ts` 措辞，统一为 `各部位 parts`）；统一所有 `SelectControl` / `SearchableSelectControl` 触发框与短标识输入框的文本居中及对称内边距样式，并补齐浮层对齐细节。
- **批量清空通知、密钥重置策略简化与打包预算调整**：在 [event-bus.ts](./src/util/event-bus.ts) 新增 `'images:cleared'` 单次批量清空事件，[image-storage.ts](./src/store/image-storage.ts)、[gallery-state.ts](./src/ui/state/gallery-state.ts)（新增 `summarySeq` 防乱序）与 [floor-event-bindings.ts](./src/ui/floor/floor-event-bindings.ts) 改为统一监听处理；简化 [settings-transfer.ts](./src/store/settings-transfer.ts) 中 `options.providers` 与 `options.aiAssistant` 的恢复出厂逻辑，勾选重置时直接恢复默认并同步清空对应本地隔离 API 密钥（`st_da_local_secrets` / `st_da_ai_assistant_secrets`），同步更新重置弹窗说明文案（导入不含密钥的备份时仍保留本地现有密钥）；取消 [ai-assistant-api.ts](./src/pipeline/llm/ai-assistant-api.ts) 导入期自动订阅事件，改为由 [src/index.ts](./src/index.ts) 显式调用 `bindAiAssistantResetSync()` 绑定与解绑，并在 `disposeExtension()` 补充 `imageActionPanel` 与 `ConfirmDialog` 清理；将 [webpack.config.js](./webpack.config.js) 单文件打包体积上限调整为 `2.5 MiB`。
- **响应式调度、缓存提速与窗口守卫**：全面采用 Preact 标准微任务批处理，`SettingsModal`（[settings-modal.ts](./src/ui/modal/settings-modal.ts) + [settings-modal-view.tsx](./src/ui/modal/settings-modal-view.tsx)）切至 Signals 并于切页/关窗成对执行 `activate()`/`deactivate()`；建立 `ImageStorage._indexMap` 进程内索引缓存与 `SessionMaterialStore` 版本化只读缓存；统一 `BlueprintModal` 未保存关闭确认、`ConfirmDialog.choose()` 取消拦截、`LoraModal` / `PromptPollingModal` 收尾清理约束，并清理无消费文案键、孤立导出与冗余样式类。
- **文案通俗化、死代码清理与文档同步脚本动态化**：移除 `host-regex-service.ts` 无效参数 `forceRebuild`、`dna-track-revert.ts` 不可达 `field === 'name'` 分支、孤立文案键 `aboutTab.actions.viewNewChangelog` 与零引用样式类 `.da-ai-marker-hint-bar`；通俗化用户界面文案（`config/ui/*.json`、`README.md`、`config/changelog.json`）与内部注释，并将 `scripts/sync-ui-docs.mjs` 标题数量改为按 JSON 数组长度动态生成。

### 问题修复
- 修复备用服务商档位切换并写回宿主时 `restoreSecretsDeep()` 跳过空节点导致密钥丢失、以及局部导出误覆写 `aiAssistant` 的问题；统一 `resetPartialToDefaults` 在勾选 `providers` 或 `aiAssistant` 时直接恢复默认并一并清空对应主用与备选档位的本地隔离 API 密钥（弹窗选项说明同步写明，导入不含密钥的备份仍保留本地密钥）；修复 `BlueprintModal` `inputs` 原地突变与同名下拉键冲突、`ImageInfoModal` 回退图预览 URL 过早撤销、`LoraManagerView` 方向键夹紧及 `PresetsTab` 菜单 ARIA 属性问题。
- 修复楼层消息编辑在删除或新增指令时整楼清空已有图片的问题（改为基于原文内容核对的 `alignEntriesByCommandHash()` 单调最优 DP 对齐），修复 `GenerationOrchestrator` 重启后在途 `finally` 越权改写并发计数与删楼下标前移放弃回写、以及 `HostRegexService` 无变动仍打乱宿主正则排序且缺少 `saveSettingsDebounced()` 的问题。
- 修复 `GrokProvider` 发送字面量 `"aspect_ratio": "auto"`、`OpenAIProvider` 未拦截 `transparent+jpeg` 与 `b64_json` 硬编码 `image/png`、Gemini 3+/4 思考参数 400 报错及模型分页缺失、`AiAssistantService` 每次新建实例导致模型列表缓存 0% 命中的问题。
- 修复 AI 楼层追踪 Toast 撤销未校验 `capturedChatId` 与 `RevertOpOutcome`、Swipe 计数未校准、异步重入清零、审阅弹窗切聊串写、`computeFloorTextFingerprint()` 长文等长碰撞及 `MacroResolver` 将带空格 `$50 and $20` 误判清空的问题；修复 `MessageDecorator` 热路径重复扫描、`FabQuickPanel` 微任务重算定位竞态、`downloadImageAsset` 假下载及 `OverlayStackManager` 关窗焦点丢失问题。
- 重构 [update-service.ts](./src/pipeline/update-service.ts)、[update-remote-client.ts](./src/pipeline/update-remote-client.ts)、[host-extension-api.ts](./src/host/host-extension-api.ts)、[changelog-modal.tsx](./src/ui/modal/changelog-modal.tsx) 与新增 [update-troubleshoot-modal.tsx](./src/ui/modal/update-troubleshoot-modal.tsx)：参考社区成熟实现改为「本地磁盘核对 + 浏览器直连比对 `main` 分支 `manifest.json` 语义版本与远端 `config/changelog.json`」检测更新（支持无终端代理与压缩包安装，跳过阻塞式 `/api/extensions/version` 并严禁跨方式隐性降级，支持在更新前预览「新版未安装」说明并触发一键更新）；修正 `/api/extensions/update` 对 `shortCommitHash` 的真实响应字段读取与动态目录路径识别，并在服务端报 `isUpToDate: true` 假最新或 403/404/500 失败时弹出可复制仓库地址、数据安全提示及二次确认卸载重装（`/api/extensions/delete` ➔ `/api/extensions/install`）的重装指引弹窗。
- 理顺服务连通检测与下游资产同步时序：移除 [src/index.ts](./src/index.ts) 启动阶段的外部生图服务端无条件连通性检测，在 [asset-sync-coordinator.ts](./src/pipeline/asset-sync-coordinator.ts) 新增 `syncAfterConnectionReady()` 与 `ensureConnectionAndSync()` 统一遵循「先确认连通在线 ➔ 按会话配置指纹 (`providerType::serviceId::serverUrl::transport`) 去重跳过二次连通检查同步资产」的因果顺序；重构 [settings-health-monitor.ts](./src/ui/state/settings-health-monitor.ts)、[settings-modal.ts](./src/ui/modal/settings-modal.ts)、[provider-connection-sync.ts](./src/ui/state/provider-connection-sync.ts) 与 [quick-panel-state.ts](./src/ui/state/quick-panel-state.ts) 消除切换服务商时的并发双检与旧防抖撞车，并将被动/后台首次离线降级为单次 `warn`（退避重试静默仅更新徽标与诊断详情），仅用户主动点击测试/重试或生图请求失败记录 `error`。
- 修复网络代理诊断、媒体处理与后端校验缺陷：[http-transport.ts](./src/util/http-transport.ts) 酒馆代理 403 CSRF 判定收窄为非 JSON 且含 `csrf` 或纯文本 `Forbidden`，避免误判上游标准 JSON 403；[image-compress.ts](./src/util/image-compress.ts) 为 HTMLCanvas 回退解码补充 `10000ms` 超时且在 `prepareImageForVisionApi()` 无法识别图片魔数时直接报错；[zip-extractor.ts](./src/provider/novelai/zip-extractor.ts) 为流式解压增加 `64 MiB` 字节上限；[asset-matcher.ts](./src/util/asset-matcher.ts) 将 SD-WebUI `automatic`/`none` VAE 匹配改为忽略大小写；`OpenAIProvider` / `GrokProvider` / `NovelAIProvider` 统一对 API Key 执行 `trim()`，[novelai-provider.ts](./src/provider/novelai/novelai-provider.ts) 在空响应报错中附带 HTTP 状态码与 JSON 顶层键名（不含密钥或正文），[gemini-provider.ts](./src/provider/gemini/gemini-provider.ts) 改用规范化后的 `apiBase` 拦截官方地址缺密钥；[gemini-native-llm-client.ts](./src/provider/llm/gemini-native-llm-client.ts) 对 `MAX_TOKENS` 或仅思考分片导致的空正文抛出可读指引。
- 修复配置水合、批量存储、楼层渲染与宏/追踪边界缺陷：[preset-lifecycle.ts](./src/store/preset-lifecycle.ts) 宿主水合校验 6 个根对象与 `presets` 子桶类型以防损坏配置引起白屏；[storage-maintenance.ts](./src/ui/state/storage-maintenance.ts) 批量删除补充单条容错；[material-image-storage.ts](./src/store/material-image-storage.ts) 与导入管线（`preset-transfer-service.ts`、`material-preset-transfer.ts`、`preset-collection-transfer.ts`）汇总并告警 `avatarFailed`；[fab-tab.tsx](./src/ui/views/fab-tab.tsx) 对悬浮球自定义位图头像压缩至 `256px`、限制 SVG 不超过 `64 KiB`；[slot-renderer.ts](./src/ui/floor/slot-renderer.ts) 改为挂载成功后再登记状态与清理句柄，[floor-dom-locator.ts](./src/ui/floor/floor-dom-locator.ts) 增加单楼层 `1000ms` 内超过 `5` 次恢复的熔断告警；[session-lifecycle.ts](./src/pipeline/session-lifecycle.ts) 与 [generation-task-runner.ts](./src/pipeline/generation-task-runner.ts) 在宿主 `saveChat()` 异常时回滚内存引用并提示；[update-service.ts](./src/pipeline/update-service.ts) `clearCache()` 保留在途 `isUpdating` 锁；[macro-resolver.ts](./src/pipeline/macro-resolver.ts) 放行紧凑金额/区间（如 `$50/$20`、`$10-$20`）；[dna-track-planner.ts](./src/pipeline/material-ai/dna-track-planner.ts) 阻止绑定不存在的 `outfitId` 并补全 `create_outfit` 自动绑定预览；[dna-patch-schema.ts](./src/domain/material/dna-patch-schema.ts) 拒绝非数组 `doc.ops` 与缺失/非法的 `set_layer_tags` `tags`。

---

## [1.7.0] - 2026-12-02

### 新增特性
- **独立「预设管理」中心**：新增 [presets-tab.tsx](./src/ui/views/presets-tab.tsx) 与无 DOM 状态控制器 [presets-manager-state.ts](./src/ui/state/presets-manager-state.ts)（样式归入 [presets.css](./styles/features/presets.css)），以「本地预设总览」与「内置预设库」两个子页签集中呈现全部本地预设分类：总览支持检索、筛选（含 ComfyUI 专属联动全局 `workflows`）、单条/批量选择（`.da-checkbox` 与 `openFloatingSurface` 浮动操作菜单）、单条预设直达目标页/底部编辑器定位（`SettingsView.navigateToSubTab` 与 `SettingsModal.navigateToPresetTarget()`），以及支持跨分类汇总合集（`st-da-preset-collection`）、单分类合集（`st-da-preset-bundle`）与原生 ComfyUI API 工作流节点图的批量导入导出（同批导入自动按 `outfits` ➔ `characters` 顺序解析并重映射关联服装 ID）；同时将 `StaticPresetManagerCard` 从「关于」页迁入「内置预设库」子页签，更新 [changelog-modal.tsx](./src/ui/modal/changelog-modal.tsx) 跳转目标。
- **「关于」页友情链接与常用工具**：新增 `FriendLinkItem`（[@types/update.d.ts](./@types/update.d.ts)）、`DEFAULT_FRIEND_LINKS`（[constants.ts](./src/config/constants.ts)）与 `normalizeSafeHttpUrl()` / `extractUrlHostLabel()`（[browser-io.ts](./src/util/browser-io.ts)），在 [about-tab.tsx](./src/ui/views/about-tab.tsx) 与 [about-state.ts](./src/ui/state/about-state.ts) 提供精选外链（魔法咒语解析、BooruTagCart 等）快速跳转与行内增删改/恢复默认。
- **NovelAI 官方画质标签与内置负向预设控制**：扩展 `NovelAIUcPreset`、`qualityToggle` 与 `ucPreset`（[novelai-specs.ts](./src/domain/provider-specs/novelai-specs.ts)、[novelai-provider.ts](./src/provider/novelai/novelai-provider.ts)、[novelai-tab.tsx](./src/ui/views/novelai-tab.tsx) 与 [quick-params-tab.tsx](./src/ui/entry/quick-panel/quick-params-tab.tsx)），默认开启 `qualityToggle` 与 `heavy` 负向预设并精简官方预设与卡片分组显隐，同步在 [image-info-modal.tsx](./src/ui/media/image-info-modal.tsx) 与 `RegenerationPlanner` 展示和沿用上述参数。
- **六大板块「使用引导」改版**：重写 [onboarding-guide-modal.tsx](./src/ui/modal/onboarding-guide-modal.tsx)（`plugin` / `provider` / `prompts` / `materials` / `gallery` / `tools` 六大板块），补全预设管理、悬浮球快捷面板、局部重绘与本地图库及维护工具说明；保留 `ui.seenGuides` 首次自动弹出策略并升级 `SettingsModal.resolveGuideContextForTab()`，支持顶栏 `?` 按钮按全部设置页签精确跳转。

### 变更与重构
- **NovelAI 协议规格校准与高保真提示词保留**：依据 NovelAI 官方规范全面校对 [novelai-specs.ts](./src/domain/provider-specs/novelai-specs.ts) 与 [novelai-provider.ts](./src/provider/novelai/novelai-provider.ts)，新增 `reconcileNovelAIDraftForModel()` 与 `resolveNovelAIViewModelState()` 统一校准三代模型/档位切换；停止自动 Tags 去重与权重语法自动转写，完整原样保留画师串及 `(tag)` / `weight::tag::` 手写语法；扩展 `resolveNovelAIModelFamily()` 对 `v5.0`/`v4.0`/`v3.0` 与全锚定 `supportsV5Effort` 的匹配，严格限定 `-medium` 后缀仅对 `nai-diffusion-5-full` 生效，并同步清理 `@types/` 与预设校验规则的过时声明与字段隔离。
- **跨后端工具共享与状态/接口规范重构**：在 [object-safety.ts](./src/util/object-safety.ts)、[cloud-provider-utils.ts](./src/provider/cloud-provider-utils.ts) 与 [material-image-storage.ts](./src/store/material-image-storage.ts) 提取并封装安全对象判断、版本化 BaseURL 归一化、剩余超时预算继承与二次取图、模型枚举错误与缓存助手及素材头像内嵌导出导入助手，精简 `OpenAIProvider`、`GrokProvider`、`GeminiProvider`、`NovelAIProvider`、`MaterialsState` 及全套存储模块的重复代码；重构 `ProviderTabState`（拆分 `ProviderConnectionSync`、`ProviderAssetPresetsManager` 与共享 [preset-crud-ops.ts](./src/ui/state/preset-crud-ops.ts)），将底部提示词/工作流编辑器切换选中状态与顶部生图绑定解耦并在页面激活/重载时同步选中态；为 `SettingsView` 增补标准 `navigateToSubTab` 协议取代强转访问，并将 `.da-sync-card` / `.da-static-preset-*` 样式由 [update.css](./styles/features/update.css) 迁入 [presets.css](./styles/features/presets.css)，统一隔离全局 `<label>` 伪元素规则至 [reset.css](./styles/core/reset.css)。

### 问题修复
- **移动端页面防横移与折叠容器防裁剪**：在 [viewport.ts](./src/ui/layout/viewport.ts) 新增容器局部居中/滚动助手 `scrollChildIntoHorizontalCenter()` 与 `scrollChildIntoContainerView()`，替换 `SettingsModal`、`ProviderTabLayout` 与 [blueprint-modal.tsx](./src/ui/modal/blueprint-modal.tsx) 中的全局 `scrollIntoView()`，配合 [modal-shell.css](./styles/layout/modal-shell.css) / [content-area.css](./styles/layout/content-area.css) 的 `overflow-x: clip` 保护与 [update.css](./styles/features/update.css) 移动端 `.da-settings-row` 竖向堆叠规则，修复手机桌面 UA 访问「关于」导致整页横向偏移的问题；为 `.da-onboarding-body > *`、`.da-submodal-body`、`.da-reset-factory-body` 等列向 Flex 滚动子项补充 `flex-shrink: 0`（[onboarding.css](./styles/features/onboarding.css) 等），修复 `<details>` 展开被压缩裁切的缺陷。
- **NovelAI 参数边界、快捷面板与直连诊断修复**：重构 [sampler-card.tsx](./src/ui/composite/sampler-card.tsx) 与 [novelai-tab.tsx](./src/ui/views/novelai-tab.tsx)，在 V5 Medium 锁定档下通过只读展示值避免 `updateData` 将原预设 `steps`/`samplerName` 永久覆写为 `14`/`k_euler_ancestral`；修复 `NovelAIProvider` 中显式 `seed = -1` 未走随机范围、重试请求未共享总超时预算、`checkHealth` 代理支路返回冲突与 `pingResult.status === undefined` 未提示的缺陷，以及 `GeminiProvider` `customBodyJson` 覆写 `contents` / `responseModalities` 边界；同步修正 [quick-params-tab.tsx](./src/ui/entry/quick-panel/quick-params-tab.tsx) 的 V5 档位切换、采样器/调度器选项校准、CFG 0.1 步长及 Gemini 自定义模型尺寸兼容逻辑；修正 `fetchSubscriptionInfo` 仅在浏览器直连官方节点且非超时/解析错时报告 CORS，修复 `checkHealth` 中止态返回结构及 `TimeoutError` 保留。
- **提示词标点解析、多预设合并与原图重绘规划修复**：在 [markup-parser.ts](./src/domain/prompt/markup-parser.ts) 新增 `findPairedAngleIndices()` 与 `findSingleLinePairedAngleIndices()`，解决 `<3` 或 `a < b` 等孤立 `<` 导致 `<lora:...>` 后整行无法转换中文逗号或分割 Tags 的缺陷，并清理行尾或后继为空时的多余空格；修复 [regeneration-planner.ts](./src/pipeline/regeneration-planner.ts) 在重绘时被默认 `customModel` 劫持、非 OpenAI 服务误设 `aspectRatio = 'custom'`、Gemini 原图重绘缺省 `imageSize` 回退，以及 `SdWebUIProvider` 局部重绘误传 `enableHires`、`applyTextLoraTagsToPrompt` 同批重名 LoRA 重复注入的问题。
- **存储并发、预设协同与宿主桥接加固**：[preset-lifecycle.ts](./src/store/preset-lifecycle.ts) 增加 `initializeFromHost` 并发单飞防重入、失败状态回滚与 `importSettings` 原型键防护；[local-lexicon-storage.ts](./src/store/local-lexicon-storage.ts) 与 [image-storage.ts](./src/store/image-storage.ts) 分别修复 IDB 异常吞错与 `clearAllImages` 并发竞态；补全 `PresetController` 单导出分类元数据、`MaterialsState` 批量导入角色关联服装解析及 `ProviderConnectionSync` 刷新回退；[host-event-bridge.ts](./src/host/host-event-bridge.ts) 与 [host-extension-api.ts](./src/host/host-extension-api.ts) 强化销毁后事件过滤及中止传播；[browser-io.ts](./src/util/browser-io.ts) 与 [fab-tab.tsx](./src/ui/views/fab-tab.tsx) 新增图像文件真实魔数检验。

---

## [1.6.3] - 2026-12-01

### 新增特性
- **NovelAI 官方反代独立档位与协议隔离**：新增 `NOVELAI_PROXY_SERVICE_ID` (`'novelai-proxy'`，「NovelAI 反代」)，将 [service-profiles.ts](./src/domain/provider-specs/service-profiles.ts) 中的 NovelAI 服务配置拆分为「NovelAI 官方」（`novelai-official`）、「NovelAI 反代」（`novelai-proxy`）与「第三方中转」（`custom`）三档并独立暂存密钥、地址与缓存；[novelai-provider.ts](./src/provider/novelai/novelai-provider.ts) 中 `novelai-official` 与 `novelai-proxy` 严格仅携带 `Authorization: Bearer` 请求头与解包 ZIP（404 连通性探针仅补全 `/ai/generate-image`），仅 `custom` 额外在请求体附带 `token` 并兼容 JSON / 图像直出响应。
- **NovelAI V4+ `[Base]` / `[Char]` 多角色分块生图**：[novelai-specs.ts](./src/domain/provider-specs/novelai-specs.ts) 新增 `parseNovelAISlotBlocks()`；[prompt-pipeline.ts](./src/pipeline/prompt-pipeline.ts) 输出结构化 `promptSegments`（`prefix` / `body` / `suffix`）并经 [generation-orchestrator.ts](./src/pipeline/generation-orchestrator.ts) 传给 `NovelAIProvider`，V4 / V4.5 / V5 仅将预设前后缀并入 `v4_prompt.caption.base_caption` 并为各 `[Char]` 独立组装 `char_captions` 与 `characterPrompts`，V3 模型自动按顺序展平为单串，并将整理后的 `[Base]` / `[Char]` 分块结构写入 `metadata.prompt`。

### 变更与重构
- **提示词无损跨段去重与智能换行拼接**：重构 [prompt-pipeline.ts](./src/pipeline/prompt-pipeline.ts) 的 `cleanPrompt` 行为，新增 `collectAsciiDedupeTags()` 与 `filterPresetDuplicateTags()`，仅剔除 `positivePrefix`、`positiveSuffix` 与预设负向词中已在用户原提示词（或前置片段）出现过的纯 ASCII 短标签，完整保留用户原提示词中的多角色重复标签（并在 NovelAI V4+ `[Base]`/`[Char]` 分块模式下仅比对 `[Base]` 防止误删全局提示词）；[markup-parser.ts](./src/domain/prompt/markup-parser.ts) 的 `joinPromptSegment()` 在句末标点衔接多行自然语言时自动以 `\n` 换行拼接，防止画风前缀混入首行角色说明。
- **四通道预设体系重写与引导文案同步**：重写 [prompt-channels.json](./config/presets/prompt-channels.json) 中的四套故事插画预设（`prompt_story_standard`、`prompt_story_novelai`、`prompt_story_natural`、`prompt_story_natural_zh`）、素材创作（`prompt_character_standard`）与宏指令（`mat_db_macro`），统一英文/中文自然语言第一部分角色说明行写法、补充 NovelAI 多角色 `source#`/`target#`/`mutual#` 指向标记与 `-1::特征::` 抑制示例并同步 [vocab-guidance.json](./config/presets/vocab-guidance.json)；更新 [general-tab.tsx](./src/ui/views/general-tab.tsx)、[novelai-tab.tsx](./src/ui/views/novelai-tab.tsx) 与 [onboarding-guide-modal.tsx](./src/ui/modal/onboarding-guide-modal.tsx) 的开关提示、三档服务说明及宏写入指引，并移除 [prompt-injector.ts](./src/pipeline/prompt-injector.ts) 废弃正则 `PURE_ASCII_TOKEN_RE` 残留。

### 问题修复
- **元数据弹窗多行提示词显示与预设格式修正**：为 [image-info.css](./styles/features/image-info.css) `.da-inspect-prompt-text` 补充 `white-space: pre-wrap;`，修复 NovelAI `[Base]`/`[Char]` 分块与两段式自然语言多行提示词在生图信息弹窗中换行折叠的问题；清理 `prompt_story_novelai` 示例前多余空行，并更新源码注释、文档与对应单测断言。

---

## [1.6.2] - 2026-11-30

### 新增特性
- **出图数量与动态起止标记变量**：新增 `storyImageCount` 全局设置（范围 `1`–`10` 整型，默认 `2`，[markup-parser.ts](./src/domain/prompt/markup-parser.ts) 导出 `resolveStoryImageCount` / `DEFAULT_STORY_IMAGE_COUNT`），接入「插件设置 → 交互与触发」（[general-tab.tsx](./src/ui/views/general-tab.tsx)）与悬浮球快捷面板 `QuickGeneralTab`（[quick-general-tab.tsx](./src/ui/entry/quick-panel/quick-general-tab.tsx)，原 `quick-status-tab.tsx`），并在 `PromptsState` 支持预览即时刷新；[prompt-injector.ts](./src/pipeline/prompt-injector.ts) 的 `applyMaterialVariablesToEntryContent()` 统一展开 `{{出图数量}}`、`{{生图开始标记}}` 与 `{{生图结束标记}}`（采用函数替换规避自定义标记含 `$` 字符时的正则分组误解析）。
- **独立历史档案清理与默认全开历史清洗**：从 `cleanHistoryMarkup` 中拆出独立设置项 `cleanHistoryArchive`（「清理历史档案标签」，[default-settings.json](./config/default-settings.json)），并将 `cleanHistoryThinking`、`cleanHistoryMarkup` 与 `cleanHistoryArchive` 默认值均调整为 `true`。

### 变更与重构
- **宿主正则前缀统管与可扩展规则表**：重构 [host-regex-service.ts](./src/pipeline/host-regex-service.ts)，以固定前缀 `HOST_REGEX_ID_PREFIX` (`st_da_regex_`) 与 `HOST_REGEX_NAME_PREFIX` (`ST-DrawAssistant · `) 统一识别并先行清除旧版及同名插件正则、保留用户自定义条目，再按 `DEFAULT_HOST_REGEX_RULES`（支持 `registerRule()` 扩展）重建 4 条正则，共享 `collectMarkupStopBoundaryTokens()` 避免绘画指令与档案标记互跨截断；[src/index.ts](./src/index.ts) 启动阶段传入 `{ forceRebuild: true }`，并通过 `shouldSyncHostRegexOnSettingsUpdate()` 按依赖键精确过滤无关设置同步。
- **UI 文案去修饰与元数据单源化**：[general-tab.tsx](./src/ui/views/general-tab.tsx) 与 [quick-general-tab.tsx](./src/ui/entry/quick-panel/quick-general-tab.tsx)（原 `quick-status-tab.tsx`）将标签精简为「思考标签显示」「清理历史思考标签」「清理历史绘画指令」「清理历史档案标签」，折叠栏标题精简为 `绘画思考`；[drawer-entry.ts](./src/ui/entry/drawer-entry.ts) 清除旧品牌称谓并统一复用 `EXTENSION_TITLE`；[settings-modal.ts](./src/ui/modal/settings-modal.ts) 侧边栏服务列表改为直接由 `PROVIDER_SELECT_OPTIONS` 派生；同步更新 [onboarding-guide-modal.tsx](./src/ui/modal/onboarding-guide-modal.tsx)、[preset-lifecycle.ts](./src/store/preset-lifecycle.ts)（基于 `buildDefaultSettings()` 动态派生导入配置键与 `GENERAL_RESET_SCALAR_KEYS` 常规重置清单），并清理 `FloorCoordinator.evaluateAndHandleMessageEdit` 的 `legacyOldSlotCount` 兼容参数及过时注释与测试断言。
- **提示词四通道预设与术语规范优化**：全面复检并重写 `config/presets/prompt-channels.json` 四套故事插画预设与素材创作/注入预设，以及 `vocab-guidance.json`、`material-formats.json`，清理生硬造词与过度修饰并完善自然语言 `主体词 (来源标识)` / `主体词(来源标识)` 与紧贴宏 `主体词($名称-宏-状态$)` 单次出场规范；全部故事插画预设统一改用 `至少 {{出图数量}} 处` 与 `{{生图开始标记}}...{{生图结束标记}}`；同步更新提示词条目占位符、[onboarding-guide-modal.tsx](./src/ui/modal/onboarding-guide-modal.tsx) 与 `tests/check-terms.mjs` 提示词预设专属校验规则（并将 `material-formats.json` 纳入 `terms-presets` 巡检）。
- **思考链扩展与标记默认解析统一**：[markup-parser.ts](./src/domain/prompt/markup-parser.ts) 将通用主思考链标签扩展至 `think` / `thinking` / `thought` / `draft` / `reasoning` / `scratchpad`，导出 `DEFAULT_PROMPT_START_TAG` / `DEFAULT_PROMPT_END_TAG` / `resolvePromptTagPair()`，并由 `PromptPipeline`、`PromptInjector`、`HostRegexService`、`ArchiveExtractor` 与 `GeneralTab` 共用同一解析源。

### 问题修复
- **后处理时序、Markdown DOM 变体与扩展共存加固**：[src/index.ts](./src/index.ts) 将角色/用户消息渲染、翻页与编辑装饰统一并入 `MessageDecorator.scheduleDecorateMessage()` 宏任务队列，并在批前校验消息快照再消耗自动生图票据，避免同轮第三方脚本覆写 `.mes_text` 引发误触发或节点脱落；重构 [floor-dom-locator.ts](./src/ui/floor/floor-dom-locator.ts) 与 [floor-helpers.ts](./src/ui/floor/floor-helpers.ts)，共享排除 `.TH-render`、`.TH-collapse-code-block-button`、`<style>` 等非正文容器，补全 Showdown `2.1.0` 独立 `#` 变体标题（`###` / `####` / `### ###` / `#######`）、`### 后文标题` 拆包、`---`/`===` Setext 标题、`stream_fade_in` 与 `DOMPurify` 剥离标签后的还原匹配。
- **静默重建与分支回滚装饰恢复**：[message-decorator.ts](./src/ui/floor/message-decorator.ts) 将 `#chat` `MutationObserver` 推广至所有已装修可见楼层以恢复 `redisplayChat` 静默整层替换，并在 `GENERATION_ENDED` / `GENERATION_STOPPED` 后通过 `restoreLatestAiFloorIfMissingSlots()` 与 [floor-coordinator.ts](./src/pipeline/floor-coordinator.ts) 校验末条 AI 消息（避开已有在途渲染），自动补全重 roll 中断回滚后丢失的生图插槽与档案胶囊；[slot-renderer.ts](./src/ui/floor/slot-renderer.ts) 与 `MessageDecorator` 对先触发 `image:ready` 的离屏楼层先建 `.da-floor-slot` 再挂图；`FloorCoordinator` 按会话与分支键维护 `recordedCommandCounts` 校验编辑结构变更；[archive-extractor.ts](./src/pipeline/archive-extractor.ts) 支持接收当前 `promptStartTag` 作为停界标记，防止未闭合档案块吞没自定义生图起始标记。

---

## [1.6.1] - 2026-11-29

### 变更与重构
- **单一 `raw` 重绘管线与显式校验**：移除 `promptMode: 'final'`、`explicitLoras`、`originRawPrompt` / `originRawNegativePrompt`、`ImageActionPanel` 旧式双回调与文本编辑锁，以及 `PresetRepository` 中 `'default'` 预设 ID 跳过和 `throwOnMissingActive` 弱校验；持久化 `resolvedDrawingPresetId` / `resolvedDrawingPresetName`，并在 [regeneration-planner.ts](./src/pipeline/regeneration-planner.ts) 对缺失 `rawPrompt`、原预设、工作流或跨模式不兼容项执行显式错误阻断。
- **服务商静态规格与协调职责归位**：在 `src/domain/provider-specs/` (`openai-specs.ts` / `gemini-specs.ts` / `grok-specs.ts`) 统一导出下拉选项、缺省 `'auto'` 与模型切换校验函数；将 `validateCurrentPresetAssets()` 移入 `asset-sync-coordinator.ts`；将临时 `blob:` URL 构造与回收统一收归 `src/util/browser-io.ts`。
- **界面声明式重构与状态解耦**：将 `LoraManager`、`PromptPollingManager`、`OnboardingGuideModal`、`ImageActionPanel` 全面迁移至 Preact + Signals (`PreactUIComponent` / `effect`)，通过 `mountPreactControlSlot` 与 `.da-preact-slot` 迁移 `DrawerEntry` 与 `InpaintModal`，下线 `src/ui/components/` 下全部 7 个旧式命令式基础控件；`GalleryState` 通过 `GalleryModalPorts` 端口解耦弹窗单例依赖，为 `SegmentedControlView` 补齐 WAI-ARIA `radiogroup` 键盘导航。
- **预设、默认配置与引导文案调整**：`config/default-settings.json` 将 `thinkingDisplayMode` 默认值调整为 `"collapse"`；修正 `prompt_story_standard` 示例 1 与示例 2 及新手指引中的 Gemini 分辨率与三段式宏示例细节。

### 问题修复
- 修复 OpenAI 固定像素历史重绘被默认 `'auto'` 画幅覆盖、模型切换遗留不兼容 `dall-e-3` 尺寸以及 ComfyUI 跨模式局绘误传原工作流 ID 与非兼容负载器模型参数的问题。
- 修复 `TagAutocomplete` 中英混排逆向脚本断点、合法词内撇号及 Danbooru 消歧括号 `_(...)` 分词错误；修复 `MessageDecorator.openImageActionPanel` 并发竞态、`GalleryTab` 队列任务卡片未参与筛选以及空底图地址无法触发 `InpaintModal` IndexedDB 回退恢复的问题。
- **统一文本标记解析与楼层 Markdown DOM 捕获加固**：新增纯领域模块 [markup-parser.ts](./src/domain/prompt/markup-parser.ts) 统一 `PromptPipeline`、`PromptInjector`、`ArchiveExtractor` 与 `HostRegexService` 的思考块/代码块/注释块过滤、`#` 边界界定及「不跨标签、遇未配对提前闭合 XML 标签立即止界」规则（并修复 `HostRegexService` 历史清理正则排斥正文中合法反引号的缺陷）；重构 [floor-helpers.ts](./src/ui/floor/floor-helpers.ts) 与 [archive-capsule-renderer.ts](./src/ui/floor/archive-capsule-renderer.ts)，解决酒馆 Markdown 将独立一行 `###`/`---` 渲染为 `<h3>`/`<hr>` 或将多行指令拆入列表与行内 `<code>` 后楼层插槽替换失效的问题。

---

## [1.6.0] - 2026-11-27

### 新增特性
- **图库独立重绘通道与工作台**：扩展 `GenerationOrchestrator` 支持 `gallery` 投递目标与 `regeneration-planner.ts` 参数回放方案，`ImageActionPanel` 与 `GalleryState` 统一接入「复现原参数 / 按当前配置」及固定/随机种子切换。
- **元数据写入与灯箱历史对比**：新增 `src/util/image-metadata.ts`，支持 PNG 文本块、WebP RIFF `VP8X/EXIF` 与 JPEG `APP1 EXIF` 的绘图参数读取与补写；`LightboxModal` 支持同一插槽重绘历史翻页对比及「设为当前」恢复，常态保持浏览器原生 `<img>` 拖拽。
- **三段式分层新手引导**：重写 `OnboardingGuideModal`，按插件设置、6 个服务端与提示词设置分为三板块，支持 3 步摘要、折叠排障说明与底栏页签跳转。

### 变更与重构
- **单向分层与领域/宿主抽离**：将代码依赖统一规范为 `entry -> ui -> pipeline -> provider / store -> host / util -> domain`。抽离 `src/domain/` 纯规则层（`lora-syntax`、`keyword-matcher`、`preset/`、`provider-specs/`）、`src/host/` 宿主边界适配层（`HostEventBridge`）、`src/pipeline/` 协调器（`FloorCoordinator`、`PresetTransferService`），并将 `SettingsStore` 拆分为 `SettingsRepository`、`PresetRepository` 与 `PresetLifecycle`。
- **UI 声明式迁移与状态层拆分**：将复合组件、设置页签及 `FabQuickPanel`（拆分为 `src/ui/entry/quick-panel/`）统一迁移至 Preact + Signals 与无 DOM 状态层 `src/ui/state/`；移除旧式视图模型适配层及冗余命令式输入组件（`form-field.ts`、`text-input.ts`）；统一 `ViewportService` 与 `floating-sheet.ts` 两阶段视口锚定定位。
- **服务商档位与存储规格统一**：将云端服务商档案预设与切换补丁统一归集至 `src/domain/provider-specs/service-profiles.ts`；本地 `imageQuality` 规范为 6 档存储格式，并结合真实魔数与 MIME 类型处理文件下载后缀。
- **预设与更新流程优化**：重构 `config/presets/prompt-channels.json`（统一各通道为「正向流程规则 ➔ 集中《注意事项》➔ 示例」结构，去除散落补丁并直白衔接 `<image_database>` 与 `$名称-宏-状态$` 引用、采用简明清单式 `<imagethink>` / `<designthink>`、消除多人重复计数与自然语言“写实”偏置、明确状态边界与摘要/标签分工）、整理 `vocab-guidance.json` 与 `material-formats.json`、完善 `prompts.json` 自然语言风格句式（保留 NovelAI 画师串原样）并将 `drawing.json` 云端模型默认画幅调为 `auto`，同时优化 `UpdateService` 取消控制与 `CHARACTER_MESSAGE_RENDERED` 自动生图稳定时机。

### 问题修复
- 修复 `TagAutocomplete` 在句中、已有标签前或闭合 `$...$` 宏内触发补全时覆盖光标右侧文本的问题（改为仅向前扫描前缀起点并锁定 `replaceEnd`）。
- 修复设置弹窗切换选项卡时的未保存更改拦截、图像异步加载生命周期竞态、局部重绘负向词联动与跨会话切换回写问题。

---

## [1.5.0] - 2026-11-25

### 新增特性
- **楼层图片三态展示**：扩展 `ui.imageDisplay.displayMode`（`normal` / `blur` / `collapse`），支持单条折叠栏独立展开收起并与 `FabQuickPanel` 同步。
- **角色卡检索与云端自动画幅**：`activation-panel.tsx` 引入 `SearchableSelectControl` 支持实时筛选与解绑；OpenAI（GPT Image 及兼容通道）、Gemini 与 Grok 统一支持 `auto` 画幅/分辨率由模型决定。

### 变更与重构
- **角色状态词语义调整（破坏性变更）**：将 `CharacterPartState` 与预置数据中的默认遮蔽态 `clothed` 统一替换为 `covered`，分离身体遮蔽度与服装穿戴描述；将 `PromptPipeline` 的标签去重 (`cleanPrompt`) 与标点空行整理 (`cleanPromptPunctuation`) 拆分为独立开关，支持多行/空行分块生图指令提取。
- **ComfyUI 原生 LoRA 节点注入**：新增 `src/provider/comfyui/lora-graph-injector.ts`，在内置 Checkpoint / UNet 两套原生工作流中依据 `/object_info` 动态串联 `LoraLoader` / `LoraLoaderModelOnly`，并对 `.gguf` 与 `Nunchaku` 量化工作流提供显式拦截报错。
- **网络异常诊断增强**：完善 `HttpClient` 与 `BaseGenerationProvider` 对反向代理故障与 TauriTavern 宿主的错误解析，新增 `TauriRelayNotice` 切回提示。

### 问题修复
- 修复删除、编辑消息及重 roll 分支后队列任务错位或内联插槽掉至楼层底部的问题（新增 `reconcileTasksAfterMessageDelete` 与 `cancelOnSwipe` 分支任务取消）。

---

## [1.4.0] - 2026-11-24

### 新增特性
- **悬浮球快捷面板**：新增 `FabQuickPanel` 浮层，提供插件设置、服务设置、提示词与素材管理四分页快捷控制。
- **酒馆全局正则持久化**：新增 `HostRegexService`，将思考块展示方式（显示/折叠/隐藏）及历史思考与标记上下文清理开关同步写入宿主 `extensionSettings.regex`。
- **三段式使用引导与中文自然语义预设**：拆分为分场景 `OnboardingGuideModal`；`prompt-channels.json` 新增「中文自然语义」故事插画预设，新增默认关闭的 `normalizeChinesePunctuation` 转换选项。
- **LoRA 关键词触发与局部重绘画板增强**：支持单条 LoRA 独立切换常驻/关键词触发模式；`InpaintModal` 支持 `0.5x~5.0x` 缩放平移及 20 步撤销重做与空蒙版提交拦截。

### 变更与重构
- 将全界面滑动条控件替换为 `NumberInputControl` 步进输入组件，补充窄屏及移动端断点适配；扩展内置 ComfyUI Checkpoint / UNet 工作流模板与提交前必填校验。

---

## [1.3.0] - 2026-11-21

### 新增特性
- **原生接入 Google Gemini 与 xAI Grok**：新增 `GeminiProvider` 与 `GrokProvider`，独立实现 `:generateContent` / `images` 协议解析、按模型能力字段适配与公共云端工具模块 `cloud-provider-utils.ts`；新增英文自然语言故事插画预设。
- **预设批量导入导出与按需静态管理**：`SettingsStore` 与 `PresetToolbar` 支持 `st-da-preset-bundle` 合集及多文件批量导入导出；「关于」页支持按五大分类按需载入或卸载内置预设。
- **分享与引用校验**：支持楼层、灯箱与图库图片拖拽分享和剪贴板复制；`asset-matcher.ts` 新增缺失模型与预设引用失效检测。

---

## [1.2.0] - 2026-11-20

### 新增特性
- **独立轮询池管理**：新增 `PromptPollingModal` 与 `PromptPollingManager`，将「使用轮询」候选风格池管理从主服务表单中独立出来。
- **静默更新检测与选择性预设同步**：扩展 `UpdateService` 支持初始化静默检更、GitHub API 限流感知及 `manifest.json` 回退比对；分离「官方预设更新」与「恢复出厂设置」，支持仅补充或勾选覆盖。

### 变更与重构
- 按 NovelAI V4.5 规范调整默认采样 (`k_euler_ancestral`) 与调度 (`karras`)、开放调度器选择，更新 V4.5 质量后缀、负向提示词及画师组合预设。

---

## [1.1.0] - 2026-11-19

### 新增特性
- **全服务提示词预设轮询**：`PromptPipeline` 支持 `PROMPT_POLLING_PRESET_ID`（`__polling__`）轮询绑定，随机抽取并避开连续重复项，并将命中预设记录至生成元数据。
- **NovelAI 原生数值权重转换**：在 `PromptPipeline` 中实现 `convertNovelAIWeightSyntax()`，按模型架构自动转换括号权重为 `weight::tag::`（V4+）或 `{}` / `[]`（V3）。
- **分片词库按需加载**：新增 `StaticLexiconLoader` 与 `config/lexicon/`（10 组 Danbooru CSV 分片），首次安装默认不写入 IndexedDB，支持按分片动态载入与卸载。
- **版本更新提醒弹窗**：新增 `ChangelogModal` 消费 `config/changelog.json` 展示版本变更说明。

---

## [1.0.0] - 2026-11-18

### 新增特性
- **插件核心架构**：初始化 `manifest.json` 扩展定义与基于 `TypeScript + Preact + Webpack` 的分层实现，接入 SillyTavern 生命周期、会话消息索引与多服务商并发任务队列调度 (`GenerationOrchestrator`)。
- **多后端与双传输支持**：实现 ComfyUI、SD-WebUI / Forge、NovelAI 与 OpenAI 兼容 4 类引擎适配器及 `HttpClient`（支持浏览器直连与酒馆 `/proxy/` 转发及超时/重试控制）。
- **四通道提示词与素材宏体系**：实现 `PromptInjector` 四通道注入及 SillyTavern 世界书互转、角色/服装素材库管理、回复档案提取（`ArchiveExtractor`）及三段式简写宏展开（`MacroResolver`）。
- **本地存储、词库与交互界面**：完成 IndexedDB 分表本地图库（`ImageStorage`）、本地词表联想与筛选（`LocalLexiconStorage` / `TagAutocomplete`）、全屏灯箱与局部重绘画板、多套主题及可拖拽悬浮球入口。
