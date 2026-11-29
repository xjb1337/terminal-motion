const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const { execFile } = require('node:child_process');
const { readFile, stat, writeFile } = require('node:fs/promises');
const { promisify } = require('node:util');
const path = require('node:path');
const os = require('node:os');
const pty = require('node-pty');

const { CLI_CATALOG, CLI_MAP, buildLaunchArgs } = require('./cli-catalog.cjs');
const { readGitBranch, scanAllHistory } = require('./history-scanner.cjs');
const { createProject, branches, switchBranch, releaseVersions } = require('./workspace-tools.cjs');
const { projectResources } = require('./project-resources.cjs');

const runFile = promisify(execFile);
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const cmdExe = path.join(system, 'cmd.exe');
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'Path';
const readWindowsPath = [
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'Machine'))",
  "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'User'))",
].join('; ');
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const agyBin = path.join(localAppData, 'agy', 'bin');
const userLocalBin = path.join(os.homedir(), '.local', 'bin');

const sessions = new Map();
const outputHighWatermark = 512 * 1024;
const outputLowWatermark = 128 * 1024;
const maxSessions = 8;

let mainWindow;
let terminalEnvironmentCache;
let terminalEnvironmentPending;
let shellsCache;

async function isFile(filePath) {
  const info = await stat(filePath).catch(() => undefined);
  return Boolean(info?.isFile());
}

async function isDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const info = await stat(dirPath).catch(() => undefined);
  return Boolean(info?.isDirectory());
}

function quotePs(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function readTerminalEnvironment() {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  let registered = [];
  try {
    const { stdout } = await runFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', readWindowsPath], {
      windowsHide: true,
      timeout: 3000,
    });
    registered = stdout.trim().split(/[;\r\n]+/).map((dir) => dir.trim()).filter(Boolean);
  } catch {
    // Inherited paths and standard local bin folders still work.
  }
  if (await isFile(path.join(agyBin, 'agy.exe'))) registered.push(agyBin);
  if (await isDirectory(userLocalBin)) registered.push(userLocalBin);
  const inherited = (env[pathKey] || '').split(';');
  env[pathKey] = Array.from(new Set([...inherited, ...registered].filter(Boolean))).join(';');
  return env;
}

function terminalEnvironment(refresh = false) {
  if (!refresh && terminalEnvironmentCache) return Promise.resolve(terminalEnvironmentCache);
  if (!terminalEnvironmentPending) {
    terminalEnvironmentPending = readTerminalEnvironment().then((env) => {
      terminalEnvironmentCache = env;
      return env;
    }).finally(() => {
      terminalEnvironmentPending = undefined;
    });
  }
  return terminalEnvironmentPending;
}

async function findCli(name, env) {
  try {
    const { stdout } = await runFile(path.join(system, 'where.exe'), [name], {
      cwd: system,
      env,
      windowsHide: true,
      timeout: 2500,
    });
    return stdout.split(/\r?\n/).map((line) => line.trim()).find((file) =>
      path.isAbsolute(file) && /\.(exe|cmd|bat)$/i.test(file),
    );
  } catch {
    return undefined;
  }
}

async function readCliVersion(file, versionArgs, env) {
  if (!file || !versionArgs?.length) return '';
  try {
    let result;
    if (/\.exe$/i.test(file)) {
      result = await runFile(file, versionArgs, { env, windowsHide: true, timeout: 2200 });
    } else {
      const cmd = `& ${quotePs(file)} ${versionArgs.map(quotePs).join(' ')}`;
      result = await runFile(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
        Buffer.from(cmd, 'utf16le').toString('base64'),
      ], { env, windowsHide: true, timeout: 2500 });
    }
    const line = `${result.stdout || ''}\n${result.stderr || ''}`
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find(Boolean);
    return line ? line.slice(0, 42) : '';
  } catch {
    return '';
  }
}

async function findGitBash(env) {
  const candidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join(localAppData, 'Programs', 'Git', 'bin', 'bash.exe'),
  ];
  for (const candidate of candidates) {
    if (await isFile(candidate)) return candidate;
  }
  const fromPath = await findCli('bash', env);
  if (fromPath && !fromPath.toLowerCase().startsWith(system.toLowerCase())) return fromPath;
  return undefined;
}

