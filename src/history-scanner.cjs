const { open, readdir, readFile, stat } = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');

const runFile = promisify(execFile);

async function isDirectory(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const info = await stat(dirPath).catch(() => undefined);
  return Boolean(info?.isDirectory());
}

async function readHead(filePath, maxBytes = 28 * 1024) {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const buffer = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

function cleanSnippet(raw) {
  if (typeof raw !== 'string') return '';
  const stripped = raw
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  return stripped.length > 64 ? `${stripped.slice(0, 64)}…` : stripped;
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return cleanSnippet(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        const text = cleanSnippet(part);
        if (text) return text;
      } else if (part && typeof part.text === 'string') {
        const text = cleanSnippet(part.text);
        if (text) return text;
      }
    }
  }
  return '';
}

async function collectRecentJsonl(rootDir, maxDepth = 4, limit = 36) {
  const found = [];
  async function walk(dir, depth) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        const info = await stat(full).catch(() => undefined);
        if (info && info.size > 0) found.push({ file: full, mtimeMs: info.mtimeMs });
      }
    }
  }
  await walk(rootDir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

async function readGitBranch(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return '';
  let current = path.resolve(dirPath);
  for (let depth = 0; depth < 5; depth++) {
    const gitEntry = path.join(current, '.git');
    const info = await stat(gitEntry).catch(() => undefined);
    if (info) {
      let headPath = path.join(gitEntry, 'HEAD');
      if (info.isFile()) {
        const pointer = await readFile(gitEntry, 'utf8').catch(() => '');
        const match = pointer.match(/gitdir:\s*(.+)/i);
        if (match) headPath = path.resolve(current, match[1].trim(), 'HEAD');
      }
      const head = (await readFile(headPath, 'utf8').catch(() => '')).trim();
      if (!head) return '';
      if (head.startsWith('ref:')) {
        return head.replace(/^ref:\s*refs\/heads\//, '').trim();
      }
      return head.slice(0, 7);
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return '';
}

// The session_meta line can contain the full instructions. Finish that line,
// then read at most another 256 KiB looking for a display title.
async function* readCodexLines(file) {
  let parts = [];
  let remaining = Infinity;
  try {
    for await (const chunk of createReadStream(file)) {
      let offset = 0;
      while (offset < chunk.length && remaining > 0) {
        const limit = Math.min(chunk.length, offset + remaining);
        const bytes = chunk.subarray(offset, limit);
        const newline = bytes.indexOf(10);
        if (newline < 0) {
          parts.push(bytes);
          remaining -= bytes.length;
          break;
        }
        parts.push(bytes.subarray(0, newline));
        yield Buffer.concat(parts).toString('utf8');
        parts = [];
        remaining = Number.isFinite(remaining) ? remaining - newline - 1 : 256 * 1024;
        offset += newline + 1;
      }
      if (!remaining) return;
    }
    if (parts.length) yield Buffer.concat(parts).toString('utf8');
  } catch {
    // History files can disappear during a refresh.
  }
}

async function scanCodexHistory(homeDir) {
  const root = path.join(homeDir, '.codex', 'sessions');
  const files = await collectRecentJsonl(root, 4, 30);
  const items = [];
  for (const { file, mtimeMs } of files) {
    let id = '';
    let cwd = '';
    let title = '';
    let updatedAt = mtimeMs;
    for await (const line of readCodexLines(file)) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type === 'session_meta' && obj.payload) {
        id = obj.payload.id || obj.payload.session_id || id;
        cwd = obj.payload.cwd || cwd;
        const ts = Date.parse(obj.payload.timestamp || obj.timestamp || '');
        if (!Number.isNaN(ts)) updatedAt = Math.max(updatedAt, ts);
      } else if (!title && obj?.type === 'event_msg' && obj.payload?.type === 'user_message') {
        title = cleanSnippet(obj.payload.message || obj.payload.text || '');
      } else if (!title && obj?.type === 'response_item' && obj.payload?.role === 'user') {
        title = extractTextFromContent(obj.payload.content);
      }
      if (id && cwd && title) break;
    }
    if (id) {
      items.push({
        id,
        cliId: 'codex',
        cwd,
        title: title || 'Codex 对话',
        updatedAt,
      });
    }
  }
  return items;
}

async function scanClaudeHistory(homeDir) {
  const root = path.join(homeDir, '.claude', 'projects');
  const files = await collectRecentJsonl(root, 2, 30);
  const items = [];
  for (const { file, mtimeMs } of files) {
    const head = await readHead(file, 32 * 1024);
    if (!head) continue;
    let id = '';
    let cwd = '';
    let title = '';
    let updatedAt = mtimeMs;
    for (const line of head.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.sessionId && !id) id = obj.sessionId;
      if (obj.cwd && !cwd) cwd = obj.cwd;
      if (!title && obj.type === 'user' && !obj.isMeta && obj.message) {
        title = extractTextFromContent(obj.message.content);
      }
      const ts = Date.parse(obj.timestamp || '');
      if (!Number.isNaN(ts)) updatedAt = Math.max(updatedAt, ts);
      if (id && cwd && title) break;
    }
    if (id) {
      items.push({
        id,
        cliId: 'claude',
        cwd,
        title: title || 'Claude Code 对话',
        updatedAt,
      });
    }
  }
  return items;
}

async function scanPiHistory(homeDir) {
  const root = path.join(homeDir, '.pi', 'agent', 'sessions');
  const files = await collectRecentJsonl(root, 3, 25);
  const items = [];
  for (const { file, mtimeMs } of files) {
    const head = await readHead(file, 24 * 1024);
    if (!head) continue;
    let id = file;
    let cwd = '';
    let title = '';
    let updatedAt = mtimeMs;
    for (const line of head.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj.type === 'session') {
        if (obj.cwd) cwd = obj.cwd;
        const ts = Date.parse(obj.timestamp || '');
        if (!Number.isNaN(ts)) updatedAt = Math.max(updatedAt, ts);
      } else if (!title && (obj.type === 'message' || obj.role === 'user')) {
        const msg = obj.message || obj;
        if (msg.role === 'user') title = extractTextFromContent(msg.content);
      }
      if (cwd && title) break;
    }
    items.push({
      id,
      cliId: 'pi',
      cwd,
      title: title || 'Pi 对话',
      updatedAt,
    });
  }
  return items;
}

