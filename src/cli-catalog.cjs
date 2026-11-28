const CLI_CATALOG = [
  {
    id: 'pi',
    name: 'Pi',
    command: 'pi',
    mark: 'π',
    color: '#9aefd1',
    rgb: [154, 239, 209],
    tagline: '轻量终端代码代理，支持扩展与会话分支',
    installCommand: 'npm install -g @earendil-works/pi-coding-agent',
    updateCommand: 'pi update',
    versionArgs: ['--version'],
    continueArgs: ['--continue'],
    resumeArgs: (id) => ['--session', id],
  },
  {
    id: 'antigravity',
    name: 'Antigravity',
    command: 'agy',
    mark: '∧',
    color: '#b9b5ff',
    rgb: [185, 181, 255],
    tagline: 'Google Antigravity 代理 CLI 与工作区协作',
    installCommand: 'irm https://antigravity.google/install.ps1 | iex',
    updateCommand: 'agy update',
    versionArgs: ['--version'],
    continueArgs: ['--continue'],
    resumeArgs: (id) => ['--resume', id],
  },
  {
    id: 'codex',
    name: 'Codex',
    command: 'codex',
    mark: '>_',
    color: '#f2c88e',
    rgb: [242, 200, 142],
    tagline: 'OpenAI 终端编码代理与本地会话恢复',
    installCommand: 'npm install -g @openai/codex',
    updateCommand: 'codex update',
    versionArgs: ['--version'],
    continueArgs: ['resume', '--last'],
    resumeArgs: (id) => ['resume', id],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    command: 'claude',
    mark: '✳',
    color: '#e8a882',
    rgb: [232, 168, 130],
    tagline: 'Anthropic 终端智能编程与代码库重构助手',
    installCommand: 'npm install -g @anthropic-ai/claude-code',
    updateCommand: 'npm install -g @anthropic-ai/claude-code@latest',
    versionArgs: ['--version'],
    continueArgs: ['--continue'],
    resumeArgs: (id) => ['--resume', id],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    command: 'gemini',
    mark: '✦',
    color: '#8ec5ff',
    rgb: [142, 197, 255],
    tagline: 'Google Gemini 开源多模态终端代理',
    installCommand: 'npm install -g @google/gemini-cli',
    updateCommand: 'npm install -g @google/gemini-cli@latest',
    versionArgs: ['--version'],
    continueArgs: ['--resume'],
    resumeArgs: (id) => ['--resume', id],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    command: 'opencode',
    mark: '[]',
    color: '#7ee7a8',
    rgb: [126, 231, 168],
    tagline: '开源多模型终端编码工作台',
    installCommand: 'npm install -g opencode-ai',
    updateCommand: 'npm install -g opencode-ai@latest',
    versionArgs: ['--version'],
    continueArgs: ['--continue'],
    resumeArgs: () => ['--continue'],
  },
];

const CLI_MAP = new Map(CLI_CATALOG.map((item) => [item.id, item]));

function sanitizeResumeId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) return '';
  return trimmed;
}

function buildLaunchArgs(cliId, mode = 'new', resumeId = '') {
  const cli = CLI_MAP.get(cliId);
  if (!cli) return [];
  if (mode === 'continue') return [...cli.continueArgs];
  if (mode === 'resume') {
    const safeId = sanitizeResumeId(resumeId);
    if (safeId) return cli.resumeArgs(safeId);
    return [...cli.continueArgs];
  }
  return [];
}

function getManagedScript(cliId, action) {
  const cli = CLI_MAP.get(cliId);
  if (!cli) return undefined;
  if (action === 'install') return cli.installCommand;
  if (action === 'update') return cli.updateCommand;
  return undefined;
}

module.exports = {
  CLI_CATALOG,
  CLI_MAP,
  buildLaunchArgs,
  getManagedScript,
};
