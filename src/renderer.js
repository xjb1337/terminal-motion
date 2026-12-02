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
const MATERIALS = typeof window.MATERIAL_MODES !== 'undefined'
  ? window.MATERIAL_MODES
  : [
    { id: 'acrylic', label: '亚克力通透' },
    { id: 'mica', label: 'Mica 轻玻璃' },
    { id: 'solid', label: '经典纯色' },
  ];
const TAB_LAYOUTS = typeof window.TAB_LAYOUT_MODES !== 'undefined'
  ? window.TAB_LAYOUT_MODES
  : [
    { id: 'top', label: '顶部标签' },
    { id: 'sidebar', label: '侧边标签' },
  ];
const CURSOR_STYLE_OPTIONS = typeof window.CURSOR_STYLES !== 'undefined'
  ? window.CURSOR_STYLES
  : [
    { id: 'block', label: '方块' },
    { id: 'bar', label: '竖线' },
    { id: 'underline', label: '下划线' },
  ];
const SMOOTH_CURSOR_OPTIONS = typeof window.SMOOTH_CURSOR_MODES !== 'undefined'
  ? window.SMOOTH_CURSOR_MODES
  : [
    { id: 'off', label: '关闭' },
    { id: 'smooth', label: '平滑 (90ms)' },
  ];

function normalizeMaterialMode(raw) {
  if (raw === 'solid' || raw === 'mica' || raw === 'acrylic') return raw;
  if (raw === 'glass') return 'acrylic';
  return 'acrylic';
}

function clampBgOpacity(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return 78;
  return Math.round(Math.max(45, Math.min(100, num)));
}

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
let selectedThemeId = localStorage.getItem('motion-theme') || 'nebula-dark';
let selectedMaterial = normalizeMaterialMode(localStorage.getItem('motion-material'));
let bgOpacity = clampBgOpacity(localStorage.getItem('motion-bg-opacity') ?? 78);
let tabLayoutMode = localStorage.getItem('motion-tab-layout') === 'sidebar' ? 'sidebar' : 'top';
let smoothCursorMode = localStorage.getItem('motion-smooth-cursor') === 'off' ? 'off' : 'smooth';
let cursorStyle = ['block', 'bar', 'underline'].includes(localStorage.getItem('motion-cursor-style'))
  ? localStorage.getItem('motion-cursor-style')
  : 'block';
let cursorBlink = localStorage.getItem('motion-cursor-blink') !== '0';
document.documentElement.dataset.material = selectedMaterial;
document.documentElement.dataset.tabLayout = tabLayoutMode;
let activeTheme = resolveActiveTheme(selectedThemeId);
let activeLineHeight = LINE_HEIGHTS.find((l) => l.id === localStorage.getItem('motion-line-height')) || LINE_HEIGHTS[1];
let activeSettingsSection = 'appearance';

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

function createSvgIcon(iconOrPaths, size = 13, { filled = false, className = '' } = {}) {
  if (typeof iconOrPaths === 'string' && window.MotionIcons) {
    return window.MotionIcons.createIcon(iconOrPaths, size, { filled, className });
  }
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
  for (const d of iconOrPaths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

const ICONS = {
  chevron: 'chevronDown',
  folder: 'folder',
  branch: 'branch',
  plus: 'plus',
  star: 'star',
  close: 'close',
  sliders: 'sliders',
};

function createBrandNode(target, { cli = null, shellId = '', size = 13, color = '', variant = 'plain', className = 'conv-glyph' } = {}) {
  if (window.MotionIcons) {
    return window.MotionIcons.createBrandBadge(target, { cli, shellId, size, color, variant, className });
  }
  const el = textSpan(className, cli?.mark || '›_');
  if (color || cli?.color) el.style.setProperty('--item-color', color || cli.color);
  return el;
}

window.MotionIcons?.hydrateStaticIcons?.();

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
  window.WorkspaceDrawer?.onContextChanged?.();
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
  const prevSaved = savedProjects.find((item) => normalizeKey(item.path) === key) || null;
  const prevActive = activeProject;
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
  showMotionToast(`已从侧栏隐藏「${shortDirName(dirPath)}」`, {
    tone: 'info',
    duration: 4500,
    actionLabel: '撤销',
    onAction: () => {
      hiddenProjects.delete(key);
      if (prevSaved && !savedProjects.some((item) => normalizeKey(item.path) === key)) {
        savedProjects.unshift(prevSaved);
      }
      if (prevActive && normalizeKey(prevActive) === key) {
        activeProject = prevActive;
        localStorage.setItem('motion-active-project', activeProject);
      }
      saveProjectsState();
      syncProjectHeaders();
      renderProjectTree();
    },
  });
}

let projectContextMenuBound = false;
let contextMenuProject = null;

function ensureProjectContextMenuBound() {
  const menu = $('project-context-menu');
  if (!menu || projectContextMenuBound) return;
  projectContextMenuBound = true;
  menu.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-project-action]');
    if (!btn || btn.disabled || !contextMenuProject) return;
    const project = contextMenuProject;
    const action = btn.dataset.projectAction;
    try { menu.hidePopover(); } catch { /* already closed */ }

    if (action === 'new-shell') {
      setActiveProject(project.path);
      openDefaultShell(project.path);
    } else if (action === 'switch-branch') {
      setActiveProject(project.path);
      openBranchPicker(project.path);
    } else if (action === 'open-explorer') {
      const res = await window.motion?.openDirInExplorer?.(project.path);
      if (res && !res.ok) showMotionToast(res.error || '打开目录失败', { tone: 'error' });
    } else if (action === 'open-editor') {
      const editorId = window.MotionSettings?.get?.('defaultEditor') || 'auto';
      const res = await window.motion?.openDirInEditor?.(project.path, editorId);
      if (res?.ok) {
        showMotionToast(`已在 ${res.editor || '编辑器'} 中打开`, { tone: 'success', duration: 1800 });
      } else {
        showMotionToast(res?.error || '无法在编辑器中打开', { tone: 'error' });
      }
    } else if (action === 'copy-path') {
      try {
        await navigator.clipboard.writeText(project.path);
        showMotionToast('已复制项目路径', { tone: 'success' });
      } catch {
        showMotionToast('复制项目路径失败', { tone: 'error' });
      }
    } else if (action === 'new-collab') {
      setActiveProject(project.path);
      setView('collab');
      window.collabUI?.openCreateDialog?.();
    } else if (action === 'toggle-pin') {
      togglePinProject(project.path);
    } else if (action === 'hide') {
      removeProject(project.path);
    }
  });
}

function openProjectContextMenu(project, event) {
  const menu = $('project-context-menu');
  if (!menu || !project) return;
  ensureProjectContextMenuBound();
  contextMenuProject = project;

  const isHome = Boolean(homeDir && project.key === normalizeKey(homeDir));
  const hideBtn = menu.querySelector('[data-project-action="hide"]');
  if (hideBtn) hideBtn.disabled = isHome;

  const pinLabel = $('project-menu-pin-label');
  if (pinLabel) pinLabel.textContent = project.pinned ? '取消置顶' : '置顶项目';

  const edInfo = typeof getPreferredEditorInfo === 'function' ? getPreferredEditorInfo() : null;
  const edLabel = $('project-menu-editor-label');
  if (edLabel) edLabel.textContent = edInfo ? `在 ${edInfo.name} 中打开` : '在编辑器中打开';

  menu.showPopover();
  const maxLeft = Math.max(8, innerWidth - menu.offsetWidth - 8);
  const maxTop = Math.max(8, innerHeight - menu.offsetHeight - 8);
  menu.style.left = `${Math.max(8, Math.min(event.clientX, maxLeft))}px`;
  menu.style.top = `${Math.max(8, Math.min(event.clientY, maxTop))}px`;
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

  if ($('empty-project-name')) {
    $('empty-project-name').textContent = activeProject ? shortDirName(activeProject) : '打开工作项目';
  }
  if ($('empty-project-path')) {
    $('empty-project-path').textContent = activeProject || '';
    $('empty-project-path').title = activeProject || homeDir;
  }
  if ($('project-launch-actions')) $('project-launch-actions').hidden = !activeProject;
  if ($('branch-picker')) $('branch-picker').hidden = !activeProject;
  $('terminal-empty')?.classList.toggle('has-project', Boolean(activeProject));
  if ($('new-conv-path')) {
    $('new-conv-path').textContent = activeProject || homeDir || '~';
    $('new-conv-path').title = activeProject || homeDir || '~';
  }
  const emptyBranch = getGitBranch(activeProject || homeDir);
  renderBranchContent($('empty-project-branch'), emptyBranch);

  if ($('launchpad-project-label')) $('launchpad-project-label').textContent = shortDirName(activeProject || homeDir);
  if ($('launchpad-pick-project')) $('launchpad-pick-project').title = `目标项目：${activeProject || homeDir || '~'}`;
  if (!$('settings-view').hidden && $('settings-project') && $('settings-project').textContent !== (activeProject || homeDir)) {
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
  syncSlidingIndicator(document.querySelector('.launchpad-filters'), { immediate });
  syncSlidingIndicator($('tab-layout-list'), { immediate });
  syncSlidingIndicator($('material-list'), { immediate });
  syncSlidingIndicator($('line-height-list'), { immediate });
  syncSlidingIndicator($('smooth-cursor-list'), { immediate });
  syncSlidingIndicator($('cursor-style-list'), { immediate });
}

function initSlidingIndicators() {
  const targets = [
    document.querySelector('.launchpad-filters'),
    $('tab-layout-list'),
    $('material-list'),
    $('line-height-list'),
    $('smooth-cursor-list'),
    $('cursor-style-list'),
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
  document.querySelectorAll('.empty-card, .cli-card, .settings-rail-card').forEach((el) => {
    el.classList.add('glass-sheen');
  });

  let sheenFrame = null;
  let lastPointer = null;

  const flushSheen = () => {
    sheenFrame = null;
    if (!lastPointer || motionPreference.matches || selectedMaterial === 'solid') return;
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
    if (motionPreference.matches || selectedMaterial === 'solid') return;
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

function applyTabLayoutMode(nextMode, { persist = true, autoExpandSidebar = false } = {}) {
  const resolved = nextMode === 'sidebar' ? 'sidebar' : 'top';
  tabLayoutMode = resolved;
  document.documentElement.dataset.tabLayout = resolved;
  if (persist) {
    if (window.MotionSettings) window.MotionSettings.set({ tabLayout: resolved });
    else localStorage.setItem('motion-tab-layout', resolved);
  }

  const sessionList = $('session-list');
  const topStrip = $('topbar-tab-strip');
  const topNewBtn = $('new-conv-btn');
  const sidebarSection = $('sidebar-tabs-section');
  const sidebarBody = $('sidebar-tabs-body');

  if (resolved === 'sidebar') {
    if (sidebarSection) sidebarSection.hidden = false;
    if (sessionList && sidebarBody && sessionList.parentElement !== sidebarBody) {
      sidebarBody.append(sessionList);
    }
    if (autoExpandSidebar && sidebarCollapsed) {
      sidebarCollapsed = false;
      syncSidebarState({ animate: true });
    }
  } else {
    if (sidebarSection) sidebarSection.hidden = true;
    if (sessionList && topStrip && sessionList.parentElement !== topStrip) {
      if (topNewBtn) topStrip.insertBefore(sessionList, topNewBtn);
      else topStrip.append(sessionList);
    }
  }
  renderAppearanceControls();
  requestAnimationFrame(() => {
    if (currentViewName === 'terminal') active?.fit?.fit();
  });
}

function setSettingsSection(sectionId) {
  // A shortcut recording in progress must not outlive the panel that started it.
  if (activeSettingsSection !== (sectionId || 'appearance')) stopShortcutRecording?.();
  activeSettingsSection = sectionId || 'appearance';
  document.querySelectorAll('.settings-nav-item').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.settingsSection === activeSettingsSection));
  });
  document.querySelectorAll('[data-settings-panel]').forEach((panel) => {
    panel.hidden = panel.dataset.settingsPanel !== activeSettingsSection;
  });
  if (activeSettingsSection === 'terminal') {
    showFontPreview();
    renderDefaultShellSelect?.();
    syncPreferenceCheckboxes?.();
    requestAnimationFrame(() => {
      fitFontPreview();
      syncAllSlidingIndicators({ immediate: true });
    });
  } else if (activeSettingsSection === 'appearance') {
    requestAnimationFrame(() => syncAllSlidingIndicators({ immediate: true }));
  } else if (activeSettingsSection === 'behavior') {
    syncPreferenceCheckboxes?.();
    renderDefaultEditorSelect?.();
    requestAnimationFrame(() => syncAllSlidingIndicators({ immediate: true }));
  } else if (activeSettingsSection === 'shortcuts') {
    renderShortcutsSection?.($('settings-search')?.value || '');
  } else if (activeSettingsSection === 'resources') {
    renderCliPrefsSection?.();
    renderProjectResources();
    renderVersionList();
  }
}

