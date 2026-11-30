const $ = (id) => document.getElementById(id);
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
const colorSchemePreference = matchMedia('(prefers-color-scheme: light)');

const inputEventLimit = 65536;
const outputAckWatermark = 32 * 1024;
const maxSessions = 16;
const minFontSize = 11;
const maxFontSize = 22;
const idleTurnDelayMs = 3500;
const substantialOutputThreshold = 80;
const notifyCooldownMs = 4000;
const sidebarMinWidth = 196;
const sidebarMaxWidth = 420;
const sidebarDefaultWidth = 256;
const MATERIALS = [
  { id: 'glass', label: '液态玻璃' },
  { id: 'solid', label: '经典纯色' },
];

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
let initialSessionsRestored = false;
let currentViewName = 'terminal';
let historyRefreshTimer = null;

function clampSidebarWidth(width) {
  const num = Number(width);
  if (!Number.isFinite(num)) return sidebarDefaultWidth;
  return Math.round(Math.max(sidebarMinWidth, Math.min(sidebarMaxWidth, num)));
}

const rawSavedSidebarWidth = localStorage.getItem('motion-sidebar-width');
let sidebarWidth = rawSavedSidebarWidth !== null && rawSavedSidebarWidth !== ''
  ? clampSidebarWidth(rawSavedSidebarWidth)
  : sidebarDefaultWidth;

const savedFontSize = Number(localStorage.getItem('motion-font-size'));
let fontSize = Number.isInteger(savedFontSize) && savedFontSize >= minFontSize && savedFontSize <= maxFontSize ? savedFontSize : 14;
let selectedThemeId = localStorage.getItem('motion-theme') || 'graphite';
let selectedMaterial = localStorage.getItem('motion-material') === 'solid' ? 'solid' : 'glass';
document.documentElement.dataset.material = selectedMaterial;
let activeTheme = resolveActiveTheme(selectedThemeId);
let activeLineHeight = LINE_HEIGHTS.find((l) => l.id === localStorage.getItem('motion-line-height')) || LINE_HEIGHTS[1];

const hasSavedExpandedProjects = localStorage.getItem('motion-expanded-projects') !== null;
const hasSavedExpandedHistory = localStorage.getItem('motion-expanded-history') !== null;
const expandedProjects = new Set(loadJson('motion-expanded-projects', []).map(normalizeKey).filter(Boolean));
const expandedHistoryProjects = new Set(loadJson('motion-expanded-history', []).map(normalizeKey).filter(Boolean));
const expandedHistoryLimit = new Set();
let expandedUnscopedHistory = localStorage.getItem('motion-expanded-unscoped-history') === '1';

const sessions = new Map();
let sessionCounter = 0;
let active;
let searchRefreshTimer = null;
let themeSyncSeq = 0;
let sidebarFitTimer = null;
let sidebarTransitionCleanup = null;
let tabContextMenuBound = false;
let contextMenuTabSession = null;
let contextMenuPoint = { x: 0, y: 0 };

const HANDOFF_SOURCES = ['codex', 'claude', 'pi', 'antigravity'];

function resolveActiveTheme(themeId) {
  if (typeof window.resolveTerminalTheme === 'function') {
    return window.resolveTerminalTheme(themeId);
  }
  return TERMINAL_THEMES.find((t) => t.id === themeId) || TERMINAL_THEMES[0];
}

function isNotificationsEnabled() {
  return localStorage.getItem('motion-notifications') !== '0';
}

function isConfirmCloseEnabled() {
  return localStorage.getItem('motion-confirm-close') !== '0';
}

function loadJson(key, fallback) {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) || 'null');
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function saveProjectsState() {
  const pinned = [];
  const unpinned = [];
  const seen = new Set();
  for (const item of savedProjects) {
    if (!item || typeof item.path !== 'string') continue;
    const key = normalizeKey(item.path);
    if (seen.has(key)) continue;
    seen.add(key);
    if (item.pinned) pinned.push(item);
    else unpinned.push(item);
  }
  const persisted = [...pinned, ...unpinned.slice(0, 24)];
  savedProjects = persisted;
  localStorage.setItem('motion-projects', JSON.stringify(persisted));
  localStorage.setItem('motion-hidden-projects', JSON.stringify(Array.from(hiddenProjects).slice(0, 40)));
}

function saveTreeExpandState() {
  try {
    localStorage.setItem('motion-expanded-projects', JSON.stringify(Array.from(expandedProjects).slice(0, 48)));
    localStorage.setItem('motion-expanded-history', JSON.stringify(Array.from(expandedHistoryProjects).slice(0, 48)));
    localStorage.setItem('motion-expanded-unscoped-history', expandedUnscopedHistory ? '1' : '0');
  } catch { /* ignore storage quota errors */ }
}

function saveOpenSessionsState() {
  try {
    const list = Array.from(sessions.values()).filter((s) => !s.disposed && !s.operation && !s.collab);
    const items = list.slice(0, maxSessions).map((s) => {
      const effectiveResumeId = s.resumeId || s.resolvedSessionRef || '';
      let mode = s.mode || 'new';
      if (s.target !== 'shell') {
        mode = effectiveResumeId ? 'resume' : 'continue';
      }
      return {
        target: s.target,
        shellId: s.shellId || '',
        title: s.title || '',
        cwd: s.cwd || '',
        mode,
        resumeId: effectiveResumeId,
        model: s.model || '',
        effort: s.effort || '',
      };
    });
    const activeIdx = active ? list.indexOf(active) : -1;
    localStorage.setItem('motion-open-sessions', JSON.stringify({
      activeIndex: activeIdx >= 0 ? activeIdx : 0,
      sessions: items,
    }));
  } catch { /* ignore storage quota errors */ }
}

function normalizeKey(dirPath) {
  if (!dirPath) return '';
  let s = String(dirPath).trim().replace(/^["']|["']$/g, '').trim();
  if (s.startsWith('\\\\?\\UNC\\')) s = '\\\\' + s.slice(8);
  else if (s.startsWith('\\\\?\\') || s.startsWith('//?/')) s = s.slice(4);
  s = s.replace(/\//g, '\\').replace(/\\+$/, '');
  if (/^[a-zA-Z]:$/.test(s)) s += '\\';
  return s.toLowerCase();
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
  const clean = (hex || '').replace('#', '');
  if (clean.length !== 6) return '130, 143, 255';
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
  sliders: ['M3 4.5h10', 'M3 8h10', 'M3 11.5h10', 'M6 3v3', 'M10.5 6.5v3', 'M7 10v3'],
};

function renderBranchContent(el, branch) {
  if (!el) return;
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
  if (expand) {
    expandedProjects.add(key);
    saveTreeExpandState();
  }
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
  const hasOpenSessions = [...sessions.values()].some((s) => normalizeKey(s.cwd) === key);
  if (hasOpenSessions) {
    setTransientStatus('请先关闭该项目中的活跃会话，再移除项目。');
    return;
  }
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
  try {
    const result = await window.motion.pickDirectory(activeProject || homeDir);
    if (!result?.canceled && result?.path) {
      showProject(result.path);
    }
  } catch { /* ignore */ }
}

function showProject(cwd) {
  const key = normalizeKey(cwd);
  const candidates = [...sessions.values()].filter((session) => normalizeKey(session.cwd) === key);
  const session = candidates.findLast((item) => !item.ended) || candidates.at(-1);
  setActiveProject(cwd);
  setView('terminal');
  selectSession(session);
  if (!session) $('empty-cli-actions').querySelector('button')?.focus();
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
  $('active-project-chip').hidden = !active;
  $('active-project-chip').title = cwd || '~';
  renderBranchContent($('active-project-branch'), branch);

  $('empty-project-name').textContent = activeProject ? shortDirName(activeProject) : '打开工作项目';
  $('empty-project-path').textContent = activeProject || '';
  $('project-launch-actions').hidden = !activeProject;
  $('branch-picker').hidden = !activeProject;
  $('terminal-empty').classList.toggle('has-project', Boolean(activeProject));
  $('empty-project-path').title = activeProject || homeDir;
  $('new-conv-path').textContent = activeProject || homeDir || '~';
  $('new-conv-path').title = activeProject || homeDir || '~';
  const emptyBranch = getGitBranch(activeProject || homeDir);
  renderBranchContent($('empty-project-branch'), emptyBranch);

  $('launchpad-project-label').textContent = shortDirName(activeProject || homeDir);
  $('launchpad-pick-project').title = `目标项目：${activeProject || homeDir || '~'}`;
  if (!$('settings-view').hidden && $('settings-project').textContent !== (activeProject || homeDir)) {
    renderProjectResources();
  }
  updateStatusBar();
}

const AGENT_STATE_LABELS = {
  running: '运行中',
  attention: '等待确认',
  idle: '待输入',
  done: '已完成',
  error: '已退出',
};

function updateStatusBar() {
  const targetEl = $('status-target');
  if (active) {
    const state = active.agentState || (active.ended ? 'done' : 'running');
    targetEl.textContent = AGENT_STATE_LABELS[state] || '运行中';
    targetEl.dataset.agentState = state;
    targetEl.dataset.unread = String(Boolean(active.unread));
    targetEl.hidden = false;
    $('status-dims').textContent = `${active.terminal.cols} × ${active.terminal.rows}`;
    $('status-dims').hidden = false;
  } else {
    targetEl.hidden = true;
    delete targetEl.dataset.agentState;
    $('status-dims').hidden = true;
  }
  $('status-theme').textContent = selectedThemeId === 'system'
    ? `系统 · ${activeTheme.name}`
    : activeTheme.name;
  $('status-font').textContent = `${fontSize}px`;

  contextUsage?.renderCapsule(active);
}

/* Sliding Liquid Glass Capsule Indicators */
function syncSlidingIndicator(container, { immediate = false } = {}) {
  if (!container) return;
  container.classList.add('has-sliding-indicator');
  let indicator = container.querySelector(':scope > .sliding-indicator');
  if (!indicator) {
    indicator = document.createElement('span');
    indicator.className = 'sliding-indicator';
    indicator.setAttribute('aria-hidden', 'true');
    container.prepend(indicator);
  }
  const activeBtn = container.querySelector(':scope > [aria-pressed="true"]');
  const width = activeBtn ? activeBtn.offsetWidth : 0;
  const height = activeBtn ? activeBtn.offsetHeight : 0;
  if (!activeBtn || width <= 0 || height <= 0) {
    indicator.style.opacity = '0';
    return;
  }
  const left = activeBtn.offsetLeft;
  const skipMotion = immediate || !indicator.dataset.ready || motionPreference.matches;
  if (skipMotion) {
    indicator.style.transition = 'none';
    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.width = `${width}px`;
    indicator.style.opacity = '1';
    void indicator.offsetWidth;
    indicator.style.transition = '';
    indicator.dataset.ready = '1';
  } else {
    indicator.style.transform = `translateX(${left}px)`;
    indicator.style.width = `${width}px`;
    indicator.style.opacity = '1';
  }
}

function syncAllSlidingIndicators({ immediate = false } = {}) {
  syncSlidingIndicator(document.querySelector('.views'), { immediate });
  syncSlidingIndicator(document.querySelector('.launchpad-filters'), { immediate });
  syncSlidingIndicator($('material-list'), { immediate });
  syncSlidingIndicator($('line-height-list'), { immediate });
}

function initSlidingIndicators() {
  const targets = [
    document.querySelector('.views'),
    document.querySelector('.launchpad-filters'),
    $('material-list'),
    $('line-height-list'),
  ].filter(Boolean);
  if (!targets.length) return;
  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      syncSlidingIndicator(entry.target, { immediate: true });
    }
  });
  for (const el of targets) observer.observe(el);
  syncAllSlidingIndicators({ immediate: true });
  document.fonts?.ready?.then(() => syncAllSlidingIndicators({ immediate: true }));
}

