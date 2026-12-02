(() => {
  /**
   * Data-driven keyboard shortcut registry with customizable bindings,
   * conflict detection, and PTY control-key protection.
   */
  const SHORTCUT_DEFS = [
    { id: 'palette', group: '视图与导航', label: '打开命令面板', defaultCombo: 'Ctrl+Shift+K', keywords: 'command palette 命令面板' },
    { id: 'toggleSidebar', group: '视图与导航', label: '切换侧栏显示', defaultCombo: 'Ctrl+Shift+B', keywords: 'sidebar 侧栏' },
    { id: 'toggleWorkspaceDrawer', group: '视图与导航', label: '切换工作区文件面板', defaultCombo: 'Ctrl+Shift+E', keywords: 'files explorer git diff drawer 工作区 文件 变更' },
    { id: 'openSettings', group: '视图与导航', label: '打开工作台设置', defaultCombo: 'Ctrl+,', keywords: 'settings preferences 设置' },
    { id: 'viewTerminal', group: '视图与导航', label: '切换到终端视图', defaultCombo: 'Ctrl+Alt+1', keywords: 'terminal view 终端' },
    { id: 'viewCollab', group: '视图与导航', label: '切换到多 CLI 协同', defaultCombo: 'Ctrl+Alt+2', keywords: 'collab 协同' },
    { id: 'viewLaunchpad', group: '视图与导航', label: '切换到 CLI 启动台', defaultCombo: 'Ctrl+Alt+3', keywords: 'launchpad 启动台' },

    { id: 'newTab', group: '终端与标签', label: '新建默认终端', defaultCombo: 'Ctrl+Shift+T', keywords: 'new tab shell 新建标签' },
    { id: 'closeTab', group: '终端与标签', label: '关闭当前会话', defaultCombo: 'Ctrl+Shift+W', keywords: 'close tab 关闭标签' },
    { id: 'reopenTab', group: '终端与标签', label: '撤销关闭最近标签', defaultCombo: 'Ctrl+Shift+Alt+T', keywords: 'reopen undo tab 撤销关闭' },
    { id: 'nextAttention', group: '终端与标签', label: '跳转到下一个需关注会话', defaultCombo: 'Ctrl+Shift+N', keywords: 'attention alert unread 需关注 待审批' },

    { id: 'searchTerminal', group: '编辑与阅读', label: '搜索终端内容', defaultCombo: 'Ctrl+Shift+F', keywords: 'search find 搜索' },
    { id: 'readLatest', group: '编辑与阅读', label: '沉浸阅读最近输出或选区', defaultCombo: 'Ctrl+Shift+R', keywords: 'reader markdown 阅读' },
    { id: 'zoomIn', group: '编辑与阅读', label: '放大终端字号', defaultCombo: 'Ctrl+=', keywords: 'zoom font increase 放大' },
    { id: 'zoomOut', group: '编辑与阅读', label: '缩小终端字号', defaultCombo: 'Ctrl+-', keywords: 'zoom font decrease 缩小' },
    { id: 'zoomReset', group: '编辑与阅读', label: '重置终端字号', defaultCombo: 'Ctrl+0', keywords: 'zoom font reset 重置' },
  ];

  // Raw single-Ctrl combinations heavily used by shells & AI CLIs inside PTY
  const PTY_RESERVED_CTRL_KEYS = new Set([
    'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l',
    'm', 'n', 'o', 'p', 'q', 'r', 's', 't', 'u', 'v', 'w', 'x', 'y', 'z',
  ]);

  const MODIFIER_ONLY_KEYS = new Set(['control', 'shift', 'alt', 'meta', 'os']);

  function normalizeKeyName(rawKey) {
    if (!rawKey) return '';
    const k = String(rawKey);
    if (k === ' ') return 'Space';
    if (k === '+') return '=';
    if (k.length === 1) return k.toUpperCase();
    const map = {
      escape: 'Esc',
      arrowup: 'Up',
      arrowdown: 'Down',
      arrowleft: 'Left',
      arrowright: 'Right',
      pageup: 'PageUp',
      pagedown: 'PageDown',
      backspace: 'Backspace',
      delete: 'Delete',
      enter: 'Enter',
      tab: 'Tab',
    };
    return map[k.toLowerCase()] || k;
  }

  function normalizeCombo(combo) {
    if (!combo || typeof combo !== 'string') return '';
    const parts = combo.split('+').map((s) => s.trim()).filter(Boolean);
    let ctrl = false;
    let alt = false;
    let shift = false;
    let key = '';
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (lower === 'ctrl' || lower === 'control') ctrl = true;
      else if (lower === 'alt') alt = true;
      else if (lower === 'shift') shift = true;
      else key = normalizeKeyName(part);
    }
    if (!key) return '';
    const out = [];
    if (ctrl) out.push('Ctrl');
    if (shift) out.push('Shift');
    if (alt) out.push('Alt');
    out.push(key);
    return out.join('+');
  }

  function eventToCombo(event) {
    if (!event || event.isComposing || event.keyCode === 229) return '';
    const lower = (event.key || '').toLowerCase();
    if (MODIFIER_ONLY_KEYS.has(lower)) return '';
    const parts = [];
    if (event.ctrlKey) parts.push('Ctrl');
    if (event.shiftKey) parts.push('Shift');
    if (event.altKey) parts.push('Alt');
    let key = normalizeKeyName(event.key);
    // When Shift is held with symbol/digit keys, prefer event.code for stable binding
    if (event.code) {
      if (event.code.startsWith('Key') && event.code.length === 4) {
        key = event.code.slice(3).toUpperCase();
      } else if (event.code.startsWith('Digit') && event.code.length === 6) {
        key = event.code.slice(5);
      } else if (event.code === 'Equal') {
        key = '=';
      } else if (event.code === 'Minus') {
        key = '-';
      } else if (event.code === 'Comma') {
        key = ',';
      } else if (event.code === 'Period') {
        key = '.';
      } else if (event.code === 'Slash') {
        key = '/';
      }
    }
    if (!key) return '';
    parts.push(key);
    return normalizeCombo(parts.join('+'));
  }

  function validateBinding(actionId, combo) {
    const norm = normalizeCombo(combo);
    if (!norm) return { ok: false, reason: '请按下有效的快捷键组合。' };
    const tokens = norm.split('+');
    const key = tokens[tokens.length - 1];
    const hasCtrl = tokens.includes('Ctrl');
    const hasShift = tokens.includes('Shift');
    const hasAlt = tokens.includes('Alt');

    // Require at least Ctrl or Alt (or Function key F1-F12) so regular typing in terminal isn't hijacked
    const isFnKey = /^F([1-9]|1[0-2])$/i.test(key);
    if (!hasCtrl && !hasAlt && !isFnKey) {
      return { ok: false, reason: '快捷键需包含 Ctrl、Alt 或功能键（F1–F12），避免干扰终端输入。' };
    }
    // Protect raw Ctrl+A..Z for PTY shells/CLIs
    if (hasCtrl && !hasShift && !hasAlt && PTY_RESERVED_CTRL_KEYS.has(key.toLowerCase())) {
      return {
        ok: false,
        reason: `Ctrl+${key} 属于终端 PTY 常用控制键，请改用 Ctrl+Shift+${key} 或 Ctrl+Alt+${key}。`,
      };
    }

    // Check conflicts with other actions
    for (const def of SHORTCUT_DEFS) {
      if (def.id === actionId) continue;
      if (getCombo(def.id) === norm) {
        return {
          ok: false,
          conflictId: def.id,
          conflictLabel: def.label,
          reason: `与「${def.label}」冲突（${formatBadge(norm)}）。`,
        };
      }
    }
    return { ok: true, combo: norm };
  }

  function getOverrides() {
    return window.MotionSettings?.get?.('shortcuts') || {};
  }

  function getCombo(actionId) {
    const overrides = getOverrides();
    const def = SHORTCUT_DEFS.find((d) => d.id === actionId);
    if (!def) return '';
    const custom = overrides[actionId];
    return custom ? normalizeCombo(custom) : normalizeCombo(def.defaultCombo);
  }

  function isCustomized(actionId) {
    const def = SHORTCUT_DEFS.find((d) => d.id === actionId);
    if (!def) return false;
    return getCombo(actionId) !== normalizeCombo(def.defaultCombo);
  }

  function setCombo(actionId, combo) {
    const def = SHORTCUT_DEFS.find((d) => d.id === actionId);
    if (!def) return { ok: false, reason: '未知快捷键项' };
    const norm = normalizeCombo(combo);
    const check = validateBinding(actionId, norm);
    if (!check.ok) return check;
    const next = { ...getOverrides() };
    if (norm === normalizeCombo(def.defaultCombo)) delete next[actionId];
    else next[actionId] = norm;
    window.MotionSettings?.set?.({ shortcuts: next });
    return { ok: true, combo: norm };
  }

  function resetOne(actionId) {
    const next = { ...getOverrides() };
    delete next[actionId];
    window.MotionSettings?.set?.({ shortcuts: next });
  }

  function resetAll() {
    window.MotionSettings?.set?.({ shortcuts: {} });
  }

  function formatBadge(combo) {
    if (!combo) return '';
    return combo
      .replace(/Ctrl\+/g, 'Ctrl ')
      .replace(/Shift\+/g, '⇧')
      .replace(/Alt\+/g, 'Alt ')
      .replace(/\+/g, ' ')
      .replace(/Ctrl ⇧/g, 'Ctrl⇧')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function getDisplayBadge(actionId) {
    return formatBadge(getCombo(actionId));
  }

  function matchesEvent(actionId, event) {
    const expected = getCombo(actionId);
    if (!expected) return false;
    const actual = eventToCombo(event);
    return Boolean(actual) && actual === expected;
  }

  window.MotionShortcuts = {
    DEFS: SHORTCUT_DEFS,
    getCombo,
    isCustomized,
    setCombo,
    resetOne,
    resetAll,
    validateBinding,
    eventToCombo,
    normalizeCombo,
    formatBadge,
    getDisplayBadge,
    matchesEvent,
  };
})();