async function scanAgyHistory(agyExe, env) {
  if (!agyExe) return [];
  try {
    const { stdout } = await runFile(agyExe, ['conversations', 'list', '--sort', 'age', '--limit', '20'], {
      env,
      windowsHide: true,
      timeout: 2500,
    });
    const items = [];
    for (const line of stdout.split(/\r?\n/)) {
      const match = line.trim().match(/^([0-9a-f-]{8,})\s+[\d.]+\s+\S+\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+\S+\s+(.*)$/i);
      if (!match) continue;
      const [, id, dateStr, rawTitle] = match;
      const parsedTs = Date.parse(dateStr.replace(' ', 'T'));
      const cleanTitle = rawTitle.trim();
      items.push({
        id,
        cliId: 'antigravity',
        cwd: '',
        title: cleanTitle && cleanTitle !== '(untitled)' ? cleanTitle : `Antigravity ${id.slice(0, 8)}`,
        updatedAt: Number.isNaN(parsedTs) ? Date.now() : parsedTs,
      });
    }
    return items;
  } catch {
    return [];
  }
}

async function scanAllHistory({ homeDir, agyExe, env }) {
  const [codex, claude, pi, agy] = await Promise.all([
    scanCodexHistory(homeDir),
    scanClaudeHistory(homeDir),
    scanPiHistory(homeDir),
    scanAgyHistory(agyExe, env),
  ]);

  const conversations = [...codex, ...claude, ...pi, ...agy]
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    .slice(0, 60);

  const projectLastActive = new Map();
  for (const item of conversations) {
    if (!item.cwd) continue;
    const normalized = path.resolve(item.cwd);
    const key = normalized.toLowerCase();
    const prev = projectLastActive.get(key);
    if (!prev || item.updatedAt > prev.lastActive) {
      projectLastActive.set(key, { path: normalized, lastActive: item.updatedAt });
    }
  }

  const systemRoot = (process.env.SystemRoot || 'C:\\Windows').toLowerCase();
  const discoveredProjects = [];
  for (const entry of projectLastActive.values()) {
    const lower = entry.path.toLowerCase();
    if (lower === systemRoot || lower.startsWith(`${systemRoot}\\`)) continue;
    if (await isDirectory(entry.path)) {
      discoveredProjects.push(entry);
    }
  }
  discoveredProjects.sort((a, b) => b.lastActive - a.lastActive);

  return {
    conversations,
    discoveredProjects: discoveredProjects.slice(0, 16),
  };
}

module.exports = {
  readGitBranch,
  scanAllHistory,
};
