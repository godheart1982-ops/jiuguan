# 酒馆项目交接文档

> 最后更新：2026-12-21  
> 当前版本：**v2.1.185**（`versionCode` **239**）  
> 远程 `main`：`origin/main` 已准备推送 `v2.1.185`（见 `git log -1`）  
> 最新 GitHub Release：`v2.1.185`（附 `app-debug.apk`）  
> 说明：v2.1.181 / v2.1.182 / v2.1.184 仅在本地打包过、未建 Release

---

## 1. 仓库状态与红线约束

- 仓库为自用私有项目（`github.com/godheart1982-ops/jiuguan`），长期授权见 [AGENTS.md](../AGENTS.md)。
- **核心操作红线（2026-12-09 写入 AGENTS.md 顶部）**：
  - **未经用户明确指令，禁止修改项目**：讨论、排查、方案评估、提问阶段只读不写，必须先说明方案并等待用户确认/下达指令后再动手。
- **绝对不要碰的文件**：
  - `src/services/default-world-books.js`：用户本地保留的自定义破甲词修改，**严禁编辑、暂存、提交或还原**。
  - `data/`：用户本地聊天记录、角色卡与配置数据，**严禁删除**。
- **测试基线**：
  - `npm run lint`：必须零告警。
  - `npm test`：共 287 条用例；因本地未提交的 `default-world-books.js`，`tests/world-book.test.mjs` 固定有 1 条用例失败（属预期），其余 286/286 全绿。
- **版本与发布惯例**：
  - 每次打包后必须核对 `android/app/build.gradle`、`README.md`（第 6 行与文末行，**必须保持 UTF-8 BOM**）和 `BUILD.md` 的 `versionName` 与 `versionCode` 完全一致（升版脚本只自动改 `README.md` 的 `versionName`，`versionCode` 需手动对齐）。
  - 每次推送发布后，按惯例创建 GitHub Release（tag `v<versionName>`、target `main`），上传 `android/app/build/outputs/apk/debug/app-debug.apk` 并核验 `assets`。

---

## 2. 近期核心改动脉络（v2.1.164 → v2.1.185）

### 2.1 制卡工坊与模板体系（v6.2 / 配角 v2.1）
- **核心文件**：`src/pages/card-studio.js`、`src/services/card-studio.js`、`角色卡模板.txt`、`配角卡模板.txt`、`tests/card-studio.test.mjs`
- **现状**：
  - 支持内置分步制卡工坊，联动生成背景、主控、多名重要角色（防重名、防撞神似明星）及配角，一键组装标准卡或模拟器卡。
  - **主角/重要角色模板 v6.2**：保留贴近日常的【个人秘密】（私密心事、小尴尬、现实顾虑），将【核心矛盾】与【深层暗线】取消 `★` 必填标记改为按需可选模块，避免把普通日常角色硬写成狗血/阴谋人设。
  - **配角卡模板 v2.1**：同步去掉强制盲点/软肋要求，增加一行非必填的日常小秘密提示，明确禁止为配角硬编暗线。

### 2.2 角色卡编辑页 Token 预估
- **核心文件**：`src/services/card-token-estimate.js`、`src/pages/character-edit.js`、`src/styles.css`、`tests/card-token-estimate.test.mjs`
- **现状**：在角色卡编辑页实时预估该卡每轮进入上下文的常驻 token 数与分项构成（背景设定、各角色模块、输出/思维链模板、绑定常驻世界书等）。

### 2.3 API 设置增强（明文 Token + 副 API 思考等级）
- **核心文件**：`src/pages/settings/settings-shared.js`、`src/pages/settings/api-settings.js`、`src/pages/settings/image-settings.js`、`src/services/api-memory.js`、`src/services/api.js`、`tests/api-memory.test.mjs`
- **现状**：
  - **API Key / Token 明文显示与复制**：API 设置（主/副/搜索）与生图 API 设置（Seedream/万相/Gemini/Grok/反代 Grok/OpenAI）的所有 Key 输入框均默认明文显示，附带「隐藏/显示」切换与「复制」按钮（兼容 Android WebView 的 `execCommand('copy')` 回退；挂在 `attachCharCounter` 之后以保持布局）。
  - **副 API 独立思考等级（`reasoning_effort`）**：在「API 设置 → 副 API」新增下拉项（默认不发送 / `none` / `low` / `medium` / `high` / `max`），由 `resolveMemoryApi` 透传并在 `sendChat` / `sendChatStream` 的 OpenAI 兼容请求中发送 `reasoning_effort`，不影响主 API（Anthropic 或 DeepSeek `thinking` 模式），也不向副 API 返回正文拼接 `<思考>` 标签。
  - **用户实测参考**：用户副 API 使用 OpenCode Go 的 `deepseek-v4.1-flash`，选 `none` 后单次记忆总结从 ~2 分钟 / 8K reasoning 降至 ~10 秒 / 0 reasoning，费用降约 75%。

