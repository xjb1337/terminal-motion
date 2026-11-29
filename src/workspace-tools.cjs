const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const run = require('node:util').promisify(execFile);
const gitNull = process.platform === 'win32' ? 'NUL' : os.devNull;

async function git(exe, cwd, args, anonymous = false) {
  if (!exe) throw Error('未找到 Git for Windows。');
  const env = { ...process.env };
  if (anonymous) {
    for (const key of Object.keys(env)) {
      if (/^(git_|gcm_|https?_proxy$|all_proxy$|ssh_askpass$)/i.test(key)) delete env[key];
    }
    Object.assign(env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: gitNull,
      GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ALLOW_PROTOCOL: 'https' });
  }
  try {
    const result = await run(exe, ['-c', 'core.hooksPath=' + gitNull, ...args], {
      cwd, env, windowsHide: true, timeout: anonymous ? 180000 : 15000,
    });
    return result.stdout.trim();
  } catch (err) {
    if (anonymous) throw Error('公开仓库克隆失败，请检查地址、网络或目标目录。');
    throw Error(String(err.stderr || 'Git 操作失败。').trim().slice(0, 600));
  }
}

async function createProject(exe, { parent, name, url, mode }) {
  if (!path.isAbsolute(parent) || !(await fs.stat(parent)).isDirectory()) throw Error('请选择父目录。');
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || name.length > 120 ||
      /[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name))
    throw Error('请输入有效的 Windows 文件夹名称。');
  if (!['init', 'clone'].includes(mode)) throw Error('未知的项目类型。');
  if (mode === 'clone' && !/^https:\/\/github\.com\/[\w-]+\/(?!\.{1,2}\/?$)[\w.-]+\/?$/i.test(url))
    throw Error('请输入公开 GitHub 仓库的 HTTPS 地址。');
  const dest = path.join(parent, name);
  try { await fs.mkdir(dest); }
  catch (err) { throw Error(err.code === 'EEXIST' ? '同名目录已存在，请更换名称或打开已有目录。' : '无法创建目录。'); }
  try {
    if (mode === 'clone') await git(exe, os.tmpdir(), ['-c', 'credential.helper=', '-c', 'http.followRedirects=false', 'clone', '--', url, dest], true);
    else await git(exe, dest, ['init', '-b', 'main']);
    return dest;
  } catch (err) {
    await fs.rmdir(dest).catch(() => {}); // Only remove our directory if still empty.
    throw err;
  }
}

async function branches(exe, cwd) {
  const refs = await git(exe, cwd, ['for-each-ref', '--format=%(refname)%09%(symref)', 'refs/heads', 'refs/remotes']);
  const current = await git(exe, cwd, ['branch', '--show-current']);
  const local = new Set(current ? [current] : []);
  const remote = [];
  for (const row of refs.split('\n')) {
    const [ref, symbolic] = row.trim().split('\t');
    if (symbolic) continue;
    if (ref.startsWith('refs/heads/')) local.add(ref.slice(11));
    if (ref.startsWith('refs/remotes/')) remote.push(ref.slice(13));
  }
  return { current, local: [...local], remote };
}

async function switchBranch(exe, cwd, ref) {
  const { current, local, remote } = await branches(exe, cwd);
  if (ref === 'local:' + current) return current;
  const name = ref.slice(ref.indexOf(':') + 1);
  if (ref.startsWith('local:') && local.includes(name)) await git(exe, cwd, ['switch', '--no-guess', '--', name]);
  else if (ref.startsWith('remote:') && remote.includes(name)) await git(exe, cwd, ['switch', '--track', '--', name]);
  else throw Error('分支已发生变化，请重新选择。');
  return git(exe, cwd, ['branch', '--show-current']);
}

const feeds = {
  antigravity: 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json',
  pi: 'https://registry.npmjs.org/@earendil-works%2fpi-coding-agent/latest',
  codex: 'https://registry.npmjs.org/@openai%2fcodex/latest',
  claude: 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest',
  gemini: 'https://registry.npmjs.org/@google%2fgemini-cli/latest',
  opencode: 'https://registry.npmjs.org/opencode-ai/latest',
};
async function releaseVersions(ids) {
  return Object.fromEntries(await Promise.all(Object.entries(feeds).filter(([id]) => ids.includes(id)).map(async ([id, url]) => {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(9000), credentials: 'omit' });
      if (!response.ok) throw Error();
      const { version } = await response.json();
      return [id, /^\d+\.\d+\.\d+$/.test(version) ? version : null];
    } catch { return [id, null]; }
  })));
}
module.exports = { createProject, branches, switchBranch, releaseVersions };
