const assert = require('node:assert/strict');
const path = require('node:path');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { _electron: electron } = require('playwright-core');

async function smoke() {
  const root = path.resolve(__dirname, '..');
  const dist = path.join(root, 'dist');
  await mkdir(dist, { recursive: true });
  const profile = await mkdtemp(path.join(dist, 'smoke-'));
  const executablePath = process.env.MOTION_TEST_EXE;
  let app;
  try {
    app = await electron.launch({
      executablePath,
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
      await window.locator('.cli-card').first().getByRole('button', { name: '一键安装', exact: true }).waitFor();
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

    // Optional local Pi CLI launch from Launchpad
    await window.getByRole('button', { name: '启动台', exact: true }).click();
    const piCard = window.locator('.cli-card', { hasText: 'Pi' }).first();
    const piStart = piCard.getByRole('button', { name: '新建对话', exact: true });
    if (await piStart.isVisible()) {
      await piStart.click();
      await window.getByRole('button', { name: '关闭 Pi 会话' }).waitFor();
      await screen.filter({ hasText: /pi v\d|pi \(v?\d|\/login|no models available/i }).first().waitFor();
      await window.getByRole('button', { name: '关闭 Pi 会话' }).click();
      console.log('Pi CLI started from Launchpad in the embedded terminal.');
    }

    assert.deepEqual(errors, []);
    console.log('Verified CLI Launchpad, project/history tree, themes, popovers, command palette, ConPTY flow, search, rename, and restart.');
  } finally {
    if (app) await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
