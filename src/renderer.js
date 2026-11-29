const $ = (id) => document.getElementById(id);
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');

const inputEventLimit = 65536;
const outputAckWatermark = 32 * 1024;
const maxSessions = 8;
const minFontSize = 11;
const maxFontSize = 22;

let catalog = [];
let catalogState = 'loading';
let availableShells = [];
let homeDir = '';
let historyConversations = [];
let discoveredProjects = [];
let gitBranches = {};

let savedProjects = loadJson('motion-projects', []);
let hiddenProjects = new Set(loadJson('motion-hidden-projects', []).map((item) => item.toLowerCase()));
let activeProject = localStorage.getItem('motion-active-project') || '';
let sidebarCollapsed = localStorage.getItem('motion-sidebar-collapsed') === '1';
let launchpadFilter = 'all';
let sidebarFilter = '';
let initialViewResolved = false;
let initialExpandedResolved = false;

const savedFontSize = Number(localStorage.getItem('motion-font-size'));
let fontSize = Number.isInteger(savedFontSize) && savedFontSize >= minFontSize && savedFontSize <= maxFontSize ? savedFontSize : 14;
let activeTheme = TERMINAL_THEMES.find((t) => t.id === localStorage.getItem('motion-theme')) || TERMINAL_THEMES[0];
let activeLineHeight = LINE_HEIGHTS.find((l) => l.id === localStorage.getItem('motion-line-height')) || LINE_HEIGHTS[1];

const expandedProjects = new Set();
const sessions = new Map();
let sessionCounter = 0;
let active;

function loadJson(key, fallback) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function saveProjectsState() {
  localStorage.setItem('motion-projects', JSON.stringify(savedProjects.slice(0, 24)));
  localStorage.setItem('motion-hidden-projects', JSON.stringify(Array.from(hiddenProjects).slice(0, 40)));
}

function normalizeKey(dirPath) {
  return (dirPath || '').replace(/[\\/]+$/, '').toLowerCase();
}

function shortDirName(fullPath) {
  if (!fullPath) return '~';
  if (homeDir && normalizeKey(fullPath) === normalizeKey(homeDir)) return '~';
  const cleaned = fullPath.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts.at(-1) || fullPath;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)}天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function hexToRgbTuple(hex) {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '154, 239, 209';
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ].join(', ');
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function createSvgIcon(paths, size = 13, { filled = false, className = '' } = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('fill', filled ? 'currentColor' : 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (className) svg.setAttribute('class', className);
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

const ICONS = {
  chevron: ['M4.5 6.2 8 9.8l3.5-3.6'],
  folder: ['M2.2 4.3a1.3 1.3 0 0 1 1.3-1.3h2.6l1.3 1.4h5.1a1.3 1.3 0 0 1 1.3 1.3v6a1.3 1.3 0 0 1-1.3 1.3h-9a1.3 1.3 0 0 1-1.3-1.3z'],
  branch: ['M5 4.6v6.8', 'M5 10.2c3.2 0 5.8-1.1 5.8-4.2', 'M5 4.6a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8z', 'M10.8 6a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8z', 'M5 14.2a1.4 1.4 0 1 0 0-2.8 1.4 1.4 0 0 0 0 2.8z'],
  plus: ['M8 3.2v9.6', 'M3.2 8h9.6'],
  star: ['M8 2.4l1.65 3.34 3.68.54-2.66 2.6.63 3.66L8 10.8l-3.3 1.74.63-3.66-2.66-2.6 3.68-.54z'],
  close: ['M4.5 4.5l7 7', 'M11.5 4.5l-7 7'],
};

function renderBranchContent(el, branch) {
  el.replaceChildren();
  if (!branch) {
    el.hidden = true;
    return;
  }
  el.hidden = false;
  el.append(createSvgIcon(ICONS.branch, 11), document.createTextNode(branch));
}

function textSpan(className, text) {
  const span = document.createElement('span');
  if (className) span.className = className;
  span.textContent = text;
  return span;
}

function button(text, onClick) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.addEventListener('click', onClick);
  return element;
}

function closePopover(id) {
  const el = $(id);
  if (el && typeof el.hidePopover === 'function') {
    try { el.hidePopover(); } catch { /* already closed */ }
  }
}

function getCliById(cliId) {
  return catalog.find((item) => item.id === cliId);
}

function getGitBranch(dirPath) {
  if (!dirPath) return '';
  return gitBranches[dirPath] || gitBranches[normalizeKey(dirPath)] || '';
}

function getAllProjects() {
  const map = new Map();
  const add = (dirPath, meta = {}) => {
    if (!dirPath) return;
    const key = normalizeKey(dirPath);
    if (!meta.force && hiddenProjects.has(key)) return;
    const existing = map.get(key);
    if (existing) {
      existing.pinned = existing.pinned || Boolean(meta.pinned);
      existing.manual = existing.manual || Boolean(meta.manual);
      existing.lastActive = Math.max(existing.lastActive || 0, meta.lastActive || 0);
    } else {
      map.set(key, {
        path: dirPath,
        key,
        pinned: Boolean(meta.pinned),
        manual: Boolean(meta.manual),
        lastActive: meta.lastActive || 0,
      });
    }
  };

  for (const item of savedProjects) {
    if (item && typeof item.path === 'string') {
      add(item.path, { pinned: item.pinned, manual: true, lastActive: item.lastActive || 0 });
    }
  }
  for (const item of discoveredProjects) {
    add(item.path, { lastActive: item.lastActive || 0 });
  }
  for (const session of sessions.values()) {
    if (session.cwd) add(session.cwd, { force: true, lastActive: Date.now() });
  }
  if (activeProject) add(activeProject, { force: true });
  if (homeDir) add(homeDir, { force: true });

  return Array.from(map.values()).sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (b.lastActive !== a.lastActive) return b.lastActive - a.lastActive;
    return shortDirName(a.path).localeCompare(shortDirName(b.path));
  });
}

function syncActiveProjectInTree() {
  const activeKey = normalizeKey(activeProject);
  document.querySelectorAll('#project-tree .project-row').forEach((row) => {
    row.dataset.active = String(row.dataset.projectKey === activeKey);
  });
}

function setActiveProject(dirPath, { expand = true } = {}) {
  if (!dirPath) return;
  const key = normalizeKey(dirPath);
  hiddenProjects.delete(key);
  activeProject = dirPath;
  localStorage.setItem('motion-active-project', dirPath);
  const existing = savedProjects.find((item) => normalizeKey(item.path) === key);
  if (existing) {
    existing.lastActive = Date.now();
  } else {
    savedProjects.unshift({ path: dirPath, pinned: false, lastActive: Date.now() });
  }
  saveProjectsState();
  if (expand) expandedProjects.add(key);
  syncProjectHeaders();
  renderProjectTree();
  refreshGitBranches([dirPath]);
}