function initSettingsNavigation() {
  document.querySelectorAll('.settings-nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const searchEl = $('settings-search');
      if (searchEl && searchEl.value) {
        searchEl.value = '';
        applySettingsSearch?.('');
      }
      setSettingsSection(btn.dataset.settingsSection);
    });
  });
  setSettingsSection(activeSettingsSection);
}

function applySettingsSnapshotToRuntime() {
  const S = window.MotionSettings?.getAll?.();
  if (!S) return;
  selectedThemeId = S.theme || 'nebula-dark';
  selectedMaterial = normalizeMaterialMode(S.material);
  bgOpacity = clampBgOpacity(S.bgOpacity);
  smoothCursorMode = S.smoothCursor === 'off' ? 'off' : 'smooth';
  cursorStyle = ['block', 'bar', 'underline'].includes(S.cursorStyle) ? S.cursorStyle : 'block';
  cursorBlink = S.cursorBlink !== false;
  fontSize = Math.max(minFontSize, Math.min(maxFontSize, Number(S.fontSize) || 14));
  activeLineHeight = LINE_HEIGHTS.find((l) => l.id === S.lineHeight) || LINE_HEIGHTS[1];

  const scrollback = Number(S.scrollback) || 4000;
  for (const s of sessions.values()) {
    try { s.terminal.options.scrollback = scrollback; } catch { /* ignore */ }
  }
  if (S.tabLayout !== tabLayoutMode) {
    applyTabLayoutMode(S.tabLayout, { persist: false });
  }
  applyAppearance();
  syncPreferenceCheckboxes?.();
  renderDefaultShellSelect?.();
  renderDefaultEditorSelect?.();
  renderCliPrefsSection?.();
  renderShortcutsSection?.($('settings-search')?.value || '');
  syncShortcutTooltips();
}
window.applySettingsSnapshotToRuntime = applySettingsSnapshotToRuntime;

function syncShortcutTooltips() {
  const MS = window.MotionShortcuts;
  if (!MS) return;
  const setTitle = (id, prefix, actionId) => {
    const el = $(id);
    if (el) el.title = `${prefix} (${MS.getDisplayBadge(actionId)})`;
  };
  setTitle('toggle-sidebar', '切换侧栏', 'toggleSidebar');
  syncWorkspaceDrawerButtonTitle();
  setTitle('term-search-btn', '搜索终端', 'searchTerminal');
  setTitle('open-palette', '命令面板', 'palette');
  setTitle('workspace-settings', '设置', 'openSettings');
  setTitle('collab-view', '多 CLI 协同', 'viewCollab');
  setTitle('launchpad-view', 'CLI 启动台', 'viewLaunchpad');
  setTitle('attention-jump-btn', '跳转到需关注会话', 'nextAttention');
  const newBtn = $('new-conv-btn');
  if (newBtn) {
    newBtn.title = `新建对话或终端 (${MS.getDisplayBadge('newTab')} · Shift/中键直开默认终端)`;
  }
  const menu = $('terminal-context-menu');
  if (menu) {
    const searchKbd = menu.querySelector('[data-context-action="search"] .keycap');
    if (searchKbd) searchKbd.textContent = MS.getDisplayBadge('searchTerminal');
    const newKbd = menu.querySelector('[data-context-action="new-tab"] .keycap');
    if (newKbd) newKbd.textContent = MS.getDisplayBadge('newTab');
  }
}
window.syncShortcutTooltips = syncShortcutTooltips;

function setView(viewName) {
  initialViewResolved = true;
  const previousView = currentViewName;
  // Leaving Settings cancels a shortcut recording: its listener blocks typing everywhere else.
  if (viewName !== 'settings') stopShortcutRecording?.();
  currentViewName = viewName;
  const isTerminal = viewName === 'terminal';
  const isCollab = viewName === 'collab';
  $('collab-view')?.setAttribute('aria-pressed', String(isCollab));
  $('launchpad-view')?.setAttribute('aria-pressed', String(viewName === 'launchpad'));
  $('workspace-settings')?.setAttribute('aria-pressed', String(viewName === 'settings'));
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
  if (!isTerminal) {
    terminalSearch.close();
    window.AnswerReaderController?.close({ restoreFocus: false });
    window.WorkspaceDrawer?.closePreview?.();
    if (viewName === 'launchpad') {
      renderLaunchpad();
      syncSlidingIndicator(document.querySelector('.launchpad-filters'), { immediate: true });
    } else if (viewName === 'settings') {
      setSettingsSection(activeSettingsSection);
      syncAllSlidingIndicators({ immediate: true });
    }
  } else if (active) {
    if (active.pane.parentElement !== $('terminals')) {
      $('terminals').append(active.pane);
    }
    active.pane.hidden = false;
    active.fit.fit();
    active.smoothCursor?.refresh(true);
    active.terminal.focus();
  }
  contextUsage?.onViewChanged(viewName);
}

/* Conversation Summary Lookup & Hover Glass Preview Card */
function findMatchingHistoryForSession(session) {
  if (!session || session.target === 'shell' || session.operation) return null;
  const ref = session.resumeId || session.resolvedSessionRef || '';
  if (ref) {
    const exact = historyConversations.find((c) => c.id === ref && c.cliId === session.target);
    if (exact) return exact;
  }
  return null;
}

function convMatchesQuery(conv, query) {
  if (!query) return true;
  return (conv.title || '').toLowerCase().includes(query)
    || (conv.summary || '').toLowerCase().includes(query)
    || (conv.firstPrompt || '').toLowerCase().includes(query)
    || (conv.lastReply || '').toLowerCase().includes(query)
    || (conv.lastPrompt || '').toLowerCase().includes(query)
    || (conv.cliId || '').toLowerCase().includes(query);
}

const ConvPreviewCard = (() => {
  let showTimer = null;
  let hideTimer = null;
  let currentPayload = null;
  let currentAnchor = null;
  let bound = false;

  function clearTimers() {
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    showTimer = null;
    hideTimer = null;
  }

  function hideImmediate() {
    clearTimers();
    const card = $('conv-preview-card');
    if (card) card.hidden = true;
    currentPayload = null;
    currentAnchor = null;
  }

  function scheduleHide(delayMs = 160) {
    clearTimeout(showTimer);
    showTimer = null;
    clearTimeout(hideTimer);
    hideTimer = setTimeout(hideImmediate, delayMs);
  }

  function bindOnce() {
    if (bound) return;
    bound = true;
    const card = $('conv-preview-card');
    if (!card) return;
    card.addEventListener('mouseenter', () => {
      clearTimeout(hideTimer);
      hideTimer = null;
    });
    card.addEventListener('mouseleave', () => scheduleHide(160));
    $('conv-preview-open')?.addEventListener('click', () => {
      const payload = currentPayload;
      hideImmediate();
      payload?.onOpen?.();
    });
    $('conv-preview-read')?.addEventListener('click', () => {
      const payload = currentPayload;
      hideImmediate();
      payload?.onRead?.();
    });
    $('project-tree')?.addEventListener('scroll', hideImmediate, { passive: true });
    window.addEventListener('resize', hideImmediate, { passive: true });
    window.addEventListener('blur', hideImmediate);
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !card.hidden) hideImmediate();
    });
  }

  function positionCard(card, anchorEl) {
    const sidebar = $('sidebar');
    const anchorRect = anchorEl.getBoundingClientRect();
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : anchorRect;
    const gap = 10;
    const margin = 10;
    const cardW = card.offsetWidth || 320;
    const cardH = card.offsetHeight || 180;

    let left = sidebarRect.right + gap;
    if (left + cardW > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - cardW - margin);
    }
    let top = anchorRect.top - 8;
    if (top + cardH > window.innerHeight - margin) {
      top = Math.max(margin, window.innerHeight - cardH - margin);
    }
    top = Math.max(46, top);

    card.style.left = `${Math.round(left)}px`;
    card.style.top = `${Math.round(top)}px`;
  }

  function show(anchorEl, payload) {
    const card = $('conv-preview-card');
    if (!card || !anchorEl || !payload) return;
    if (!anchorEl.isConnected) return;
    bindOnce();
    currentPayload = payload;
    currentAnchor = anchorEl;

    const glyphEl = $('conv-preview-glyph');
    const cliEl = $('conv-preview-cli');
    const metaEl = $('conv-preview-meta');
    const firstWrap = $('conv-preview-first-wrap');
    const firstEl = $('conv-preview-first');
    const replyWrap = $('conv-preview-reply-wrap');
    const replyLabelEl = $('conv-preview-reply-label');
    const replyEl = $('conv-preview-reply');
    const openBtn = $('conv-preview-open');
    const readBtn = $('conv-preview-read');

    if (glyphEl) {
      if (window.MotionIcons) {
        glyphEl.replaceChildren(window.MotionIcons.createBrandBadge(payload.brand || 'shell', {
          shellId: payload.shellId || '',
          color: payload.color || '',
          size: 13,
          variant: 'plain',
        }));
      } else {
        glyphEl.textContent = payload.glyph || '›_';
      }
      if (payload.color) glyphEl.style.setProperty('--item-color', payload.color);
      else glyphEl.style.removeProperty('--item-color');
    }
    if (cliEl) cliEl.textContent = payload.cliName || '对话';
    if (metaEl) {
      const parts = [];
      if (payload.turnCount > 0) parts.push(`${payload.turnCount} 轮`);
      if (payload.timeLabel) parts.push(payload.timeLabel);
      metaEl.textContent = parts.join(' · ');
    }

    const firstText = payload.firstPrompt || payload.title || '';
    if (firstWrap && firstEl) {
      firstEl.textContent = firstText;
      firstWrap.hidden = !firstText;
    }

    const hasReply = Boolean(payload.lastReply);
    const secondaryText = payload.lastReply || (payload.lastPrompt && payload.lastPrompt !== firstText ? payload.lastPrompt : '');
    if (replyWrap && replyEl) {
      if (replyLabelEl) replyLabelEl.textContent = hasReply ? '最新进展' : '最近追问';
      replyEl.textContent = secondaryText;
      replyWrap.hidden = !secondaryText;
    }

    if (openBtn) openBtn.textContent = payload.openLabel || '恢复对话';
    if (readBtn) readBtn.hidden = !payload.onRead;

    card.hidden = false;
    positionCard(card, anchorEl);
  }

  function attach(rowEl, payload) {
    if (!rowEl || !payload) return;
    rowEl.addEventListener('mouseenter', () => {
      clearTimeout(hideTimer);
      hideTimer = null;
      if (currentAnchor === rowEl && !$('conv-preview-card')?.hidden) return;
      clearTimeout(showTimer);
      showTimer = setTimeout(() => show(rowEl, payload), 350);
    });
    rowEl.addEventListener('mouseleave', () => scheduleHide(160));
    rowEl.addEventListener('click', hideImmediate);
  }

  return { attach, hide: hideImmediate };
})();

