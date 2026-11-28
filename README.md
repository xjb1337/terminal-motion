# Terminal Motion

Windows x64 **AI CLI 启动台与项目对话终端工作台**，围绕日常 AI 编码 CLI 与多项目对话管理设计，零构建、轻量离线运行。

## 核心能力

- **CLI 启动台**：统一管理 **Pi**、**Antigravity**、**Codex**、**Claude Code**、**Gemini CLI**、**OpenCode** 6 款主流 AI CLI；自动探测本地安装状态与版本号，已安装项支持「新建对话 / 续聊上次 / 一键更新」，未安装项支持在内置终端透明执行「一键安装」并在完成后自动刷新检测。
- **项目与双层对话侧栏**：支持添加、置顶与筛选项目目录，自动从本机 CLI 会话中发现曾工作过的项目并读取 Git 当前分支；在项目树下分层展示「活跃对话」与自动扫描的「本机历史对话」（Codex / Claude Code / Pi / Antigravity），点击历史记录直接用对应 CLI 参数续聊。
- **精致终端工作台**：
  - 自动探测 PowerShell 7 (`pwsh`)、Windows PowerShell、Command Prompt 与 Git Bash；
  - 内置 4 套暗色终端配色（Graphite / Tokyo Night / Catppuccin / Nord）、字号与行高调节、底部极简状态栏（路径、Git 分支、状态与行列数）；
  - 配备「+ 新建对话」锚定菜单、终端内搜索（`Ctrl+F`）、右键智能复制/粘贴、双击标签重命名、退出一键重启与 `Ctrl+K` 全局命令面板。

## 开发与打包

使用 Node.js 22.12 或更高版本，在 Windows x64 上执行：

```powershell
npm ci
npm start
npm test
npm run package
```

- CLI 目录与安装/续聊配置：`src/cli-catalog.cjs`
- 本机历史对话与 Git 分支扫描：`src/history-scanner.cjs`
- 终端主题、搜索与命令面板：`src/terminal-themes.js`、`src/terminal-search.js`、`src/command-palette.js`