/* Pointer-Tracked Specular Sheen (.glass-sheen) */
function initGlassSheen() {
  document.querySelectorAll('.empty-card, .cli-card, .settings-section').forEach((el) => {
    el.classList.add('glass-sheen');
  });

  let sheenFrame = null;
  let lastPointer = null;

  const flushSheen = () => {
    sheenFrame = null;
    if (!lastPointer || motionPreference.matches || selectedMaterial !== 'glass') return;
    const { target, clientX, clientY } = lastPointer;
    const card = target instanceof Element ? target.closest('.glass-sheen') : null;
    if (!card) return;
    const rect = card.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
    const y = Math.max(0, Math.min(rect.height, clientY - rect.top));
    card.style.setProperty('--mx', `${Math.round(x)}px`);
    card.style.setProperty('--my', `${Math.round(y)}px`);
  };

  document.addEventListener('pointermove', (event) => {
    if (motionPreference.matches || selectedMaterial !== 'glass') return;
    lastPointer = { target: event.target, clientX: event.clientX, clientY: event.clientY };
    if (!sheenFrame) sheenFrame = requestAnimationFrame(flushSheen);
  }, { passive: true });
}

/* Resizable Sidebar + Smooth Collapse */
function applySidebarWidth(width, { persist = false } = {}) {
  sidebarWidth = clampSidebarWidth(width);
  const workspace = $('workspace');
  if (workspace) workspace.style.setProperty('--sidebar-width', `${sidebarWidth}px`);
  const resizer = $('sidebar-resizer');
  if (resizer) {
    resizer.setAttribute('aria-valuemin', String(sidebarMinWidth));
    resizer.setAttribute('aria-valuemax', String(sidebarMaxWidth));
    resizer.setAttribute('aria-valuenow', String(sidebarWidth));
  }
  if (persist) localStorage.setItem('motion-sidebar-width', String(sidebarWidth));
}

function clearPendingSidebarFit() {
  if (sidebarFitTimer) {
    clearTimeout(sidebarFitTimer);
    sidebarFitTimer = null;
  }
  if (sidebarTransitionCleanup) {
    sidebarTransitionCleanup();
    sidebarTransitionCleanup = null;
  }
}

function fitAfterSidebarChange() {
  if (!$('terminal').hidden) active?.fit.fit();
  contextUsage?.repositionPopover();
}

function scheduleSidebarFit() {
  clearPendingSidebarFit();
  const sidebar = $('sidebar');
  if (!sidebar || motionPreference.matches) {
    fitAfterSidebarChange();
    return;
  }
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearPendingSidebarFit();
    fitAfterSidebarChange();
  };
  const onTransitionEnd = (event) => {
    if (event.target !== sidebar) return;
    if (event.propertyName === 'width' || event.propertyName === 'flex-basis') {
      finish();
    }
  };
  sidebar.addEventListener('transitionend', onTransitionEnd);
  sidebarTransitionCleanup = () => sidebar.removeEventListener('transitionend', onTransitionEnd);
  sidebarFitTimer = setTimeout(finish, 260);
}

function syncSidebarState({ animate = false } = {}) {
  applySidebarWidth(sidebarWidth);
  $('workspace').classList.toggle('sidebar-collapsed', sidebarCollapsed);
  $('toggle-sidebar').setAttribute('aria-expanded', String(!sidebarCollapsed));
  localStorage.setItem('motion-sidebar-collapsed', sidebarCollapsed ? '1' : '0');
  if (animate && !motionPreference.matches) {
    scheduleSidebarFit();
  } else {
    clearPendingSidebarFit();
    fitAfterSidebarChange();
  }
}

function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  syncSidebarState({ animate: true });
}

function initSidebarResizer() {
  const resizer = $('sidebar-resizer');
  const workspace = $('workspace');
  applySidebarWidth(sidebarWidth);
  if (!resizer || !workspace) return;

  let dragState = null;

  const endDrag = (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    try { resizer.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    dragState = null;
    workspace.classList.remove('is-resizing');
    applySidebarWidth(sidebarWidth, { persist: true });
    fitAfterSidebarChange();
  };

  resizer.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || sidebarCollapsed) return;
    event.preventDefault();
    dragState = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: sidebarWidth,
    };
    workspace.classList.add('is-resizing');
    try { resizer.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  });

  resizer.addEventListener('pointermove', (event) => {
    if (!dragState || event.pointerId !== dragState.pointerId) return;
    const nextWidth = dragState.startWidth + (event.clientX - dragState.startX);
    applySidebarWidth(nextWidth);
  });

  resizer.addEventListener('pointerup', endDrag);
  resizer.addEventListener('pointercancel', endDrag);

  resizer.addEventListener('dblclick', () => {
    if (sidebarCollapsed) return;
    applySidebarWidth(sidebarDefaultWidth, { persist: true });
    fitAfterSidebarChange();
  });

  resizer.addEventListener('keydown', (event) => {
    if (sidebarCollapsed) return;
    const step = event.shiftKey ? 24 : 12;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      applySidebarWidth(sidebarWidth - step, { persist: true });
      fitAfterSidebarChange();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      applySidebarWidth(sidebarWidth + step, { persist: true });
      fitAfterSidebarChange();
    } else if (event.key === 'Home') {
      event.preventDefault();
      applySidebarWidth(sidebarDefaultWidth, { persist: true });
      fitAfterSidebarChange();
    }
  });
}

function triggerViewEnter(element) {
  if (!element || motionPreference.matches) return;
  element.classList.remove('view-entering');
  void element.offsetWidth;
  element.classList.add('view-entering');
  const clear = () => element.classList.remove('view-entering');
  element.addEventListener('animationend', clear, { once: true });
  setTimeout(clear, 260);
}

function setView(viewName) {
  initialViewResolved = true;
  const previousView = currentViewName;
  currentViewName = viewName;
  const isTerminal = viewName === 'terminal';
  const isCollab = viewName === 'collab';
  $('terminal-view').setAttribute('aria-pressed', String(isTerminal));
  $('collab-view')?.setAttribute('aria-pressed', String(isCollab));
  $('launchpad-view').setAttribute('aria-pressed', String(viewName === 'launchpad'));
  $('workspace-settings').setAttribute('aria-pressed', String(viewName === 'settings'));
  $('terminal').hidden = !isTerminal;
  if ($('collab-workspace')) $('collab-workspace').hidden = !isCollab;
  $('launchpad').hidden = viewName !== 'launchpad';
  $('settings-view').hidden = viewName !== 'settings';

  const activeMain = isTerminal
    ? $('terminal')
    : isCollab
      ? $('collab-workspace')
      : viewName === 'launchpad'
        ? $('launchpad')
        : $('settings-view');
  if (previousView && previousView !== viewName && activeMain) {
    triggerViewEnter(activeMain);
  }

  window.collabUI?.onViewChanged(viewName);
  syncSlidingIndicator(document.querySelector('.views'));
  if (!isTerminal) {
    terminalSearch.close();
    if (viewName === 'launchpad') {
      renderLaunchpad();
      syncSlidingIndicator(document.querySelector('.launchpad-filters'), { immediate: true });
    } else if (viewName === 'settings') {
      syncSlidingIndicator($('material-list'), { immediate: true });
      syncSlidingIndicator($('line-height-list'), { immediate: true });
    }
  } else if (active) {
    if (active.pane.parentElement !== $('terminals')) {
      $('terminals').append(active.pane);
    }
    active.pane.hidden = false;
    active.fit.fit();
    active.terminal.focus();
  }
  contextUsage?.onViewChanged(viewName);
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
    const showAllHistory = Boolean(query) || expandedHistoryLimit.has(project.key);
    const visibleHistory = showAllHistory ? matchingHistory : matchingHistory.slice(0, 6);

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
      const running = projectSessions.filter((session) => !session.ended);
      const livePill = textSpan(
        'project-live-count',
        running.length ? `● ${running.length}` : `○ ${projectSessions.length}`,
      );
      livePill.dataset.ended = String(!running.length);
      livePill.title = running.length
        ? `${running.length} 个运行中会话`
        : `${projectSessions.length} 个已退出会话`;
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
      setActiveProject(project.path);
      setView('terminal');
      if (sessions.size >= maxSessions) {
        setTransientStatus(`最多可同时打开 ${maxSessions} 个终端。`);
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

    // Expanding/browsing another project NEVER hijacks or hides the active running terminal!
    row.addEventListener('click', () => {
      if (!sidebarFilter.trim()) {
        if (group.open) expandedProjects.delete(project.key);
        else expandedProjects.add(project.key);
        saveTreeExpandState();
      }
      if (normalizeKey(activeProject) !== project.key) {
        activeProject = project.path;
        localStorage.setItem('motion-active-project', project.path);
        syncActiveProjectInTree();
        syncProjectHeaders();
        renderEmptyStateActions();
        refreshGitBranches([project.path]);
      }
    });

    const children = document.createElement('div');
    children.className = 'project-children';

    for (const session of visibleSessions) {
      const cli = getCliById(session.target);
      const convBtn = button('', () => {
        setView('terminal');
        selectSession(session);
        if (session.lazy) activateLazySession(session);
      });
      convBtn.className = 'conv-row';
      convBtn.dataset.sessionId = String(session.id);
      convBtn.dataset.lazy = String(Boolean(session.lazy));
      convBtn.dataset.agentState = session.lazy ? 'paused' : (session.agentState || (session.ended ? 'done' : 'running'));
      convBtn.dataset.unread = String(Boolean(session.unread));
      convBtn.setAttribute('aria-current', String(session === active));
      const glyph = textSpan('conv-glyph', cli?.mark || '›_');
      if (cli?.color) glyph.style.setProperty('--item-color', cli.color);
      const dot = textSpan('conv-dot', '');
      dot.dataset.ended = String(session.ended || session.lazy);
      dot.dataset.agentState = convBtn.dataset.agentState;
      convBtn.append(glyph, textSpan('conv-title', session.title), dot);
      children.append(convBtn);
    }

    if (visibleHistory.length) {
      const history = document.createElement('details');
      history.className = 'history-group';
      history.open = Boolean(query) || expandedHistoryProjects.has(project.key);
      history.addEventListener('toggle', () => {
        if (sidebarFilter.trim()) return;
        if (history.open) expandedHistoryProjects.add(project.key);
        else expandedHistoryProjects.delete(project.key);
        saveTreeExpandState();
      });
      const label = document.createElement('summary');
      label.className = 'tree-sublabel';
      label.textContent = `历史对话 · ${matchingHistory.length}`;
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
      if (!showAllHistory && matchingHistory.length > visibleHistory.length) {
        const remaining = matchingHistory.length - visibleHistory.length;
        const moreBtn = button(`展开更多 (${remaining})`, () => {
          expandedHistoryProjects.add(project.key);
          expandedHistoryLimit.add(project.key);
          saveTreeExpandState();
          renderProjectTree();
        });
        moreBtn.className = 'tree-more-btn';
        history.append(moreBtn);
      }
    } else if (!visibleSessions.length) {
      children.append(textSpan('tree-empty-hint', '暂无活跃或历史对话'));
    }

    group.append(children);
    container.append(group);
  }

  // Unscoped history conversations (e.g. Antigravity global conversations without cwd)
  const unscoped = historyConversations.filter((c) => !c.cwd);
  const matchingUnscoped = query
    ? unscoped.filter((c) => c.title.toLowerCase().includes(query) || c.cliId.toLowerCase().includes(query))
    : unscoped;
  const showAllUnscoped = Boolean(query) || expandedHistoryLimit.has('__unscoped__');
  const visibleUnscoped = showAllUnscoped ? matchingUnscoped : matchingUnscoped.slice(0, 8);
  if (visibleUnscoped.length) {
    const others = document.createElement('details');
    others.className = 'history-group';
    others.open = Boolean(query) || expandedUnscopedHistory;
    others.addEventListener('toggle', () => {
      if (!sidebarFilter.trim()) {
        expandedUnscopedHistory = others.open;
        saveTreeExpandState();
      }
    });
    const heading = document.createElement('summary');
    heading.className = 'tree-section-divider';
    heading.textContent = `其他本地对话 · ${matchingUnscoped.length}`;
    others.append(heading);
    container.append(others);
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
      others.append(convBtn);
    }
    if (!showAllUnscoped && matchingUnscoped.length > visibleUnscoped.length) {
      const remaining = matchingUnscoped.length - visibleUnscoped.length;
      const moreBtn = button(`展开更多 (${remaining})`, () => {
        expandedUnscopedHistory = true;
        expandedHistoryLimit.add('__unscoped__');
        saveTreeExpandState();
        renderProjectTree();
      });
      moreBtn.className = 'tree-more-btn';
      others.append(moreBtn);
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
    setTransientStatus(`${cli?.name || conv.cliId} 尚未安装，请在启动台安装后恢复对话。`);
    return;
  }
  // Focus existing open tab for the same resumeId instead of spawning duplicate concurrent sessions
  const existing = [...sessions.values()].find(
    (s) => !s.disposed && (s.resumeId === conv.id || s.resolvedSessionRef === conv.id) && s.target === cli.id,
  );
  if (existing) {
    setView('terminal');
    selectSession(existing);
    if (existing.lazy) activateLazySession(existing);
    return;
  }
  const shortTitle = conv.title.length > 16 ? `${conv.title.slice(0, 16)}…` : conv.title;
  openSession(cli.id, `${cli.name} · ${shortTitle}`, {
    cwd: cwd || conv.cwd || activeProject || homeDir,
    mode: 'resume',
    resumeId: conv.id,
  });
}