function buildHistoryConvRow(conv, targetCwd) {
  const cli = getCliById(conv.cliId);
  const convBtn = button('', () => resumeHistoryConversation(conv, targetCwd));
  const summary = (conv.summary || '').trim();
  convBtn.className = summary ? 'conv-row has-summary' : 'conv-row';

  const mainRow = document.createElement('div');
  mainRow.className = 'conv-row-main';
  const glyph = createBrandNode(conv.cliId || 'shell', { cli, size: 12, className: 'conv-glyph' });
  mainRow.append(
    glyph,
    textSpan('conv-title', conv.title),
    textSpan('conv-meta', formatRelativeTime(conv.updatedAt)),
  );
  convBtn.append(mainRow);

  if (summary) {
    convBtn.append(textSpan('conv-summary', summary));
  }

  ConvPreviewCard.attach(convBtn, {
    brand: conv.cliId || 'shell',
    glyph: cli?.mark || '›_',
    color: cli?.color,
    cliName: cli?.name || conv.cliId,
    title: conv.title,
    firstPrompt: conv.firstPrompt || conv.title,
    lastPrompt: conv.lastPrompt || '',
    lastReply: conv.lastReply || '',
    turnCount: conv.turnCount || 0,
    timeLabel: formatRelativeTime(conv.updatedAt),
    openLabel: '恢复对话',
    onOpen: () => resumeHistoryConversation(conv, targetCwd),
    onRead: () => window.AnswerReaderController?.openHistoryLatest?.(conv),
  });
  return convBtn;
}

/* Render Left Project & Conversation Tree */
function renderProjectTree() {
  ConvPreviewCard.hide();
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
      : projectSessions.filter((s) => {
        if (s.title.toLowerCase().includes(query)) return true;
        const matched = findMatchingHistoryForSession(s);
        return matched ? convMatchesQuery(matched, query) : false;
      });
    const matchingHistory = projectMatches
      ? projectHistory
      : projectHistory.filter((c) => convMatchesQuery(c, query));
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
    row.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openProjectContextMenu(project, event);
    });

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
      const branchBadge = document.createElement('button');
      branchBadge.type = 'button';
      branchBadge.className = 'branch-badge branch-badge-btn';
      branchBadge.title = `当前分支：${branch}（点击切换）`;
      branchBadge.setAttribute('aria-label', `切换 ${projectName} 的 Git 分支（当前 ${branch}）`);
      renderBranchContent(branchBadge, branch);
      branchBadge.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        setActiveProject(project.path);
        openBranchPicker(project.path);
      });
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
      const anchor = tabLayoutMode === 'sidebar' ? ($('sidebar-new-conv-btn') || quickNew) : $('new-conv-btn');
      anchor?.focus();
      $('new-conv-popover').showPopover({ source: anchor });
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
      const matchedHistory = findMatchingHistoryForSession(session);
      const summary = (matchedHistory?.summary || '').trim();
      const convBtn = button('', () => {
        setView('terminal');
        selectSession(session);
        if (session.lazy) activateLazySession(session);
      });
      convBtn.className = summary ? 'conv-row has-summary' : 'conv-row';
      convBtn.dataset.sessionId = String(session.id);
      convBtn.dataset.lazy = String(Boolean(session.lazy));
      convBtn.dataset.agentState = session.lazy ? 'paused' : (session.agentState || (session.ended ? 'done' : 'running'));
      convBtn.dataset.unread = String(Boolean(session.unread));
      convBtn.setAttribute('aria-current', String(session === active));

      const mainRow = document.createElement('div');
      mainRow.className = 'conv-row-main';
      const glyph = createBrandNode(session.target, { cli, shellId: session.shellId || '', size: 12, className: 'conv-glyph' });
      const dot = textSpan('conv-dot', '');
      dot.dataset.ended = String(session.ended || session.lazy);
      dot.dataset.agentState = convBtn.dataset.agentState;
      mainRow.append(glyph, textSpan('conv-title', session.title), dot);
      convBtn.append(mainRow);

      if (summary) {
        convBtn.append(textSpan('conv-summary', summary));
      }

      if (matchedHistory) {
        ConvPreviewCard.attach(convBtn, {
          brand: session.target,
          shellId: session.shellId || '',
          glyph: cli?.mark || '›_',
          color: cli?.color,
          cliName: cli?.name || session.target,
          title: session.title,
          firstPrompt: matchedHistory.firstPrompt || matchedHistory.title,
          lastPrompt: matchedHistory.lastPrompt || '',
          lastReply: matchedHistory.lastReply || '',
          turnCount: matchedHistory.turnCount || 0,
          timeLabel: AGENT_STATE_LABELS[convBtn.dataset.agentState] || '运行中',
          openLabel: '切到会话',
          onOpen: () => {
            setView('terminal');
            selectSession(session);
            if (session.lazy) activateLazySession(session);
          },
          onRead: () => openLatestReader(session),
        });
      }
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
        history.append(buildHistoryConvRow(conv, project.path));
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
    ? unscoped.filter((c) => convMatchesQuery(c, query))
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
      others.append(buildHistoryConvRow(conv, activeProject || homeDir));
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
  if ($('cli-count')) {
    $('cli-count').textContent = catalog.length ? `${installedCount}/${catalog.length}` : '';
    $('cli-count').hidden = catalog.length === 0;
  }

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
    const glyph = createBrandNode(item.id, { cli: item, size: 20, variant: 'tile', className: 'cli-glyph-lg' });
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
      const glyph = createBrandNode(item.id, { cli: item, size: 13, className: 'conv-glyph' });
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
    left.append(createBrandNode('shell', { shellId: shell.id, size: 13, className: 'conv-glyph' }), textSpan('', shell.label));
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
      const glyph = createBrandNode(item.id, { cli: item, size: 13, className: 'conv-glyph' });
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
    const btn = button('', () => openSession('shell', shell.label, { shellId: shell.id, cwd: activeProject || homeDir }));
    btn.className = 'button ghost mini shell-shortcut-btn';
    btn.append(createBrandNode('shell', { shellId: shell.id, size: 12, className: 'conv-glyph' }), textSpan('', shell.label));
    shellContainer.append(btn);
  }
}

/* Terminal Appearance (Themes, Material, Opacity, Cursor, Font Size, Line Height) */
function setMaterialMode(nextMaterial) {
  const resolved = normalizeMaterialMode(nextMaterial);
  selectedMaterial = resolved;
  if (window.MotionSettings) window.MotionSettings.set({ material: resolved });
  else localStorage.setItem('motion-material', resolved);
  applyAppearance();
}

function setBgOpacity(nextOpacity, { persist = true } = {}) {
  bgOpacity = clampBgOpacity(nextOpacity);
  if (persist) {
    if (window.MotionSettings) window.MotionSettings.set({ bgOpacity });
    else localStorage.setItem('motion-bg-opacity', String(bgOpacity));
  }
  applyAppearance();
}

function setSmoothCursorMode(nextMode) {
  smoothCursorMode = nextMode === 'off' ? 'off' : 'smooth';
  if (window.MotionSettings) window.MotionSettings.set({ smoothCursor: smoothCursorMode });
  else localStorage.setItem('motion-smooth-cursor', smoothCursorMode);
  applyAppearance();
}

function setCursorStyle(nextStyle) {
  cursorStyle = ['block', 'bar', 'underline'].includes(nextStyle) ? nextStyle : 'block';
  if (window.MotionSettings) window.MotionSettings.set({ cursorStyle });
  else localStorage.setItem('motion-cursor-style', cursorStyle);
  applyAppearance();
}

function setCursorBlink(enabled) {
  cursorBlink = Boolean(enabled);
  if (window.MotionSettings) window.MotionSettings.set({ cursorBlink });
  else localStorage.setItem('motion-cursor-blink', cursorBlink ? '1' : '0');
  applyAppearance();
}

function getCursorConfig() {
  const term = activeTheme.terminal || activeTheme.theme || {};
  return {
    smooth: smoothCursorMode === 'smooth',
    style: cursorStyle,
    blink: cursorBlink,
    color: term.cursor || activeTheme.accent || '#7cb7ff',
    reducedMotion: motionPreference.matches,
  };
}

function applyThemeTokens(resolved) {
  const root = document.documentElement;
  const ui = resolved.ui || {};
  const term = resolved.terminal || resolved.theme || {};
  const mode = resolved.mode || 'dark';
  const isLight = mode === 'light';
  const alphaRaw = bgOpacity / 100;
  const effectiveAlpha = selectedMaterial === 'solid'
    ? 1
    : isLight
      ? Math.max(alphaRaw, selectedMaterial === 'mica' ? 0.84 : 0.72)
      : (selectedMaterial === 'mica' ? Math.max(alphaRaw, 0.72) : alphaRaw);
  const chromeAlpha = selectedMaterial === 'solid'
    ? 1
    : Math.max(0.42, Math.min(0.92, effectiveAlpha - 0.08));
  const sidebarAlpha = selectedMaterial === 'solid'
    ? 1
    : Math.max(0.46, Math.min(0.94, effectiveAlpha - 0.04));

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
  setVar('--bg-opacity', effectiveAlpha.toFixed(3));
  setVar('--chrome-opacity', chromeAlpha.toFixed(3));
  setVar('--sidebar-opacity', sidebarAlpha.toFixed(3));
  if (typeof hexToRgba === 'function') {
    setVar('--term-canvas-bg', selectedMaterial === 'solid'
      ? (ui.termBg || term.background)
      : hexToRgba(ui.termBg || term.background, effectiveAlpha));
    setVar('--acrylic-chrome-bg', hexToRgba(ui.titleBarBg || ui.canvas, chromeAlpha));
    setVar('--acrylic-sidebar-bg', hexToRgba(ui.surface1 || ui.canvas, sidebarAlpha));
  }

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
        root.dataset.nativeBackdrop = res?.nativeBackdrop || (res?.nativeMica ? 'mica' : 'none');
      }).catch(() => {
        if (seq !== themeSyncSeq) return;
        root.dataset.nativeMica = 'false';
        root.dataset.nativeBackdrop = 'none';
      });
    } else {
      root.dataset.nativeMica = 'false';
      root.dataset.nativeBackdrop = 'none';
    }
  } catch {
    root.dataset.nativeMica = 'false';
    root.dataset.nativeBackdrop = 'none';
  }
}

function applyAppearance() {
  activeTheme = resolveActiveTheme(selectedThemeId);
  const termTheme = typeof buildTerminalTheme === 'function'
    ? buildTerminalTheme(activeTheme, { material: selectedMaterial, opacity: bgOpacity / 100 })
    : (activeTheme.terminal || activeTheme.theme);
  applyThemeTokens(activeTheme);

  if ($('font-reset')) $('font-reset').textContent = `${fontSize}px`;
  const effectiveBlink = cursorBlink && !motionPreference.matches;
  for (const session of sessions.values()) {
    session.terminal.options.theme = termTheme;
    session.terminal.options.fontFamily = terminalFontFamily();
    session.terminal.options.fontSize = fontSize;
    session.terminal.options.lineHeight = activeLineHeight.value;
    session.terminal.options.cursorStyle = cursorStyle;
    session.terminal.options.cursorBlink = effectiveBlink;
    session.smoothCursor?.refresh(true);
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
  if (themeList) {
    themeList.replaceChildren();

    const systemBtn = button('', () => {
      selectedThemeId = 'system';
      if (window.MotionSettings) window.MotionSettings.set({ theme: 'system' });
      else localStorage.setItem('motion-theme', 'system');
      applyAppearance();
    });
    systemBtn.className = 'theme-option';
    systemBtn.setAttribute('aria-pressed', String(selectedThemeId === 'system'));
    const sysSwatch = textSpan('theme-swatch', '');
    sysSwatch.style.background = 'linear-gradient(135deg, #131722 50%, #f4f7fc 50%)';
    systemBtn.append(sysSwatch, textSpan('', '跟随系统'));
    themeList.append(systemBtn);

    for (const item of TERMINAL_THEMES) {
      const btn = button('', () => {
        selectedThemeId = item.id;
        if (window.MotionSettings) window.MotionSettings.set({ theme: item.id });
        else localStorage.setItem('motion-theme', item.id);
        applyAppearance();
      });
      btn.className = 'theme-option';
      btn.setAttribute('aria-pressed', String(item.id === selectedThemeId));
      const swatch = textSpan('theme-swatch', '');
      swatch.style.background = `linear-gradient(135deg, ${item.swatch || item.terminal?.background || '#131722'} 55%, ${item.accent} 55%)`;
      btn.append(swatch, textSpan('', item.name));
      themeList.append(btn);
    }
  }

  renderSegmentedOptions($('tab-layout-list'), TAB_LAYOUTS, tabLayoutMode, (item) => {
    applyTabLayoutMode(item.id, { persist: true, autoExpandSidebar: item.id === 'sidebar' });
  });

  renderSegmentedOptions($('material-list'), MATERIALS, selectedMaterial, (item) => {
    setMaterialMode(item.id);
  });

  const opacitySlider = $('setting-bg-opacity');
  const opacityValue = $('setting-bg-opacity-value');
  const opacityRow = $('opacity-setting-row');
  if (opacitySlider) {
    opacitySlider.value = String(bgOpacity);
    opacitySlider.disabled = selectedMaterial === 'solid';
  }
  if (opacityValue) {
    opacityValue.textContent = selectedMaterial === 'solid' ? '100%' : `${bgOpacity}%`;
  }
  if (opacityRow) {
    opacityRow.dataset.disabled = String(selectedMaterial === 'solid');
  }

  renderSegmentedOptions($('line-height-list'), LINE_HEIGHTS, activeLineHeight.id, (lh) => {
    activeLineHeight = lh;
    if (window.MotionSettings) window.MotionSettings.set({ lineHeight: lh.id });
    else localStorage.setItem('motion-line-height', lh.id);
    applyAppearance();
  });

  renderSegmentedOptions($('smooth-cursor-list'), SMOOTH_CURSOR_OPTIONS, smoothCursorMode, (item) => {
    setSmoothCursorMode(item.id);
  });

  renderSegmentedOptions($('cursor-style-list'), CURSOR_STYLE_OPTIONS, cursorStyle, (item) => {
    setCursorStyle(item.id);
  });

  const blinkBox = $('setting-cursor-blink');
  if (blinkBox) blinkBox.checked = cursorBlink;
}

colorSchemePreference.addEventListener('change', () => {
  if (selectedThemeId === 'system') applyAppearance();
});

function setFontSize(nextSize) {
  fontSize = Math.max(minFontSize, Math.min(maxFontSize, nextSize));
  if (window.MotionSettings) window.MotionSettings.set({ fontSize });
  else localStorage.setItem('motion-font-size', String(fontSize));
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

$('term-attach-btn')?.addEventListener('click', () => {
  if (active && !active.ended) pickFilesForSession(active);
});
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
function showMotionToast(message, { tone = 'info', duration = 2600, actionLabel = '', onAction = null } = {}) {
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

  const msgEl = document.createElement('span');
  msgEl.className = 'toast-msg';
  msgEl.textContent = String(message);
  item.append(msgEl);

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

  if (actionLabel && typeof onAction === 'function') {
    const actBtn = document.createElement('button');
    actBtn.type = 'button';
    actBtn.className = 'toast-action-btn';
    actBtn.textContent = actionLabel;
    actBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      dismiss(true);
      onAction();
    });
    item.append(actBtn);
  }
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
  updateAttentionIndicator();
}

