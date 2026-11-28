const { app, BrowserWindow, ipcMain, Menu } = require('electron');
const { execFile } = require('node:child_process');
const { stat } = require('node:fs/promises');
const { promisify } = require('node:util');
const path = require('node:path');
const os = require('node:os');
const pty = require('node-pty');

const runFile = promisify(execFile);
const system = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const powershell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'Path';
const readWindowsPath = [
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
  "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'Machine'))",
  "[Console]::WriteLine([Environment]::GetEnvironmentVariable('Path', 'User'))",
].join('; ');
const agyBin = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'agy', 'bin');
const cliNames = new Map([['pi', 'pi'], ['antigravity', 'agy'], ['codex', 'codex']]);
const sessions = new Map();
const outputHighWatermark = 512 * 1024;
const outputLowWatermark = 128 * 1024;
let mainWindow;
let terminalEnvironmentCache;
let terminalEnvironmentPending;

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
    // Inherited paths and the official Antigravity location still work.
  }
  const agyExecutable = await stat(path.join(agyBin, 'agy.exe')).catch(() => undefined);
  if (agyExecutable?.isFile()) registered.push(agyBin);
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

ipcMain.handle('motion:availability', async (event) => {
  if (!isLocal(event)) return {};
  const env = await terminalEnvironment(true);
  const entries = await Promise.all(Array.from(cliNames, async ([id, name]) => [id, Boolean(await findCli(name, env))]));
  return Object.fromEntries(entries);
});

ipcMain.handle('motion:start', async (event, { id, target, cols, rows }) => {
  if (!isLocal(event) || !Number.isSafeInteger(id) || id < 1 || !dimensions(cols, rows)) {
    return { error: '终端参数无效。' };
  }
  if (target !== 'shell' && !cliNames.has(target)) return { error: '未知的终端应用。' };
  const window = mainWindow;
  const args = ['-NoLogo', '-NoProfile'];
  let executable = powershell;
  const env = await terminalEnvironment();

  if (target !== 'shell') {
    const name = cliNames.get(target);
    const file = await findCli(name, env);
    if (!file) return { error: `未检测到 ${name}。请检查 CLI 的安装位置。` };
    if (/\.exe$/i.test(file)) {
      executable = file;
    } else {
      // PowerShell invokes npm .cmd shims without interpreting shell syntax in their paths.
      const script = `& '${file.replaceAll("'", "''")}'; exit $LASTEXITCODE`;
      args.push('-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'));
    }
  }
  if (window.isDestroyed() || window !== mainWindow) return { error: '窗口已关闭。' };
  if (sessions.has(id) || sessions.size >= 8) return { error: '最多可同时运行 8 个终端。' };

  try {
    const terminal = pty.spawn(executable, executable === powershell ? args : [], {
      name: 'xterm-256color',
      cwd: os.homedir(),
      cols,
      rows,
      useConpty: true,
      env,
    });
    const output = terminal.onData((data) => {
      if (sessions.get(id)?.process !== terminal || window.isDestroyed()) return;
      const bytes = Buffer.byteLength(data, 'utf8');
      sessions.get(id).sentOutput += bytes;
      window.webContents.send('motion:data', id, data, bytes);
      updateOutputFlow(sessions.get(id));
    });
    const exit = terminal.onExit(({ exitCode }) => {
      if (sessions.get(id)?.process !== terminal) return;
      const session = sessions.get(id);
      sessions.delete(id);
      releaseSession(session);
      if (!window.isDestroyed()) window.webContents.send('motion:exit', id, exitCode);
    });
    sessions.set(id, {
      process: terminal, output, exit,
      sentOutput: 0, acknowledgedOutput: 0, paused: false,
    });
    return { ok: true };
  } catch {
    return { error: '无法启动 Windows 伪终端。请确认当前系统支持 ConPTY。' };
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

app.whenReady().then(() => {
  app.setName('Terminal Motion');
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    width: 1240,
    height: 850,
    minWidth: 720,
    minHeight: 580,
    backgroundColor: '#101416',
    title: 'Terminal Motion',
    icon: path.join(__dirname, 'app.ico'),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#101416', symbolColor: '#c4cece', height: 46 },
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.webContents.on('render-process-gone', closeSessions);
  mainWindow.webContents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) closeSessions();
  });
  mainWindow.on('closed', () => {
    closeSessions();
    mainWindow = undefined;
  });
  mainWindow.loadFile(path.join(__dirname, 'index.html'));
});

app.on('window-all-closed', () => app.quit());