function createCliConfigButton(item, onConfigure) {
  const btn = button('', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onConfigure();
  });
  btn.className = 'icon-btn mini cli-config-btn';
  btn.title = `配置分支 / 模型后启动 ${item.name}（或按住 Shift 点击）`;
  btn.setAttribute('aria-label', `配置 ${item.name} 启动参数`);
  btn.append(createSvgIcon(ICONS.sliders, 12));
  return btn;
}

/* Launchpad Rendering */
function updateLaunchpadFilterButtons() {
  document.querySelectorAll('.filter-pill').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.filter === launchpadFilter));
  });
  syncSlidingIndicator(document.querySelector('.launchpad-filters'));
}

function renderLaunchpad() {
  const installedCount = catalog.filter((item) => item.installed).length;
  const summary = catalogState === 'loading' ? '正在检测本机 CLI…'
    : catalogState === 'error' ? '检测失败，请重新检测' : `${installedCount} / ${catalog.length} 已安装`;
  $('launchpad-summary').textContent = summary;
  $('cli-count').textContent = catalog.length ? `${installedCount}/${catalog.length}` : '';
  $('cli-count').hidden = catalog.length === 0;
  syncSlidingIndicator(document.querySelector('.views'), { immediate: true });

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

  filtered.forEach((item, idx) => {
    const card = document.createElement('article');
    card.className = 'cli-card glass-sheen';
    card.dataset.installed = String(item.installed);
    card.style.setProperty('--cli-color', item.color);
    card.style.setProperty('--card-index', String(idx));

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
      const startBtn = button('新建对话', (event) => openSession(item.id, item.name, {
        cwd: activeProject || homeDir,
        configure: event.shiftKey,
      }));
      startBtn.className = 'button primary compact';
      startBtn.title = '直接启动（按住 Shift 可配置分支与模型）';
      const continueBtn = button('续聊上次', (event) => openSession(item.id, `${item.name} · 续聊`, {
        cwd: activeProject || homeDir,
        mode: 'continue',
        configure: event.shiftKey,
      }));
      continueBtn.className = 'button secondary compact';
      const cfgBtn = createCliConfigButton(item, () => openSession(item.id, item.name, {
        cwd: activeProject || homeDir,
        configure: true,
      }));
      actions.append(startBtn, continueBtn, cfgBtn, maintenanceButton(item));
    } else {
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
      actions.append(maintenanceButton(item), copyBtn);
    }

    card.append(top, metaBox, actions);
    grid.append(card);
  });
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

      const mainBtn = button('', (event) => {
        closePopover('new-conv-popover');
        openSession(item.id, item.name, { cwd: activeProject || homeDir, configure: event.shiftKey });
      });
      mainBtn.className = 'popover-item';
      mainBtn.title = '点击快速启动，按住 Shift 配置分支与模型';
      const left = textSpan('popover-item-left', '');
      const glyph = textSpan('conv-glyph', item.mark);
      glyph.style.setProperty('--item-color', item.color);
      left.append(glyph, textSpan('', item.name));
      mainBtn.append(left, textSpan('conv-meta', item.command));

      const contBtn = button('续聊', (event) => {
        closePopover('new-conv-popover');
        openSession(item.id, `${item.name} · 续聊`, {
          cwd: activeProject || homeDir,
          mode: 'continue',
          configure: event.shiftKey,
        });
      });
      contBtn.className = 'popover-continue';
      contBtn.title = `继续上次 ${item.name} 对话`;

      const cfgBtn = createCliConfigButton(item, () => {
        closePopover('new-conv-popover');
        openSession(item.id, item.name, { cwd: activeProject || homeDir, configure: true });
      });

      row.append(mainBtn, contBtn, cfgBtn);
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
    const installMore = button(`查看其他 AI CLI（${missingCount} 款未安装）…`, () => {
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

  const installed = catalog.filter((item) => item.installed);
  const featured = installed.length ? installed : catalog.slice(0, 3);
  if (featured.length) {
    for (const item of featured) {
      const wrap = document.createElement('div');
      wrap.className = 'cli-shortcut-wrap';

      const btn = item.installed
        ? button('', (event) => openSession(item.id, item.name, {
          cwd: activeProject || homeDir,
          configure: event.shiftKey,
        }))
        : maintenanceButton(item);
      btn.replaceChildren();
      btn.className = 'cli-shortcut';
      btn.title = item.installed ? `快速启动 ${item.name}（Shift+点击配置参数）` : `安装 ${item.name}`;
      const glyph = textSpan('conv-glyph', item.mark);
      glyph.style.setProperty('--item-color', item.color);
      glyph.setAttribute('aria-hidden', 'true');
      btn.append(glyph, textSpan('', item.name));
      if (!item.installed) btn.append(textSpan('conv-meta', '安装'));
      if (availableUpdate(item)) btn.append(textSpan('new-version', '有新版'));
      wrap.append(btn);

      if (item.installed) {
        wrap.append(createCliConfigButton(item, () => openSession(item.id, item.name, {
          cwd: activeProject || homeDir,
          configure: true,
        })));
      }
      cliContainer.append(wrap);
    }
    const more = button('启动台…', () => setView('launchpad'));
    more.className = 'button ghost mini other-cli';
    cliContainer.append(more);
  } else {
    const goLaunchpad = button('查看 CLI 启动台', () => setView('launchpad'));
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

/* Terminal Appearance (Themes, Material, Font Size, Line Height) */
function setMaterialMode(nextMaterial) {
  const resolved = nextMaterial === 'solid' ? 'solid' : 'glass';
  selectedMaterial = resolved;
  localStorage.setItem('motion-material', resolved);
  applyAppearance();
}

function applyThemeTokens(resolved) {
  const root = document.documentElement;
  const ui = resolved.ui || {};
  const term = resolved.terminal || resolved.theme || {};
  const mode = resolved.mode || 'dark';
  root.dataset.themeMode = mode;
  root.dataset.theme = resolved.id;
  root.dataset.material = selectedMaterial;

  const setVar = (name, value) => {
    if (value !== undefined && value !== null && value !== '') {
      root.style.setProperty(name, String(value));
    }
  };

  setVar('--canvas', ui.canvas);
  setVar('--surface-1', ui.surface1);
  setVar('--surface-2', ui.surface2);
  setVar('--surface-3', ui.surface3);
  setVar('--surface-4', ui.surface4);
  setVar('--surface-hover', ui.surfaceHover);
  setVar('--surface-active', ui.surfaceActive);
  setVar('--hairline', ui.hairline);
  setVar('--hairline-strong', ui.hairlineStrong);
  setVar('--hairline-soft', ui.hairlineSoft);
  setVar('--ink', ui.ink);
  setVar('--ink-secondary', ui.inkSecondary);
  setVar('--ink-muted', ui.inkSecondary);
  setVar('--ink-subtle', ui.inkSubtle);
  setVar('--ink-tertiary', ui.inkTertiary);
  setVar('--accent', ui.accent || resolved.accent);
  setVar('--accent-solid', ui.accentSolid || resolved.accentSolid || resolved.accent);
  setVar('--accent-rgb', ui.accentRgb || hexToRgbTuple(ui.accent || resolved.accent));
  setVar('--danger', ui.danger);
  setVar('--danger-soft', ui.dangerSoft);
  setVar('--warning', ui.warning);
  setVar('--warning-soft', ui.warningSoft);
  setVar('--success', ui.success);
  setVar('--success-soft', ui.successSoft);
  setVar('--info', ui.info);
  setVar('--info-soft', ui.infoSoft);
  setVar('--term-bg', ui.termBg || term.background);
  setVar('--titlebar-bg', ui.titleBarBg);

  const seq = ++themeSyncSeq;
  try {
    const promise = window.motion?.setTheme?.({
      mode,
      bg: ui.titleBarBg || ui.canvas || term.background,
      symbolColor: ui.titleBarSymbol || ui.ink || term.foreground,
      material: selectedMaterial,
    });
    if (promise && typeof promise.then === 'function') {
      promise.then((res) => {
        if (seq !== themeSyncSeq) return;
        root.dataset.nativeMica = res?.nativeMica ? 'true' : 'false';
      }).catch(() => {
        if (seq !== themeSyncSeq) return;
        root.dataset.nativeMica = 'false';
      });
    } else {
      root.dataset.nativeMica = 'false';
    }
  } catch {
    root.dataset.nativeMica = 'false';
  }
}

function applyAppearance() {
  activeTheme = resolveActiveTheme(selectedThemeId);
  const termTheme = activeTheme.terminal || activeTheme.theme;
  applyThemeTokens(activeTheme);

  $('font-reset').textContent = `${fontSize}px`;
  for (const session of sessions.values()) {
    session.terminal.options.theme = termTheme;
    session.terminal.options.fontFamily = terminalFontFamily();
    session.terminal.options.fontSize = fontSize;
    session.terminal.options.lineHeight = activeLineHeight.value;
  }
  if (!$('terminal').hidden) active?.fit.fit();
  renderAppearanceControls();
  updateFontPreview();
  updateStatusBar();
}

function renderSegmentedOptions(container, items, activeId, onSelect) {
  if (!container) return;
  const existing = Array.from(container.querySelectorAll(':scope > button'));
  if (existing.length === items.length && existing.every((btn, i) => btn.dataset.optionId === items[i].id)) {
    existing.forEach((btn, i) => {
      btn.setAttribute('aria-pressed', String(items[i].id === activeId));
    });
  } else {
    container.replaceChildren();
    for (const item of items) {
      const btn = button(item.label, () => onSelect(item));
      btn.dataset.optionId = item.id;
      btn.setAttribute('aria-pressed', String(item.id === activeId));
      container.append(btn);
    }
  }
  syncSlidingIndicator(container);
}

function renderAppearanceControls() {
  const themeList = $('theme-list');
  themeList.replaceChildren();

  const systemBtn = button('', () => {
    selectedThemeId = 'system';
    localStorage.setItem('motion-theme', 'system');
    applyAppearance();
  });
  systemBtn.className = 'theme-option';
  systemBtn.setAttribute('aria-pressed', String(selectedThemeId === 'system'));
  const sysSwatch = textSpan('theme-swatch', '');
  sysSwatch.style.background = 'linear-gradient(135deg, #0a0b0d 50%, #f7f7f4 50%)';
  systemBtn.append(sysSwatch, textSpan('', '跟随系统'));
  themeList.append(systemBtn);

  for (const item of TERMINAL_THEMES) {
    const btn = button('', () => {
      selectedThemeId = item.id;
      localStorage.setItem('motion-theme', item.id);
      applyAppearance();
    });
    btn.className = 'theme-option';
    btn.setAttribute('aria-pressed', String(item.id === selectedThemeId));
    const swatch = textSpan('theme-swatch', '');
    swatch.style.background = `linear-gradient(135deg, ${item.swatch || item.terminal?.background || '#0a0b0d'} 55%, ${item.accent} 55%)`;
    btn.append(swatch, textSpan('', item.name));
    themeList.append(btn);
  }

  renderSegmentedOptions($('material-list'), MATERIALS, selectedMaterial, (item) => {
    setMaterialMode(item.id);
  });

  renderSegmentedOptions($('line-height-list'), LINE_HEIGHTS, activeLineHeight.id, (lh) => {
    activeLineHeight = lh;
    localStorage.setItem('motion-line-height', lh.id);
    applyAppearance();
  });
}

colorSchemePreference.addEventListener('change', () => {
  if (selectedThemeId === 'system') applyAppearance();
});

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
  caseBtn: $('search-case'),
  regexBtn: $('search-regex'),
  getActiveSession: () => active,
});

/* Live Context Usage Controller */
const contextUsage = typeof createContextUsageController === 'function'
  ? createContextUsageController({
    buttonEl: $('usage-button'),
    popoverEl: $('usage-popover'),
    dockHostEl: $('usage-dock-host'),
    getActiveSession: () => active,
    getSessionById: (id) => sessions.get(id),
    getCliMeta: (cliId) => getCliById(cliId),
    isTerminalViewVisible: () => !$('terminal').hidden,
    onSessionRefResolved: (session, sessionRef) => {
      if (!session || session.disposed || !sessionRef) return;
      if (session.resolvedSessionRef !== sessionRef) {
        session.resolvedSessionRef = sessionRef;
        if (!session.resumeId) session.resumeId = sessionRef;
        saveOpenSessionsState();
        scheduleHistoryRefresh(900);
      }
    },
    onLayoutChanged: () => {
      if (!$('terminal').hidden) {
        requestAnimationFrame(() => active?.fit.fit());
      }
    },
    sendCommand: (session, cmd) => {
      if (!session || session.lazy || session.ended || session.disposed) return;
      setView('terminal');
      if (active !== session) selectSession(session);
      sendInput(session, cmd + '\r');
      session.terminal.focus();
    },
  })
  : null;

$('term-search-btn').addEventListener('click', () => terminalSearch.open());
$('term-clear-btn').addEventListener('click', () => {
  active?.terminal.clear();
  terminalSearch.refresh({ scroll: false });
  active?.terminal.focus();
});

function scheduleSearchRefresh() {
  if (!terminalSearch.isOpen() || searchRefreshTimer) return;
  searchRefreshTimer = setTimeout(() => {
    searchRefreshTimer = null;
    terminalSearch.refresh({ scroll: false });
  }, 350);
}

/* Floating Liquid Glass Toast Notifications */
function showMotionToast(message, { tone = 'info', duration = 2600 } = {}) {
  const stack = $('toast-stack');
  if (!stack || !message) return null;

  const safeTone = ['info', 'success', 'warning', 'error'].includes(tone) ? tone : 'info';
  const activeToasts = Array.from(stack.querySelectorAll('.toast-item:not(.is-leaving)'));
  while (activeToasts.length >= 3) {
    const oldest = activeToasts.shift();
    if (typeof oldest?._dismissToast === 'function') oldest._dismissToast(true);
    else oldest?.remove();
  }

  const item = document.createElement('div');
  item.className = 'toast-item';
  item.dataset.tone = safeTone;
  item.setAttribute('role', safeTone === 'error' || safeTone === 'warning' ? 'alert' : 'status');
  item.textContent = String(message);

  let dismissed = false;
  let timer = null;
  const dismiss = (immediate = false) => {
    if (dismissed) return;
    dismissed = true;
    clearTimeout(timer);
    if (immediate || motionPreference.matches) {
      item.remove();
      return;
    }
    item.classList.add('is-leaving');
    let removed = false;
    const cleanup = () => {
      if (removed) return;
      removed = true;
      item.remove();
    };
    item.addEventListener('animationend', cleanup, { once: true });
    item.addEventListener('transitionend', cleanup, { once: true });
    setTimeout(cleanup, 260);
  };
  item._dismissToast = dismiss;
  item.addEventListener('click', () => dismiss());

  stack.append(item);
  const delay = Math.max(800, Number(duration) || 2600);
  timer = setTimeout(() => dismiss(false), delay);
  return item;
}
window.showMotionToast = showMotionToast;

/* Status Banner (Persistent Session Status Only; Transient Routes to Toast) */
function renderSessionStatus(session) {
  if (!session || !session.status) {
    $('terminal-status').hidden = true;
    $('terminal-status-text').textContent = '';
    $('restart-session').hidden = true;
    $('choose-session-directory').hidden = true;
    if ($('status-dismiss')) $('status-dismiss').hidden = true;
    return;
  }
  const canRestart = Boolean(session.ended && (!session.operation || session.exitCode !== 0));
  setStatus(session.status, {
    canRestart,
    dismissable: !canRestart && !(session.ended && session.invalidDirectory),
  });
}

function setStatus(message = '', { canRestart = false, dismissable = false } = {}) {
  $('terminal-status-text').textContent = message;
  $('terminal-status').hidden = !message;
  $('restart-session').hidden = !canRestart;
  $('choose-session-directory').hidden = !(active?.ended && active.invalidDirectory);
  const dismissBtn = $('status-dismiss');
  if (dismissBtn) dismissBtn.hidden = !message || !dismissable;
}

function setTransientStatus(text, tone) {
  if (!text) return;
  if (typeof tone === 'number') {
    showMotionToast(text, { tone: 'info', duration: tone });
  } else if (tone && typeof tone === 'object') {
    showMotionToast(text, tone);
  } else {
    showMotionToast(text, { tone: tone || 'info' });
  }
}

if ($('status-dismiss')) {
  $('status-dismiss').addEventListener('click', () => {
    if (active) active.status = '';
    setStatus('');
  });
}

/* Agent State Awareness & Notifications */
function syncSessionRowState(session) {
  const state = session.lazy ? 'paused' : (session.agentState || (session.ended ? 'done' : 'running'));
  const unread = String(Boolean(session.unread));
  session.wrapper.dataset.agentState = state;
  session.wrapper.dataset.unread = unread;
  session.wrapper.dataset.lazy = String(Boolean(session.lazy));
  session.dot.dataset.agentState = state;
  session.dot.dataset.ended = String(session.ended || session.lazy);

  const row = document.querySelector(`#project-tree .conv-row[data-session-id="${session.id}"]`);
  if (row) {
    row.dataset.agentState = state;
    row.dataset.unread = unread;
    row.dataset.lazy = String(Boolean(session.lazy));
    const rowDot = row.querySelector('.conv-dot');
    if (rowDot) {
      rowDot.dataset.agentState = state;
      rowDot.dataset.ended = String(session.ended || session.lazy);
    }
  }
  if (session === active) updateStatusBar();
  if (session.collab) window.collabUI?.onSessionStateChanged(session);
}

function setSessionAgentState(session, nextState) {
  if (!session || session.disposed) return;
  if (session.agentState === nextState) return;
  session.agentState = nextState;
  syncSessionRowState(session);
  if (session === active) {
    contextUsage?.onSessionStateChanged(session);
  }
}

function clearSessionUnread(session) {
  if (!session || !session.unread) return;
  session.unread = false;
  syncSessionRowState(session);
}

function isWindowUnfocused() {
  return document.hidden || !document.hasFocus();
}

function dispatchDesktopNotification(session, title, body) {
  if (!isNotificationsEnabled()) return;
  const now = Date.now();
  if (now - session.lastNotifyAt < notifyCooldownMs) return;
  session.lastNotifyAt = now;

  if (typeof window.motion?.notify === 'function') {
    try {
      const res = window.motion.notify({ title, body, sessionId: session.id });
      if (res && typeof res.catch === 'function') res.catch(() => {});
      return;
    } catch { /* fall through */ }
  }
  if (typeof Notification === 'function' && Notification.permission === 'granted') {
    try {
      const n = new Notification(title, { body });
      n.onclick = () => {
        window.focus();
        setView('terminal');
        selectSession(session);
      };
    } catch { /* ignore */ }
  }
}

function maybeNotifySession(session, reason, detail = {}) {
  if (!session || session.disposed) return;
  const isInactiveTab = session !== active || $('terminal').hidden;
  const unfocused = isWindowUnfocused();
  if (!isInactiveTab && !unfocused) return;

  if (isInactiveTab) {
    session.unread = true;
    syncSessionRowState(session);
  }

  const projectName = shortDirName(session.cwd);
  let title = detail.title || session.title;
  let body = detail.body || '';
  if (!body) {
    if (reason === 'attention') body = `${projectName} · 等待你的确认或输入`;
    else if (reason === 'idle') body = `${projectName} · 本轮输出已完成，等待输入`;
    else if (reason === 'done') body = `${projectName} · 会话已正常完成`;
    else if (reason === 'error') body = `${projectName} · 进程异常退出（退出码 ${detail.code ?? 1}）`;
  }
  dispatchDesktopNotification(session, title, body);
}

function inspectPtySignals(session, rawChunk) {
  const combined = (session.oscTail || '') + rawChunk;
  let attention = null;

  // OSC 777: \x1b]777;notify;<title>;<body>(\x07|\x1b\\)
  const osc777 = combined.match(/\x1b\]777;notify;([^;\x07\x1b]*);([^\x07\x1b]*)(?:\x07|\x1b\\)/);
  if (osc777) {
    attention = { title: osc777[1].trim() || session.title, body: osc777[2].trim() };
  }
  // OSC 99: \x1b]99;...;<body>(\x07|\x1b\\)
  if (!attention) {
    const osc99 = combined.match(/\x1b\]99;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/);
    if (osc99 && osc99[1].trim()) {
      attention = { title: session.title, body: osc99[1].trim() };
    }
  }
  // OSC 9: \x1b]9;<body>(\x07|\x1b\\) (exclude progress-only 9;4;...)
  if (!attention) {
    const osc9 = combined.match(/\x1b\]9;(?!4;)([^\x07\x1b]+)(?:\x07|\x1b\\)/);
    if (osc9 && osc9[1].trim()) {
      attention = { title: session.title, body: osc9[1].trim() };
    }
  }
  // Strip complete OSC sequences before checking for bare BEL (\x07)
  const withoutOsc = combined.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '');
  if (!attention && withoutOsc.includes('\x07')) {
    attention = { title: session.title, body: '' };
  }

  // Keep a small tail only if an incomplete ESC ] sequence might span chunks
  const lastOscStart = combined.lastIndexOf('\x1b]');
  if (lastOscStart >= 0 && combined.length - lastOscStart < 256
    && !/\x07|\x1b\\/.test(combined.slice(lastOscStart + 2))) {
    session.oscTail = combined.slice(lastOscStart);
  } else {
    session.oscTail = '';
  }

  const stripped = withoutOsc
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();

  return { attention, visibleBytes: stripped.length };
}