function getAttentionSessions() {
  return Array.from(sessions.values()).filter(
    (s) => !s.disposed && (s.agentState === 'attention' || s.unread),
  );
}

function updateAttentionIndicator() {
  const btn = $('attention-jump-btn');
  const countEl = $('attention-jump-count');
  if (!btn) return;
  const pending = getAttentionSessions().filter((s) => s !== active || currentViewName !== 'terminal');
  btn.hidden = pending.length === 0;
  if (countEl) countEl.textContent = String(pending.length);
  if (pending.length) {
    const first = pending[0];
    const badge = window.MotionShortcuts?.getDisplayBadge?.('nextAttention') || 'Ctrl⇧N';
    btn.title = `${pending.length} 个会话需关注：${first.title} (${badge})`;
  }
}

function jumpToNextAttentionSession() {
  const list = getAttentionSessions();
  if (!list.length) {
    showMotionToast('当前没有需关注的会话', { tone: 'info', duration: 1600 });
    return;
  }
  const idx = list.indexOf(active);
  const next = list[(idx + 1) % list.length];
  setView('terminal');
  selectSession(next);
  if (next.lazy) activateLazySession(next);
}

function setSessionAgentState(session, nextState) {
  if (!session || session.disposed) return;
  if (session.agentState === nextState) return;
  session.agentState = nextState;
  syncSessionRowState(session);
  window.AnswerReaderController?.notifySessionState?.(session, nextState);
  if (session === active) {
    contextUsage?.onSessionStateChanged(session);
  }
  if (nextState === 'idle' || nextState === 'done' || nextState === 'attention') {
    window.WorkspaceDrawer?.onContextChanged?.();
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

function createSessionBrandIcon(target, cli, shellId = '') {
  if (window.MotionIcons) {
    const wrap = window.MotionIcons.createBrandBadge(target, {
      cli,
      shellId,
      size: 13,
      variant: 'plain',
      className: 'session-brand-icon',
    });
    wrap.dataset.target = target || 'shell';
    return wrap;
  }
  const wrap = document.createElement('span');
  wrap.className = 'session-brand-icon';
  wrap.dataset.target = target || 'shell';
  wrap.setAttribute('aria-hidden', 'true');
  if (cli?.color) wrap.style.setProperty('--brand-color', cli.color);
  wrap.textContent = cli?.mark || '›_';
  return wrap;
}

function createPebrelStatusIndicator(initialState, isEnded) {
  const indicator = document.createElement('span');
  indicator.className = 'session-state-indicator';
  indicator.dataset.agentState = initialState;
  indicator.dataset.ended = String(Boolean(isEnded));
  indicator.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 3; i++) {
    const pip = document.createElement('span');
    pip.className = 'state-pip';
    indicator.append(pip);
  }
  return indicator;
}

function resolveShellShortTag(target, shellId) {
  if (target !== 'shell') return '';
  const found = availableShells.find((s) => s.id === shellId);
  if (found?.shortLabel) return found.shortLabel.toLowerCase();
  const id = String(shellId || 'ps').toLowerCase();
  if (id.includes('pwsh')) return 'pwsh';
  if (id.includes('powershell')) return 'ps';
  if (id.includes('bash') || id.includes('git')) return 'bash';
  if (id.includes('cmd')) return 'cmd';
  return 'sh';
}

function updateSessionBadge() {
  const count = sessions.size;
  if ($('new-conv-btn')) $('new-conv-btn').disabled = count >= maxSessions;
  if ($('sidebar-new-conv-btn')) $('sidebar-new-conv-btn').disabled = count >= maxSessions;
  if ($('term-attach-btn')) $('term-attach-btn').disabled = !active || Boolean(active.ended);
  if ($('term-search-btn')) $('term-search-btn').disabled = !active;
  if ($('term-clear-btn')) $('term-clear-btn').disabled = !active;
  if ($('read-answer-btn')) {
    $('read-answer-btn').disabled = !active;
    if (!active) {
      $('read-answer-btn').dataset.hasSelection = 'false';
      $('read-answer-btn').setAttribute('aria-pressed', 'false');
    }
  }
}

function selectSession(session) {
  if (window.AnswerReaderController?.isOpen?.() && session !== active) {
    window.AnswerReaderController.close({ restoreFocus: false });
  }
  active = session;
  const readBtn = $('read-answer-btn');
  if (readBtn) {
    const hasSel = Boolean(session?.terminal.hasSelection());
    readBtn.dataset.hasSelection = String(hasSel);
    readBtn.title = hasSel ? '阅读选中内容' : '阅读最近输出或选中文本';
  }
  for (const current of sessions.values()) {
    if (currentViewName === 'terminal' && current.pane.parentElement !== $('terminals')) {
      $('terminals').append(current.pane);
    }
    if (currentViewName === 'terminal') {
      current.pane.hidden = current !== session;
    }
    current.tab.setAttribute('aria-pressed', String(current === session));
    current.wrapper.dataset.active = String(current === session);
  }
  if (!window.AnswerReaderController?.isOpen?.()) {
    $('terminal-empty').hidden = Boolean(session);
  }
  updateSessionBadge();
  updateAttentionIndicator();
  renderSessionStatus(session);
  hideSelectionFloatingBar?.();
  syncScrollBottomButton?.(session);
  syncTabStripOverflow();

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
  window.WorkspaceDrawer?.onContextChanged?.();
  if (session) {
    session.wrapper.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    session.fit.fit();
    session.smoothCursor?.refresh(true);
    if (session.lazy) {
      session.lazyResumeBtn?.focus();
    } else if (currentViewName === 'terminal'
      && !window.AnswerReaderController?.isOpen?.()
      && !window.WorkspaceDrawer?.isPreviewOpen?.()) {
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

const closedSessionsStack = [];
const maxClosedSessionsHistory = 10;

function recordClosedSession(session) {
  if (!session || session.operation || session.collab) return;
  closedSessionsStack.push({
    target: session.target,
    title: session.title,
    cwd: session.cwd,
    shellId: session.shellId || undefined,
    mode: session.target === 'shell' ? 'new' : (session.resumeId || session.resolvedSessionRef ? 'resume' : (session.mode || 'continue')),
    resumeId: session.resumeId || session.resolvedSessionRef || '',
    model: session.model || undefined,
    effort: session.effort || undefined,
    extraArgs: Array.isArray(session.extraArgs) ? [...session.extraArgs] : [],
  });
  if (closedSessionsStack.length > maxClosedSessionsHistory) {
    closedSessionsStack.shift();
  }
}

async function reopenLastClosedSession() {
  if (!closedSessionsStack.length) {
    showMotionToast('没有可恢复的最近关闭标签', { tone: 'info', duration: 1600 });
    return;
  }
  if (sessions.size >= maxSessions) {
    showMotionToast(`最多同时打开 ${maxSessions} 个终端`, { tone: 'warning' });
    return;
  }
  const snap = closedSessionsStack.pop();
  const opened = await openSession(snap.target, snap.title, {
    cwd: snap.cwd,
    shellId: snap.shellId,
    mode: snap.mode,
    resumeId: snap.resumeId,
    model: snap.model,
    effort: snap.effort,
    extraArgs: snap.extraArgs,
  });
  if (opened) {
    showMotionToast(`已恢复标签「${snap.title}」`, { tone: 'success', duration: 1800 });
  }
}

function requestCloseSessionsBatch(targets, keepSession, headingText) {
  const list = targets.filter((s) => s && !s.disposed);
  if (!list.length) return;
  const running = list.filter((s) => !s.ended && !s.lazy);
  if (!running.length || !isConfirmCloseEnabled()) {
    for (const s of list) removeSession(s);
    if (keepSession && !keepSession.disposed && active !== keepSession) selectSession(keepSession);
    return;
  }
  if (list.length === 1 && running.length === 1) {
    requestCloseSession(running[0]);
    return;
  }
  const dialog = $('confirm-close-dialog');
  if (!dialog) {
    for (const s of list) removeSession(s);
    return;
  }
  if (dialog.open) return;
  const titleEl = $('confirm-close-title');
  const msgEl = $('confirm-close-message');
  const cancelBtn = $('confirm-close-cancel');
  const submitBtn = $('confirm-close-submit');
  if (titleEl) titleEl.textContent = headingText || `关闭 ${list.length} 个标签？`;
  if (msgEl) msgEl.textContent = `其中有 ${running.length} 个会话仍在运行，关闭将立即终止关联进程。`;

  const lifetime = new AbortController();
  const finishClose = (confirmed) => {
    lifetime.abort();
    if (dialog.open) dialog.close();
    if (confirmed) {
      for (const s of list) {
        if (!s.disposed) removeSession(s);
      }
      if (keepSession && !keepSession.disposed && active !== keepSession) {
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

function requestCloseOtherSessions(keepSession) {
  if (!keepSession || keepSession.disposed) return;
  const others = Array.from(sessions.values()).filter((s) => s !== keepSession && !s.disposed);
  requestCloseSessionsBatch(others, keepSession, `关闭其他 ${others.length} 个标签？`);
}

function requestCloseRightSessions(anchorSession) {
  if (!anchorSession || anchorSession.disposed) return;
  const list = Array.from(sessions.values());
  const idx = list.indexOf(anchorSession);
  if (idx < 0 || idx >= list.length - 1) return;
  const rightTargets = list.slice(idx + 1);
  requestCloseSessionsBatch(rightTargets, anchorSession, `关闭右侧 ${rightTargets.length} 个标签？`);
}

function closeEndedSessions() {
  const ended = Array.from(sessions.values()).filter((s) => !s.disposed && s.ended);
  if (!ended.length) return;
  for (const s of ended) removeSession(s);
  showMotionToast(`已关闭 ${ended.length} 个已结束标签`, { tone: 'info', duration: 1800 });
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
    } else if (action === 'close-right') {
      requestCloseRightSessions(session);
    } else if (action === 'close-ended') {
      closeEndedSessions();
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

  const list = Array.from(sessions.values());
  const idx = list.indexOf(session);
  const hasRight = idx >= 0 && idx < list.length - 1;
  const hasEnded = list.some((s) => !s.disposed && s.ended);

  const setDisabled = (action, disabled) => {
    const btn = menu.querySelector(`[data-tab-action="${action}"]`);
    if (btn) btn.disabled = Boolean(disabled);
  };
  setDisabled('rename', session.renaming);
  setDisabled('restart', !session.ended || Boolean(session.operation && session.exitCode === 0));
  setDisabled('copy-cwd', !session.cwd);
  setDisabled('handoff', !HANDOFF_SOURCES.includes(session.target));
  setDisabled('close-right', !hasRight);
  setDisabled('close-ended', !hasEnded);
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
    const mark = createBrandNode(cli.id, { cli, size: 13, className: 'conv-glyph' });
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
  recordClosedSession(session);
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
  session.smoothCursor?.dispose();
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
      extraArgs: Array.isArray(session.extraArgs) && session.extraArgs.length ? session.extraArgs : null,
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
  if (session === active) {
    updateSessionBadge();
    renderSessionStatus(session);
  }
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
  // Tab reordering resolves DOM tabs through this attribute; keep it in step with the new id.
  session.wrapper.dataset.sessionId = String(newId);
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

function getPreferredShellId() {
  const pref = window.MotionSettings?.get?.('defaultShell') || '';
  if (pref && availableShells.some((s) => s.id === pref)) return pref;
  return availableShells[0]?.id || 'powershell';
}

function openDefaultShell(cwd) {
  const preferredId = getPreferredShellId();
  const defaultShell = availableShells.find((s) => s.id === preferredId)
    || availableShells[0]
    || { id: 'powershell', label: 'PowerShell' };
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
  const mark = createBrandNode(session.target, {
    cli,
    shellId: session.shellId || '',
    size: 18,
    variant: 'tile',
    className: 'lazy-session-mark',
  });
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
  } else if (target !== 'shell' && target !== 'maintenance') {
    const pref = window.MotionSettings?.getCliPref?.(target) || {};
    if (launchOpts.model === undefined) {
      launchOpts.model = pref.model || localStorage.getItem('motion-model-' + target) || '';
    }
    if (launchOpts.effort === undefined) {
      launchOpts.effort = pref.effort || localStorage.getItem('motion-effort-' + target) || '';
    }
    if (launchOpts.extraArgs === undefined && pref.extraArgs) {
      launchOpts.extraArgs = window.MotionSettings?.parseExtraArgs?.(pref.extraArgs) || [];
    }
  }

  await document.fonts.load('14px "Motion Symbols"', '\ue0b0').catch(() => {});
  const id = ++sessionCounter;
  const shellId = launchOpts.shellId || (target === 'shell' ? getPreferredShellId() : undefined);

  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  const mountInCollab = Boolean(launchOpts.collab && currentViewName === 'collab' && $('collab-terminal-host'));
  pane.hidden = mountInCollab ? !launchOpts.collabSelect : !shouldSelect;
  (mountInCollab ? $('collab-terminal-host') : $('terminals')).append(pane);

  const termTheme = typeof buildTerminalTheme === 'function'
    ? buildTerminalTheme(activeTheme, { material: selectedMaterial, opacity: bgOpacity / 100 })
    : (activeTheme.terminal || activeTheme.theme);
  const configuredScrollback = Number(window.MotionSettings?.get?.('scrollback')) || 4000;
  const terminal = new Terminal({
    allowTransparency: true,
    cursorStyle,
    cursorBlink: cursorBlink && !motionPreference.matches,
    fontFamily: terminalFontFamily(),
    fontSize,
    lineHeight: activeLineHeight.value,
    scrollback: configuredScrollback,
    theme: termTheme,
    windowsPty: { backend: 'conpty' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(pane);

  const cli = getCliById(target) || (typeof CLI_FALLBACK_META !== 'undefined' ? CLI_FALLBACK_META[target] : null);
  const wrapper = document.createElement('div');
  wrapper.className = 'session-tab';
  wrapper.dataset.sessionId = String(id);
  wrapper.draggable = true;
  wrapper.dataset.agentState = isLazy ? 'paused' : 'running';
  wrapper.dataset.unread = 'false';
  wrapper.dataset.lazy = String(isLazy);
  wrapper.dataset.active = 'false';

  const tab = button('', () => {
    const wasLazy = session.lazy;
    if (currentViewName !== 'terminal') setView('terminal');
    selectSession(session);
    if (wasLazy) activateLazySession(session);
  });
  tab.className = 'session-tab-btn';
  tab.title = sessionCwd ? `${title} · ${sessionCwd}` : title;
  const brandIcon = createSessionBrandIcon(target, cli, shellId);
  const titleEl = textSpan('session-tab-title', title);
  const shellTagText = resolveShellShortTag(target, shellId);
  const dot = createPebrelStatusIndicator(isLazy ? 'paused' : 'running', isLazy);
  tab.append(brandIcon, titleEl);
  if (shellTagText) {
    tab.append(textSpan('session-shell-tag mono', shellTagText));
  }
  tab.append(dot);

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
    extraArgs: Array.isArray(launchOpts.extraArgs) ? launchOpts.extraArgs : [],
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
  bindTabDragReorder(session);
  syncTabStripOverflow();
  session.smoothCursor = typeof window.createSmoothCursor === 'function'
    ? window.createSmoothCursor(session, getCursorConfig)
    : null;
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
    // App shortcuts (default or rebound) are handled by the document listener; letting xterm
    // consume them would send their control sequences to the PTY instead.
    const MS = window.MotionShortcuts;
    if (MS?.DEFS?.some((def) => MS.matchesEvent(def.id, event))) return false;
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
  if (window.MotionSettings?.get?.('restoreSessions') === 'off') return;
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

  if (visibleBytes > 0) {
    window.AnswerReaderController?.notifyNewOutput?.(session);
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

  if (session === active) {
    updateSessionBadge();
    renderSessionStatus(session);
  }
  maybeNotifySession(session, nextState, { code });
  renderProjectTree();
  updateStatusBar();
  contextUsage?.onSessionStateChanged(session);
  if (nextState === 'done') {
    window.WorkspaceDrawer?.onContextChanged?.();
  }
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
  window.WorkspaceDrawer?.onContextChanged?.();
});

new ResizeObserver(() => {
  if (!$('terminal').hidden && !$('workspace').classList.contains('is-resizing')) {
    active?.fit.fit();
  }
}).observe($('terminals'));

/* Command Palette */
function getCurrentThemeLabel() {
  if (selectedThemeId === 'system') return '跟随系统';
  return TERMINAL_THEMES.find((t) => t.id === selectedThemeId)?.name || selectedThemeId;
}

function persistThemeChoice(themeId) {
  selectedThemeId = themeId;
  if (window.MotionSettings) window.MotionSettings.set({ theme: themeId });
  else localStorage.setItem('motion-theme', themeId);
  applyAppearance();
}

function createThemePickerSubview() {
  let savedThemeId = selectedThemeId;
  const items = [
    {
      id: 'theme:system',
      themeId: 'system',
      label: '跟随系统',
      sub: selectedThemeId === 'system' ? '当前主题' : '自动适配浅色 / 深色',
      icon: 'monitor',
      active: selectedThemeId === 'system',
      keywords: 'theme system auto light dark 跟随系统 自动',
    },
    ...TERMINAL_THEMES.map((theme) => ({
      id: `theme:${theme.id}`,
      themeId: theme.id,
      label: theme.name,
      sub: selectedThemeId === theme.id ? '当前主题' : (theme.mode === 'light' ? '浅色' : '深色'),
      icon: theme.mode === 'light' ? 'sun' : 'moon',
      color: theme.accent,
      active: selectedThemeId === theme.id,
      keywords: `theme color ${theme.id} ${theme.name} ${theme.mode || ''}`,
    })),
  ];

  return {
    id: 'subview:themes',
    title: '切换终端主题',
    placeholder: '搜索终端主题（上下键实时预览）…',
    emptyText: '没有匹配的主题',
    items,
    onHighlight: (item) => {
      if (!item?.themeId || item.themeId === selectedThemeId) return;
      selectedThemeId = item.themeId;
      applyAppearance();
    },
    onSelect: (item) => {
      if (!item?.themeId) return false;
      persistThemeChoice(item.themeId);
      savedThemeId = item.themeId;
      showMotionToast(`已切换主题：${item.label}`, { tone: 'info', duration: 1800 });
      return true;
    },
    onCancel: () => {
      if (selectedThemeId !== savedThemeId) {
        selectedThemeId = savedThemeId;
        applyAppearance();
      }
    },
  };
}

function createBranchPickerSubview(targetCwd) {
  const cwd = targetCwd || active?.cwd || activeProject || homeDir;
  let pendingConfirmRef = null;

  const countRunningInCwd = () => [...sessions.values()].filter(
    (s) => !s.ended && !s.disposed && normalizeKey(s.cwd) === normalizeKey(cwd),
  ).length;

  return {
    id: `subview:branches:${normalizeKey(cwd)}`,
    title: '切换 Git 分支',
    subtitle: shortDirName(cwd),
    placeholder: '搜索本地或远端分支…',
    loadingText: '正在读取 Git 分支…',
    emptyText: '没有匹配的分支',
    loadItems: async () => {
      try {
        const info = await workspaceAction('branches', { cwd });
        const list = [];
        const localNames = Array.isArray(info?.local) ? info.local : [];
        const remoteNames = Array.isArray(info?.remote) ? info.remote : [];
        const current = info?.current || '';

        if (current && !localNames.includes(current)) {
          list.push({
            id: `branch:local:${current}`,
            group: '本地分支',
            label: current,
            sub: '当前分支',
            icon: 'branch',
            active: true,
            isCurrent: true,
            refSpec: `local:${current}`,
            keywords: `branch local current ${current}`,
          });
        }

        for (const name of localNames) {
          const isCurrent = Boolean(current && name === current);
          list.push({
            id: `branch:local:${name}`,
            group: '本地分支',
            label: name,
            sub: isCurrent ? '当前分支' : '本地',
            icon: 'branch',
            active: isCurrent,
            isCurrent,
            refSpec: `local:${name}`,
            keywords: `branch local ${name}`,
          });
        }

        for (const name of remoteNames) {
          const shortName = name.slice(name.indexOf('/') + 1);
          if (localNames.includes(shortName)) continue;
          list.push({
            id: `branch:remote:${name}`,
            group: '远端跟踪分支',
            label: name,
            sub: '远端跟踪',
            icon: 'branch',
            active: false,
            isCurrent: false,
            refSpec: `remote:${name}`,
            keywords: `branch remote track ${name} ${shortName}`,
          });
        }

        return list;
      } catch (err) {
        const msg = err?.message || '读取分支失败';
        if (/not a git repository/i.test(msg)) {
          throw new Error(`「${shortDirName(cwd)}」不是 Git 仓库`);
        }
        throw err;
      }
    },
    onInputChange: () => {
      pendingConfirmRef = null;
    },
    onSelect: async (item, ctx) => {
      if (!item?.refSpec) return false;
      if (item.isCurrent) {
        showMotionToast(`当前已在分支 ${item.label}`, { tone: 'info', duration: 1600 });
        return true;
      }
      const runningCount = countRunningInCwd();
      if (runningCount > 0 && pendingConfirmRef !== item.refSpec) {
        pendingConfirmRef = item.refSpec;
        return {
          keepOpen: true,
          banner: {
            tone: 'warning',
            text: `当前目录有 ${runningCount} 个运行中会话，再次按 Enter 或点击「${item.label}」确认切换。`,
          },
        };
      }
      ctx.setBanner({ tone: 'info', text: `正在切换到 ${item.label}…` });
      try {
        const switched = await workspaceAction('switch', { cwd, ref: item.refSpec });
        const nextBranch = switched || item.label;
        gitBranches[normalizeKey(cwd)] = gitBranches[cwd] = nextBranch;
        syncProjectHeaders();
        renderProjectTree();
        window.WorkspaceDrawer?.onContextChanged?.();
        if (window.WorkspaceDrawer?.isOpen?.()) {
          window.WorkspaceDrawer.refresh?.({ silent: true });
        }
        showMotionToast(`已切换到分支 ${nextBranch}`, { tone: 'success', duration: 2000 });
        return true;
      } catch (err) {
        pendingConfirmRef = null;
        return {
          keepOpen: true,
          banner: { tone: 'error', text: err?.message || '切换分支失败' },
        };
      }
    },
  };
}

function buildPaletteSessionItems() {
  const items = [];
  if (sessions.size > 0) {
    for (const session of sessions.values()) {
      const cli = getCliById(session.target);
      const stateText = AGENT_STATE_LABELS[session.agentState] || (session.ended ? '已退出' : '运行中');
      items.push({
        id: `tab:${session.id}`,
        kind: 'session',
        group: '已打开标签',
        label: session.title,
        sub: `${stateText} · ${shortDirName(session.cwd)}`,
        brand: session.target,
        shellId: session.shellId || '',
        color: cli?.color,
        active: session === active,
        keywords: `tab session switch open ${session.title} ${session.cwd} ${session.target}`,
        run: () => {
          setView('terminal');
          selectSession(session);
        },
      });
    }
  }
  return items;
}

function buildPaletteLaunchItems() {
  const items = [];
  const cwd = activeProject || homeDir;
  for (const cli of catalog) {
    if (cli.installed) {
      items.push({
        id: `cli-new:${cli.id}`,
        kind: 'launch',
        group: '启动 AI CLI',
        label: `新建 ${cli.name} 对话`,
        sub: shortDirName(cwd),
        brand: cli.id,
        color: cli.color,
        keywords: `run launch cli ${cli.id} ${cli.command}`,
        run: () => openSession(cli.id, cli.name, { cwd }),
      });
      items.push({
        id: `cli-cont:${cli.id}`,
        kind: 'launch',
        group: '启动 AI CLI',
        label: `续聊上次 ${cli.name}`,
        sub: `${cli.command} continue`,
        brand: cli.id,
        color: cli.color,
        keywords: `continue resume ${cli.id} ${cli.command}`,
        run: () => openSession(cli.id, `${cli.name} · 续聊`, { cwd, mode: 'continue' }),
      });
    }
  }
  const shells = availableShells.length ? availableShells : [{ id: 'powershell', label: 'PowerShell', shortLabel: 'PS' }];
  for (const shell of shells) {
    items.push({
      id: `shell:${shell.id}`,
      kind: 'launch',
      group: '新建 Shell',
      label: `新建 ${shell.label}`,
      sub: shortDirName(cwd),
      shortcut: shell.id === getPreferredShellId?.() ? 'Ctrl⇧T' : undefined,
      brand: 'shell',
      shellId: shell.id,
      keywords: `shell terminal ${shell.id} ${shell.shortLabel}`,
      run: () => openSession('shell', shell.label, { shellId: shell.id, cwd }),
    });
  }
  return items;
}

function buildPaletteProjectItems() {
  const items = [];
  for (const project of getAllProjects()) {
    const branch = getGitBranch(project.path);
    items.push({
      id: `project:${project.key}`,
      kind: 'project',
      group: '切换项目',
      label: shortDirName(project.path),
      sub: branch ? `${branch} · ${project.path}` : project.path,
      icon: 'folder',
      active: Boolean(activeProject && normalizeKey(activeProject) === project.key),
      keywords: `project folder dir ${project.path} ${branch}`,
      run: () => showProject(project.path),
    });
  }
  return items;
}

function buildPaletteHistoryItems(limit = 20) {
  const items = [];
  const source = Number.isFinite(limit) ? historyConversations.slice(0, limit) : historyConversations;
  for (const conv of source) {
    const cli = getCliById(conv.cliId);
    const shortSum = conv.summary ? (conv.summary.length > 36 ? `${conv.summary.slice(0, 36)}…` : conv.summary) : '';
    const subParts = [cli?.name || conv.cliId];
    if (conv.cwd) subParts.push(shortDirName(conv.cwd));
    if (shortSum) subParts.push(shortSum);
    items.push({
      id: `history:${conv.cliId}:${conv.id}`,
      kind: 'history',
      group: '恢复历史对话',
      label: conv.title,
      sub: subParts.join(' · '),
      brand: conv.cliId || 'shell',
      color: cli?.color,
      keywords: `history resume conversation ${conv.cliId} ${conv.cwd} ${conv.summary || ''} ${conv.firstPrompt || ''} ${conv.lastReply || ''}`,
      run: () => resumeHistoryConversation(conv, conv.cwd || activeProject || homeDir),
    });
  }
  return items;
}

function buildPaletteCurrentTerminalItems() {
  if (!active) return [];
  const items = [
    ...(!active.ended ? [{
      id: 'term:attach-file',
      kind: 'command',
      group: '当前终端',
      label: '添加文件到对话…',
      icon: 'paperclip',
      keywords: 'attach file path insert 添加 文件 附件 路径',
      run: () => {
        setView('terminal');
        pickFilesForSession(active);
      },
    }] : []),
    {
      id: 'term:reader',
      kind: 'command',
      group: '当前终端',
      label: '沉浸阅读最近输出',
      icon: 'reader',
      keywords: 'reader answer markdown math 阅读 回答',
      run: () => {
        setView('terminal');
        openLatestReader(active);
      },
    },
    {
      id: 'term:search',
      kind: 'command',
      group: '当前终端',
      label: '搜索终端内容',
      shortcut: 'Ctrl⇧F',
      icon: 'search',
      keywords: 'search find',
      run: () => {
        setView('terminal');
        terminalSearch.open();
      },
    },
    {
      id: 'term:clear',
      kind: 'command',
      group: '当前终端',
      label: '清空终端屏幕',
      icon: 'clear',
      keywords: 'clear screen',
      run: () => {
        setView('terminal');
        active?.terminal.clear();
        terminalSearch.refresh({ scroll: false });
        active?.terminal.focus();
      },
    },
    {
      id: 'term:rename',
      kind: 'command',
      group: '当前终端',
      label: '重命名当前标签',
      icon: 'edit',
      keywords: 'rename tab title',
      run: () => {
        setView('terminal');
        beginRenameTab(active);
      },
    },
    {
      id: 'term:close',
      kind: 'command',
      group: '当前终端',
      label: '关闭当前会话',
      shortcut: 'Ctrl⇧W',
      icon: 'close',
      keywords: 'close tab kill session',
      run: () => requestCloseSession(active),
    },
  ];
  if (active.ended && (!active.operation || active.exitCode !== 0)) {
    items.push({
      id: 'term:restart',
      kind: 'command',
      group: '当前终端',
      label: '重启当前会话',
      icon: 'restart',
      keywords: 'restart relaunch session',
      run: () => {
        setView('terminal');
        restartActiveSession();
      },
    });
  }
  return items;
}

function buildPaletteWorkspaceActionItems() {
  const branchCwd = active?.cwd || activeProject || homeDir;
  const currentBranch = getGitBranch(branchCwd);
  return [
    {
      id: 'cmd:switch-branch',
      kind: 'command',
      group: '工作区操作',
      label: '切换 Git 分支…',
      sub: currentBranch || shortDirName(branchCwd),
      icon: 'branch',
      hasSubmenu: true,
      keywords: 'git branch switch checkout 分支 切换',
      subview: () => createBranchPickerSubview(branchCwd),
    },
    {
      id: 'cmd:workspace-changes',
      kind: 'command',
      group: '工作区操作',
      label: '查看 Git 工作区变更',
      icon: 'gitDiff',
      keywords: 'git diff changes status review 变更 改动 差异',
      run: () => {
        setView('terminal');
        window.WorkspaceDrawer?.open?.('changes');
        syncWorkspaceDrawerButtonState();
      },
    },
    {
      id: 'cmd:workspace-files',
      kind: 'command',
      group: '工作区操作',
      label: '切换工作区文件面板',
      shortcut: window.MotionShortcuts?.getDisplayBadge?.('toggleWorkspaceDrawer') || 'Ctrl⇧E',
      icon: 'files',
      keywords: 'workspace files explorer drawer tree 工作区 文件 面板',
      run: () => {
        setView('terminal');
        window.WorkspaceDrawer?.toggle?.('files');
        syncWorkspaceDrawerButtonState();
      },
    },
    {
      id: 'cmd:open-project',
      kind: 'command',
      group: '工作区操作',
      label: '打开已有项目目录…',
      icon: 'folderOpen',
      keywords: 'add open project folder directory',
      run: pickAndAddProject,
    },
    {
      id: 'cmd:new-project',
      kind: 'command',
      group: '工作区操作',
      label: '新建项目…',
      icon: 'folderPlus',
      keywords: 'new init project git',
      run: () => openProjectDialog('init'),
    },
    {
      id: 'cmd:clone-project',
      kind: 'command',
      group: '工作区操作',
      label: '克隆 Git 仓库…',
      icon: 'download',
      keywords: 'clone repo github git',
      run: () => openProjectDialog('clone'),
    },
    {
      id: 'cmd:next-attention',
      kind: 'command',
      group: '工作区操作',
      label: '跳转到下一个需关注会话',
      shortcut: window.MotionShortcuts?.getDisplayBadge?.('nextAttention') || 'Ctrl⇧N',
      icon: 'bell',
      keywords: 'attention unread alert next session 需关注 待审批',
      run: jumpToNextAttentionSession,
    },
    ...(closedSessionsStack.length ? [{
      id: 'cmd:reopen-tab',
      kind: 'command',
      group: '工作区操作',
      label: `撤销关闭最近标签（${closedSessionsStack.at(-1)?.title || ''}）`,
      shortcut: window.MotionShortcuts?.getDisplayBadge?.('reopenTab') || 'Ctrl⇧Alt T',
      icon: 'undo',
      keywords: 'reopen undo tab closed 撤销关闭 恢复标签',
      run: reopenLastClosedSession,
    }] : []),
    {
      id: 'cmd:settings',
      kind: 'command',
      group: '工作区操作',
      label: '打开工作台设置',
      shortcut: window.MotionShortcuts?.getDisplayBadge?.('openSettings') || 'Ctrl ,',
      icon: 'settings',
      keywords: 'settings preferences theme font 设置',
      run: openSettingsView,
    },
    {
      id: 'cmd:launchpad',
      kind: 'command',
      group: '工作区操作',
      label: '打开 CLI 启动台',
      icon: 'launchpad',
      keywords: 'launchpad cli install update',
      run: () => {
        setView('launchpad');
        refreshCatalog();
      },
    },
    {
      id: 'cmd:terminal-view',
      kind: 'command',
      group: '工作区操作',
      label: '切换到终端工作台',
      icon: 'terminal',
      keywords: 'terminal workspace',
      run: () => setView('terminal'),
    },
    {
      id: 'cmd:collab-view',
      kind: 'command',
      group: '工作区操作',
      label: '打开多 CLI 协同工作区',
      icon: 'collab',
      keywords: 'collab multi cli swarm team leader worker',
      run: () => setView('collab'),
    },
    {
      id: 'cmd:new-collab',
      kind: 'command',
      group: '工作区操作',
      label: '新建多 CLI 协同任务…',
      icon: 'plus',
      keywords: 'new collab multi cli task worktree',
      run: () => window.collabUI?.openCreateDialog(),
    },
    {
      id: 'cmd:toggle-sidebar',
      kind: 'command',
      group: '工作区操作',
      label: '切换侧栏显示',
      shortcut: 'Ctrl⇧B',
      icon: 'sidebar',
      keywords: 'sidebar toggle',
      run: toggleSidebar,
    },
    {
      id: 'cmd:refresh',
      kind: 'command',
      group: '工作区操作',
      label: '刷新项目与历史对话',
      icon: 'refresh',
      keywords: 'refresh reload history projects',
      run: refreshWorkspaceData,
    },
    {
      id: 'cmd:notifications',
      kind: 'command',
      group: '工作区操作',
      label: isNotificationsEnabled() ? '关闭桌面完成通知' : '开启桌面完成通知',
      icon: isNotificationsEnabled() ? 'bellOff' : 'bell',
      keywords: 'notify notification toggle desktop alert',
      run: () => {
        const next = !isNotificationsEnabled();
        if (window.MotionSettings) window.MotionSettings.set({ notifications: next });
        else localStorage.setItem('motion-notifications', next ? '1' : '0');
        syncPreferenceCheckboxes();
        setTransientStatus(next ? '已开启桌面通知。' : '已关闭桌面通知。', 2200);
      },
    },
    {
      id: 'cmd:zoom-in',
      kind: 'command',
      group: '工作区操作',
      label: '放大终端字号',
      shortcut: 'Ctrl =',
      icon: 'zoomIn',
      keywords: 'font zoom increase larger',
      run: () => setFontSize(fontSize + 1),
    },
    {
      id: 'cmd:zoom-out',
      kind: 'command',
      group: '工作区操作',
      label: '缩小终端字号',
      shortcut: 'Ctrl -',
      icon: 'zoomOut',
      keywords: 'font zoom decrease smaller',
      run: () => setFontSize(fontSize - 1),
    },
    {
      id: 'cmd:zoom-reset',
      kind: 'command',
      group: '工作区操作',
      label: '重置终端字号 (14px)',
      shortcut: 'Ctrl 0',
      icon: 'type',
      keywords: 'font zoom reset default',
      run: () => setFontSize(14),
    },
  ];
}

function buildPaletteAppearanceItems() {
  return [
    {
      id: 'cmd:switch-theme',
      kind: 'theme',
      group: '外观与主题',
      label: '切换终端主题…',
      sub: getCurrentThemeLabel(),
      icon: 'palette',
      hasSubmenu: true,
      keywords: 'theme color appearance palette 主题 配色 切换',
      subview: createThemePickerSubview,
    },
    {
      id: 'material:acrylic',
      kind: 'theme',
      group: '外观与主题',
      label: '切换亚克力通透材质',
      sub: selectedMaterial === 'acrylic' ? '当前已启用' : 'Windows 原生亚克力模糊透出',
      icon: 'sparkles',
      active: selectedMaterial === 'acrylic',
      keywords: 'material acrylic glass blur 亚克力 毛玻璃 材质',
      run: () => {
        setMaterialMode('acrylic');
        showMotionToast('已切换为亚克力通透材质', { tone: 'info' });
      },
    },
    {
      id: 'material:mica',
      kind: 'theme',
      group: '外观与主题',
      label: '切换 Mica 轻玻璃材质',
      sub: selectedMaterial === 'mica' ? '当前已启用' : '柔和采色轻玻璃背景',
      icon: 'layers',
      active: selectedMaterial === 'mica',
      keywords: 'material mica glass 轻玻璃 材质',
      run: () => {
        setMaterialMode('mica');
        showMotionToast('已切换为 Mica 轻玻璃材质', { tone: 'info' });
      },
    },
    {
      id: 'material:solid',
      kind: 'theme',
      group: '外观与主题',
      label: '切换经典纯色',
      sub: selectedMaterial === 'solid' ? '当前已启用' : '使用高对比度经典纯色界面',
      icon: 'monitor',
      active: selectedMaterial === 'solid',
      keywords: 'material solid classic opaque 经典纯色 材质',
      run: () => {
        setMaterialMode('solid');
        showMotionToast('已切换为经典纯色材质', { tone: 'info' });
      },
    },
    {
      id: 'layout:tabs',
      kind: 'theme',
      group: '外观与主题',
      label: tabLayoutMode === 'top' ? '切换为侧边胶囊标签布局' : '切换为顶部融合标签布局',
      icon: tabLayoutMode === 'top' ? 'panelLeft' : 'panelTop',
      keywords: 'tabs layout top sidebar pebrel 标签布局 顶部 侧边',
      run: () => {
        const next = tabLayoutMode === 'top' ? 'sidebar' : 'top';
        applyTabLayoutMode(next, { persist: true, autoExpandSidebar: next === 'sidebar' });
        showMotionToast(next === 'sidebar' ? '已切换为侧边标签布局' : '已切换为顶部融合标签', { tone: 'info' });
      },
    },
    {
      id: 'cursor:smooth',
      kind: 'theme',
      group: '外观与主题',
      label: smoothCursorMode === 'smooth' ? '关闭平滑光标' : '开启平滑光标 (90ms)',
      icon: 'cursor',
      keywords: 'cursor smooth blink 光标 平滑',
      run: () => {
        const next = smoothCursorMode === 'smooth' ? 'off' : 'smooth';
        setSmoothCursorMode(next);
        showMotionToast(next === 'smooth' ? '已开启平滑光标' : '已关闭平滑光标', { tone: 'info' });
      },
    },
  ];
}

function buildPaletteDirectThemeItems() {
  return [
    {
      id: 'theme:system',
      kind: 'theme',
      group: '终端主题',
      label: '切换主题：跟随系统',
      icon: 'monitor',
      active: selectedThemeId === 'system',
      keywords: 'theme system auto light dark 跟随系统',
      run: () => persistThemeChoice('system'),
    },
    ...TERMINAL_THEMES.map((theme) => ({
      id: `theme:${theme.id}`,
      kind: 'theme',
      group: '终端主题',
      label: `切换主题：${theme.name}`,
      icon: theme.mode === 'light' ? 'sun' : 'moon',
      color: theme.accent,
      active: selectedThemeId === theme.id,
      keywords: `theme color ${theme.id} ${theme.name} ${theme.mode || ''}`,
      run: () => persistThemeChoice(theme.id),
    })),
  ];
}

const commandPalette = createCommandPalette({
  dialog: $('command-palette'),
  input: $('palette-input'),
  list: $('palette-list'),
  closeBtn: $('palette-close'),
  tabsEl: $('palette-tabs'),
  crumbEl: $('palette-subview-crumb'),
  crumbTitleEl: $('palette-subview-title'),
  crumbSubEl: $('palette-subview-sub'),
  searchGlyphEl: $('palette-search-glyph'),
  bannerEl: $('palette-banner'),
  footerEl: $('palette-footer'),
  escLabelEl: $('palette-esc-label'),
  tabs: [
    { id: 'featured', label: '常用' },
    { id: 'actions', label: '操作' },
    { id: 'workspace', label: '项目与历史' },
    { id: 'launch', label: '启动' },
  ],
  defaultTab: 'featured',
  onClose: ({ executed }) => {
    if (!executed && !$('terminal').hidden) active?.terminal.focus();
  },
  getItems: ({ tab, query, prefixMode, mruList }) => {
    // Global cross-category search when typing or using prefix in the default "常用" tab
    if (tab === 'featured' && (query || prefixMode !== 'all')) {
      return [
        ...buildPaletteSessionItems(),
        ...buildPaletteCurrentTerminalItems(),
        ...buildPaletteWorkspaceActionItems(),
        ...buildPaletteAppearanceItems(),
        ...buildPaletteLaunchItems(),
        ...buildPaletteProjectItems(),
        ...buildPaletteHistoryItems(Infinity),
        ...buildPaletteDirectThemeItems(),
      ];
    }

    if (tab === 'featured') {
      const actionPool = [
        ...buildPaletteCurrentTerminalItems(),
        ...buildPaletteWorkspaceActionItems(),
        ...buildPaletteAppearanceItems(),
      ];
      const sessionItems = buildPaletteSessionItems();
      const mruPool = [
        ...actionPool,
        ...sessionItems,
        ...buildPaletteLaunchItems(),
        ...buildPaletteProjectItems(),
        ...buildPaletteHistoryItems(20),
      ];
      const byId = new Map();
      for (const item of mruPool) {
        if (item.id && !byId.has(item.id)) byId.set(item.id, item);
      }

      const seen = new Set();
      const result = [];

      // 1. Up to 4 recently used items (deduplicated from sections below)
      let recentCount = 0;
      for (const mruKey of mruList || []) {
        if (recentCount >= 4) break;
        const found = byId.get(mruKey);
        if (!found || seen.has(found.id)) continue;
        seen.add(found.id);
        recentCount++;
        result.push({ ...found, group: '最近使用' });
      }

      // 2. Curated high-frequency actions (~8 items)
      const curatedIds = active
        ? [
          'cmd:switch-branch',
          'cmd:workspace-changes',
          'cmd:workspace-files',
          'term:reader',
          'term:search',
          'cmd:switch-theme',
          'cmd:open-project',
          'cmd:settings',
        ]
        : [
          'cmd:switch-branch',
          'cmd:workspace-changes',
          'cmd:workspace-files',
          'cmd:open-project',
          'cmd:new-project',
          'cmd:switch-theme',
          'cmd:collab-view',
          'cmd:settings',
        ];
      for (const id of curatedIds) {
        const found = byId.get(id);
        if (!found || seen.has(found.id)) continue;
        seen.add(found.id);
        result.push({ ...found, group: '常用操作' });
      }

      // 3. Up to 3 open sessions (preferring other sessions for quick switching)
      const orderedSessions = [
        ...sessionItems.filter((s) => !s.active),
        ...sessionItems.filter((s) => s.active),
      ];
      let addedSessions = 0;
      for (const s of orderedSessions) {
        if (addedSessions >= 3) break;
        if (seen.has(s.id)) continue;
        seen.add(s.id);
        addedSessions++;
        result.push(s);
      }

      return result;
    }

    if (tab === 'actions') {
      const items = [
        ...buildPaletteCurrentTerminalItems(),
        ...buildPaletteWorkspaceActionItems(),
        ...buildPaletteAppearanceItems(),
      ];
      if (prefixMode === 'theme') items.push(...buildPaletteDirectThemeItems());
      return items;
    }

    if (tab === 'workspace') {
      return [
        ...buildPaletteSessionItems(),
        ...buildPaletteProjectItems(),
        ...buildPaletteHistoryItems(query ? Infinity : 20),
      ];
    }

    if (tab === 'launch') {
      return buildPaletteLaunchItems();
    }

    return [];
  },
});

function openBranchPicker(targetCwd) {
  commandPalette.openSubview(createBranchPickerSubview(targetCwd));
}
window.openBranchPicker = openBranchPicker;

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
    renderDefaultShellSelect?.();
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
  window.WorkspaceDrawer?.onContextChanged?.();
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

let draggingTabSession = null;

function reorderSessionsFromDom() {
  const list = $('session-list');
  if (!list) return;
  const ordered = [];
  list.querySelectorAll(':scope > .session-tab[data-session-id]').forEach((el) => {
    const sid = Number(el.dataset.sessionId);
    const s = sessions.get(sid);
    if (s && !s.disposed) ordered.push(s);
  });
  for (const s of sessions.values()) {
    if (!ordered.includes(s)) ordered.push(s);
  }
  sessions.clear();
  for (const s of ordered) sessions.set(s.id, s);
  saveOpenSessionsState();
}

function bindTabDragReorder(session) {
  const { wrapper } = session;
  wrapper.addEventListener('dragstart', (event) => {
    if (session.renaming) {
      event.preventDefault();
      return;
    }
    draggingTabSession = session;
    wrapper.classList.add('is-dragging');
    try {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(session.id));
    } catch { /* ignore */ }
  });
  wrapper.addEventListener('dragover', (event) => {
    if (!draggingTabSession || draggingTabSession === session) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const rect = wrapper.getBoundingClientRect();
    const isSidebar = tabLayoutMode === 'sidebar';
    const before = isSidebar
      ? (event.clientY - rect.top) < rect.height / 2
      : (event.clientX - rect.left) < rect.width / 2;
    wrapper.dataset.dropPos = before ? 'before' : 'after';
  });
  wrapper.addEventListener('dragleave', () => {
    delete wrapper.dataset.dropPos;
  });
  wrapper.addEventListener('drop', (event) => {
    if (!draggingTabSession || draggingTabSession === session) return;
    event.preventDefault();
    const pos = wrapper.dataset.dropPos || 'before';
    delete wrapper.dataset.dropPos;
    const parent = wrapper.parentElement;
    if (!parent) return;
    if (pos === 'after') parent.insertBefore(draggingTabSession.wrapper, wrapper.nextSibling);
    else parent.insertBefore(draggingTabSession.wrapper, wrapper);
    reorderSessionsFromDom();
    syncTabStripOverflow();
  });
  wrapper.addEventListener('dragend', () => {
    draggingTabSession = null;
    wrapper.classList.remove('is-dragging');
    document.querySelectorAll('.session-tab[data-drop-pos]').forEach((el) => delete el.dataset.dropPos);
  });
}

function syncTabStripOverflow() {
  const strip = $('topbar-tab-strip');
  const list = $('session-list');
  if (!strip || !list) return;
  if (tabLayoutMode === 'sidebar') {
    strip.dataset.overflowLeft = 'false';
    strip.dataset.overflowRight = 'false';
    return;
  }
  const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
  strip.dataset.overflowLeft = String(list.scrollLeft > 4);
  strip.dataset.overflowRight = String(maxScroll - list.scrollLeft > 4);
}

function initTabStripOverflow() {
  const list = $('session-list');
  if (!list) return;
  list.addEventListener('wheel', (event) => {
    if (tabLayoutMode === 'sidebar') return;
    if (list.scrollWidth <= list.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault();
      list.scrollLeft += event.deltaY;
      syncTabStripOverflow();
    }
  }, { passive: false });
  list.addEventListener('scroll', syncTabStripOverflow, { passive: true });
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(syncTabStripOverflow);
    ro.observe(list);
  }
  syncTabStripOverflow();
}

/* Global Keyboard Shortcuts */
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return;
  if (document.querySelector('.work-dialog[open]')) return;
  if (typeof recordingShortcutId !== 'undefined' && recordingShortcutId) return;

  const key = event.key.toLowerCase();
  const inXterm = Boolean(event.target?.classList?.contains('xterm-helper-textarea'));
  const inTextInput = Boolean(event.target?.matches?.('input, textarea:not(.xterm-helper-textarea), [contenteditable="true"]'));

  if (event.key === 'F3' && terminalSearch.isOpen()) {
    event.preventDefault();
    terminalSearch.step(event.shiftKey ? -1 : 1);
    return;
  }

  // Esc closes file preview first, or returns from Settings / Launchpad back to Terminal view
  if (event.key === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !commandPalette.isOpen()) {
    if (window.WorkspaceDrawer?.isPreviewOpen?.() && !document.querySelector('[popover]:popover-open')) {
      event.preventDefault();
      event.stopPropagation();
      window.WorkspaceDrawer.closePreview();
      return;
    }
    if ((currentViewName === 'settings' || currentViewName === 'launchpad') && !inTextInput) {
      if (!document.querySelector('[popover]:popover-open')) {
        event.preventDefault();
        setView('terminal');
        return;
      }
    }
  }

  const MS = window.MotionShortcuts;
  const match = (id) => Boolean(MS?.matchesEvent?.(id, event));

  // Command Palette: customizable binding, plus Ctrl+Shift+P fallback & Ctrl+K outside xterm/inputs
  if (match('palette')
    || (event.ctrlKey && event.shiftKey && !event.altKey && key === 'p')
    || (event.ctrlKey && !event.shiftKey && !event.altKey && key === 'k' && !inXterm && !inTextInput)) {
    event.preventDefault();
    if (commandPalette.isOpen()) commandPalette.close();
    else commandPalette.open();
    return;
  }

  if (commandPalette.isOpen()) return;

  // Sidebar toggle
  if (match('toggleSidebar') || (event.ctrlKey && !event.shiftKey && !event.altKey && key === 'b' && !inXterm && !inTextInput)) {
    event.preventDefault();
    toggleSidebar();
    return;
  }

  // Workspace Files & Git Changes Drawer toggle
  if (match('toggleWorkspaceDrawer')) {
    event.preventDefault();
    toggleWorkspaceDrawerFromUi();
    return;
  }

  if (inTextInput) return;

  if (match('openSettings')) {
    event.preventDefault();
    if (currentViewName === 'settings') setView('terminal');
    else openSettingsView();
    return;
  }
  if (match('viewTerminal')) {
    event.preventDefault();
    setView('terminal');
    return;
  }
  if (match('viewCollab')) {
    event.preventDefault();
    setView('collab');
    return;
  }
  if (match('viewLaunchpad')) {
    event.preventDefault();
    setView('launchpad');
    refreshCatalog();
    return;
  }
  if (match('zoomIn')) {
    event.preventDefault();
    setFontSize(fontSize + 1);
    return;
  }
  if (match('zoomOut')) {
    event.preventDefault();
    setFontSize(fontSize - 1);
    return;
  }
  if (match('zoomReset')) {
    event.preventDefault();
    setFontSize(14);
    return;
  }
  if (match('searchTerminal')) {
    if (active) {
      event.preventDefault();
      setView('terminal');
      terminalSearch.open();
    }
    return;
  }
  if (match('readLatest')) {
    if (active) {
      event.preventDefault();
      setView('terminal');
      const sel = active.terminal.getSelection();
      if (sel) showReader(active, sel);
      else openLatestReader(active);
    }
    return;
  }
  if (match('reopenTab')) {
    event.preventDefault();
    reopenLastClosedSession();
    return;
  }
  if (match('newTab')) {
    event.preventDefault();
    openDefaultShell();
    return;
  }
  if (match('closeTab') && active) {
    event.preventDefault();
    requestCloseSession(active);
    return;
  }
  if (match('nextAttention')) {
    event.preventDefault();
    jumpToNextAttentionSession();
    return;
  }

  // Standard tab navigation: Ctrl+Tab / Ctrl+PageUp/Down / Ctrl+1..9
  if (event.ctrlKey && !event.altKey) {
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

/* Workspace Files & Git Changes Drawer Integration */
let workspaceChangesCount = 0;

function syncWorkspaceDrawerButtonTitle() {
  const btn = $('workspace-drawer-btn');
  if (!btn) return;
  const badge = window.MotionShortcuts?.getDisplayBadge?.('toggleWorkspaceDrawer') || 'Ctrl⇧E';
  btn.title = workspaceChangesCount > 0
    ? `工作区文件与变更 · ${workspaceChangesCount} 项改动 (${badge})`
    : `工作区文件与变更 (${badge})`;
}

function syncWorkspaceDrawerButtonState() {
  const btn = $('workspace-drawer-btn');
  if (!btn) return;
  const drawerEl = $('workspace-drawer');
  const open = typeof window.WorkspaceDrawer?.isOpen === 'function'
    ? Boolean(window.WorkspaceDrawer.isOpen())
    : Boolean(drawerEl && !drawerEl.hidden);
  btn.setAttribute('aria-pressed', String(open));
}

function updateWorkspaceChangesBadge(count) {
  const n = Number.isFinite(Number(count)) ? Math.max(0, Math.floor(Number(count))) : 0;
  workspaceChangesCount = n;
  const badgeEl = $('workspace-changes-badge');
  if (badgeEl) {
    badgeEl.hidden = n <= 0;
    badgeEl.textContent = n > 99 ? '99+' : (n > 0 ? String(n) : '');
  }
  syncWorkspaceDrawerButtonTitle();
}

function toggleWorkspaceDrawerFromUi() {
  const switchingView = currentViewName !== 'terminal';
  setView('terminal');
  if (switchingView && window.WorkspaceDrawer?.isOpen?.()) {
    window.WorkspaceDrawer?.open?.();
  } else {
    window.WorkspaceDrawer?.toggle?.();
  }
  syncWorkspaceDrawerButtonState();
}

/* Event Bindings */
$('toggle-sidebar').addEventListener('click', toggleSidebar);
$('workspace-drawer-btn')?.addEventListener('click', toggleWorkspaceDrawerFromUi);
if ($('workspace-drawer') && typeof MutationObserver === 'function') {
  new MutationObserver(syncWorkspaceDrawerButtonState).observe($('workspace-drawer'), {
    attributes: true,
    attributeFilter: ['hidden'],
  });
}
$('attention-jump-btn')?.addEventListener('click', jumpToNextAttentionSession);
$('new-conv-btn')?.addEventListener('click', (event) => {
  if (event.shiftKey) {
    event.preventDefault();
    event.stopPropagation();
    closePopover('new-conv-popover');
    openDefaultShell();
  }
});
$('new-conv-btn')?.addEventListener('auxclick', (event) => {
  if (event.button === 1) {
    event.preventDefault();
    closePopover('new-conv-popover');
    openDefaultShell();
  }
});
$('sidebar-tabs-body')?.addEventListener('dblclick', (event) => {
  if (event.target.closest('.session-tab, button, input')) return;
  openDefaultShell();
});
$('read-answer-btn')?.addEventListener('click', () => {
  if (!active) return;
  if (window.AnswerReaderController?.isOpen?.()) {
    window.AnswerReaderController.close();
    return;
  }
  const sel = active.terminal.getSelection();
  if (sel) showReader(active, sel);
  else openLatestReader(active);
});
$('sidebar-new-conv-btn')?.addEventListener('click', (event) => {
  event.preventDefault();
  event.stopPropagation();
  const pop = $('new-conv-popover');
  if (!pop) return;
  try {
    if (pop.matches(':popover-open')) pop.hidePopover();
    else pop.showPopover({ source: event.currentTarget });
  } catch { /* ignore */ }
});
$('open-palette').addEventListener('click', () => commandPalette.open());
$('collab-view')?.addEventListener('click', () => {
  setView(currentViewName === 'collab' ? 'terminal' : 'collab');
});
$('launchpad-view').addEventListener('click', () => {
  if (currentViewName === 'launchpad') {
    setView('terminal');
  } else {
    setView('launchpad');
    refreshCatalog();
  }
});
$('setting-bg-opacity')?.addEventListener('input', (event) => {
  setBgOpacity(event.target.value, { persist: false });
});
$('setting-bg-opacity')?.addEventListener('change', (event) => {
  setBgOpacity(event.target.value, { persist: true });
});
$('setting-cursor-blink')?.addEventListener('change', (event) => {
  setCursorBlink(event.target.checked);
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
initSettingsNavigation();
initSidebarResizer();
initTabStripOverflow();
applyTabLayoutMode(tabLayoutMode, { persist: false });
syncSidebarState();
applyAppearance();
syncShortcutTooltips();
initGlassSheen();
initSlidingIndicators();
initNativeFileDrop();
updateSessionBadge();
updateAttentionIndicator();
hydrateAppInfo();
window.MotionSettings?.hydrateFromDisk?.().then((changed) => {
  if (changed) applySettingsSnapshotToRuntime();
});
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
  attachFilesToSession: (session) => pickFilesForSession(session),
  closeSession: (session) => removeSession(session),
  toast: (message, opts) => showMotionToast(message, opts),
  setView,
  getCurrentView: () => currentViewName,
  shortDirName,
});
window.WorkspaceDrawer?.init?.({
  getActiveSession: () => active,
  getActiveProject: () => activeProject || homeDir,
  getCurrentView: () => currentViewName,
  insertFiles: (items) => (active ? insertFilesIntoSession(active, items) : false),
  sendPromptToSession: (session, text) => {
    const target = session || active;
    if (!target || target.lazy || !isSessionInteractive(target)) return false;
    const clean = String(text || '').replace(/\r\n?/g, '\n').trim();
    if (!clean) return false;
    setView('terminal');
    if (active !== target) selectSession(target);
    sendInput(target, `${clean}\r`);
    target.terminal?.focus();
    return true;
  },
  closeUsageDock: () => contextUsage?.closeDock?.(),
  toast: (msg, opts) => showMotionToast(msg, opts),
  onBadgeCountChange: (count) => updateWorkspaceChangesBadge(count),
  onSwitchBranch: (dir) => openBranchPicker(dir),
});
function refreshTerminalFontMetrics() {
  const family = terminalFontFamily();
  for (const session of sessions.values()) {
    if (session.disposed) continue;
    session.terminal.options.fontFamily = 'monospace';
    session.terminal.options.fontFamily = family;
    session.terminal.clearTextureAtlas?.();
    session.smoothCursor?.refresh(true);
  }
  if (!$('terminal').hidden) active?.fit.fit();
  updateFontPreview();
}

syncWorkspaceDrawerButtonState();
syncWorkspaceDrawerButtonTitle();
refreshWorkspaceData();
refreshCatalog();

if (document.fonts && typeof document.fonts.load === 'function') {
  Promise.allSettled([
    document.fonts.load(`400 ${fontSize}px "OpenMono"`),
    document.fonts.load(`700 ${fontSize}px "OpenMono"`),
    document.fonts.ready,
  ]).then(() => {
    refreshTerminalFontMetrics();
  });
}
