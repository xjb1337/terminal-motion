const path = require('node:path');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const runFile = promisify(execFile);
const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const quotePowerShell = (value) => `'${value.replaceAll("'", "''")}'`;

async function build() {
  const { packager } = await import('@electron/packager');
  const dir = path.resolve(__dirname, '..');
  const out = path.join(dir, 'dist');
  const electronZipDir = path.join(out, 'cache');
  const { version } = require('electron/package.json');
  const cached = fs.existsSync(path.join(electronZipDir, `electron-v${version}-win32-x64.zip`));
  const [bundle] = await packager({
    dir, out,
    name: 'Terminal Motion',
    executableName: 'TerminalMotion',
    platform: 'win32',
    arch: 'x64',
    overwrite: true,
    icon: path.join(dir, 'src', 'app.ico'),
    electronZipDir: cached ? electronZipDir : undefined,
    ignore: [/^\/\.codegraph(?:\/|$)/, /^\/scripts(?:\/|$)/, /\.pdb$/, /\.js\.map$/, /(^|\/)debug\.log$/],
  });
  const executable = path.join(bundle, 'TerminalMotion.exe');
  const zip = path.join(out, 'TerminalMotion-Windows-x64.zip');
  const script = `Compress-Archive -LiteralPath ${quotePowerShell(bundle)} -DestinationPath ${quotePowerShell(zip)} -CompressionLevel Optimal -Force`;
  await runFile(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true, timeout: 600000, maxBuffer: 1024 * 1024 });

  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(zip)) hash.update(chunk);
  const checksum = `${zip}.sha256`;
  await fs.promises.writeFile(checksum, `${hash.digest('hex')}  ${path.basename(zip)}\n`);
  console.log(executable);
  console.log(zip);
  console.log(checksum);
}

build().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