/* Terminal Session Management & Flow Control */
function sendInput(session, data) {
  if (!session || session.lazy || session.ended || session.disposed) return;
  if (data.length > inputEventLimit) {
    setTransientStatus(`单次输入超过 ${inputEventLimit.toLocaleString('zh-CN')} 个字符，请分段粘贴。`);
    return;
  }
  session.bytesSinceInput = 0;
  session.hadSubstantialOutput = false;
  clearTimeout(session.idleTimer);
  session.idleTimer = null;
  if (session.agentState !== 'running') setSessionAgentState(session, 'running');
  clearSessionUnread(session);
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
    if (session === active) {
      contextUsage?.onTerminalOutput(session);
      scheduleSearchRefresh();
    }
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
  $('term-search-btn').disabled = !active;
  $('term-clear-btn').disabled = !active;
  syncSlidingIndicator(document.querySelector('.views'), { immediate: true });
}

function selectSession(session) {
  active = session;
  const readBtn = $('read-selection');
  if (readBtn) readBtn.hidden = !session?.terminal.hasSelection();
  for (const current of sessions.values()) {
    if (currentViewName === 'terminal' && current.pane.parentElement !== $('terminals')) {
      $('terminals').append(current.pane);
    }
    if (currentViewName === 'terminal') {
      current.pane.hidden = current !== session;
    }
    current.tab.setAttribute('aria-pressed', String(current === session));
  }
  $('terminal-empty').hidden = Boolean(session);
  updateSessionBadge();
  renderSessionStatus(session);

  if (session) {
    clearSessionUnread(session);
    if (session.cwd && !session.operation && !session.collab) {
      activeProject = session.cwd;
      localStorage.setItem('motion-active-project', session.cwd);
      expandedProjects.add(normalizeKey(session.cwd));
      saveTreeExpandState();
    }
  }
  saveOpenSessionsState();
  syncProjectHeaders();
  renderProjectTree();
  contextUsage?.onActiveSessionChanged(session);
  if (session) {
    session.wrapper.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    session.fit.fit();
    if (session.lazy) {
      session.lazyResumeBtn?.focus();
    } else {
      session.terminal.focus();
      terminalSearch.refresh({ scroll: true });
    }
  } else {
    terminalSearch.close();
  }
}