### 2.4 生图管线与行动选项交互
- **核心文件**：`src/services/image-gen.js`、`src/pages/settings/image-settings.js`、`src/pages/chat/`
- **现状**：
  - 重构严格版电影感生图 compose 管线；接入 OpenAI 付费生图与 `/models` 列表拉取；Grok API 支持参考图（`/images/edits`）与 `/models` 列表拉取。
  - 修复开启插图后，后台生图完成重渲染导致行动选项点击菜单丢失的问题；支持单选/多选组合行动选项与文字补充。

### 2.5 界面外观与操作体验优化（v2.1.181）
- **核心文件**：`src/utils/icons.js`、`src/utils/ui-prefs.js`、`src/utils/chat-draft.js`、`src/pages/settings/ui-settings.js`、`src/pages/chat.js`、`src/pages/chat/chat-message-ui.js`、`src/app.js`、`index.html`、`src/styles.css`、`tests/ui-prefs.test.mjs`、`tests/chat-draft.test.mjs`
- **现状**：
  - 「界面设置」新增强调色（琥珀 / 雾蓝 / 松绿 / 藤紫 / 玫红 / 青瓷，深浅主题各一套对比度）、聊天字体、正文行距、聊天栏宽度（默认 880px 居中）、气泡风格、回车键行为；实时预览、取消还原，外观偏好缓存到 localStorage 供首屏引导避免闪烁。
  - 侧边栏加角色搜索（按角色名与分组名，搜索时忽略折叠状态）；底部入口按「创作 / 内容 / 设置」分组。
  - 界面骨架（侧边栏、聊天头部、工具面板、输入区、消息按钮）的 emoji 换成内联 SVG 线性图标；状态文案里的 emoji 不动。
  - 输入区：触屏默认回车换行（可在界面设置固定）、输入法组词回车不再误发、输入框可展开到半屏、草稿按会话落盘到 localStorage（重启不丢）。
  - 新增 10 条单测（ui-prefs / chat-draft）+ 1 条迁移单测；README 补「界面与外观」小节。

### 2.6 侧边栏入口折叠与展开按钮修复（v2.1.182）
- **核心文件**：`index.html`、`src/app.js`、`src/styles.css`、`src/pages/chat.js`
- **现状**：
  - 底部三组标题改为可点击折叠头，状态存 `config.ui.collapsedFooterGroups`，默认全部展开。
  - 修复输入框「展开」按钮无效：原逻辑只抬高高度上限，短文本时高度不变；改为展开时至少撑到上限的 70%，发送后保留展开状态，resize 监听改为模块级单例（避免每次渲染聊天页叠加）。

### 2.7 手机端输入区两行布局（v2.1.183）
- **核心文件**：`src/pages/chat.js`、`src/styles.css`
- **现状**：
  - 手机（≤768px）输入框独占整行，计数器与「展开 / 搜索 / 发送」并成第二行；图标按钮收紧为 40×40，空输入时不显示计数。
  - 根因：桌面 `.chat-input-actions .btn { padding: 9px 20px }` 特异性高于移动端 `.btn { padding: 9px 12px }`，移动端此前未生效；414pt 屏上按钮占约 63% 宽度，输入框文字区仅约 115px。
  - 输入行容器改为 grid（桌面视觉不变），计数器 DOM 移入 `.chat-input-wrapper`。

