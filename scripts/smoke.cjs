const assert = require('node:assert/strict');
const path = require('node:path');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { _electron: electron } = require('playwright-core');
const { scanAllHistory } = require('../src/history-scanner.cjs');

async function checkHistorySearch(window, profile) {
  const dir = path.join(profile, '.codex', 'sessions');
  await mkdir(dir, { recursive: true });
  for (let i = 0; i < 16; i++) {
    const meta = { id: String(i), cwd: profile, instructions: i === 0 ? '长'.repeat(40000) : '' };
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: meta }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: `fixture-${i}` } }),
    ];
    await writeFile(path.join(dir, `${i}.jsonl`), lines.join('\r\n'));
  }
  const { conversations } = await scanAllHistory({ homeDir: profile });
  assert.equal(conversations.length, 16);
  assert.equal(conversations.find(item => item.id === '0')?.title, 'fixture-0');
  const oldest = conversations.at(-1).title;
  await window.evaluate(({ conversations, profile }) => {
    historyConversations = conversations;
    setActiveProject(profile);
    setView('terminal');
  }, { conversations, profile });
  await window.locator('#sidebar-filter').fill(oldest);
  await window.locator('#project-tree').getByText(oldest, { exact: true }).waitFor();
  await window.keyboard.press('Control+k');
  await window.locator('#palette-input').fill(oldest);
  await window.locator('#palette-list').getByText(oldest, { exact: true }).waitFor();
  await window.locator('#palette-input').dispatchEvent('keydown', { key: 'Enter', isComposing: true });
  assert.ok(await window.locator('#command-palette').isVisible());
  await window.keyboard.press('Escape');
  const filter = window.locator('#sidebar-filter');
  await filter.fill('__no_project_or_conversation__');
  await window.getByRole('button', { name: '清除筛选' }).click();
  assert.equal(await filter.inputValue(), '');
  assert.ok(await filter.evaluate(input => input === document.activeElement));

  const quickStart = window.getByRole('button', { name: `在 ${path.basename(profile)} 中新建对话`, exact: true });
  await quickStart.focus();
  await quickStart.press('Enter');
  await window.locator('#new-conv-popover').waitFor({ state: 'visible' });
  assert.equal(await window.locator('#new-conv-path').textContent(), profile);
  assert.equal(await window.locator('.session-tab').count(), 0);
  await window.keyboard.press('Escape');
}

async function checkDirectoryRecovery(app, window, profile) {
  const missing = path.join(profile, 'missing-project');
  await window.evaluate(cwd => openSession('shell', '目录恢复', { shellId: 'powershell', cwd }), missing);
  assert.match(await window.locator('#terminal-status-text').innerText(), /项目目录不可用/);
  assert.ok((await window.locator('#terminal-status-text').innerText()).includes(missing));
  const choose = window.getByRole('button', { name: '重新选择目录' });
  await app.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  });
  await choose.click();
  await choose.waitFor();
  await app.evaluate(({ dialog }, cwd) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [cwd] });
  }, profile);
  await choose.click();
  await window.locator('#terminal-status').waitFor({ state: 'hidden' });
  await window.waitForFunction(cwd => active?.cwd === cwd && !active.ended, profile);
  await window.keyboard.insertText("Write-Output ('CWD_' + (Split-Path -Leaf $PWD))");
  await window.keyboard.press('Enter');
  await window.locator('.terminal-pane:visible .xterm-rows').getByText('CWD_' + path.basename(profile), { exact: true }).waitFor();
}

