# 酒馆项目交接文档

> 最后更新：2026-12-06  
> 当前版本：**v2.1.183**（`versionCode` **237**）  
> 远程 `main`：已推送至 `origin/main`（`45bb59c` 界面外观与操作体验优化 → `bfa33f2` 侧边栏折叠与展开按钮修复 → `25348e1` 手机端输入区两行布局 → `3aab3e8` 打包 v2.1.183；文档提交见 `git log -1`）  
> 最新 GitHub Release：`v2.1.183`（已附 `app-debug.apk`，5.33 MB / `5,592,109` 字节）  
> 说明：v2.1.181 / v2.1.182 只在本地打包过、未发布，APK 已被后续版本覆盖，无对应 Release

---

## 1. 仓库状态与红线约束

- 仓库为自用私有项目（`github.com/godheart1982-ops/jiuguan`），长期授权见 [AGENTS.md](../AGENTS.md)。
- **绝对不要碰的文件**：
  - `src/services/default-world-books.js`：用户本地保留的自定义破甲词修改，**严禁编辑、暂存、提交或还原**。
  - `data/`：用户本地聊天记录、角色卡与配置数据，**严禁删除**。
- **测试基线**：
  - `npm run lint`：必须零告警。
  - `npm test`：共 275 条用例；因本地未提交的 `default-world-books.js`，`tests/world-book.test.mjs` 固定有 1 条用例失败（属预期），其余 274/274 全绿。
- **版本与发布惯例**：
  - 每次打包后必须核对 `android/app/build.gradle`、`README.md`（第 6 行与文末行，**必须保持 UTF-8 BOM**）和 `BUILD.md` 的 `versionName` 与 `versionCode` 完全一致（升版脚本只自动改 `README.md` 的 `versionName`，`versionCode` 需手动对齐）。
  - 每次推送发布后，按惯例创建 GitHub Release（tag `v<versionName>`、target `main`），上传 `android/app/build/outputs/apk/debug/app-debug.apk` 并核验 `assets`。

---

## 2. 近期核心改动脉络（v2.1.164 → v2.1.183）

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

---

## 3. 构建、打包与已知注意点

- **常用命令**：
  - `npm run lint`：ESLint 校验
  - `npm test`：Node 原生单测
  - `npm run build:web`：构建纯网页版至 `dist/web/`
  - `npm run build:android`：前端资源构建 → `npx cap sync android` → 自动升版并打包 `android/app/build/outputs/apk/debug/app-debug.apk`
  - 若只需全量清理重打且不重复升版：`node scripts/build-android-apk.js --no-bump clean assembleDebug --no-daemon`
- **Android 传包安装避坑**：
  - 2026-12-04 实测确认：经 SMB 传到飞牛 NAS 后在飞牛 App 内直接安装新 APK 偶发报「该安装包未包含任何证书」（实为飞牛 App / SMB 读取截断，APK 本身 `apksigner` v1+v2 校验均正常）。改走微信文件传输助手、数据线或先存本地再由系统文件管理打开即可正常安装。
- **本轮界面改动未做渲染验证**：
  - 2.5–2.7 三项（主题 / 强调色 / 聊天排版 / 侧边栏搜索与折叠 / 手机端两行布局）仅通过 lint、单测与构建检查；用户 2026-12-06 表示整体没问题并要求推送，但未逐项反馈真机表现。
- **已知待优化小项（暂未动）**：
  - `scripts/build-android-assets.js` 复制 `node_modules/@capacitor/*` 到 `dist/android-web/` 时未排除 `android/build/` 目录，导致插件编译中间产物也会被打进 `assets/public`。后续可按需在 `exclude` 中加上 `'android'` 或 `'build'` 瘦身 APK（需同步真机验证不影响 WebView 加载）。
  - 设置页、角色编辑、制卡工坊、记忆编辑器等页面内部的 emoji 未替换为 SVG 图标（本轮只替换界面骨架）。
  - 手机端「展开」按钮价值有限（软键盘弹起后展开到 55% 窗口高会挤压消息区），已按两行布局放在第二行；若实际用着别扭可改为手机端隐藏。