function togglePinProject(dirPath) {
  const key = normalizeKey(dirPath);
  const existing = savedProjects.find((item) => normalizeKey(item.path) === key);
  if (existing) {
    existing.pinned = !existing.pinned;
  } else {
    savedProjects.unshift({ path: dirPath, pinned: true, lastActive: Date.now() });
  }
  saveProjectsState();
  renderProjectTree();
}

function removeProject(dirPath) {
  const key = normalizeKey(dirPath);
  if (homeDir && key === normalizeKey(homeDir)) return;
  savedProjects = savedProjects.filter((item) => normalizeKey(item.path) !== key);
  hiddenProjects.add(key);
  saveProjectsState();
  if (normalizeKey(activeProject) === key) {
    activeProject = '';
    const next = getAllProjects()[0];
    activeProject = next?.path || homeDir;
    localStorage.setItem('motion-active-project', activeProject);
  }
  syncProjectHeaders();
  renderProjectTree();
}

async function pickAndAddProject() {
  const result = await window.motion.pickDirectory(activeProject || homeDir);
  if (!result?.canceled && result?.path) {
    setActiveProject(result.path, { expand: true });
  }
}

async function refreshGitBranches(dirs) {
  const list = dirs || getAllProjects().map((p) => p.path);
  if (!list.length) return;
  try {
    const result = await window.motion.gitBranches(list);
    for (const [dir, branch] of Object.entries(result || {})) {
      gitBranches[dir] = branch;
      gitBranches[normalizeKey(dir)] = branch;
    }
  } catch { /* ignore */ }
  syncProjectHeaders();
  renderProjectTree();
  updateStatusBar();
}

function syncProjectHeaders() {
  const cwd = active?.cwd || activeProject || homeDir;
  const label = shortDirName(cwd);
  const branch = getGitBranch(cwd);

  $('active-project-name').textContent = label;
  $('active-project-chip').title = cwd || '~';
  renderBranchContent($('active-project-branch'), branch);

  $('empty-project-name').textContent = shortDirName(activeProject || homeDir);
  $('empty-project-path').textContent = activeProject || homeDir;
  $('empty-project-path').title = activeProject || homeDir;
  $('new-conv-path').textContent = activeProject || homeDir || '~';
  $('new-conv-path').title = activeProject || homeDir || '~';
  const emptyBranch = getGitBranch(activeProject || homeDir);
  renderBranchContent($('empty-project-branch'), emptyBranch);

  $('launchpad-project-label').textContent = shortDirName(activeProject || homeDir);
  $('launchpad-pick-project').title = `目标项目：${activeProject || homeDir || '~'}`;
  if (!$('settings-view').hidden && $('settings-project').textContent !== (activeProject || homeDir)) renderProjectResources();
  updateStatusBar();
}

function updateStatusBar() {
  const cwd = active?.cwd || activeProject || homeDir || '~';
  const branch = active?.gitBranch || getGitBranch(cwd);
  $('status-cwd').textContent = cwd;
  $('status-cwd').title = cwd;
  renderBranchContent($('status-branch'), branch);
  if (active) {
    const stateLabel = active.ended ? '已退出' : '运行中';
    $('status-target').textContent = `${active.title} · ${stateLabel}`;
    $('status-target').hidden = false;
    $('status-dims').textContent = `${active.terminal.cols} × ${active.terminal.rows}`;
    $('status-dims').hidden = false;
  } else {
    $('status-target').hidden = true;
    $('status-dims').hidden = true;
  }
  $('status-theme').textContent = activeTheme.name;
  $('status-font').textContent = `${fontSize}px`;
  $('usage-button').hidden = !active || !['antigravity', 'pi'].includes(active.target);
  $('usage-button').textContent = active?.target === 'pi' ? nativeUsage(active) || '上下文' : '上下文 · /context';
}

function syncSidebarState() {
  $('workspace').classList.toggle('sidebar-collapsed', sidebarCollapsed);
  $('toggle-sidebar').setAttribute('aria-expanded', String(!sidebarCollapsed));
  localStorage.setItem('motion-sidebar-collapsed', sidebarCollapsed ? '1' : '0');
  if (!$('terminal').hidden) active?.fit.fit();
}

function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  syncSidebarState();
}

function setView(viewName) {
  initialViewResolved = true;
  const isTerminal = viewName === 'terminal';
  $('terminal-view').setAttribute('aria-pressed', String(isTerminal));
  $('launchpad-view').setAttribute('aria-pressed', String(viewName === 'launchpad'));
  $('workspace-settings').setAttribute('aria-pressed', String(viewName === 'settings'));
  $('terminal').hidden = !isTerminal;
  $('launchpad').hidden = viewName !== 'launchpad';
  $('settings-view').hidden = viewName !== 'settings';
  if (!isTerminal) {
    terminalSearch.close();
    if (viewName === 'launchpad') renderLaunchpad();
  } else if (active) {
    active.fit.fit();
    active.terminal.focus();
  }
}

