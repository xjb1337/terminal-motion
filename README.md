# Terminal Motion

基于 **Tauri 2 + Rust** 构建的 Windows x64 本地 AI CLI 工作台（原生 ConPTY 终端，无 Electron 运行时依赖）。打开 `dist/tauri/Terminal Motion-win32-x64/TerminalMotion.exe`，选择项目即可直接启动 AI CLI 或 Shell 会话。

## 核心能力

- **极简单层融合顶栏、统一离线图标体系与顶/侧双模式标签**：移除双层终端头栏与底部状态栏，终端画布直抵窗口上下边缘；内置集中式离线 SVG 图标注册表（`src/icons.js`，统一 `1.5px` 圆角线性风格）与 7 尺寸高清多分辨率应用主图标，全站 9 处视图统一 6 款 AI CLI 与 4 种 Windows Shell 矢量品牌徽标；顶栏与侧边胶囊 `TABS` 均支持拖拽重排、溢出横向滚轮与渐变遮罩、撤销关闭最近标签（`Ctrl+Shift+Alt+T`）、右键批量关闭（关闭右侧/已结束/其他）以及需关注会话聚合跳转胶囊（`Ctrl+Shift+N`）。
- **全窗亚克力通透毛玻璃与双模式主题**：Windows 11 原生支持「亚克力通透（Acrylic，不支持时自动回退 Mica）/ Mica 轻玻璃 / 经典纯色」三档窗口材质，终端画布支持透明底色与背景不透明度滑块（45%–100%）；内置 34 套明暗终端主题及跟随系统切换，支持命令面板内上下键实时预览与自动淡出悬浮细胶囊滚动条。
- **右侧工作区文件与 Git 变更抽屉、原生拖放与智能路径引用**：按 `Ctrl+Shift+E` 或点击顶栏文件图标滑出可调宽抽屉，支持项目目录树懒加载、文件名模糊检索、全宽代码/Markdown 文件预览、Git 已暂存/未暂存/未跟踪变更分组与行级 Unified Diff 审阅；支持系统文件拖放（原生逻辑坐标命中检测）、顶栏/右键添加文件以及工作区行内一键插入智能路径引用到当前对话。
- **平滑光标与升级版设置中心**：支持 90ms 平滑光标（小步缓动、大跨度与滚屏瞬移定位）、方块/竖线/下划线形状与闪烁开关；设置页提供左侧带图标分类导航与全局搜索过滤，统一配置持久化同步至 `%APPDATA%\Terminal Motion\settings.json`，支持默认 Shell、回溯行数（`2K–30K`）、启动会话恢复策略、默认外部编辑器探测（Cursor / VS Code / Windsurf / Antigravity / Trae）、选中即复制与划词选区浮条开关、全 6 款 AI CLI 默认模型/推理强度/安全校验额外参数与项目资源发现、可录键改键的快捷键面板（含冲突检测与 PTY 按键保护）以及 JSON 配置导入/导出/一键重置。
- **离线沉浸式富文本阅读器**：终端内全视图切换阅读，零外部依赖、严格遵守离线 CSP；内置安全 DOM Markdown 渲染（标题、列表、任务项、引用、GFM 表格）、多语言代码块高亮与一键复制、以及 LaTeX → 浏览器原生 MathML 数学公式排版；支持「阅读选区」与一键「阅读最近输出」（AI CLI 优先无损读取原始对话日志，Shell 兜底清洗终端缓冲区），阅读期间后台待审批或收到新输出时顶部温和提醒而不抢焦点。
- **项目对话内容概括与悬停预览**：Rust 端对 Codex / Claude Code / Pi / Antigravity 历史日志采用双端定界扫描，自动剥离斜杠命令与无意义开场、清洗 Markdown 噪声，在侧栏以双行卡片展示起始需求与最新进展；活跃 AI 会话自动同步摘要，侧栏筛选与命令面板支持按概括全文检索；鼠标悬停浮出玻璃预览卡，支持直接恢复对话或免启动 CLI 直读最近完整回答。
- **零摩擦快速启动与多 CLI 协同（Leader + Workers）**：首页支持新建 Git 项目、HTTPS/SSH 克隆仓库或打开已有目录；点击已安装 AI CLI 直接按偏好启动，或 `Shift+点击` / 配置按钮调整 Git 分支、模型与推理强度；「协同」工作区提供左控台 + 右实时终端一体视图，支持快捷阵容预设、Leader 计划拆解、独立 Git Worktree 并行派发、报告与代码 Diff 审阅、打回返工、Squash 合并（冲突交由 Leader 终端处理）与 Worktree 清理。
- **单源版本号与发版打包**：应用版本号由 Cargo/Tauri 单源同步至设置页「关于」与打包产物（`TerminalMotion-v{version}-Windows-x64.zip` + `.sha256`），打包时自动校验三处版本文件一致。
- **Agent 状态感知、上下文监控与高频快捷键**：
  - 实时追踪运行中、需关注（BEL / OSC 9 / 99 / 777）、待输入、完成与异常状态并发送 Windows 桌面通知；顶栏紧凑胶囊实时展示 Token 占用、缓存命中率、输出速度、限额进度与右侧固定面板；
  - 自动探测 PowerShell 7 (`pwsh`)、Windows PowerShell、Command Prompt 与 Git Bash；
  - 终端聚焦时完整透传 `Ctrl+W`、`Ctrl+K`、`Ctrl+F`、`Ctrl+B`、`Ctrl+T` 给 PTY；工作台快捷键全部支持在设置页自定义改键，默认采用 `Ctrl+Shift+T`（新建默认终端）、`Ctrl+Shift+W`（关闭标签）、`Ctrl+Shift+Alt+T`（撤销关闭最近标签）、`Ctrl+Shift+E`（工作区文件与变更面板）、`Ctrl+Shift+F`（终端搜索）、`Ctrl+Shift+R`（沉浸阅读）、`Ctrl+Shift+N`（下一个需关注会话）、`Ctrl+Shift+K` / `Ctrl+Shift+P`（支持顶部 4 分类 Tab、精简首屏全局检索、`> @ #` 前缀筛选及主题实时预览 / Git 分支切换二级子视图的命令面板）、`Ctrl+Shift+B`（切换侧栏）、`Ctrl+Alt+1/2/3`（主视图切换）、`Ctrl+1..9` / `Ctrl+Tab`（切换标签）、`Ctrl+,`（设置）、`Esc`（退出设置/启动台或关闭预览返回终端）及 `Ctrl+=` / `-` / `0`（缩放字号）；
  - 侧栏项目分支徽章、工作区抽屉顶部分支徽章及项目右键菜单均支持直达 Git 分支切换（含运行中会话二次确认与切后自动刷新抽屉）；统一终端右键菜单（复制、粘贴、添加文件、阅读选区、阅读最近输出、搜索、清屏、资源管理器打开目录、复制当前目录、新建标签）与侧栏项目右键菜单（新建默认终端、切换 Git 分支、资源管理器/外部编辑器打开、复制路径、发起协同、置顶、隐藏支持 Toast 撤销）；支持上翻自动浮出「回到底部」胶囊、克制的划词选区浮条、安全多行粘贴校验、截图粘贴与文件拖放路径自动引号插入。

