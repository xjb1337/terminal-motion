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
    await window.emulateMedia({ reducedMotion: 'no-preference' });
    await window.getByRole('heading', { name: 'Pi', exact: true }).waitFor();
    await window.getByText('已检测到 pi', { exact: true }).or(window.getByText('未检测到 pi', { exact: true })).waitFor();
    const canvas = window.locator('canvas');
    const firstFrame = await canvas.evaluate((element) => element.toDataURL());
    await window.waitForFunction((frame) => document.querySelector('canvas').toDataURL() !== frame, firstFrame);
    await window.getByRole('button', { name: '暂停', exact: true }).click();
    const pausedFrame = await canvas.evaluate((element) => element.toDataURL());
    await window.getByText('已暂停', { exact: true }).waitFor();
    await window.getByRole('button', { name: '2×', exact: true }).click();
    assert.equal(await canvas.evaluate((element) => element.toDataURL()), pausedFrame);
    await window.getByRole('button', { name: '思考', exact: true }).click();
    await window.getByText('推演下一步', { exact: true }).waitFor();
    if (process.env.MOTION_PREVIEWS) await window.screenshot({ path: path.join(dist, 'preview-pi.png') });

    await window.getByRole('button', { name: /Antigravity 棱镜扫描/ }).click();
    await window.getByRole('heading', { name: 'Antigravity', exact: true }).waitFor();
    await window.getByRole('button', { name: '运行', exact: true }).click();
    await window.getByText('处理任务', { exact: true }).waitFor();
    const agyVersion = process.env.MOTION_TEST_AGY_VERSION;
    if (agyVersion) await window.getByText('已检测到 agy', { exact: true }).waitFor();
    assert.notEqual(await canvas.evaluate((element) => element.toDataURL()), pausedFrame);
    if (process.env.MOTION_PREVIEWS) await window.screenshot({ path: path.join(dist, 'preview-antigravity.png') });
    await window.getByRole('button', { name: /Codex 流式光标/ }).click();
    await window.getByRole('button', { name: '重播', exact: true }).click();
    await window.getByText('播放中', { exact: true }).waitFor();
    await window.emulateMedia({ reducedMotion: 'reduce' });
    await window.getByText('已暂停', { exact: true }).waitFor();

    await window.getByRole('button', { name: '终端', exact: true }).click();
    const screen = window.locator('.terminal-pane:visible .xterm-rows > div');
    await screen.filter({ hasText: /^PS .*?>/ }).first().waitFor();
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
    if (agyVersion) {
      await window.keyboard.insertText('agy --version');
      await window.keyboard.press('Enter');
      await screen.filter({ hasText: agyVersion }).first().waitFor();
    }

    await window.getByRole('button', { name: '动画库', exact: true }).click();
    await window.getByRole('button', { name: '终端', exact: true }).click();
    await screen.filter({ hasText: /^MOTION_PTY_OK\s*$/ }).waitFor();

    await window.keyboard.insertText('1..60000 | ForEach-Object { "FLOW_$_" }');
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^FLOW_60000\s*$/ }).first().waitFor({ timeout: 30000 });

    await paste("Write-Output 'PASTE_OK'");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^PASTE_OK\s*$/ }).first().waitFor();

    await paste('x'.repeat(1024 * 1024 + 1));
    await window.getByText('单次输入超过 65,536 个字符，请分段粘贴。', { exact: true }).waitFor();
    await window.keyboard.insertText("Write-Output 'PASTE_LIMIT_OK'");
    await window.keyboard.press('Enter');
    await screen.filter({ hasText: /^PASTE_LIMIT_OK\s*$/ }).first().waitFor();

    await window.keyboard.insertText('exit');
    await window.keyboard.press('Enter');
    await window.getByText('进程已退出 · 0', { exact: true }).waitFor();
    await window.getByRole('button', { name: '关闭 PowerShell 会话' }).click();
    await window.getByText('打开 PowerShell 或从动画库启动 AI CLI。').waitFor();

    await window.getByRole('button', { name: '动画库', exact: true }).click();
    await window.getByRole('button', { name: /Pi 字符脉冲/ }).click();
    if (await window.getByRole('button', { name: '运行 Pi' }).isEnabled()) {
      await window.getByRole('button', { name: '运行 Pi' }).click();
      await window.getByRole('button', { name: '关闭 Pi 会话' }).waitFor();
      await screen.filter({ hasText: /pi v\d|pi \(v?\d|\/login|no models available/i }).first().waitFor();
      await window.getByRole('button', { name: '关闭 Pi 会话' }).click();
      console.log('Pi CLI started in the embedded terminal.');
    }
    if (agyVersion) {
      await window.getByRole('button', { name: '动画库', exact: true }).click();
      await window.getByRole('button', { name: /Antigravity 棱镜扫描/ }).click();
      await window.getByRole('button', { name: '运行 Antigravity' }).click();
      await screen.filter({ hasText: /antigravity|workspace trust|color scheme|sign in/i }).first().waitFor();
      await window.getByRole('button', { name: '关闭 Antigravity 会话' }).click();
      console.log(`Antigravity CLI ${agyVersion} resolved in PowerShell and started from the preset.`);
    }
    assert.deepEqual(errors, []);
    console.log('Verified animation controls, Windows ConPTY, and terminal session lifecycle.');
  } finally {
    if (app) await app.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

smoke().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