/* Render Left Project & Conversation Tree */
function renderProjectTree() {
  const container = $('project-tree');
  container.replaceChildren();
  const query = sidebarFilter.trim().toLowerCase();
  const projects = getAllProjects();

  for (const project of projects) {
    const branch = getGitBranch(project.path);
    const projectSessions = Array.from(sessions.values()).filter((s) => normalizeKey(s.cwd) === project.key);
    const projectHistory = historyConversations.filter((c) => normalizeKey(c.cwd) === project.key);

    const projectName = shortDirName(project.path);
    const projectMatches = !query
      || projectName.toLowerCase().includes(query)
      || project.path.toLowerCase().includes(query)
      || branch.toLowerCase().includes(query);

    const visibleSessions = projectMatches
      ? projectSessions
      : projectSessions.filter((s) => s.title.toLowerCase().includes(query));
    const matchingHistory = projectMatches
      ? projectHistory
      : projectHistory.filter((c) => c.title.toLowerCase().includes(query) || c.cliId.toLowerCase().includes(query));
    const visibleHistory = query ? matchingHistory : matchingHistory.slice(0, 6);

    if (query && !projectMatches && !visibleSessions.length && !visibleHistory.length) continue;

    const isExpanded = Boolean(query) || expandedProjects.has(project.key);
    const isActive = project.key === normalizeKey(activeProject);

    const group = document.createElement('details');
    group.className = 'project-group';
    group.open = isExpanded;

    const row = document.createElement('summary');
    row.className = 'project-row';
    row.dataset.active = String(isActive);
    row.dataset.projectKey = project.key;
    row.title = project.path;

    const chevron = document.createElement('span');
    chevron.className = 'project-chevron';
    chevron.append(createSvgIcon(ICONS.chevron, 12));

    const folderIcon = createSvgIcon(ICONS.folder, 13, { className: 'project-folder-icon' });
    row.append(chevron, folderIcon, textSpan('project-name', projectName));

    if (projectSessions.length > 0) {
      const livePill = textSpan('project-live-count', String(projectSessions.length));
      livePill.title = `${projectSessions.length} 个活跃对话`;
      row.append(livePill);
    }

    if (branch) {
      const branchBadge = document.createElement('span');
      branchBadge.className = 'branch-badge';
      renderBranchContent(branchBadge, branch);
      row.append(branchBadge);
    }

    const actions = document.createElement('div');
    actions.className = 'project-row-actions';

    const quickNew = button('', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setActiveProject(project.path, { expand: true });
      setView('terminal');
      if (sessions.size >= maxSessions) {
        setStatus(`最多可同时打开 ${maxSessions} 个终端。`);
        return;
      }
      $('new-conv-btn').focus();
      $('new-conv-popover').showPopover({ source: $('new-conv-btn') });
    });
    quickNew.className = 'icon-btn mini';
    quickNew.title = `在 ${projectName} 中选择 CLI 或 Shell`;
    quickNew.setAttribute('aria-label', `在 ${projectName} 中新建对话`);
    quickNew.append(createSvgIcon(ICONS.plus, 12));

    const pinBtn = button('', (event) => {
      event.preventDefault();
      event.stopPropagation();
      togglePinProject(project.path);
    });
    pinBtn.className = 'icon-btn mini project-pin';
    pinBtn.dataset.pinned = String(project.pinned);
    pinBtn.title = project.pinned ? '取消置顶' : '置顶项目';
    pinBtn.setAttribute('aria-label', project.pinned ? `取消置顶 ${projectName}` : `置顶 ${projectName}`);
    pinBtn.append(createSvgIcon(ICONS.star, 12, { filled: project.pinned }));

    actions.append(quickNew, pinBtn);

    if (!homeDir || project.key !== normalizeKey(homeDir)) {
      const rmBtn = button('', (event) => {
        event.preventDefault();
        event.stopPropagation();
        removeProject(project.path);
      });
      rmBtn.className = 'icon-btn mini';
      rmBtn.title = '从列表移除';
      rmBtn.setAttribute('aria-label', `移除 ${projectName}`);
      rmBtn.append(createSvgIcon(ICONS.close, 12));
      actions.append(rmBtn);
    }

    row.append(actions);
    group.append(row);

    row.addEventListener('click', () => {
      // Native summary activation toggles open after the click handler.
      if (!sidebarFilter.trim()) {
        if (group.open) expandedProjects.delete(project.key);
        else expandedProjects.add(project.key);
      }
      if (normalizeKey(activeProject) !== project.key) {
        activeProject = project.path;
        localStorage.setItem('motion-active-project', project.path);
        syncActiveProjectInTree();
        syncProjectHeaders();
        renderEmptyStateActions();
      }
    });

    const children = document.createElement('div');
    children.className = 'project-children';

    for (const session of visibleSessions) {
      const cli = getCliById(session.target);
      const convBtn = button('', () => {
        setView('terminal');
        selectSession(session);
      });
      convBtn.className = 'conv-row';
      convBtn.setAttribute('aria-current', String(session === active));
      const glyph = textSpan('conv-glyph', cli?.mark || '›_');
      if (cli?.color) glyph.style.setProperty('--item-color', cli.color);
      const dot = textSpan('conv-dot', '');
      dot.dataset.ended = String(session.ended);
      convBtn.append(glyph, textSpan('conv-title', session.title), dot);
      children.append(convBtn);
    }

    if (visibleHistory.length) {
      const history = document.createElement('details');
      history.open = Boolean(query);
      const label = document.createElement('summary');
      label.className = 'tree-sublabel';
      label.textContent = '历史对话 · ' + visibleHistory.length;
      history.append(label);
      children.append(history);
      for (const conv of visibleHistory) {
        const cli = getCliById(conv.cliId);
        const convBtn = button('', () => resumeHistoryConversation(conv, project.path));
        convBtn.className = 'conv-row';
        convBtn.title = `${conv.title} · ${cli?.name || conv.cliId}`;
        const glyph = textSpan('conv-glyph', cli?.mark || '›_');
        if (cli?.color) glyph.style.setProperty('--item-color', cli.color);
        convBtn.append(
          glyph,
          textSpan('conv-title', conv.title),
          textSpan('conv-meta', formatRelativeTime(conv.updatedAt)),
        );
        history.append(convBtn);
      }
    } else if (!visibleSessions.length) {
      children.append(textSpan('tree-empty-hint', '暂无活跃或历史对话'));
    }

    group.append(children);
    container.append(group);
  }

  // Unscoped history conversations (e.g. Antigravity global conversations without cwd)
  const unscoped = historyConversations.filter((c) => !c.cwd);
  const visibleUnscoped = query
    ? unscoped.filter((c) => c.title.toLowerCase().includes(query) || c.cliId.toLowerCase().includes(query))
    : unscoped.slice(0, 8);
  if (visibleUnscoped.length) {
    container.append(textSpan('tree-section-divider', '其他本地对话'));
    for (const conv of visibleUnscoped) {
      const cli = getCliById(conv.cliId);
      const convBtn = button('', () => resumeHistoryConversation(conv, activeProject || homeDir));
      convBtn.className = 'conv-row';
      convBtn.title = `${cli?.name || conv.cliId} · 在当前目录恢复对话`;
      const glyph = textSpan('conv-glyph', cli?.mark || '›_');
      if (cli?.color) glyph.style.setProperty('--item-color', cli.color);
      convBtn.append(
        glyph,
        textSpan('conv-title', conv.title),
        textSpan('conv-meta', formatRelativeTime(conv.updatedAt)),
      );
      container.append(convBtn);
    }
  }
  if (query && !container.childElementCount) {
    const empty = document.createElement('div');
    empty.className = 'tree-no-results';
    const message = textSpan('', '没有匹配的项目或对话');
    message.setAttribute('role', 'status');
    const reset = button('清除筛选', () => {
      const filter = $('sidebar-filter');
      filter.value = '';
      filter.dispatchEvent(new Event('input'));
      filter.focus();
    });
    reset.className = 'button secondary mini';
    empty.append(message, reset);
    container.append(empty);
  }
}

function resumeHistoryConversation(conv, cwd) {
  const cli = getCliById(conv.cliId);
  if (!cli?.installed) {
    launchpadFilter = 'missing';
    updateLaunchpadFilterButtons();
    setView('launchpad');
    return;
  }
  const shortTitle = conv.title.length > 16 ? `${conv.title.slice(0, 16)}…` : conv.title;
  openSession(cli.id, `${cli.name} · ${shortTitle}`, {
    cwd: cwd || conv.cwd || activeProject || homeDir,
    mode: 'resume',
    resumeId: conv.id,
  });
}