function requestCloseSession(session) {
  if (!session || session.disposed) return;
  if (session.lazy || session.ended || !isConfirmCloseEnabled()) {
    removeSession(session);
    return;
  }
  const dialog = $('confirm-close-dialog');
  if (!dialog) {
    removeSession(session);
    return;
  }
  if (dialog.open) return;
  const titleEl = $('confirm-close-title');
  const msgEl = $('confirm-close-message');
  const cancelBtn = $('confirm-close-cancel');
  const submitBtn = $('confirm-close-submit');
  if (titleEl) titleEl.textContent = `关闭「${session.title}」？`;
  if (msgEl) msgEl.textContent = '该会话仍在运行，关闭将立即终止关联进程。';

  const lifetime = new AbortController();
  const finishClose = (confirmed) => {
    lifetime.abort();
    if (dialog.open) dialog.close();
    if (confirmed && !session.disposed) removeSession(session);
    else active?.terminal.focus();
  };
  submitBtn?.addEventListener('click', () => finishClose(true), { signal: lifetime.signal });
  cancelBtn?.addEventListener('click', () => finishClose(false), { signal: lifetime.signal });
  dialog.addEventListener('close', () => {
    lifetime.abort();
    active?.terminal.focus();
  }, { once: true });
  dialog.showModal();
  (submitBtn || cancelBtn)?.focus();
}

function requestCloseOtherSessions(keepSession) {
  if (!keepSession || keepSession.disposed) return;
  const others = Array.from(sessions.values()).filter((s) => s !== keepSession && !s.disposed);
  if (!others.length) return;
  const running = others.filter((s) => !s.ended && !s.lazy);
  if (!running.length || !isConfirmCloseEnabled()) {
    for (const other of others) removeSession(other);
    return;
  }
  if (others.length === 1 && running.length === 1) {
    requestCloseSession(running[0]);
    return;
  }
  const dialog = $('confirm-close-dialog');
  if (!dialog) {
    for (const other of others) removeSession(other);
    return;
  }
  if (dialog.open) return;
  const titleEl = $('confirm-close-title');
  const msgEl = $('confirm-close-message');
  const cancelBtn = $('confirm-close-cancel');
  const submitBtn = $('confirm-close-submit');
  if (titleEl) titleEl.textContent = `关闭其他 ${others.length} 个标签？`;
  if (msgEl) msgEl.textContent = `其中有 ${running.length} 个会话仍在运行，关闭将立即终止关联进程。`;

  const lifetime = new AbortController();
  const finishClose = (confirmed) => {
    lifetime.abort();
    if (dialog.open) dialog.close();
    if (confirmed) {
      for (const other of others) {
        if (!other.disposed) removeSession(other);
      }
      if (!keepSession.disposed && active !== keepSession) {
        selectSession(keepSession);
      }
    } else {
      active?.terminal.focus();
    }
  };
  submitBtn?.addEventListener('click', () => finishClose(true), { signal: lifetime.signal });
  cancelBtn?.addEventListener('click', () => finishClose(false), { signal: lifetime.signal });
  dialog.addEventListener('close', () => {
    lifetime.abort();
    active?.terminal.focus();
  }, { once: true });
  dialog.showModal();
  (submitBtn || cancelBtn)?.focus();
}

function ensureTabContextMenuBound() {
  const menu = $('tab-context-menu');
  if (!menu || tabContextMenuBound) return;
  tabContextMenuBound = true;
  menu.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-tab-action]');
    if (!btn || btn.disabled || !contextMenuTabSession) return;
    const session = contextMenuTabSession;
    const action = btn.dataset.tabAction;
    try { menu.hidePopover(); } catch { /* already closed */ }
    if (session.disposed) return;

    if (action === 'rename') {
      beginRenameTab(session);
    } else if (action === 'restart') {
      selectSession(session);
      restartActiveSession();
    } else if (action === 'copy-cwd') {
      if (!session.cwd) return;
      try {
        await navigator.clipboard.writeText(session.cwd);
        showMotionToast('已复制工作目录', { tone: 'success' });
      } catch {
        showMotionToast('复制工作目录失败', { tone: 'error' });
      }
    } else if (action === 'handoff') {
      openHandoffMenu(session);
    } else if (action === 'close-others') {
      requestCloseOtherSessions(session);
    } else if (action === 'close') {
      requestCloseSession(session);
    }
  });
}

function openTabContextMenu(session, event) {
  const menu = $('tab-context-menu');
  if (!menu || !session || session.disposed) return;
  ensureTabContextMenuBound();
  contextMenuTabSession = session;

  const setDisabled = (action, disabled) => {
    const btn = menu.querySelector(`[data-tab-action="${action}"]`);
    if (btn) btn.disabled = Boolean(disabled);
  };
  setDisabled('rename', session.renaming);
  setDisabled('restart', !session.ended || Boolean(session.operation && session.exitCode === 0));
  setDisabled('copy-cwd', !session.cwd);
  setDisabled('handoff', !HANDOFF_SOURCES.includes(session.target));
  setDisabled('close-others', sessions.size <= 1);
  setDisabled('close', session.closeBtn?.disabled);

  contextMenuPoint = { x: event.clientX, y: event.clientY };
  menu.showPopover();
  const maxLeft = Math.max(8, innerWidth - menu.offsetWidth - 8);
  const maxTop = Math.max(8, innerHeight - menu.offsetHeight - 8);
  menu.style.left = Math.max(8, Math.min(event.clientX, maxLeft)) + 'px';
  menu.style.top = Math.max(8, Math.min(event.clientY, maxTop)) + 'px';
}

function openHandoffMenu(session) {
  const menu = $('handoff-menu');
  if (!menu || session.disposed) return;
  menu.replaceChildren();
  const targets = catalog.filter((item) => item.installed && item.id !== session.target);
  for (const cli of targets) {
    const item = button('', () => {
      try { menu.hidePopover(); } catch { /* already closed */ }
      handoffSession(session, cli);
    });
    item.className = 'popover-item';
    item.setAttribute('role', 'menuitem');
    const left = document.createElement('span');
    left.className = 'popover-item-left';
    const mark = textSpan('', cli.mark);
    mark.style.color = cli.color;
    mark.style.fontFamily = 'var(--mono)';
    left.append(mark, textSpan('', cli.name));
    item.append(left);
    menu.append(item);
  }
  if (!targets.length) {
    const empty = button('没有其他已安装的 CLI', () => {});
    empty.className = 'popover-item';
    empty.disabled = true;
    menu.append(empty);
  }

  menu.showPopover();
  const maxLeft = Math.max(8, innerWidth - menu.offsetWidth - 8);
  const maxTop = Math.max(8, innerHeight - menu.offsetHeight - 8);
  menu.style.left = Math.max(8, Math.min(contextMenuPoint.x, maxLeft)) + 'px';
  menu.style.top = Math.max(8, Math.min(contextMenuPoint.y, maxTop)) + 'px';
  menu.querySelector('button:not(:disabled)')?.focus();
}

async function handoffSession(session, cli) {
  const source = getCliById(session.target);
  setTransientStatus(`正在整理 ${session.title} 的对话记录…`);
  let exported;
  try {
    exported = await window.motion.exportHandoff({
      sessionId: session.id,
      cliId: session.target,
      cwd: session.cwd || '',
      resumeId: session.resumeId || null,
      startedAtMs: session.startedAtMs || Date.now(),
      mode: session.mode || null,
    });
  } catch (error) {
    showMotionToast(typeof error === 'string' ? error : '对话记录导出失败。', { tone: 'error' });
    return;
  }
  const opened = await openSession(cli.id, `${cli.name} · 接力自 ${source?.name || session.target}`, {
    cwd: session.cwd,
    mode: 'new',
    handoffPath: exported.path,
  });
  if (!opened) return;
  const omitted = exported.omittedCount ? `，省略了较早的 ${exported.omittedCount} 条` : '';
  showMotionToast(`已交给 ${cli.name}：${exported.messageCount} 条消息${omitted}`, { tone: 'success' });
}

function removeSession(session) {
  if (!session || session.disposed) return;
  const listBefore = Array.from(sessions.values());
  const oldIndex = listBefore.indexOf(session);

  clearTimeout(session.idleTimer);
  session.idleTimer = null;
  session.disposed = true;
  if (contextMenuTabSession === session) contextMenuTabSession = null;
  session.outputQueue.length = 0;
  if (!session.lazy) {
    window.motion.close(session.id);
  }
  sessions.delete(session.id);
  contextUsage?.onSessionRemoved(session);
  session.terminal.dispose();
  session.pane.remove();

  if (motionPreference.matches) {
    session.wrapper.remove();
  } else {
    session.wrapper.classList.remove('is-entering');
    session.wrapper.classList.add('is-closing');
    session.wrapper.style.pointerEvents = 'none';
    let removed = false;
    const finishRemove = () => {
      if (removed) return;
      removed = true;
      session.wrapper.remove();
    };
    session.wrapper.addEventListener('animationend', finishRemove, { once: true });
    session.wrapper.addEventListener('transitionend', finishRemove, { once: true });
    setTimeout(finishRemove, 160);
  }

  const remaining = Array.from(sessions.values());
  const nextActive = session === active
    ? remaining[Math.min(Math.max(oldIndex, 0), remaining.length - 1)]
    : active;
  selectSession(nextActive);
  if (session.operation && !session.ended) refreshCatalog();
  if (session.collab) window.collabUI?.onSessionStateChanged(session);
  if (!active && currentViewName === 'terminal') $('new-conv-btn').focus();
}

