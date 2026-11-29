# Terminal Motion

Windows x64 **AI CLI 启动台与项目对话终端工作台**，围绕日常 AI 编码 CLI 与多项目对话管理设计，零构建、轻量离线运行。

## 核心能力

- **项目与分支**。从侧栏「＋」新建目录并初始化 Git，以 HTTPS 地址克隆公开 GitHub 仓库，或打开已有目录。在项目卡片和对话启动窗口可以选择本地分支，以及仓库已有的远端跟踪分支。
- **原生 AI 对话**。选择 Antigravity 或 Pi 后，可在每次启动前更改模型 ID 和推理强度。偏好保存在工作台。Antigravity 的原生 `/context` 面板显示上下文分布，Pi 报告标准页脚用量时，工作台会显示已用和剩余百分比。
- **工作台设置**。可以设置新项目的父目录，查看项目标准目录中发现的 Skills、Plugins／Extensions 和 MCP 配置。实际加载状态以当前 CLI 会话为准。启动时在后台查询公开发行版本。启动台和设置页都提供安装、更新入口，确认命令后在内置终端执行，结束后重新检测本机版本。
- **项目侧栏**。可以置顶、筛选目录，查看运行中的会话，展开本机 Codex、Claude Code 和 Pi 历史记录续聊。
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