/* Launchpad Rendering */
function updateLaunchpadFilterButtons() {
  document.querySelectorAll('.filter-pill').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.filter === launchpadFilter));
  });
}

function renderLaunchpad() {
  const installedCount = catalog.filter((item) => item.installed).length;
  const summary = catalogState === 'loading' ? '正在检测本机 CLI…'
    : catalogState === 'error' ? '检测失败，请重新检测' : `${installedCount} / ${catalog.length} 已安装`;
  $('launchpad-summary').textContent = summary;
  $('cli-count').textContent = catalog.length ? `${installedCount}/${catalog.length}` : '';
  $('cli-count').hidden = catalog.length === 0;

  const grid = $('cli-grid');
  grid.replaceChildren();
  const filtered = catalog.filter((item) => {
    if (launchpadFilter === 'installed') return item.installed;
    if (launchpadFilter === 'missing') return !item.installed;
    return true;
  });

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'palette-empty';
    empty.textContent = !catalog.length ? summary : launchpadFilter === 'missing' ? '内置 AI CLI 已全部安装。' : '暂无符合条件的 CLI。';
    grid.append(empty);
    return;
  }

  for (const item of filtered) {
    const card = document.createElement('article');
    card.className = 'cli-card';
    card.dataset.installed = String(item.installed);
    card.style.setProperty('--cli-color', item.color);

    const top = document.createElement('div');
    top.className = 'cli-card-top';

    const idWrap = document.createElement('div');
    idWrap.className = 'cli-card-id';
    const glyph = textSpan('cli-glyph-lg', item.mark);
    const titleWrap = document.createElement('div');
    titleWrap.className = 'cli-title-wrap';
    const nameRow = document.createElement('div');
    nameRow.className = 'cli-name-row';
    nameRow.append(textSpan('cli-name', item.name), textSpan('cli-cmd-chip', item.command));
    const tagline = document.createElement('p');
    tagline.className = 'cli-tagline';
    tagline.textContent = item.tagline;
    titleWrap.append(nameRow, tagline);
    idWrap.append(glyph, titleWrap);

    const badge = document.createElement('span');
    badge.className = 'cli-badge';
    if (item.installed && item.version) badge.title = item.version;
    badge.dataset.installed = String(item.installed);
    badge.append(
      textSpan('cli-badge-dot', ''),
      textSpan('', item.installed ? (item.version || '已安装') : '未安装'),
    );
    top.append(idWrap, badge);
    const latest = availableUpdate(item);
    if (latest) titleWrap.append(textSpan('new-version', '有新版 ' + latest));

    const metaBox = document.createElement('div');
    metaBox.className = 'cli-meta-box';
    const metaText = textSpan('cli-meta-text', item.installed ? item.path : item.installCommand);
    metaText.title = item.installed ? item.path : item.installCommand;
    metaBox.append(metaText);

    const actions = document.createElement('div');
    actions.className = 'cli-card-actions';

    if (item.installed) {
      const startBtn = button('新建对话', () => openSession(item.id, item.name, { cwd: activeProject || homeDir }));
      startBtn.className = 'button primary compact';
      const continueBtn = button('续聊上次', () => openSession(item.id, `${item.name} · 续聊`, {
        cwd: activeProject || homeDir,
        mode: 'continue',
      }));
      continueBtn.className = 'button secondary compact';
      const updateBtn = button('更新', () => openManagedTask(item, 'update'));
      updateBtn.className = 'button ghost compact';
      actions.append(startBtn, continueBtn, updateBtn);
    } else {
      const installBtn = button('一键安装', () => openManagedTask(item, 'install'));
      installBtn.className = 'button accent-soft compact';
      const copyBtn = button('复制命令', async () => {
        copyBtn.disabled = true;
        try {
          await navigator.clipboard.writeText(item.installCommand);
          copyBtn.textContent = '已复制';
        } catch {
          copyBtn.textContent = '复制失败';
        }
        setTimeout(() => { copyBtn.textContent = '复制命令'; copyBtn.disabled = false; }, 1400);
      });
      copyBtn.className = 'button ghost compact';
      actions.append(installBtn, copyBtn);
    }

    card.append(top, metaBox, actions);
    grid.append(card);
  }
}

/* Render New Conversation Popover & Empty State */
function renderNewConvPopover() {
  const container = $('new-conv-list');
  container.replaceChildren();

  const installedClis = catalog.filter((item) => item.installed);
  if (installedClis.length) {
    container.append(textSpan('popover-group-title', 'AI CLI 对话'));
    for (const item of installedClis) {
      const row = document.createElement('div');
      row.className = 'popover-item-row';

      const mainBtn = button('', () => {
        closePopover('new-conv-popover');
        openSession(item.id, item.name, { cwd: activeProject || homeDir });
      });
      mainBtn.className = 'popover-item';
      const left = textSpan('popover-item-left', '');
      const glyph = textSpan('conv-glyph', item.mark);
      glyph.style.setProperty('--item-color', item.color);
      left.append(glyph, textSpan('', item.name));
      mainBtn.append(left, textSpan('conv-meta', item.command));

      const contBtn = button('续聊', () => {
        closePopover('new-conv-popover');
        openSession(item.id, `${item.name} · 续聊`, { cwd: activeProject || homeDir, mode: 'continue' });
      });
      contBtn.className = 'popover-continue';
      contBtn.title = `继续上次 ${item.name} 对话`;

      row.append(mainBtn, contBtn);
      container.append(row);
    }
  }

  container.append(textSpan('popover-group-title', 'Shell 终端'));
  const shells = availableShells.length
    ? availableShells
    : [{ id: 'powershell', label: 'PowerShell', shortLabel: 'PS' }];
  for (const shell of shells) {
    const btn = button('', () => {
      closePopover('new-conv-popover');
      openSession('shell', shell.label, { shellId: shell.id, cwd: activeProject || homeDir });
    });
    btn.className = 'popover-item';
    const left = textSpan('popover-item-left', '');
    left.append(textSpan('conv-glyph', '›_'), textSpan('', shell.label));
    btn.append(left, textSpan('conv-meta', shell.shortLabel));
    container.append(btn);
  }

  const missingCount = catalog.filter((item) => !item.installed).length;
  if (missingCount > 0) {
    container.append(textSpan('popover-group-title', '扩展'));
    const installMore = button(`安装更多 AI CLI（${missingCount} 款未安装）…`, () => {
      closePopover('new-conv-popover');
      launchpadFilter = 'missing';
      updateLaunchpadFilterButtons();
      setView('launchpad');
    });
    installMore.className = 'popover-item';
    container.append(installMore);
  }
}