### 2.8 欲望驱动与自主行动三层联动（v2.1.184，本地已打包未推送）
- **核心文件**：`src/services/narrative-rules.js`、`src/pages/settings/other-settings.js`、`src/services/memory-engine.js`、`tests/narrative-rules.test.mjs`、`AGENTS.md`
- **现状**：
  - **演绎总则第 5 子开关（`behavior.immersiveAgency`，默认开）**：在「其他设置 → 生成行为」新增「欲望驱动与自主行动」独立子开关——覆盖主角/重要配角/临时 NPC 三档权重、反待机与独立议程、「推力（欲望）× 阻力（面子/代价/场合/边界）」三态博弈（直出 / 迂回试探 / 压下延后留余痕）、按性格与阶段分层的情感与亲密主动性（非亲密线不莫名撩主控）、场外与跨轮接续、焦点节制以及「留白与错峰」（无强烈诉求或宜静时顺其自然，与环境事件错峰不抢戏）。
  - **每轮人设校准第 5 条**：在 `CHARACTER_CALIBRATION_RULE` 紧贴生成位补入欲望与自主性校准（兼顾油门、阻力约束与留白权）。
  - **记忆账本 `goal` 轻度对齐（不增字段）**：`memory-engine.js` 明确副 API 抽取 `goal` 时纳入非主控向现实私心及暂时压下的情感/亲密念头（**须有正文或心声明确依据，禁止脑补**，兜住副 API 关闭思考时的误判风险）；账本注入提示补入时机合适时自然驱动当下主动行动或场外推进。
  - **测试**：`npm run lint` 零告警；`tests/narrative-rules.test.mjs` + `tests/memory-engine.test.mjs` 46/46 全绿。

### 2.9 界面优化建议 1–9 落地（已提交并推送，`d095c69` → `ec3959d`）
- **核心文件**：`src/pages/settings/settings-center.js`（新增）、`src/pages/settings/image-settings.js`、`src/pages/home.js`、`src/pages/character-edit.js`、`src/pages/settings.js`、`src/app.js`、`src/utils/icons.js`、`src/utils/relative-time.js`（新增）、`src/styles.css`、`tests/relative-time.test.mjs`（新增）
- **六个提交**：
  - `d095c69` 角色编辑页：角色模块可折叠并显示字数，取消 / 离开前提示未保存修改
  - `5e9391f` 插图设置页：拆分为 4 个可折叠分区，按生图服务显隐
  - `cedee38` 首页角色卡：编辑 / 删除收进「⋯」菜单，显示最近对话时间，图标换 SVG
  - `b2f541e` 设置中心：四个设置页合并为标签页并支持搜索，API / 插图用 720px 宽档
  - `a01043f` 界面图标统一：页面内部的按钮、标题、折叠箭头等 emoji / 字符图标换成线性 SVG（26 个文件，+162 / −124）
  - `ec3959d` 角色编辑页：侧边栏切换页面时也提示未保存修改（`setPageLeaveGuard` + `navigate()` 守卫）
- **设置中心实现要点**：接管式复用——四个设置页的渲染函数零改动，中心在页面渲染完成后把它的 `.modal-body` / `.modal-footer` 搬进中心、摘掉它自己的 overlay；同一时间只挂载一个标签页（避免全局 `getElementById` 串台）；搜索只过滤当前标签页，不做跨标签页搜索；切换标签页有未保存修改先 `confirm`；关闭时点当前页自己的「取消」以回滚界面预览。
- **换页守卫**：挂在唯一的换页出口 `navigate()` 上，并删除编辑页两处重复确认避免弹两次；放行后清守卫，守卫抛错不拦导航；保存成功后 `setPageLeaveGuard(null)`。
- **验证**：建议 2 / 3 / 9 与守卫补丁均用 `npm start` + CDP（`agent-browser --cdp 9222`）实测——宽度分档（720 / 540 / 窄屏 400px 无横向溢出）、页内搜索、未保存拦截、四种关闭方式、图标渲染为 SVG、8 个守卫场景；实测全程未点任何「保存」。