function beginRenameTab(session) {
  if (!session || session.renaming || session.disposed) return;
  session.renaming = true;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'session-rename-input';
  input.value = session.title;
  input.maxLength = 32;
  input.setAttribute('aria-label', '重命名会话');

  const finish = (commit, restoreFocus = true) => {
    if (!session.renaming) return;
    session.renaming = false;
    const nextTitle = input.value.trim();
    if (commit && nextTitle) {
      session.title = nextTitle;
      session.tab.title = `${nextTitle} · ${session.cwd}`;
      session.titleEl.textContent = nextTitle;
      session.closeBtn.setAttribute('aria-label', `关闭 ${nextTitle} 会话`);
      saveOpenSessionsState();
      renderProjectTree();
      updateStatusBar();
    }
    input.replaceWith(session.tab);
    if (restoreFocus && active === session) session.terminal.focus();
  };

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      finish(true, true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finish(false, true);
    }
  });
  input.addEventListener('blur', () => finish(true, false));

  session.tab.replaceWith(input);
  input.focus();
  input.select();
}

async function startSessionProcess(session) {
  session.invalidDirectory = false;
  session.ended = false;
  session.exitCode = null;
  session.bytesSinceInput = 0;
  session.hadSubstantialOutput = false;
  session.oscTail = '';
  clearTimeout(session.idleTimer);
  session.idleTimer = null;
  session.terminal.options.disableStdin = false;
  session.agentState = 'running';
  session.status = '正在启动终端…';
  session.closeBtn.disabled = true;
  syncSessionRowState(session);
  if (session === active) renderSessionStatus(session);

  let result;
  try {
    result = await window.motion.start({
      id: session.id,
      target: session.target,
      cliId: session.cliId,
      operation: session.operation,
      shellId: session.shellId,
      mode: session.mode,
      model: session.model,
      effort: session.effort,
      resumeId: session.resumeId,
      handoffPath: session.handoffPath || null,
      collabPromptPath: session.collabPromptPath || null,
      cwd: session.cwd,
      cols: session.terminal.cols,
      rows: session.terminal.rows,
    });
  } catch {
    result = { error: '终端服务暂时不可用。' };
  }
  // The handoff/collab prompt only belongs to the first launch; a restart starts a normal session.
  if (!result.error) {
    session.handoffPath = '';
    session.collabPromptPath = '';
  }
  if (session.disposed) {
    window.motion.close(session.id);
    return;
  }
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
    session.exitCode = 1;
    session.agentState = 'error';
    session.terminal.options.disableStdin = true;
  }
  syncSessionRowState(session);
  if (session === active) renderSessionStatus(session);
  syncProjectHeaders();
  renderProjectTree();
  if (session === active && !session.disposed) {
    contextUsage?.onSessionStateChanged(session);
  }
}

async function restartActiveSession(options = {}) {
  if (!active || !active.ended) return;
  if (active.operation && active.exitCode === 0) return;
  const session = active;
  if (options.configure && ['pi', 'antigravity'].includes(session.target)) {
    const choice = await chooseLaunch(session.target, session.cwd, session);
    if (!choice || session.disposed || !session.ended) return;
    Object.assign(session, choice);
  }
  const oldId = session.id;
  window.motion.close(oldId);
  sessions.delete(oldId);
  const newId = ++sessionCounter;
  session.id = newId;
  session.outputQueue.length = 0;
  session.writing = false;
  session.acknowledgedOutput = 0;
  session.acknowledgedToMain = 0;
  session.startedAtMs = Date.now();
  session.contextUsage = null;
  delete session._usageState;
  sessions.set(newId, session);
  session.terminal.writeln('\r\n\x1b[90m── 会话已重启 ──\x1b[0m');
  await startSessionProcess(session);
  contextUsage?.onActiveSessionChanged(session);
  if (active === session) session.terminal.focus();
}

function openDefaultShell(cwd) {
  const defaultShell = availableShells[0] || { id: 'powershell', label: 'PowerShell' };
  return openSession('shell', defaultShell.label, { shellId: defaultShell.id, cwd: cwd || activeProject || homeDir });
}

function createLazyOverlay(session) {
  const overlay = document.createElement('div');
  overlay.className = 'lazy-session-overlay';

  const card = document.createElement('div');
  card.className = 'lazy-session-card';

  const cli = getCliById(session.target) || (typeof CLI_FALLBACK_META !== 'undefined' ? CLI_FALLBACK_META[session.target] : null);
  const head = document.createElement('div');
  head.className = 'lazy-session-head';
  const mark = textSpan('lazy-session-mark', cli?.mark || '›_');
  if (cli?.color) mark.style.setProperty('--item-color', cli.color);
  const titleEl = textSpan('lazy-session-title', session.title);
  head.append(mark, titleEl);

  const pathEl = textSpan('lazy-session-path mono', session.cwd || homeDir || '~');
  pathEl.title = session.cwd || '';

  const btnLabel = session.target === 'shell' ? '启动终端' : '继续对话';
  const resumeBtn = button(btnLabel, () => activateLazySession(session));
  resumeBtn.className = 'button primary lazy-resume-btn';
  session.lazyResumeBtn = resumeBtn;

  card.append(head, pathEl, resumeBtn);
  overlay.append(card);
  session.lazyOverlay = overlay;
  session.pane.append(overlay);
}

async function activateLazySession(session) {
  if (!session || session.disposed || !session.lazy || session.activating) return;
  session.activating = true;
  session.lazy = false;
  session.startedAtMs = Date.now();
  session.lazyOverlay?.remove();
  session.lazyOverlay = null;
  session.lazyResumeBtn = null;
  session.wrapper.dataset.lazy = 'false';
  syncSessionRowState(session);
  saveOpenSessionsState();
  session.fit.fit();
  await startSessionProcess(session);
  session.activating = false;
  if (session === active && !session.disposed) {
    contextUsage?.onActiveSessionChanged(session);
    session.terminal.focus();
  }
}

async function openSession(target, title, options = {}) {
  const isLazy = Boolean(options.lazy);
  const shouldSelect = options.select !== false;
  if (!isLazy && !options.stayInView) setView('terminal');
  if (sessions.size >= maxSessions) {
    if (!isLazy) setTransientStatus(`最多可同时打开 ${maxSessions} 个终端。`);
    return null;
  }

  const sessionCwd = options.cwd || activeProject || homeDir;
  const launchOpts = { ...options };
  if (!isLazy && launchOpts.configure && target !== 'shell' && target !== 'maintenance') {
    const choice = await chooseLaunch(target, sessionCwd, launchOpts);
    if (!choice) return null;
    Object.assign(launchOpts, choice);
  } else if (target === 'pi' || target === 'antigravity') {
    if (launchOpts.model === undefined) {
      launchOpts.model = localStorage.getItem('motion-model-' + target) || '';
    }
    if (launchOpts.effort === undefined) {
      launchOpts.effort = localStorage.getItem('motion-effort-' + target) || '';
    }
  }

  await document.fonts.load('14px "Motion Symbols"', '\ue0b0').catch(() => {});
  const id = ++sessionCounter;
  const shellId = launchOpts.shellId || (target === 'shell' ? availableShells[0]?.id : undefined);

  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  const mountInCollab = Boolean(launchOpts.collab && currentViewName === 'collab' && $('collab-terminal-host'));
  pane.hidden = mountInCollab ? !launchOpts.collabSelect : !shouldSelect;
  (mountInCollab ? $('collab-terminal-host') : $('terminals')).append(pane);

  const termTheme = activeTheme.terminal || activeTheme.theme;
  const terminal = new Terminal({
    cursorBlink: !motionPreference.matches,
    fontFamily: terminalFontFamily(),
    fontSize,
    lineHeight: activeLineHeight.value,
    scrollback: 4000,
    theme: termTheme,
    windowsPty: { backend: 'conpty' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(pane);

  const cli = getCliById(target) || (typeof CLI_FALLBACK_META !== 'undefined' ? CLI_FALLBACK_META[target] : null);
  const wrapper = document.createElement('div');
  wrapper.className = 'session-tab';
  wrapper.dataset.agentState = isLazy ? 'paused' : 'running';
  wrapper.dataset.unread = 'false';
  wrapper.dataset.lazy = String(isLazy);

  const tab = button('', () => {
    const wasLazy = session.lazy;
    selectSession(session);
    if (wasLazy) activateLazySession(session);
  });
  tab.className = 'session-tab-btn';
  tab.title = sessionCwd ? `${title} · ${sessionCwd}` : title;
  const dot = textSpan('conv-dot', '');
  dot.dataset.ended = String(isLazy);
  dot.dataset.agentState = isLazy ? 'paused' : 'running';
  const titleEl = textSpan('session-tab-title', title);
  tab.append(dot);
  if (cli) {
    const mark = textSpan('', cli.mark);
    mark.style.color = cli.color;
    mark.style.fontFamily = 'var(--mono)';
    tab.append(mark);
  }
  tab.append(titleEl);

  const closeBtn = button('', () => requestCloseSession(session));
  closeBtn.className = 'close';
  closeBtn.disabled = !isLazy;
  closeBtn.setAttribute('aria-label', `关闭 ${title} 会话`);
  closeBtn.append(createSvgIcon(ICONS.close, 11));
  wrapper.append(tab, closeBtn);
  if (!isLazy && !motionPreference.matches) {
    wrapper.classList.add('is-entering');
    const clearEntering = () => wrapper.classList.remove('is-entering');
    wrapper.addEventListener('animationend', clearEntering, { once: true });
    setTimeout(clearEntering, 280);
  }
  $('session-list').append(wrapper);

  const session = {
    id,
    target,
    shellId,
    cliId: launchOpts.cliId,
    operation: launchOpts.operation,
    mode: launchOpts.mode || 'new',
    resumeId: launchOpts.resumeId || '',
    resolvedSessionRef: launchOpts.resumeId || '',
    handoffPath: launchOpts.handoffPath || '',
    collabPromptPath: launchOpts.collabPromptPath || '',
    collab: launchOpts.collab || null,
    model: launchOpts.model,
    effort: launchOpts.effort,
    title,
    cwd: sessionCwd,
    startedAtMs: Date.now(),
    contextUsage: null,
    gitBranch: getGitBranch(sessionCwd),
    pane,
    wrapper,
    tab,
    dot,
    titleEl,
    closeBtn,
    terminal,
    fit,
    status: isLazy ? '' : '正在启动终端…',
    agentState: isLazy ? 'paused' : 'running',
    lazy: isLazy,
    activating: false,
    lazyOverlay: null,
    lazyResumeBtn: null,
    unread: false,
    exitCode: null,
    bytesSinceInput: 0,
    hadSubstantialOutput: false,
    idleTimer: null,
    lastNotifyAt: 0,
    oscTail: '',
    outputQueue: [],
    writing: false,
    disposed: false,
    ended: false,
    renaming: false,
    acknowledgedOutput: 0,
    acknowledgedToMain: 0,
  };
  sessions.set(id, session);
  if (isLazy) {
    createLazyOverlay(session);
  }
  if (shouldSelect) {
    selectSession(session);
  } else {
    updateSessionBadge();
    saveOpenSessionsState();
  }

  tab.addEventListener('dblclick', (event) => {
    event.preventDefault();
    beginRenameTab(session);
  });

  wrapper.addEventListener('mousedown', (event) => {
    if (event.button === 1) event.preventDefault();
  });
  wrapper.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      requestCloseSession(session);
    }
  });
  wrapper.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openTabContextMenu(session, event);
  });

  bindTerminalTools(session);

  // Terminal-safe shortcuts: raw Ctrl+W/K/F/B/T ALWAYS pass through to PTY!
  terminal.attachCustomKeyEventHandler((event) => {
    if (event.type !== 'keydown') return true;
    const key = event.key.toLowerCase();
    if (event.key === 'F3' && terminalSearch.isOpen()) return false;
    if (event.ctrlKey && !event.altKey) {
      if (event.shiftKey && key === 'c') {
        const selected = terminal.getSelection();
        if (selected) {
          navigator.clipboard.writeText(selected).then(
            () => terminal.clearSelection(),
            () => setTransientStatus('复制失败。'),
          );
        }
        return false;
      }
      if (event.shiftKey && key === 'v') {
        event.preventDefault();
        pasteClipboard(session);
        return false;
      }
      if (!event.shiftKey && key === 'c' && terminal.hasSelection()) {
        navigator.clipboard.writeText(terminal.getSelection()).then(
          () => terminal.clearSelection(),
          () => setTransientStatus('复制失败。'),
        );
        return false;
      }
      if (event.shiftKey && ['k', 'p', 'f', 'b', 't', 'w'].includes(key)) {
        return false;
      }
      if (['tab', 'pageup', 'pagedown', '=', '+', '-', '0', ','].includes(key) || (key >= '1' && key <= '9')) {
        return false;
      }
    }
    return true;
  });

  terminal.onData((data) => sendInput(session, data));
  terminal.onResize(({ cols, rows }) => {
    if (!session.lazy) window.motion.resize(session.id, cols, rows);
    if (session === active) updateStatusBar();
  });

  if (!isLazy) {
    if (mountInCollab && launchOpts.collabSelect) {
      try { fit.fit(); } catch { /* ignore */ }
    }
    await startSessionProcess(session);
  }
  return session;
}