function renderEmptyStateActions() {
  const cliContainer = $('empty-cli-actions');
  const shellContainer = $('empty-shell-actions');
  cliContainer.replaceChildren();
  shellContainer.replaceChildren();

  const installedClis = catalog.filter((item) => item.installed);
  if (installedClis.length) {
    for (const item of installedClis) {
      const btn = button('', () => openSession(item.id, item.name, { cwd: activeProject || homeDir }));
      btn.className = 'cli-shortcut';
      const glyph = textSpan('conv-glyph', item.mark);
      glyph.style.setProperty('--item-color', item.color);
      glyph.setAttribute('aria-hidden', 'true');
      btn.append(glyph, textSpan('', item.name));
      if (availableUpdate(item)) btn.append(textSpan('new-version', '有新版'));
      cliContainer.append(btn);
    }
  } else {
    const goLaunchpad = button('前往启动台安装 AI CLI', () => setView('launchpad'));
    goLaunchpad.className = 'button primary compact';
    cliContainer.append(goLaunchpad);
  }

  const shells = availableShells.length
    ? availableShells
    : [{ id: 'powershell', label: 'PowerShell', shortLabel: 'PS' }];
  for (const shell of shells) {
    const btn = button(shell.label, () => openSession('shell', shell.label, { shellId: shell.id, cwd: activeProject || homeDir }));
    btn.className = 'button ghost mini';
    shellContainer.append(btn);
  }
}

/* Terminal Appearance (Themes, Font Size, Line Height) */
function applyAppearance() {
  document.documentElement.style.setProperty('--term-bg', activeTheme.theme.background);
  document.documentElement.style.setProperty('--accent', activeTheme.accent);
  document.documentElement.style.setProperty('--accent-solid', activeTheme.accentSolid || activeTheme.accent);
  document.documentElement.style.setProperty('--accent-rgb', hexToRgbTuple(activeTheme.accent));

  $('font-reset').textContent = `${fontSize}px`;
  for (const session of sessions.values()) {
    session.terminal.options.theme = activeTheme.theme;
    session.terminal.options.fontSize = fontSize;
    session.terminal.options.lineHeight = activeLineHeight.value;
  }
  if (!$('terminal').hidden) active?.fit.fit();
  renderAppearancePopover();
  updateStatusBar();
}

function renderAppearancePopover() {
  const themeList = $('theme-list');
  themeList.replaceChildren();
  for (const item of TERMINAL_THEMES) {
    const btn = button('', () => {
      activeTheme = item;
      localStorage.setItem('motion-theme', item.id);
      applyAppearance();
    });
    btn.className = 'theme-option';
    btn.setAttribute('aria-pressed', String(item.id === activeTheme.id));
    const swatch = textSpan('theme-swatch', '');
    swatch.style.background = `linear-gradient(135deg, ${item.swatch} 55%, ${item.accent} 55%)`;
    btn.append(swatch, textSpan('', item.name));
    themeList.append(btn);
  }

  const lhList = $('line-height-list');
  lhList.replaceChildren();
  for (const lh of LINE_HEIGHTS) {
    const btn = button(lh.label, () => {
      activeLineHeight = lh;
      localStorage.setItem('motion-line-height', lh.id);
      applyAppearance();
    });
    btn.setAttribute('aria-pressed', String(lh.id === activeLineHeight.id));
    lhList.append(btn);
  }
}

function setFontSize(nextSize) {
  fontSize = Math.max(minFontSize, Math.min(maxFontSize, nextSize));
  localStorage.setItem('motion-font-size', String(fontSize));
  applyAppearance();
}

$('font-dec').addEventListener('click', () => setFontSize(fontSize - 1));
$('font-inc').addEventListener('click', () => setFontSize(fontSize + 1));
$('font-reset').addEventListener('click', () => setFontSize(14));

/* Terminal Search */
const terminalSearch = createTerminalSearch({
  bar: $('search-bar'),
  input: $('search-input'),
  countEl: $('search-count'),
  prevBtn: $('search-prev'),
  nextBtn: $('search-next'),
  closeBtn: $('search-close'),
  getActiveSession: () => active,
});

$('term-search-btn').addEventListener('click', () => terminalSearch.open());
$('term-clear-btn').addEventListener('click', () => {
  active?.terminal.clear();
  active?.terminal.focus();
});

/* Terminal Session Management & Flow Control */
function sendInput(session, data) {
  if (!session || session.ended || session.disposed) return;
  if (data.length > inputEventLimit) {
    setStatus(`单次输入超过 ${inputEventLimit.toLocaleString('zh-CN')} 个字符，请分段粘贴。`, { canRestart: false });
    return;
  }
  window.motion.input(session.id, data);
}

function acknowledgeOutput(session, force = false) {
  const pendingAck = session.acknowledgedOutput - session.acknowledgedToMain;
  if (!pendingAck || (!force && pendingAck < outputAckWatermark)) return;
  window.motion.acknowledgeOutput(session.id, session.acknowledgedOutput);
  session.acknowledgedToMain = session.acknowledgedOutput;
}

function pumpOutput(session) {
  if (session.writing || session.disposed || sessions.get(session.id) !== session) return;
  const next = session.outputQueue.shift();
  if (!next) {
    acknowledgeOutput(session, true);
    if (session === active && session.target === 'pi') $('usage-button').textContent = nativeUsage(session) || '上下文';
    return;
  }
  session.writing = true;
  session.terminal.write(next.data, () => {
    if (session.disposed) return;
    session.writing = false;
    session.acknowledgedOutput += next.bytes;
    acknowledgeOutput(session);
    pumpOutput(session);
  });
}

function updateSessionBadge() {
  const count = sessions.size;
  $('session-count').textContent = String(count);
  $('session-count').hidden = count === 0;
  $('new-conv-btn').disabled = count >= maxSessions;
  $('term-search-btn').disabled = count === 0;
  $('term-clear-btn').disabled = count === 0;
}

function setStatus(message = '', { canRestart = false, showLaunchpadBtn = false } = {}) {
  $('terminal-status-text').textContent = message;
  $('terminal-status').hidden = !message;
  $('restart-session').hidden = !canRestart;
  $('choose-session-directory').hidden = !(active?.ended && active.invalidDirectory);
  $('goto-launchpad-status').hidden = !showLaunchpadBtn;
}

function selectSession(session) {
  active = session;
  for (const current of sessions.values()) {
    current.pane.hidden = current !== session;
    current.tab.setAttribute('aria-pressed', String(current === session));
  }
  $('terminal-empty').hidden = Boolean(session);
  updateSessionBadge();
  setStatus(session?.status, {
    canRestart: Boolean(session?.ended && session?.target !== 'manage'),
    showLaunchpadBtn: Boolean(session?.ended && session?.target === 'manage'),
  });
  if (session?.cwd) {
    activeProject = session.cwd;
    expandedProjects.add(normalizeKey(session.cwd));
  }
  syncProjectHeaders();
  renderProjectTree();
  if (session) {
    session.wrapper.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    session.fit.fit();
    session.terminal.focus();
    terminalSearch.refresh();
  } else {
    terminalSearch.close();
  }
}