## 开发与打包

需要 Windows x64 环境、Rust 工具链（Cargo）与 WebView2 运行时（语法检查脚本使用 Node.js）：

```powershell
# 启动开发窗口
npm run dev
# 或直接运行：cargo run --manifest-path src-tauri/Cargo.toml

# 检查与测试（前端 JS 语法 + Rust 编译检查 + Rust 单元测试）
npm test
# 分步执行：npm run check / npm run check:rust / npm run test:rust

# 构建发布版并打包 ZIP + SHA256 到 dist/tauri/
npm run package
# 或直接运行：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/package-tauri.ps1
```

## 目录结构

- **Rust / Tauri 后端（`src-tauri/src/`）**：
  - `lib.rs` / `main.rs`：Tauri 命令注册、窗口生命周期、主题/材质与通知桥接
  - `conpty.rs` / `pty.rs`：Windows ConPTY 会话、Job Object 进程树回收与流控
  - `cli_catalog.rs` / `history.rs` / `handoff.rs` / `context_usage.rs`：CLI 探测、双端定界历史扫描与对话摘要、无损最近回答读取、跨 CLI 接力与实时上下文统计
  - `collab.rs` / `workspace.rs` / `workspace_files.rs` / `resources.rs`：多 CLI 协同调度与 Worktree 管理、Git 工作区操作、工作区目录树/文件预览/Git Diff 查询与项目资源发现
  - `env.rs` / `clipboard.rs` / `window_state.rs`：Windows PATH 展开、剪贴板图片处理、Acrylic/Mica 窗口材质与窗口状态持久化
- **前端界面（`src/`）**：
  - `tauri-bridge.js` / `icons.js` / `settings-store.js` / `shortcuts.js`：前端 `window.motion` IPC 桥接层、集中式离线图标与品牌矢量注册表、`settings.json` 配置同步存储与可自定义快捷键引擎
  - `index.html` / `styles.css` / `terminal-themes.js`：单层融合顶栏、双模式标签布局、亚克力通透设计令牌与明暗主题定义
  - `answer-reader.js` / `smooth-cursor.js`：离线 Markdown / 代码高亮 / MathML 公式渲染引擎与 90ms 平滑光标覆盖层
  - `renderer.js` / `workspace-ui.js` / `workspace-drawer.js` / `terminal-tools.js` / `terminal-search.js` / `command-palette.js` / `context-usage.js` / `collab-ui.js`：会话管理、工作区文件与变更抽屉、悬停预览卡、阅读器控制、搜索、粘贴、分类命令面板、用量监控与协同交互
  - `vendor/xterm/` & `fonts/`：内置 xterm.js 渲染器与字体资源
