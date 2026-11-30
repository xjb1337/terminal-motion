// Runs cargo with the rustup bin directory on PATH, so `npm test` works in shells
// (Git Bash, fresh terminals) that were started before Rust was installed.
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');

const cargoBin = path.join(process.env.CARGO_HOME || path.join(os.homedir(), '.cargo'), 'bin');
const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') || 'PATH';
const env = { ...process.env, [pathKey]: `${cargoBin}${path.delimiter}${process.env[pathKey] || ''}` };

const result = spawnSync('cargo', process.argv.slice(2), {
  cwd: path.join(__dirname, '..'),
  env,
  stdio: 'inherit',
  shell: false,
});

if (result.error) {
  console.error(`无法运行 cargo：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