function removeSession(session) {
  session.disposed = true;
  session.outputQueue.length = 0;
  window.motion.close(session.id);
  sessions.delete(session.id);
  session.terminal.dispose();
  session.pane.remove();
  session.wrapper.remove();
  selectSession(session === active ? Array.from(sessions.values()).at(-1) : active);
  if (!active) $('new-conv-btn').focus();
}

function beginRenameTab(session) {
  if (session.renaming) return;
  session.renaming = true;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  input.value = session.title;
  input.maxLength = 32;
  input.setAttribute('aria-label', '重命名会话');

  const finish = (commit) => {
    if (!session.renaming) return;
    session.renaming = false;
    const nextTitle = input.value.trim();
    if (commit && nextTitle) {
      session.title = nextTitle;
      session.tab.title = `${nextTitle} · ${session.cwd}`;
      session.titleEl.textContent = nextTitle;
      session.closeBtn.setAttribute('aria-label', `关闭 ${nextTitle} 会话`);
      renderProjectTree();
      updateStatusBar();
    }
    input.replaceWith(session.tab);
    session.terminal.focus();
  };

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener('blur', () => finish(true));

  session.tab.replaceWith(input);
  input.focus();
  input.select();
}

async function startSessionProcess(session) {
  session.invalidDirectory = false;
  session.ended = false;
  session.terminal.options.disableStdin = false;
  session.dot.dataset.ended = 'false';
  session.status = session.target === 'manage' ? '正在执行安装/更新命令…' : '正在启动终端…';
  session.closeBtn.disabled = true;
  if (session === active) setStatus(session.status);

  let result;
  try {
    result = await window.motion.start({
      id: session.id,
      target: session.target,
      shellId: session.shellId,
      cliId: session.cliId,
      action: session.action,
      mode: session.mode,
      model: session.model,
      effort: session.effort,
      resumeId: session.resumeId,
      cwd: session.cwd,
      cols: session.terminal.cols,
      rows: session.terminal.rows,
    });
  } catch {
    result = { error: '终端服务暂时不可用。' };
  }
  if (session.disposed) return;
  session.closeBtn.disabled = false;
  if (result.cwd) {
    session.cwd = result.cwd;
    if (result.gitBranch !== undefined) {
      session.gitBranch = result.gitBranch;
      gitBranches[result.cwd] = result.gitBranch;
      gitBranches[normalizeKey(result.cwd)] = result.gitBranch;
    }
    session.tab.title = `${session.title} · ${result.cwd}`;
  }
  if (!session.ended) session.status = result.error || '';
  if (result.error) {
    session.invalidDirectory = result.code === 'INVALID_CWD';
    session.ended = true;
    session.terminal.options.disableStdin = true;
    session.dot.dataset.ended = 'true';
  }
  if (session === active) {
    setStatus(session.status, {
      canRestart: Boolean(session.ended && session.target !== 'manage'),
      showLaunchpadBtn: Boolean(session.ended && session.target === 'manage'),
    });
  }
  syncProjectHeaders();
  renderProjectTree();
}

async function restartActiveSession() {
  if (!active || !active.ended) return;
  const session = active;
  if (['pi', 'antigravity'].includes(session.target)) {
    const choice = await chooseLaunch(session.target, session.cwd, session);
    if (!choice || session.disposed || !session.ended) return;
    Object.assign(session, choice);
  }
  sessions.delete(session.id);
  const newId = ++sessionCounter;
  session.id = newId;
  session.outputQueue.length = 0;
  session.writing = false;
  session.acknowledgedOutput = 0;
  session.acknowledgedToMain = 0;
  sessions.set(newId, session);
  session.terminal.writeln('\r\n\x1b[90m── 会话已重启 ──\x1b[0m');
  await startSessionProcess(session);
  session.terminal.focus();
}

function openDefaultShell(cwd) {
  const defaultShell = availableShells[0] || { id: 'powershell', label: 'PowerShell' };
  return openSession('shell', defaultShell.label, { shellId: defaultShell.id, cwd: cwd || activeProject || homeDir });
}

function openManagedTask(cliItem, action) {
  const verb = action === 'install' ? '安装' : '更新';
  return openSession('manage', `${verb} ${cliItem.name}`, {
    cliId: cliItem.id,
    action,
    cwd: activeProject || homeDir,
  });
}