async function checkTerminalSelection(window) {
  await window.evaluate(async () => {
    const term = active.terminal;
    const prefix = 'x'.repeat(term.cols - 2);
    await new Promise(done => term.write('\r\n中文 ERROR\r\n' + prefix + 'ABCDEF\r\n独立\r\n两行', done));
    terminalSearch.open();
  });
  const input = window.locator('#search-input');
  for (const query of ['ERROR', '中文', 'ABCDEF']) {
    await input.fill(query);
    assert.equal(await window.locator('#search-count').textContent(), '1/1');
    assert.equal(await window.evaluate(() => active.terminal.getSelection()), query);
  }
  await input.fill('独立两行');
  assert.equal(await window.locator('#search-count').textContent(), '0/0');
  await window.keyboard.press('Escape');
}

async function checkShellsBeforeHistory(app, window) {
  await app.evaluate(({ app, ipcMain }) => {
    const delayedHistory = new Promise(resolve => app.once('smoke-release-history', () => {
      resolve({ conversations: [], discoveredProjects: [] });
    }));
    ipcMain.removeHandler('motion:history');
    ipcMain.handle('motion:history', () => delayedHistory);
  });
  await window.evaluate(() => {
    availableShells = [];
    renderNewConvPopover();
    document.getElementById('refresh-workspace').click();
  });
  try {
    await window.waitForFunction(() => availableShells.some(shell =>
      shell.id === 'cmd' && document.getElementById('new-conv-list').textContent.includes(shell.label)
    ));
    assert.ok(await window.locator('#refresh-workspace').isDisabled());
  } finally {
    await app.evaluate(({ app }) => app.emit('smoke-release-history'));
  }
  await window.waitForFunction(() => !document.getElementById('refresh-workspace').disabled);
}

async function checkMaintenance(window, bin, appEnv) {
  const dialog = window.locator('#maintenance-dialog');
  const status = window.locator('#terminal-status-text');
  for (const [id, cmd, name] of [['pi', 'pi', 'Pi'], ['antigravity', 'agy', 'Antigravity']]) {
    await window.locator('#workspace-settings').click();
    assert.equal(await window.evaluate(id => getCliById(id).path, id), path.join(bin, cmd + '.cmd'));
    const update = window.locator('.version-row').filter({ has: window.getByText(name, { exact: true }) }).getByRole('button', { name: '更新' });
    await update.click();
    await dialog.getByRole('button', { name: '取消' }).click();
    assert.equal(await window.locator('.session-tab').count(), 0);
    await update.click();
    assert.equal(await window.locator('#maintenance-command').textContent(), id === 'pi' ? 'pi update self' : 'agy update');
    await window.locator('#maintenance-confirm').click();
    await status.filter({ hasText: id === 'pi' ? '本机 Pi 1.0.1' : '退出码 37' }).waitFor();
    assert.ok(await window.locator('#restart-session').isHidden());
    await window.getByRole('button', { name: '关闭 更新 ' + name + ' 会话' }).click();
  }

  const missing = await window.evaluate(() => catalog.find(cli => !cli.installed && cli.installCommand.startsWith('npm ')));
  if (missing) {
    const system = path.join(process.env.SystemRoot, 'System32');
    const firstNpm = require('node:child_process').execFileSync(path.join(system, 'where.exe'), ['npm'], {
      encoding: 'utf8', cwd: system, env: appEnv,
    }).split(/\r?\n/).find(p => /\.(cmd|exe|bat)$/i.test(p));
    assert.equal(firstNpm, path.join(bin, 'npm.cmd'));
    await writeFile(path.join(bin, 'npm.cmd'), [
      '@echo off', 'if not "%*"=="' + missing.installCommand.slice(4) + '" exit /b 41',
      'echo @echo off>"%~dp0' + missing.command + '.cmd"',
      'echo echo 1.2.3>>"%~dp0' + missing.command + '.cmd"', 'exit /b 0', '',
    ].join('\r\n'));
    await window.locator('#launchpad-view').click();
    const install = window.locator('.cli-card').filter({ has: window.getByText(missing.name, { exact: true }).and(window.locator('.cli-name')) }).getByRole('button', { name: '安装', exact: true });
    await install.click();
    await window.locator('#maintenance-confirm').click();
    await status.filter({ hasText: '本机 ' + missing.name + ' 1.2.3' }).waitFor();
    await window.getByRole('button', { name: '关闭 安装 ' + missing.name + ' 会话' }).click();
  }
}