async function restoreSavedSessions() {
  if (initialSessionsRestored) return;
  initialSessionsRestored = true;
  const saved = loadJson('motion-open-sessions', null);
  const items = Array.isArray(saved?.sessions) ? saved.sessions.slice(0, maxSessions) : [];
  if (!items.length || sessions.size > 0) return;

  const restored = [];
  for (const item of items) {
    if (!item || typeof item.target !== 'string' || !item.target) continue;
    const target = item.target;
    const title = (typeof item.title === 'string' && item.title.trim()) ? item.title.trim() : target;
    const cwd = (typeof item.cwd === 'string' && item.cwd.trim()) ? item.cwd.trim() : (activeProject || homeDir);
    const created = await openSession(target, title, {
      lazy: true,
      select: false,
      cwd,
      shellId: item.shellId || undefined,
      mode: target === 'shell' ? 'new' : (item.resumeId ? 'resume' : (item.mode || 'continue')),
      resumeId: item.resumeId || '',
      model: item.model || undefined,
      effort: item.effort || undefined,
    });
    if (created) restored.push(created);
  }

  if (restored.length) {
    const idx = Number.isInteger(saved?.activeIndex)
      ? Math.max(0, Math.min(restored.length - 1, saved.activeIndex))
      : 0;
    selectSession(restored[idx]);
  }
}

function scheduleHistoryRefresh(delayMs = 1200) {
  clearTimeout(historyRefreshTimer);
  historyRefreshTimer = setTimeout(async () => {
    historyRefreshTimer = null;
    try {
      const historyInfo = await window.motion.history();
      if (historyInfo && Array.isArray(historyInfo.conversations)) {
        historyConversations = historyInfo.conversations;
        discoveredProjects = Array.isArray(historyInfo.discoveredProjects) ? historyInfo.discoveredProjects : [];
        renderProjectTree();
      }
    } catch { /* ignore transient history scan errors */ }
  }, delayMs);
}

window.motion.onData((id, data, bytes) => {
  const session = sessions.get(id);
  if (!session || session.disposed) return;

  const { attention, visibleBytes } = inspectPtySignals(session, data);
  if (attention) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
    setSessionAgentState(session, 'attention');
    maybeNotifySession(session, 'attention', attention);
  } else if (visibleBytes > 0) {
    session.bytesSinceInput += visibleBytes;
    if (session.bytesSinceInput >= substantialOutputThreshold) {
      session.hadSubstantialOutput = true;
    }
    if (session.agentState !== 'running') setSessionAgentState(session, 'running');
    clearTimeout(session.idleTimer);
    if (session.target !== 'shell' && !session.operation && !session.ended) {
      session.idleTimer = setTimeout(() => {
        session.idleTimer = null;
        if (!session.ended && !session.disposed && session.hadSubstantialOutput) {
          setSessionAgentState(session, 'idle');
          maybeNotifySession(session, 'idle');
          scheduleHistoryRefresh(1200);
        }
        if (session === active && !session.disposed) {
          contextUsage?.onSessionIdle(session);
        }
      }, idleTurnDelayMs);
    }
  }

  session.outputQueue.push({ data, bytes });
  pumpOutput(session);
});

window.motion.onExit(async (id, code) => {
  const session = sessions.get(id);
  if (!session) return;
  clearTimeout(session.idleTimer);
  session.idleTimer = null;
  session.ended = true;
  session.exitCode = code;
  session.terminal.options.disableStdin = true;
  const nextState = code === 0 ? 'done' : 'error';
  session.agentState = nextState;
  session.status = code === 0 ? '进程已正常结束' : `进程已退出 · ${code}`;
  syncSessionRowState(session);

  if (session.operation) {
    session.status = code === 0 ? '命令已完成，正在检测本机版本…' : `命令失败（退出码 ${code}），可点击重启重试。`;
    if (session === active) renderSessionStatus(session);
    resetVersionChecks(session.cliId ? [session.cliId] : undefined);
    await catalogPending;
    await refreshCatalog();
    if (session.disposed) return;
    if (code === 0) {
      const cli = getCliById(session.cliId);
      session.status = catalogState !== 'ready' || !cli?.installed
        ? '命令已完成，尚未确认本机安装状态。'
        : `命令已完成 · 本机 ${cli.name} ${cli.version || '版本未知'}`;
    }
  }

  if (session === active) renderSessionStatus(session);
  maybeNotifySession(session, nextState, { code });
  renderProjectTree();
  updateStatusBar();
  contextUsage?.onSessionStateChanged(session);
  if (!session.operation && session.target !== 'shell') {
    scheduleHistoryRefresh(600);
  }
});

if (typeof window.motion?.onFocusSession === 'function') {
  window.motion.onFocusSession((payload) => {
    const targetId = typeof payload === 'object' ? payload?.sessionId : payload;
    const session = sessions.get(targetId);
    if (session && !session.disposed) {
      setView('terminal');
      selectSession(session);
    }
  });
}

window.addEventListener('focus', () => {
  if (active && !$('terminal').hidden) clearSessionUnread(active);
});

new ResizeObserver(() => {
  if (!$('terminal').hidden && !$('workspace').classList.contains('is-resizing')) {
    active?.fit.fit();
  }
}).observe($('terminals'));

/* Command Palette */
const commandPalette = createCommandPalette({
  dialog: $('command-palette'),
  input: $('palette-input'),
  list: $('palette-list'),
  closeBtn: $('palette-close'),
  onClose: ({ executed }) => {
    if (!executed && !$('terminal').hidden) active?.terminal.focus();
  },
  getItems: (query) => {
    const items = [];

    if (sessions.size > 0) {
      for (const session of sessions.values()) {
        const cli = getCliById(session.target);
        const stateText = AGENT_STATE_LABELS[session.agentState] || (session.ended ? '已退出' : '运行中');
        items.push({
          group: '已打开标签',
          label: session.title,
          sub: `${stateText} · ${shortDirName(session.cwd)}`,
          glyph: cli?.mark || '›_',
          color: cli?.color,
          keywords: `tab session switch open ${session.title} ${session.cwd} ${session.target}`,
          run: () => {
            setView('terminal');
            selectSession(session);
          },
        });
      }
    }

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
        run: () => showProject(project.path),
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
        shortcut: shell === shells[0] ? 'Ctrl⇧T' : undefined,
        glyph: '›_',
        keywords: `shell terminal ${shell.id} ${shell.shortLabel}`,
        run: () => openSession('shell', shell.label, { shellId: shell.id, cwd: activeProject || homeDir }),
      });
    }

    items.push({
      group: '终端主题',
      label: '切换主题：跟随系统',
      glyph: '◐',
      keywords: 'theme system auto light dark',
      run: () => {
        selectedThemeId = 'system';
        localStorage.setItem('motion-theme', 'system');
        applyAppearance();
      },
    });
    for (const theme of TERMINAL_THEMES) {
      items.push({
        group: '终端主题',
        label: `切换主题：${theme.name}`,
        glyph: '◐',
        color: theme.accent,
        keywords: `theme color ${theme.id} ${theme.name} ${theme.mode || ''}`,
        run: () => {
          selectedThemeId = theme.id;
          localStorage.setItem('motion-theme', theme.id);
          applyAppearance();
        },
      });
    }
    items.push(
      {
        group: '终端主题',
        label: '切换液态玻璃',
        sub: selectedMaterial === 'glass' ? '当前已启用' : '启用磨砂与原生 Mica 材质',
        glyph: '◇',
        keywords: 'material glass liquid mica blur 液态玻璃 材质',
        run: () => {
          setMaterialMode('glass');
          showMotionToast('已切换为液态玻璃材质', { tone: 'info' });
        },
      },
      {
        group: '终端主题',
        label: '切换经典纯色',
        sub: selectedMaterial === 'solid' ? '当前已启用' : '使用高对比度经典纯色界面',
        glyph: '◼',
        keywords: 'material solid classic opaque 经典纯色 材质',
        run: () => {
          setMaterialMode('solid');
          showMotionToast('已切换为经典纯色材质', { tone: 'info' });
        },
      },
    );

    items.push(
      {
        group: '工作区操作',
        label: '新建项目…',
        glyph: '+',
        keywords: 'new init project git',
        run: () => openProjectDialog('init'),
      },
      {
        group: '工作区操作',
        label: '克隆 Git 仓库…',
        glyph: '↓',
        keywords: 'clone repo github git',
        run: () => openProjectDialog('clone'),
      },
      {
        group: '工作区操作',
        label: '打开已有项目目录…',
        glyph: '⌂',
        keywords: 'add open project folder directory',
        run: pickAndAddProject,
      },
      {
        group: '工作区操作',
        label: '切换项目 Git 分支…',
        glyph: '⎇',
        keywords: 'git branch switch checkout',
        run: () => chooseLaunch(null, activeProject || homeDir),
      },
      {
        group: '工作区操作',
        label: '打开工作台设置',
        shortcut: 'Ctrl ,',
        glyph: '⚙',
        keywords: 'settings preferences theme font',
        run: openSettingsView,
      },
      {
        group: '工作区操作',
        label: '打开 CLI 启动台',
        glyph: '◈',
        keywords: 'launchpad cli install update',
        run: () => {
          setView('launchpad');
          refreshCatalog();
        },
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
        label: '打开多 CLI 协同工作区',
        glyph: '❖',
        keywords: 'collab multi cli swarm team leader worker',
        run: () => setView('collab'),
      },
      {
        group: '工作区操作',
        label: '新建多 CLI 协同任务…',
        glyph: '+',
        keywords: 'new collab multi cli task worktree',
        run: () => window.collabUI?.openCreateDialog(),
      },
      {
        group: '工作区操作',
        label: '切换侧栏显示',
        shortcut: 'Ctrl⇧B',
        glyph: '◫',
        keywords: 'sidebar toggle',
        run: toggleSidebar,
      },
      {
        group: '工作区操作',
        label: '刷新项目与历史对话',
        glyph: '↻',
        keywords: 'refresh reload history projects',
        run: refreshWorkspaceData,
      },
      {
        group: '工作区操作',
        label: isNotificationsEnabled() ? '关闭桌面完成通知' : '开启桌面完成通知',
        glyph: '🔔',
        keywords: 'notify notification toggle desktop alert',
        run: () => {
          const next = !isNotificationsEnabled();
          localStorage.setItem('motion-notifications', next ? '1' : '0');
          syncPreferenceCheckboxes();
          setTransientStatus(next ? '已开启桌面通知。' : '已关闭桌面通知。', 2200);
        },
      },
      {
        group: '工作区操作',
        label: '放大终端字号',
        shortcut: 'Ctrl =',
        glyph: 'A+',
        keywords: 'font zoom increase larger',
        run: () => setFontSize(fontSize + 1),
      },
      {
        group: '工作区操作',
        label: '缩小终端字号',
        shortcut: 'Ctrl -',
        glyph: 'A-',
        keywords: 'font zoom decrease smaller',
        run: () => setFontSize(fontSize - 1),
      },
      {
        group: '工作区操作',
        label: '重置终端字号 (14px)',
        shortcut: 'Ctrl 0',
        glyph: 'A0',
        keywords: 'font zoom reset default',
        run: () => setFontSize(14),
      },
    );

    if (active) {
      items.push(
        {
          group: '当前终端',
          label: '搜索终端内容',
          shortcut: 'Ctrl⇧F',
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
            terminalSearch.refresh({ scroll: false });
            active?.terminal.focus();
          },
        },
        {
          group: '当前终端',
          label: '重命名当前标签',
          glyph: '✎',
          keywords: 'rename tab title',
          run: () => {
            setView('terminal');
            beginRenameTab(active);
          },
        },
        {
          group: '当前终端',
          label: '关闭当前会话',
          shortcut: 'Ctrl⇧W',
          glyph: '×',
          keywords: 'close tab kill session',
          run: () => requestCloseSession(active),
        },
      );
      if (active.ended && (!active.operation || active.exitCode !== 0)) {
        items.push({
          group: '当前终端',
          label: '重启当前会话',
          glyph: '↻',
          keywords: 'restart relaunch session',
          run: () => {
            setView('terminal');
            restartActiveSession();
          },
        });
      }
    }
    return items;
  },
});