async function openSession(target, title, options = {}) {
  setView('terminal');
  if (sessions.size >= maxSessions) {
    setStatus(`最多可同时打开 ${maxSessions} 个终端。`);
    return;
  }

  const sessionCwd = options.cwd || activeProject || homeDir;
  if (target === 'pi' || target === 'antigravity') {
    const choice = await chooseLaunch(target, sessionCwd);
    if (!choice) return;
    Object.assign(options, choice);
  }
  await document.fonts.load('14px "Motion Symbols"', '\ue0b0').catch(() => {});
  const id = ++sessionCounter;
  const shellId = options.shellId || (target === 'shell' ? availableShells[0]?.id : undefined);

  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  $('terminals').append(pane);

  const terminal = new Terminal({
    cursorBlink: !motionPreference.matches,
    fontFamily: '"Cascadia Mono", Consolas, "Motion Symbols", "Microsoft YaHei UI", "Segoe UI Symbol", monospace',
    fontSize,
    lineHeight: activeLineHeight.value,
    scrollback: 4000,
    theme: activeTheme.theme,
    windowsPty: { backend: 'conpty' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(pane);

  const cli = getCliById(target) || getCliById(options.cliId);
  const wrapper = document.createElement('div');
  wrapper.className = 'session-tab';
  const tab = button('', () => selectSession(session));
  tab.className = 'session-tab-btn';
  tab.title = sessionCwd ? `${title} · ${sessionCwd}` : title;
  const dot = textSpan('conv-dot', '');
  dot.dataset.ended = 'false';
  const titleEl = textSpan('session-tab-title', title);
  tab.append(dot);
  if (cli) {
    const mark = textSpan('', cli.mark);
    mark.style.color = cli.color;
    mark.style.fontFamily = 'var(--mono)';
    tab.append(mark);
  }
  tab.append(titleEl);

  const closeBtn = button('', () => removeSession(session));
  closeBtn.className = 'close';
  closeBtn.disabled = true;
  closeBtn.setAttribute('aria-label', `关闭 ${title} 会话`);
  closeBtn.append(createSvgIcon(ICONS.close, 11));
  wrapper.append(tab, closeBtn);
  $('session-list').append(wrapper);

  const session = {
    id,
    target,
    shellId,
    cliId: options.cliId,
    action: options.action,
    mode: options.mode || 'new',
    resumeId: options.resumeId || '',
    model: options.model,
    effort: options.effort,
    title,
    cwd: sessionCwd,
    gitBranch: getGitBranch(sessionCwd),
    pane,
    wrapper,
    tab,
    dot,
    titleEl,
    closeBtn,
    terminal,
    fit,
    status: '正在启动终端…',
    outputQueue: [],
    writing: false,
    disposed: false,
    ended: false,
    renaming: false,
    acknowledgedOutput: 0,
    acknowledgedToMain: 0,
  };
  sessions.set(id, session);
  selectSession(session);

  tab.addEventListener('dblclick', (event) => {
    event.preventDefault();
    beginRenameTab(session);
  });

  // Right-click: copy if text selected, otherwise paste clipboard
  pane.addEventListener('contextmenu', async (event) => {
    event.preventDefault();
    if (terminal.hasSelection()) {
      const selected = terminal.getSelection();
      if (selected) await navigator.clipboard.writeText(selected).catch(() => {});
      terminal.clearSelection();
    } else if (!session.ended) {
      const text = await navigator.clipboard.readText().catch(() => '');
      if (text) sendInput(session, text);
    }
    terminal.focus();
  });

  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;
    const key = event.key.toLowerCase();
    if (event.ctrlKey && !event.altKey) {
      if (event.shiftKey && key === 'c') {
        const selected = terminal.getSelection();
        if (selected) {
          navigator.clipboard.writeText(selected).catch(() => {});
          terminal.clearSelection();
        }
        return false;
      }
      if (event.shiftKey && key === 'v') {
        navigator.clipboard.readText().then((text) => {
          if (text) sendInput(session, text);
        }).catch(() => {});
        return false;
      }
      if (!event.shiftKey && key === 'c' && terminal.hasSelection()) {
        navigator.clipboard.writeText(terminal.getSelection()).catch(() => {});
        terminal.clearSelection();
        return false;
      }
      if (['k', 'f', 'b', 't', 'w', 'tab', '=', '+', '-', '0'].includes(key) || (key >= '1' && key <= '8')) {
        return false;
      }
    }
    return true;
  });

  terminal.onData((data) => sendInput(session, data));
  terminal.onResize(({ cols, rows }) => {
    window.motion.resize(session.id, cols, rows);
    if (session === active) updateStatusBar();
  });

  await startSessionProcess(session);
}

window.motion.onData((id, data, bytes) => {
  const session = sessions.get(id);
  if (!session || session.disposed) return;
  session.outputQueue.push({ data, bytes });
  pumpOutput(session);
});

window.motion.onExit((id, code) => {
  const session = sessions.get(id);
  if (!session) return;
  session.ended = true;
  session.terminal.options.disableStdin = true;
  session.dot.dataset.ended = 'true';
  if (session.target === 'manage') {
    session.status = code === 0 ? '安装 / 更新完成，已自动刷新本地 CLI 检测。' : `命令已退出 · ${code}`;
    refreshCatalog();
  } else {
    session.status = `进程已退出 · ${code}`;
  }
  if (session === active) {
    setStatus(session.status, {
      canRestart: session.target !== 'manage',
      showLaunchpadBtn: session.target === 'manage',
    });
  }
  renderProjectTree();
  updateStatusBar();
});

new ResizeObserver(() => {
  if (!$('terminal').hidden) active?.fit.fit();
}).observe($('terminals'));

/* Command Palette */
const commandPalette = createCommandPalette({
  dialog: $('command-palette'),
  input: $('palette-input'),
  list: $('palette-list'),
  closeBtn: $('palette-close'),
  getItems: (query) => {
    const items = [];
    for (const cli of catalog) {
      if (cli.installed) {
        items.push({
          group: '启动 AI CLI',
          label: `新建 ${cli.name} 对话`,
          sub: shortDirName(activeProject || homeDir),
          glyph: cli.mark,
          color: cli.color,
          keywords: `run launch cli ${cli.id} ${cli.command}`,
          run: () => openSession(cli.id, cli.name, { cwd: activeProject || homeDir }),
        });
        items.push({
          group: '启动 AI CLI',
          label: `续聊上次 ${cli.name}`,
          sub: `${cli.command} continue`,
          glyph: cli.mark,
          color: cli.color,
          keywords: `continue resume ${cli.id} ${cli.command}`,
          run: () => openSession(cli.id, `${cli.name} · 续聊`, { cwd: activeProject || homeDir, mode: 'continue' }),
        });
      } else {
        items.push({
          group: '安装 AI CLI',
          label: `一键安装 ${cli.name}`,
          sub: cli.installCommand,
          glyph: cli.mark,
          color: cli.color,
          keywords: `install cli ${cli.id} ${cli.command}`,
          run: () => openManagedTask(cli, 'install'),
        });
      }
    }

    for (const project of getAllProjects()) {
      const branch = getGitBranch(project.path);
      items.push({
        group: '切换项目',
        label: shortDirName(project.path),
        sub: branch ? `⎇ ${branch} · ${project.path}` : project.path,
        glyph: '⌂',
        keywords: `project folder dir ${project.path} ${branch}`,
        run: () => {
          setActiveProject(project.path, { expand: true });
          setView('terminal');
        },
      });
    }

    for (const conv of query ? historyConversations : historyConversations.slice(0, 15)) {
      const cli = getCliById(conv.cliId);
      items.push({
        group: '恢复历史对话',
        label: conv.title,
        sub: `${cli?.name || conv.cliId}${conv.cwd ? ` · ${shortDirName(conv.cwd)}` : ''}`,
        glyph: cli?.mark || '›_',
        color: cli?.color,
        keywords: `history resume conversation ${conv.cliId} ${conv.cwd}`,
        run: () => resumeHistoryConversation(conv, conv.cwd || activeProject || homeDir),
      });
    }

    const shells = availableShells.length ? availableShells : [{ id: 'powershell', label: 'PowerShell', shortLabel: 'PS' }];
    for (const shell of shells) {
      items.push({
        group: '新建 Shell',
        label: `新建 ${shell.label}`,
        sub: shortDirName(activeProject || homeDir),
        glyph: '›_',
        keywords: `shell terminal ${shell.id} ${shell.shortLabel}`,
        run: () => openSession('shell', shell.label, { shellId: shell.id, cwd: activeProject || homeDir }),
      });
    }

    for (const theme of TERMINAL_THEMES) {
      items.push({
        group: '终端主题',
        label: `切换主题：${theme.name}`,
        glyph: '◐',
        color: theme.accent,
        keywords: `theme color ${theme.id} ${theme.name}`,
        run: () => {
          activeTheme = theme;
          localStorage.setItem('motion-theme', theme.id);
          applyAppearance();
        },
      });
    }

    items.push(
      {
        group: '工作区操作',
        label: '添加项目目录…',
        glyph: '+',
        keywords: 'add project folder directory',
        run: pickAndAddProject,
      },
      {
        group: '工作区操作',
        label: '打开 CLI 启动台',
        glyph: '◈',
        keywords: 'launchpad cli install',
        run: () => setView('launchpad'),
      },
      {
        group: '工作区操作',
        label: '切换到终端工作台',
        glyph: '›_',
        keywords: 'terminal workspace',
        run: () => setView('terminal'),
      },
      {
        group: '工作区操作',
        label: '切换侧栏显示',
        shortcut: 'Ctrl B',
        glyph: '◫',
        keywords: 'sidebar toggle',
        run: toggleSidebar,
      },
    );

    if (active) {
      items.push(
        {
          group: '当前终端',
          label: '搜索终端内容',
          shortcut: 'Ctrl F',
          glyph: '⌕',
          keywords: 'search find',
          run: () => {
            setView('terminal');
            terminalSearch.open();
          },
        },
        {
          group: '当前终端',
          label: '清空终端屏幕',
          glyph: '⌫',
          keywords: 'clear screen',
          run: () => {
            setView('terminal');
            active?.terminal.clear();
            active?.terminal.focus();
          },
        },
      );
    }
    return items;
  },
});

/* Data Loading */
async function refreshCatalog() {
  const refresh = $('refresh-catalog');
  if (refresh.disabled) return;
  refresh.disabled = true;
  catalogState = 'loading';
  $('launchpad-summary').textContent = '正在检测本机 CLI…';
  try {
    catalog = await window.motion.catalog();
    catalogState = 'ready';
  } catch {
    catalogState = 'error';
  } finally {
    refresh.disabled = false;
  }
  renderLaunchpad();
  renderNewConvPopover();
  renderEmptyStateActions();
  renderProjectTree();

  checkPublicVersions();
  renderVersionList();
  if (!initialViewResolved) {
    initialViewResolved = true;
    const hasAnyInstalled = catalog.some((item) => item.installed);
    setView(hasAnyInstalled ? 'terminal' : 'launchpad');
  }
}

async function refreshWorkspaceData() {
  const refreshButton = $('refresh-workspace');
  if (refreshButton.disabled) return;
  refreshButton.disabled = true;
  const shells = window.motion.shells().then((shellInfo) => {
    homeDir = shellInfo.homeDir || '';
    availableShells = Array.isArray(shellInfo.shells) ? shellInfo.shells : [];
    renderNewConvPopover();
    renderEmptyStateActions();
  });
  const history = window.motion.history().then((historyInfo) => {
    historyConversations = Array.isArray(historyInfo.conversations) ? historyInfo.conversations : [];
    discoveredProjects = Array.isArray(historyInfo.discoveredProjects) ? historyInfo.discoveredProjects : [];
  });
  await Promise.allSettled([shells, history]);
  refreshButton.disabled = false;

  if (!activeProject) {
    activeProject = discoveredProjects[0]?.path || savedProjects[0]?.path || homeDir;
  }
  if (!initialExpandedResolved && activeProject) {
    initialExpandedResolved = true;
    expandedProjects.add(normalizeKey(activeProject));
  }

  syncProjectHeaders();
  renderNewConvPopover();
  renderEmptyStateActions();
  renderProjectTree();
  await refreshGitBranches();
}

/* Global Keyboard Shortcuts */
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (document.querySelector('.work-dialog[open]')) return;
  const key = event.key.toLowerCase();
  if (event.ctrlKey && !event.altKey) {
    if (key === 'k') {
      event.preventDefault();
      if (commandPalette.isOpen()) commandPalette.close();
      else commandPalette.open();
      return;
    }
    if (key === 'b') {
      event.preventDefault();
      toggleSidebar();
      return;
    }
    if (commandPalette.isOpen()) return;
    if (event.target.matches?.('input, textarea:not(.xterm-helper-textarea), [contenteditable="true"]')) return;

    if (!$('terminal').hidden) {
      if (key === 'f') {
        event.preventDefault();
        terminalSearch.open();
        return;
      }
      if (key === 't') {
        event.preventDefault();
        openDefaultShell();
        return;
      }
      if (key === 'w' && active) {
        event.preventDefault();
        removeSession(active);
        return;
      }
      if (key === 'tab' && sessions.size > 1) {
        event.preventDefault();
        const list = Array.from(sessions.values());
        const idx = list.indexOf(active);
        const next = list[(idx + (event.shiftKey ? -1 : 1) + list.length) % list.length];
        selectSession(next);
        return;
      }
      if (key >= '1' && key <= '8') {
        const list = Array.from(sessions.values());
        const target = list[Number(key) - 1];
        if (target) {
          event.preventDefault();
          selectSession(target);
        }
        return;
      }
      if (key === '=' || key === '+') {
        event.preventDefault();
        setFontSize(fontSize + 1);
        return;
      }
      if (key === '-') {
        event.preventDefault();
        setFontSize(fontSize - 1);
        return;
      }
      if (key === '0') {
        event.preventDefault();
        setFontSize(14);
        return;
      }
    }
  }
});