async function detectShells(refresh = false) {
  if (!refresh && shellsCache) return shellsCache;
  const env = await terminalEnvironment(refresh);
  const [pwshFromPath, gitBashPath, hasPowerShell, hasCmd] = await Promise.all([
    findCli('pwsh', env),
    findGitBash(env),
    isFile(powershell),
    isFile(cmdExe),
  ]);
  const defaultPwsh = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe');
  const pwshPath = pwshFromPath || ((await isFile(defaultPwsh)) ? defaultPwsh : undefined);

  const detected = [];
  if (pwshPath) {
    detected.push({ id: 'pwsh', label: 'PowerShell 7', shortLabel: 'pwsh', executable: pwshPath, args: ['-NoLogo', '-NoProfile'] });
  }
  if (hasPowerShell) {
    detected.push({ id: 'powershell', label: 'PowerShell', shortLabel: 'PS', executable: powershell, args: ['-NoLogo', '-NoProfile'] });
  }
  if (hasCmd) {
    detected.push({ id: 'cmd', label: 'Command Prompt', shortLabel: 'CMD', executable: cmdExe, args: [] });
  }
  if (gitBashPath) {
    detected.push({ id: 'gitbash', label: 'Git Bash', shortLabel: 'Bash', executable: gitBashPath, args: ['--login', '-i'] });
  }
  shellsCache = detected;
  return detected;
}

function dimensions(cols, rows) {
  return Number.isInteger(cols) && Number.isInteger(rows)
    && cols >= 2 && cols <= 500 && rows >= 2 && rows <= 300;
}

function isLocal(event) {
  return mainWindow && event.sender === mainWindow.webContents
    && event.senderFrame === mainWindow.webContents.mainFrame;
}

function releaseSession(session) {
  session.output.dispose();
  session.exit.dispose();
}

function updateOutputFlow(session) {
  const pending = session.sentOutput - session.acknowledgedOutput;
  if (!session.paused && pending >= outputHighWatermark) {
    session.paused = true;
    session.process.pause();
  } else if (session.paused && pending <= outputLowWatermark) {
    session.paused = false;
    session.process.resume();
  }
}

function closeSession(id) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  releaseSession(session);
  session.process.kill();
}

function closeSessions() {
  for (const id of sessions.keys()) closeSession(id);
}

async function readWindowState() {
  const file = path.join(app.getPath('userData'), 'window-state.json');
  try {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    const width = Number.isInteger(raw.width) && raw.width >= 820 && raw.width <= 3840 ? raw.width : 1320;
    const height = Number.isInteger(raw.height) && raw.height >= 620 && raw.height <= 2160 ? raw.height : 860;
    return { width, height, maximized: Boolean(raw.maximized) };
  } catch {
    return { width: 1320, height: 860, maximized: false };
  }
}

async function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  const file = path.join(app.getPath('userData'), 'window-state.json');
  const bounds = win.getNormalBounds();
  const payload = {
    width: Math.round(bounds.width),
    height: Math.round(bounds.height),
    maximized: win.isMaximized(),
  };
  await writeFile(file, JSON.stringify(payload), 'utf8').catch(() => {});
}

ipcMain.handle('motion:catalog', async (event) => {
  if (!isLocal(event)) return [];
  const env = await terminalEnvironment(true);
  return Promise.all(CLI_CATALOG.map(async (item) => {
    const file = await findCli(item.command, env);
    const version = file ? await readCliVersion(file, item.versionArgs, env) : '';
    return {
      id: item.id,
      name: item.name,
      command: item.command,
      mark: item.mark,
      color: item.color,
      rgb: item.rgb,
      tagline: item.tagline,
      installCommand: item.installCommand,
      updateCommand: item.updateCommand,
      installed: Boolean(file),
      path: file || '',
      version,
    };
  }));
});

ipcMain.handle('motion:shells', async (event) => {
  if (!isLocal(event)) return { homeDir: os.homedir(), shells: [] };
  const detected = await detectShells(true);
  return {
    homeDir: os.homedir(),
    shells: detected.map(({ id, label, shortLabel }) => ({ id, label, shortLabel })),
  };
});

