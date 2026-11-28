# Terminal Motion

Windows x64 桌面终端。动画库内置 Pi 的字符脉冲、Antigravity 的棱镜扫描和 Codex 的流式光标，均为可离线播放的原创预设。

- 在动画库切换预设，使用暂停、重播、倍速和阶段按钮控制播放。
- 在「终端」中运行 PowerShell。应用会读取当前进程及 Windows 用户和系统的 `PATH`，也会检查 Antigravity CLI 的默认安装目录。检测到 `pi`、`agy` 或 `codex` 后，可以从预设页打开相应 CLI 会话。
- 解压便携包后，双击 `TerminalMotion.exe`。运行时请保留同目录的 `resources` 和其余文件。

开发与打包使用 Node.js 22.12 或更高版本。在 Windows x64 上执行：

```powershell
npm ci
npm start
npm test
npm run package
```

`npm run package` 会生成应用目录、`dist/TerminalMotion-Windows-x64.zip` 便携包及对应的 `.sha256` 校验文件。

动画预设和绘制函数位于 `src/animations.js`。CLI 快捷入口在 `src/main.cjs` 中配置。