/* Event Bindings */
$('toggle-sidebar').addEventListener('click', toggleSidebar);
$('open-palette').addEventListener('click', () => commandPalette.open());
$('terminal-view').addEventListener('click', () => setView('terminal'));
$('launchpad-view').addEventListener('click', () => {
  setView('launchpad');
  refreshCatalog();
});
$('add-project').addEventListener('click', openProjectDialog);
$('empty-pick-project').addEventListener('click', pickAndAddProject);
$('launchpad-pick-project').addEventListener('click', pickAndAddProject);
$('refresh-workspace').addEventListener('click', refreshWorkspaceData);
$('refresh-catalog').addEventListener('click', refreshCatalog);
$('restart-session').addEventListener('click', restartActiveSession);
$('choose-session-directory').addEventListener('click', async () => {
  const session = active;
  if (!session?.ended || !session.invalidDirectory) return;
  const result = await window.motion.pickDirectory(session.cwd);
  if (!result?.path || result.canceled || active !== session || !session.ended || session.disposed) return;
  session.cwd = result.path;
  setActiveProject(result.path);
  await restartActiveSession();
});
$('goto-launchpad-status').addEventListener('click', () => setView('launchpad'));

$('sidebar-filter').addEventListener('input', (event) => {
  sidebarFilter = event.target.value;
  renderProjectTree();
});

document.querySelectorAll('.filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    launchpadFilter = btn.dataset.filter;
    updateLaunchpadFilterButtons();
    renderLaunchpad();
  });
});

/* Hydration */
initWorkspaceUI();
syncSidebarState();
applyAppearance();
updateSessionBadge();
refreshWorkspaceData();
refreshCatalog();