async function smoke() {
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  await mkdir(dist, { recursive: true });
  const profile = await mkdtemp(path.join(dist, 'smoke-'));
  const executablePath = process.env.MOTION_TEST_EXE;
  let app;
  try {
    const bin = path.join(profile, 'test-bin');
    await mkdir(bin);
    for (const command of ['pi', 'agy']) {
      await writeFile(path.join(bin, command + '.cmd'), [
        '@echo off', 'if "%1"=="--version" if exist "%~dp0%~n0.updated" (echo 1.0.1 & exit /b 0)',
        'if "%1"=="--version" (echo 1.0.0 & exit /b 0)',
        command === 'pi' ? 'if "%*"=="update self" (type nul >"%~dp0pi.updated" & exit /b 0)' : 'if "%1"=="update" exit /b 37',
        'echo WORKSPACE_ARGS %*', 'set /p ANSWER=', '',
      ].join('\r\n'));
    }
    await writeFile(path.join(bin, 'npm.cmd'), '@exit /b 42\r\n');
    const pathKey = Object.keys(process.env).find(key => key.toLowerCase() === 'path');
    const appEnv = { ...process.env, [pathKey]: bin + ';' + process.env[pathKey] };
    app = await electron.launch({
      executablePath,
      env: appEnv,
      args: [...(executablePath ? [] : [root]), `--user-data-dir=${profile}`],
      timeout: 20000,
    });
    const window = await app.firstWindow();
    const errors = [];
    window.on('pageerror', (error) => errors.push(error.message));

    // 1. Wait for catalog hydration and verify Launchpad cards & filters
    await window.locator('#cli-count').waitFor({ state: 'visible' });
    await window.getByRole('button', { name: '启动台', exact: true }).click();
    await window.getByRole('heading', { name: 'CLI 启动台', exact: true }).waitFor();
    await window.locator('.cli-card').nth(5).waitFor();

    // Filter installed / missing / all
    await window.getByRole('button', { name: '已安装', exact: true }).click();
    const installedCards = await window.locator('.cli-card').count();
    await window.getByRole('button', { name: '未安装', exact: true }).click();
    const missingCards = await window.locator('.cli-card').count();
    assert.equal(installedCards + missingCards, 6);
    if (missingCards > 0) {
      await window.locator('.cli-card').first().getByRole('button', { name: '复制命令', exact: true }).waitFor();
    }
    await window.getByRole('button', { name: '全部', exact: true }).click();
    assert.equal(await window.locator('.cli-card').count(), 6);
    if (process.env.MOTION_PREVIEWS) await window.screenshot({ path: path.join(dist, 'preview-launchpad.png') });

    // 2. Sidebar collapse toggle (Ctrl+B) and Command Palette (Ctrl+K) theme switch
    await window.keyboard.press('Control+b');
    await window.locator('#sidebar').waitFor({ state: 'hidden' });
    await window.keyboard.press('Control+b');
    await window.locator('#sidebar').waitFor({ state: 'visible' });

    await window.getByRole('button', { name: '终端', exact: true }).click();
    const firstProject = window.locator('#project-tree .project-group').first();
    await firstProject.waitFor();
    // Verify project expand/collapse toggle works cleanly on repeated clicks
    const initialOpen = await firstProject.evaluate((el) => el.open);
    await firstProject.locator(':scope > summary').click();
    assert.equal(await firstProject.evaluate((el) => el.open), !initialOpen);
    await firstProject.locator(':scope > summary').click();
    assert.equal(await firstProject.evaluate((el) => el.open), initialOpen);

    await window.keyboard.press('Control+k');
    await window.locator('#command-palette').waitFor({ state: 'visible' });
    await window.locator('#palette-input').fill('Tokyo Night');
    await window.keyboard.press('Enter');
    await window.waitForFunction(() => document.getElementById('status-theme')?.textContent === 'Tokyo Night');

    // Appearance popover: switch back to Graphite, test font zoom & line height
    await window.getByRole('button', { name: '终端外观设置', exact: true }).click();
    await window.locator('#appearance-popover').waitFor({ state: 'visible' });
    await window.locator('#theme-list').getByRole('button', { name: 'Graphite', exact: true }).click();
    assert.equal(await window.locator('#status-theme').textContent(), 'Graphite');
    await window.getByRole('button', { name: '放大字号', exact: true }).click();
    assert.equal(await window.locator('#status-font').textContent(), '15px');
    await window.locator('#font-reset').click();
    assert.equal(await window.locator('#status-font').textContent(), '14px');
    await window.locator('#line-height-list').getByRole('button', { name: '紧凑', exact: true }).click();
    await window.locator('#line-height-list').getByRole('button', { name: '标准', exact: true }).click();
    await window.keyboard.press('Escape');

    // 3. Open PowerShell via New Conversation popover
    await window.getByRole('button', { name: '新建对话', exact: true }).click();
    await window.locator('#new-conv-popover').waitFor({ state: 'visible' });
    await window.locator('#new-conv-list').getByRole('button', { name: /PowerShell/ }).first().click();

    const screen = window.locator('.terminal-pane:visible .xterm-rows > div');
    await screen.filter({ hasText: /^PS .*?>/ }).first().waitFor();
    await window.locator('#status-dims').waitFor({ state: 'visible' });

    async function paste(text) {
      await window.evaluate((value) => {
        const textarea = document.querySelector('.terminal-pane:not([hidden]) textarea');
        const clipboard = new DataTransfer();
        clipboard.setData('text/plain', value);
        textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
      }, text);
    }

    await window.keyboard.insertText("Write-Output ('MOTION' + '_PTY_OK')");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^MOTION_PTY_OK\s*$/ }).waitFor();

    // Terminal search (Ctrl+F)
    await window.keyboard.press('Control+f');
    await window.locator('#search-bar').waitFor({ state: 'visible' });
    await window.locator('#search-input').fill('MOTION_PTY_OK');
    await window.waitForFunction(() => /^\d+\/[1-9]\d*$/.test(document.getElementById('search-count')?.textContent || ''));
    await window.keyboard.press('Escape');
    await window.locator('#search-bar').waitFor({ state: 'hidden' });

    // Tab rename via double-click
    await window.locator('.session-tab-btn').first().dblclick();
    await window.locator('.session-rename-input').fill('主工作台');
    await window.keyboard.press('Enter');
    await window.getByRole('button', { name: '关闭 主工作台 会话' }).waitFor();

    // Launchpad roundtrip preserves session
    await window.getByRole('button', { name: '启动台', exact: true }).click();
    await window.getByRole('button', { name: '终端', exact: true }).click();
    await screen.filter({ hasText: /^MOTION_PTY_OK\s*$/ }).waitFor();

    // ConPTY backpressure stress test
    await window.keyboard.insertText('1..60000 | ForEach-Object { "FLOW_$_" }');
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^FLOW_60000\s*$/ }).first().waitFor({ timeout: 30000 });

    // Paste normal + oversize limit
    await paste("Write-Output 'PASTE_OK'");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^PASTE_OK\s*$/ }).first().waitFor();

    await paste('x'.repeat(1024 * 1024 + 1));
    await window.getByText('单次输入超过 65,536 个字符，请分段粘贴。', { exact: true }).waitFor();
    await window.keyboard.insertText("Write-Output 'PASTE_LIMIT_OK'");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^PASTE_LIMIT_OK\s*$/ }).first().waitFor();

    // Exit & one-click restart
    await window.keyboard.insertText('exit');
    await window.keyboard.press('Enter');
    await window.getByText('进程已退出 · 0', { exact: true }).waitFor();
    await window.getByRole('button', { name: '重启会话', exact: true }).click();
    await window.locator('#terminal-status').waitFor({ state: 'hidden' });
    await window.keyboard.insertText("Write-Output 'RESTART_OK'");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^RESTART_OK\s*$/ }).first().waitFor();

    // Verify active project with a running session can also be collapsed and re-expanded
    const activeProjectDetails = window.locator('#project-tree .project-group:has(> summary[data-active="true"])').first();
    assert.equal(await activeProjectDetails.evaluate((el) => el.open), true);
    await activeProjectDetails.locator(':scope > summary').click();
    assert.equal(await activeProjectDetails.evaluate((el) => el.open), false);
    await activeProjectDetails.locator(':scope > summary').click();
    assert.equal(await activeProjectDetails.evaluate((el) => el.open), true);

    if (process.env.MOTION_PREVIEWS) await window.screenshot({ path: path.join(dist, 'preview-terminal.png') });

    await window.getByRole('button', { name: '关闭 主工作台 会话' }).click();
    await window.locator('#terminal-empty').waitFor({ state: 'visible' });

    // Exercise the real ConPTY and launch argument path with isolated CLI fixtures.
    await window.getByRole('button', { name: '启动台', exact: true }).click();
    await window.evaluate(cwd => localStorage.setItem('motion-project-parent', cwd), profile);
    await window.locator('#add-project').click();
    await window.locator('#project-name').fill('工作区');
    await window.locator('#project-submit').click();
    await window.locator('#project-dialog').waitFor({ state: 'hidden' });
    const project = path.join(profile, '工作区');
    const git = require('node:util').promisify(require('node:child_process').execFile);
    assert.equal((await git('git', ['branch', '--show-current'], { cwd: project })).stdout.trim(), 'main');
    await git('git', ['-c', 'core.hooksPath=NUL', '-c', 'commit.gpgSign=false', '-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '--allow-empty', '-m', 'fixture'], { cwd: project });
    await git('git', ['branch', 'feature-test'], { cwd: project });
    await window.locator('#branch-picker').click();
    await window.locator('#launch-branch').selectOption('local:feature-test');
    await window.locator('#launch-submit').click();
    await window.locator('#launch-dialog').waitFor({ state: 'hidden' });
    assert.equal((await git('git', ['branch', '--show-current'], { cwd: project })).stdout.trim(), 'feature-test');
    await mkdir(path.join(project, '.agents', 'skills', 'demo'), { recursive: true });
    await writeFile(path.join(project, '.agents', 'skills', 'demo', 'SKILL.md'), 'demo');
    await window.locator('#workspace-settings').click();
    await window.locator('#resource-list').getByText(/demo/).waitFor();
    await window.locator('#terminal-view').click();
    for (const [name, flag] of [['Pi', '--thinking'], ['Antigravity', '--effort']]) {
      await window.locator('#empty-cli-actions').getByRole('button', { name: new RegExp(name) }).click();
      await window.locator('#launch-model').fill('fixture-model');
      await window.locator('#launch-effort').selectOption('high');
      await window.locator('#launch-submit').click();
      await screen.filter({ hasText: 'WORKSPACE_ARGS --model fixture-model ' + flag + ' high' }).first().waitFor();
      await window.getByRole('button', { name: '关闭 ' + name + ' 会话' }).click();
    }

    await checkMaintenance(window, bin, appEnv);
    await checkHistorySearch(window, profile);
    await checkDirectoryRecovery(app, window, profile);
    await checkTerminalSelection(window);
    await checkShellsBeforeHistory(app, window);
    assert.deepEqual(errors, []);
    console.log('Verified Launchpad, ConPTY, directory recovery, history lookup, wide/wrapped search, independent shell loading, and existing workspace controls.');
  } finally {
    if (app) await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