/* Data Loading */
let catalogPending;
function refreshCatalog(forceVersionCheck = false) {
  if (forceVersionCheck) resetVersionChecks();
  if (!catalogPending) catalogPending = loadCatalog().finally(() => { catalogPending = undefined; });
  return catalogPending;
}

async function loadCatalog() {
  const refresh = $('refresh-catalog');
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
  contextUsage?.renderCapsule(active);
  window.collabUI?.onCatalogUpdated();

  checkPublicVersions();
  renderVersionList();
  if (!initialViewResolved) {
    initialViewResolved = true;
    setView('terminal');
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
    activeProject = savedProjects[0]?.path || discoveredProjects[0]?.path || '';
  }
  if (!initialExpandedResolved && activeProject) {
    initialExpandedResolved = true;
    const activeKey = normalizeKey(activeProject);
    if (!hasSavedExpandedProjects) {
      expandedProjects.add(activeKey);
    }
    if (!hasSavedExpandedHistory) {
      expandedHistoryProjects.add(activeKey);
    }
    saveTreeExpandState();
  }

  syncProjectHeaders();
  renderNewConvPopover();
  renderEmptyStateActions();
  renderProjectTree();
  await restoreSavedSessions();
  await refreshGitBranches();
}

window.addEventListener('beforeunload', () => {
  saveTreeExpandState();
  saveOpenSessionsState();
});

/* Global Keyboard Shortcuts */
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (document.querySelector('.work-dialog[open]')) return;

  const key = event.key.toLowerCase();
  const inXterm = Boolean(event.target?.classList?.contains('xterm-helper-textarea'));
  const inTextInput = Boolean(event.target?.matches?.('input, textarea:not(.xterm-helper-textarea), [contenteditable="true"]'));

  if (event.key === 'F3' && terminalSearch.isOpen()) {
    event.preventDefault();
    terminalSearch.step(event.shiftKey ? -1 : 1);
    return;
  }

  if (event.ctrlKey && !event.altKey) {
    // Command Palette: Ctrl+Shift+K / Ctrl+Shift+P everywhere, or plain Ctrl+K outside xterm/inputs
    if ((event.shiftKey && (key === 'k' || key === 'p'))
      || (!event.shiftKey && key === 'k' && !inXterm && !inTextInput)) {
      event.preventDefault();
      if (commandPalette.isOpen()) commandPalette.close();
      else commandPalette.open();
      return;
    }

    if (commandPalette.isOpen()) return;

    // Sidebar toggle: Ctrl+Shift+B everywhere, or plain Ctrl+B outside xterm/inputs
    if ((event.shiftKey && key === 'b') || (!event.shiftKey && key === 'b' && !inXterm && !inTextInput)) {
      event.preventDefault();
      toggleSidebar();
      return;
    }

    if (inTextInput) return;

    // Settings: Ctrl+,
    if (!event.shiftKey && key === ',') {
      event.preventDefault();
      openSettingsView();
      return;
    }

    // Zoom: works across all views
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

    // Terminal-safe Ctrl+Shift shortcuts (never conflict with raw Ctrl+W/F/T inside PTY)
    if (event.shiftKey && key === 'f') {
      if (active) {
        event.preventDefault();
        setView('terminal');
        terminalSearch.open();
      }
      return;
    }
    if (event.shiftKey && key === 't') {
      event.preventDefault();
      openDefaultShell();
      return;
    }
    if (event.shiftKey && key === 'w' && active) {
      event.preventDefault();
      requestCloseSession(active);
      return;
    }

    // Tab navigation: works across views
    if ((key === 'tab' || key === 'pageup' || key === 'pagedown') && sessions.size > 1) {
      event.preventDefault();
      const list = Array.from(sessions.values());
      const idx = Math.max(0, list.indexOf(active));
      const step = key === 'pageup' ? -1 : key === 'pagedown' ? 1 : (event.shiftKey ? -1 : 1);
      const next = list[(idx + step + list.length) % list.length];
      setView('terminal');
      selectSession(next);
      return;
    }
    if (!event.shiftKey && key >= '1' && key <= '9' && sessions.size > 0) {
      const list = Array.from(sessions.values());
      const target = key === '9' ? list.at(-1) : list[Number(key) - 1];
      if (target) {
        event.preventDefault();
        setView('terminal');
        selectSession(target);
      }
      return;
    }
  }
});

/* Event Bindings */
$('toggle-sidebar').addEventListener('click', toggleSidebar);
if ($('read-selection')) {
  $('read-selection').onclick = () => {
    if (active) showReader(active, active.terminal.getSelection());
  };
}
$('open-palette').addEventListener('click', () => commandPalette.open());
$('terminal-view').addEventListener('click', () => setView('terminal'));
$('collab-view')?.addEventListener('click', () => setView('collab'));
$('launchpad-view').addEventListener('click', () => {
  setView('launchpad');
  refreshCatalog();
});
$('add-project').addEventListener('click', () => openProjectDialog('init'));
$('empty-pick-project').addEventListener('click', pickAndAddProject);
$('launchpad-pick-project').addEventListener('click', pickAndAddProject);
$('refresh-workspace').addEventListener('click', refreshWorkspaceData);
$('refresh-catalog').addEventListener('click', () => refreshCatalog(true));
$('restart-session').addEventListener('click', (event) => restartActiveSession({ configure: event.shiftKey }));
$('choose-session-directory').addEventListener('click', async () => {
  const session = active;
  if (!session?.ended || !session.invalidDirectory) return;
  try {
    const result = await window.motion.pickDirectory(session.cwd);
    if (!result?.path || result.canceled || active !== session || !session.ended || session.disposed) return;
    session.cwd = result.path;
    setActiveProject(result.path);
    await restartActiveSession();
  } catch { /* ignore */ }
});

$('sidebar-filter').addEventListener('input', (event) => {
  sidebarFilter = event.target.value;
  renderProjectTree();
});
$('sidebar-filter').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    if ($('sidebar-filter').value) {
      $('sidebar-filter').value = '';
      sidebarFilter = '';
      renderProjectTree();
    } else if (!$('terminal').hidden) {
      active?.terminal.focus();
    }
  }
});

document.querySelectorAll('.filter-pill').forEach((btn) => {
  btn.addEventListener('click', () => {
    launchpadFilter = btn.dataset.filter;
    updateLaunchpadFilterButtons();
    renderLaunchpad();
  });
});

/* Hydration */
async function hydrateAppInfo() {
  if (typeof window.motion?.appInfo !== 'function') return;
  try {
    const info = await window.motion.appInfo();
    if (!info?.version) return;
    const label = `v${info.version}`;
    const brandVer = $('brand-version');
    if (brandVer) {
      brandVer.textContent = label;
      brandVer.hidden = false;
      brandVer.title = `${info.name || 'Terminal Motion'} ${label}`;
    }
    const settingsVer = $('settings-app-version');
    if (settingsVer) settingsVer.textContent = label;
    const settingsMeta = $('settings-app-meta');
    if (settingsMeta) {
      const arch = info.arch === 'x86_64' ? 'x64' : (info.arch || 'x64');
      settingsMeta.textContent = `Tauri 2 + Rust 原生 ConPTY · Windows ${arch}`;
    }
  } catch { /* ignore */ }
}

initWorkspaceUI();
initSidebarResizer();
syncSidebarState();
applyAppearance();
initGlassSheen();
initSlidingIndicators();
updateSessionBadge();
hydrateAppInfo();
window.collabUI?.init({
  getCatalog: () => catalog,
  getActiveProject: () => activeProject,
  getHomeDir: () => homeDir,
  pickDirectory: (defaultPath) => window.motion.pickDirectory(defaultPath || ''),
  openSession,
  sendInput: (session, text) => sendInput(session, text),
  getSession: (taskId, memberId) => {
    for (const s of sessions.values()) {
      if (!s.disposed && s.collab?.taskId === taskId && s.collab?.memberId === memberId) {
        return s;
      }
    }
    return null;
  },
  getSessionsForTask: (taskId) => Array.from(sessions.values()).filter((s) => !s.disposed && s.collab?.taskId === taskId),
  selectInTerminalView: (session) => {
    if (!session || session.disposed) return;
    setView('terminal');
    selectSession(session);
  },
  fitSession: (session) => {
    if (!session || session.disposed) return;
    try { session.fit.fit(); } catch { /* ignore */ }
  },
  clearSession: (session) => {
    if (!session || session.disposed) return;
    session.terminal.clear();
    session.terminal.focus();
  },
  closeSession: (session) => removeSession(session),
  toast: (message, opts) => showMotionToast(message, opts),
  setView,
  getCurrentView: () => currentViewName,
  shortDirName,
});
refreshWorkspaceData();
refreshCatalog();
