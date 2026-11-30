# Terminal Motion

基于 **Tauri 2 + Rust** 构建的 Windows x64 本地 AI CLI 工作台（原生 ConPTY 终端，无 Electron 运行时依赖）。打开 `dist/tauri/Terminal Motion-win32-x64/TerminalMotion.exe`，选择项目即可直接启动 AI CLI 或 Shell 会话。

## 核心能力

- **零摩擦快速启动**：首页可新建 Git 项目、通过 HTTPS/SSH 地址克隆仓库或打开已有目录。选好项目后，点击已安装的 AI CLI（Antigravity、Pi、Codex、Claude Code 等）直接按上次偏好启动；点击配置图标或 `Shift+点击` 可在启动前调整 Git 分支、模型与推理强度。
- **多 CLI 协同（Leader + Workers）**：顶部「协同」工作区采用左控台 + 右实时终端一体视图；支持快捷阵容预设与同一 CLI 多开，由 Leader 输出结构化计划、经用户确认微调后并行派发 Workers（Git 仓库默认自动创建独立 Worktree 隔离，只读角色复用主目录）；支持逐个审阅报告与代码 Diff、一键打回返工、Squash 合并（冲突自动交由 Leader 终端解决）及任务完成后清理 Worktree。
- **单源版本号与发版打包**：应用版本号由 Cargo/Tauri 单源同步至标题栏、设置页「关于」区域与打包产物（`TerminalMotion-v{version}-Windows-x64.zip` + `.sha256`），打包时自动校验三处版本文件一致。
- **Agent 状态感知与桌面通知**：实时追踪会话的运行中、需关注（BEL / OSC 9 / 99 / 777）、待输入、完成与异常状态；当非当前标签或未聚焦窗口进入需关注/待输入/结束状态时发送 Windows 桌面通知，点击可切回对应会话。
- **双模式主题与外观**：内置 Linear 风格暗色主题（Graphite、Tokyo Night、Catppuccin、Nord）与 Cursor 风格浅色主题（Cursor Paper），支持跟随系统切换并同步窗口主题；可自定义等宽/中文字体栈、字号与行高，设置页提供实时终端渲染预览。
- **项目侧栏与工作台设置**：支持置顶与筛选项目、浏览与展开本机 Codex / Claude Code / Pi 历史记录续聊而不打断当前终端；集中查看项目 Skills、Plugins/Extensions、MCP 配置及 CLI 本机/最新版本，内置终端一键安装与更新。
- **终端安全快捷键与高频交互**：
  - 自动探测 PowerShell 7 (`pwsh`)、Windows PowerShell、Command Prompt 与 Git Bash；
  - 终端聚焦时将 `Ctrl+W`、`Ctrl+K`、`Ctrl+F`、`Ctrl+B`、`Ctrl+T` 完整透传给 PTY；工作台快捷键采用 `Ctrl+Shift+T`（新建标签）、`Ctrl+Shift+W`（关闭标签，运行中默认二次确认）、`Ctrl+Shift+F`（支持大小写/正则的终端搜索）、`Ctrl+Shift+K` / `Ctrl+Shift+P`（全局命令面板）、`Ctrl+Shift+B`（切换侧栏）、`Ctrl+1..9` / `Ctrl+Tab`（切换标签）、`Ctrl+,`（打开设置）及 `Ctrl+=` / `-` / `0`（缩放字号）；
  - 统一终端右键菜单（复制、粘贴、阅读选区、搜索、清屏、新建标签）；支持括号粘贴模式下的大文本直贴与非括号模式编辑框校验；截图粘贴与文件拖放自动插入带引号的本地路径并在会话结束后清理临时图片。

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
  - `lib.rs` / `main.rs`：Tauri 命令注册、窗口生命周期、主题与通知桥接
  - `conpty.rs` / `pty.rs`：Windows ConPTY 会话、Job Object 进程树回收与流控
  - `cli_catalog.rs` / `history.rs` / `workspace.rs` / `resources.rs`：CLI 探测与版本检查、历史扫描、Git 工作区操作与项目资源发现
  - `env.rs` / `clipboard.rs` / `window_state.rs`：Windows 注册表 PATH 展开、剪贴板图片处理与窗口状态持久化
- **前端界面（`src/`）**：
  - `tauri-bridge.js`：前端 `window.motion` IPC 桥接层
  - `index.html` / `styles.css` / `terminal-themes.js`：工作台布局、设计令牌与明暗主题定义
  - `renderer.js` / `workspace-ui.js` / `terminal-tools.js` / `terminal-search.js` / `command-palette.js`：会话状态、快捷键、搜索、粘贴与命令面板交互
  - `vendor/xterm/` & `fonts/`：内置 xterm.js 渲染器与字体资源