ipcMain.handle('motion:history', async (event) => {
  if (!isLocal(event)) return { conversations: [], discoveredProjects: [] };
  return scanAllHistory({ homeDir: os.homedir() });
});

ipcMain.handle('motion:git-branches', async (event, dirs) => {
  if (!isLocal(event) || !Array.isArray(dirs)) return {};
  const unique = Array.from(new Set(dirs.filter((item) => typeof item === 'string' && item.trim()))).slice(0, 30);
  const entries = await Promise.all(unique.map(async (dir) => [dir, await readGitBranch(dir)]));
  return Object.fromEntries(entries);
});

ipcMain.handle('motion:pick-directory', async (event, defaultPath) => {
  if (!isLocal(event) || !mainWindow) return { canceled: true };
  const validDefault = (await isDirectory(defaultPath)) ? defaultPath : os.homedir();
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '添加项目目录',
    defaultPath: validDefault,
    properties: ['openDirectory'],
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  return { canceled: false, path: result.filePaths[0] };
});

const workspaceActions = {
  create: (git, args) => createProject(git, args),
  branches: (git, args) => branches(git, args.cwd),
  switch: (git, args) => switchBranch(git, args.cwd, args.ref),
};
ipcMain.handle('motion:workspace', async (event, action, args) => {
  if (!isLocal(event)) return { error: '窗口不可用。' };
  try {
    if (action === 'resources') return { value: await projectResources(args.cwd, args.cli) };
    if (action === 'versions') return { value: await releaseVersions(args.ids) };
    if (!Object.hasOwn(workspaceActions, action)) return { error: '未知操作。' };
    const exe = await findCli('git', await terminalEnvironment());
    return { value: await workspaceActions[action](exe, args) };
  } catch (err) { return { error: err.message }; }
});