### 2.10 手动账本自检清理与上下文构成透视（v2.1.185）
- **核心文件**：`src/services/memory-audit.js`（新增）、`src/pages/memory-editor.js`、`src/pages/memory-archive-panel.js`、`src/services/context-inspector.js`（新增）、`src/pages/chat/chat-context-modal.js`（新增）、`src/services/api-messages.js`、`src/services/world-book.js`、`src/pages/chat/chat-send.js`、`src/pages/chat.js`、`src/styles.css`、`tests/memory-audit.test.mjs`（新增）、`tests/context-inspector.test.mjs`（新增）
- **现状**：
  - **手动账本自检清理**：在「记忆编辑器 → 当前状态」顶部增加单次思考等级下拉（默认 `high`，仅本次临时覆盖副 API 的 `reasoningEffort`，不修改保存配置）+「自检整理账本」按钮；支持 9 种清理/更新/重复人物合并操作，代码层硬锁 `scores` / `sexExp` / `kinks` / `outerAura` / `innerAura` 绝不改动，重复人物合并只补空缺字段并同步改写 `intel[].knownBy`；全部建议先展示原因与差异、支持逐条勾选应用到编辑器草稿，点底部「保存」才落盘。
  - **上下文构成透视**：聊天页工具面板（🧭 →「上下文」）新增双视角透视弹窗（「最近一轮实发」+「当前将发预演」），`buildMessages` 源头经可选 `onBreakdown` 无侵入采样（不改变返回的 `messages`），按 `static` / `longTerm` / `dynamic` 三区展示堆叠占比条、服务端真实 `usage` 与缓存命中率、副 API 召回耗时与主 API 耗时、异常提醒、分块排序与点击展开原文；快照仅存内存（最多保留 20 个会话），绝不写入 `chat.json` 或 `localStorage`。
  - **验证**：`npm run lint` 零告警；`npm test` 286/287 通过（仅 `default-world-books.js` 对应 1 条预期失败）；已全量 `clean assembleDebug` 打包 v2.1.185 / versionCode 239 并推送发布。

---

## 3. 构建、打包与已知注意点

- **常用命令**：
  - `npm run lint`：ESLint 校验
  - `npm test`：Node 原生单测
  - `npm run build:web`：构建纯网页版至 `dist/web/`
  - `npm run build:android`：前端资源构建 → `npx cap sync android` → 自动升版并打包 `android/app/build/outputs/apk/debug/app-debug.apk`
  - 跳过自动升版（版本号已手工升好时用）：PowerShell `$env:SKIP_VERSION_BUMP='1'; npm run build:android`——2026-12-19 打包 2.1.184 / 238 即用此方式，避免被脚本顶成 2.1.185 / 239
  - 若只需全量清理重打且不重复升版：`node scripts/build-android-apk.js --no-bump clean assembleDebug --no-daemon`
- **Android 传包安装避坑**：
  - 2026-12-04 实测确认：经 SMB 传到飞牛 NAS 后在飞牛 App 内直接安装新 APK 偶发报「该安装包未包含任何证书」（实为飞牛 App / SMB 读取截断，APK 本身 `apksigner` v1+v2 校验均正常）。改走微信文件传输助手、数据线或先存本地再由系统文件管理打开即可正常安装。
- **界面改动的渲染验证情况**：
  - 2.5–2.7 三项（主题 / 强调色 / 聊天排版 / 侧边栏搜索与折叠 / 手机端两行布局）仅通过 lint、单测与构建检查；用户 2026-12-06 表示整体没问题并要求推送，但未逐项反馈真机表现。
  - 2.9 六项已在桌面端用 `npm start` + CDP 实测通过（见 2.9），但**未在手机真机验证**；APK 2.1.184 打包后也未装机实测。
- **已知待优化小项（暂未动）**：
  - `scripts/build-android-assets.js` 复制 `node_modules/@capacitor/*` 到 `dist/android-web/` 时未排除 `android/build/` 目录，导致插件编译中间产物也会被打进 `assets/public`。后续可按需在 `exclude` 中加上 `'android'` 或 `'build'` 瘦身 APK（需同步真机验证不影响 WebView 加载）。
  - 页面内部图标已在 2.9 统一为线性 SVG；剩余未替换的是 `src/pages/settings/other-settings.js` 页内的 emoji，以及状态 / 反馈文案（✅ ❌ ⚠ 🔄 🖼 🎲 等约 25 处）、AI 提示词与输出格式里的 emoji、注释箭头、data URI 头像占位——这些按用户要求保持不变。
  - 手机端「展开」按钮价值有限（软键盘弹起后展开到 55% 窗口高会挤压消息区），已按两行布局放在第二行；若实际用着别扭可改为手机端隐藏。