ipcMain.handle('motion:start', async (event, { id, target, shellId, mode, resumeId, cwd, cols, rows, model, effort, cliId, operation }) => {
  if (!isLocal(event) || !Number.isSafeInteger(id) || id < 1 || !dimensions(cols, rows)) {
    return { error: '终端参数无效。' };
  }
  const management = target === 'maintenance';
  if (management && (!CLI_MAP.has(cliId) || !['install', 'update'].includes(operation))) {
    return { error: '未知的 CLI 安装或更新操作。' };
  }
  if (!management && target !== 'shell' && !CLI_MAP.has(target)) {
    return { error: '未知的终端应用。' };
  }
  const window = mainWindow;
  const resolvedCwd = management ? os.homedir() : cwd || os.homedir();
  if (!(await isDirectory(resolvedCwd))) {
    return { error: `项目目录不可用：${resolvedCwd}`, code: 'INVALID_CWD' };
  }
  const env = await terminalEnvironment();

  let executable = powershell;
  let args = ['-NoLogo', '-NoProfile'];

  if (management) {
    const cli = CLI_MAP.get(cliId);
    const installed = await findCli(cli.command, env);
    if (operation === 'install' && installed) return { error: '此 CLI 已安装，请回启动台刷新后选择更新。' };
    if (operation === 'update' && !installed) return { error: '此 CLI 已移除，请回启动台刷新后选择安装。' };
    const command = operation === 'install' ? cli.installCommand : cli.updateCommand;
    let script;
    if (cliId === 'antigravity' && operation === 'install') {
      script = command + '; exit 0';
    } else {
      const [name, ...argv] = command.split(' ');
      const file = name === cli.command ? installed : await findCli(name, env);
      if (!file) return { error: `未找到 ${name}，请安装后重试。` };
      script = `& ${[file, ...argv].map(quotePs).join(' ')}; exit $LASTEXITCODE`;
    }
    const body = `$ErrorActionPreference = 'Stop'; try { ${script} } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
    args = ['-NoLogo', '-NoProfile', '-EncodedCommand', Buffer.from(body, 'utf16le').toString('base64')];
  } else if (target === 'shell') {
    const detected = await detectShells();
    const chosen = detected.find((item) => item.id === shellId) || detected[0];
    if (chosen) {
      executable = chosen.executable;
      args = [...chosen.args];
    }
  } else {
    const cli = CLI_MAP.get(target);
    const file = await findCli(cli.command, env);
    if (!file) return { error: `未检测到 ${cli.command}，可在启动台查看安装信息。` };
    const cliArgs = buildLaunchArgs(target, mode, resumeId);
    if (target === 'pi' || target === 'antigravity') {
      if (model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) return { error: '模型 ID 格式无效。' };
      if (model) cliArgs.push('--model', model);
      if (effort) {
        const levels = target === 'pi' ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max'];
        if (!levels.includes(effort)) return { error: '不支持的推理强度。' };
        cliArgs.push(target === 'pi' ? '--thinking' : '--effort', effort);
      }
    }
    if (/\.exe$/i.test(file)) {
      executable = file;
      args = cliArgs;
    } else {
      const argPart = cliArgs.length ? ` ${cliArgs.map(quotePs).join(' ')}` : '';
      const script = `& ${quotePs(file)}${argPart}; exit $LASTEXITCODE`;
      args = ['-NoLogo', '-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    }
  }

  if (window.isDestroyed() || window !== mainWindow) return { error: '窗口已关闭。' };
  if (sessions.has(id) || sessions.size >= maxSessions) return { error: `最多可同时运行 ${maxSessions} 个终端。` };
  if (management && [...sessions.values()].some(session => session.managing === cliId)) {
    return { error: '此 CLI 已有安装或更新任务在运行。' };
  }

  try {
    const terminal = pty.spawn(executable, args, {
      name: 'xterm-256color',
      cwd: resolvedCwd,
      cols,
      rows,
      useConpty: true,
      env,
    });
    const output = terminal.onData((data) => {
      const current = sessions.get(id);
      if (current?.process !== terminal || window.isDestroyed()) return;
      const bytes = Buffer.byteLength(data, 'utf8');
      current.sentOutput += bytes;
      window.webContents.send('motion:data', id, data, bytes);
      updateOutputFlow(current);
    });
    const exit = terminal.onExit(({ exitCode }) => {
      const current = sessions.get(id);
      if (current?.process !== terminal) return;
      sessions.delete(id);
      releaseSession(current);
      if (!window.isDestroyed()) window.webContents.send('motion:exit', id, exitCode);
    });
    sessions.set(id, {
      process: terminal, output, exit, managing: management ? cliId : null,
      sentOutput: 0, acknowledgedOutput: 0, paused: false,
    });
    const gitBranch = await readGitBranch(resolvedCwd);
    return { ok: true, cwd: resolvedCwd, gitBranch };
  } catch {
    return { error: '无法启动 Windows 伪终端，请确认当前系统支持 ConPTY。' };
  }
});

ipcMain.on('motion:input', (event, id, data) => {
  if (isLocal(event) && typeof data === 'string' && data.length <= 1024 * 1024) {
    sessions.get(id)?.process.write(data);
  }
});

ipcMain.on('motion:acknowledge-output', (event, id, bytes) => {
  if (!isLocal(event) || !Number.isSafeInteger(id) || id < 1
    || !Number.isSafeInteger(bytes) || bytes < 0) return;
  const session = sessions.get(id);
  if (!session || bytes > session.sentOutput) return;
  session.acknowledgedOutput = Math.max(session.acknowledgedOutput, bytes);
  updateOutputFlow(session);
});

ipcMain.on('motion:resize', (event, id, cols, rows) => {
  if (isLocal(event) && dimensions(cols, rows)) sessions.get(id)?.process.resize(cols, rows);
});

ipcMain.on('motion:close', (event, id) => {
  if (isLocal(event)) closeSession(id);
});

app.whenReady().then(async () => {
  app.setName('Terminal Motion');
  Menu.setApplicationMenu(null);
  const state = await readWindowState();
  mainWindow = new BrowserWindow({
    width: state.width,
    height: state.height,
    minWidth: 820,
    minHeight: 620,
    backgroundColor: '#0b0c0e',
    title: 'Terminal Motion',
    icon: path.join(__dirname, 'app.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#0b0c0e', symbolColor: '#8a8f98', height: 46 },
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true },
  });
  if (state.maximized) mainWindow.maximize();
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', closeSessions);
  mainWindow.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) closeSessions();
  });
  mainWindow.on('close', () => {
    saveWindowState(mainWindow);
  });
  mainWindow.on('closed', () => {
    closeSessions();
    mainWindow = undefined;
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
