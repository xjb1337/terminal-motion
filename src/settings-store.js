(() => {
  const SCHEMA_VERSION = 2;
  const STORE_LS_KEY = 'motion-settings-v1';
  const CLI_IDS = ['pi', 'antigravity', 'claude', 'codex', 'gemini', 'opencode'];

  const DEFAULTS = Object.freeze({
    schemaVersion: SCHEMA_VERSION,
    theme: 'nebula-dark',
    material: 'acrylic',
    bgOpacity: 78,
    tabLayout: 'top',
    terminalFont: 'OpenMono',
    customFont: '',
    fontSize: 14,
    lineHeight: 'normal',
    smoothCursor: 'smooth',
    cursorStyle: 'block',
    cursorBlink: true,
    scrollback: 4000,
    defaultShell: '',
    restoreSessions: 'lazy',
    copyOnSelect: false,
    selectionToolbar: true,
    confirmMultilinePaste: true,
    notifications: true,
    confirmClose: true,
    rightClickPaste: false,
    defaultEditor: 'auto',
    projectParent: '',
    cliPrefs: {},
    shortcuts: {},
  });

  const VALID_SCROLLBACK = [2000, 4000, 10000, 30000];
  const VALID_MATERIALS = ['acrylic', 'mica', 'solid'];
  const VALID_CURSOR_STYLES = ['block', 'bar', 'underline'];
  const VALID_LINE_HEIGHTS = ['compact', 'normal', 'relaxed'];
  const VALID_RESTORE = ['lazy', 'off'];

  function readLegacyValues() {
    const out = {};
    const get = (k) => localStorage.getItem(k);
    if (get('motion-theme')) out.theme = get('motion-theme');
    if (get('motion-material')) out.material = get('motion-material');
    if (get('motion-bg-opacity') !== null) out.bgOpacity = Number(get('motion-bg-opacity'));
    if (get('motion-tab-layout')) out.tabLayout = get('motion-tab-layout');
    if (get('motion-terminal-font')) out.terminalFont = get('motion-terminal-font');
    if (get('motion-custom-font') !== null) out.customFont = get('motion-custom-font');
    if (get('motion-font-size') !== null) out.fontSize = Number(get('motion-font-size'));
    if (get('motion-line-height')) out.lineHeight = get('motion-line-height');
    if (get('motion-smooth-cursor')) out.smoothCursor = get('motion-smooth-cursor');
    if (get('motion-cursor-style')) out.cursorStyle = get('motion-cursor-style');
    if (get('motion-cursor-blink') !== null) out.cursorBlink = get('motion-cursor-blink') !== '0';
    if (get('motion-notifications') !== null) out.notifications = get('motion-notifications') !== '0';
    if (get('motion-confirm-close') !== null) out.confirmClose = get('motion-confirm-close') !== '0';
    if (get('motion-right-click-paste') !== null) out.rightClickPaste = get('motion-right-click-paste') === '1';
    if (get('motion-project-parent') !== null) out.projectParent = get('motion-project-parent');

    const cliPrefs = {};
    for (const id of CLI_IDS) {
      const model = (get(`motion-model-${id}`) || '').trim();
      const effort = (get(`motion-effort-${id}`) || '').trim();
      if (model || effort) {
        cliPrefs[id] = { model, effort, extraArgs: '' };
      }
    }
    if (Object.keys(cliPrefs).length) out.cliPrefs = cliPrefs;
    return out;
  }

  function sanitizeCliPrefs(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object') return clean;
    for (const id of CLI_IDS) {
      const item = raw[id];
      if (!item || typeof item !== 'object') continue;
      const model = typeof item.model === 'string' ? item.model.trim().slice(0, 128) : '';
      const effort = typeof item.effort === 'string' ? item.effort.trim().slice(0, 24) : '';
      const extraArgs = typeof item.extraArgs === 'string' ? item.extraArgs.trim().slice(0, 512) : '';
      if (model || effort || extraArgs) {
        clean[id] = { model, effort, extraArgs };
      }
    }
    return clean;
  }

  function sanitizeShortcuts(raw) {
    const clean = {};
    if (!raw || typeof raw !== 'object') return clean;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof k === 'string' && typeof v === 'string' && v.trim().length <= 40) {
        clean[k] = v.trim();
      }
    }
    return clean;
  }

  function migrateSchema(raw) {
    const src = raw && typeof raw === 'object' ? { ...raw } : {};
    const prevVersion = Number(src.schemaVersion || 0);
    if (prevVersion < 2) {
      // Upgrade users who were still on the previous default font to bundled OpenMono.
      const prevFont = typeof src.terminalFont === 'string' ? src.terminalFont.trim() : '';
      const prevCustom = typeof src.customFont === 'string' ? src.customFont.trim() : '';
      if ((!prevFont || prevFont === 'Cascadia Mono') && !prevCustom) {
        src.terminalFont = 'OpenMono';
      }
    }
    return src;
  }

  function sanitize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const numOpacity = Number(src.bgOpacity);
    const numFontSize = Number(src.fontSize);
    const numScrollback = Number(src.scrollback);
    return {
      schemaVersion: SCHEMA_VERSION,
      theme: typeof src.theme === 'string' && src.theme.trim() ? src.theme.trim() : DEFAULTS.theme,
      material: VALID_MATERIALS.includes(src.material) ? src.material : DEFAULTS.material,
      bgOpacity: Number.isFinite(numOpacity) ? Math.max(45, Math.min(100, Math.round(numOpacity))) : DEFAULTS.bgOpacity,
      tabLayout: src.tabLayout === 'sidebar' ? 'sidebar' : 'top',
      terminalFont: typeof src.terminalFont === 'string' && src.terminalFont.trim() ? src.terminalFont.trim() : DEFAULTS.terminalFont,
      customFont: typeof src.customFont === 'string' ? src.customFont.trim().slice(0, 240) : DEFAULTS.customFont,
      fontSize: Number.isFinite(numFontSize) ? Math.max(11, Math.min(22, Math.round(numFontSize))) : DEFAULTS.fontSize,
      lineHeight: VALID_LINE_HEIGHTS.includes(src.lineHeight) ? src.lineHeight : DEFAULTS.lineHeight,
      smoothCursor: src.smoothCursor === 'off' ? 'off' : 'smooth',
      cursorStyle: VALID_CURSOR_STYLES.includes(src.cursorStyle) ? src.cursorStyle : DEFAULTS.cursorStyle,
      cursorBlink: typeof src.cursorBlink === 'boolean' ? src.cursorBlink : DEFAULTS.cursorBlink,
      scrollback: VALID_SCROLLBACK.includes(numScrollback) ? numScrollback : DEFAULTS.scrollback,
      defaultShell: typeof src.defaultShell === 'string' ? src.defaultShell.trim().slice(0, 32) : DEFAULTS.defaultShell,
      restoreSessions: VALID_RESTORE.includes(src.restoreSessions) ? src.restoreSessions : DEFAULTS.restoreSessions,
      copyOnSelect: typeof src.copyOnSelect === 'boolean' ? src.copyOnSelect : DEFAULTS.copyOnSelect,
      selectionToolbar: typeof src.selectionToolbar === 'boolean' ? src.selectionToolbar : DEFAULTS.selectionToolbar,
      confirmMultilinePaste: typeof src.confirmMultilinePaste === 'boolean' ? src.confirmMultilinePaste : DEFAULTS.confirmMultilinePaste,
      notifications: typeof src.notifications === 'boolean' ? src.notifications : DEFAULTS.notifications,
      confirmClose: typeof src.confirmClose === 'boolean' ? src.confirmClose : DEFAULTS.confirmClose,
      rightClickPaste: typeof src.rightClickPaste === 'boolean' ? src.rightClickPaste : DEFAULTS.rightClickPaste,
      defaultEditor: typeof src.defaultEditor === 'string' && src.defaultEditor.trim() ? src.defaultEditor.trim().slice(0, 32) : DEFAULTS.defaultEditor,
      projectParent: typeof src.projectParent === 'string' ? src.projectParent.trim().slice(0, 512) : DEFAULTS.projectParent,
      cliPrefs: sanitizeCliPrefs(src.cliPrefs),
      shortcuts: sanitizeShortcuts(src.shortcuts),
    };
  }

  function loadInitial() {
    let saved = null;
    try {
      const raw = localStorage.getItem(STORE_LS_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch { /* ignore */ }
    const legacy = readLegacyValues();
    if (saved && typeof saved === 'object') {
      // Keep legacy keys in sync if user changed older controls
      return sanitize(migrateSchema({ ...legacy, ...saved }));
    }
    return sanitize(migrateSchema(legacy));
  }

  let state = loadInitial();
  let diskTimer = null;
  const listeners = new Set();

  function mirrorToLegacyKeys(s) {
    try {
      localStorage.setItem(STORE_LS_KEY, JSON.stringify(s));
      localStorage.setItem('motion-theme', s.theme);
      localStorage.setItem('motion-material', s.material);
      localStorage.setItem('motion-bg-opacity', String(s.bgOpacity));
      localStorage.setItem('motion-tab-layout', s.tabLayout);
      localStorage.setItem('motion-terminal-font', s.terminalFont);
      localStorage.setItem('motion-custom-font', s.customFont);
      localStorage.setItem('motion-font-size', String(s.fontSize));
      localStorage.setItem('motion-line-height', s.lineHeight);
      localStorage.setItem('motion-smooth-cursor', s.smoothCursor);
      localStorage.setItem('motion-cursor-style', s.cursorStyle);
      localStorage.setItem('motion-cursor-blink', s.cursorBlink ? '1' : '0');
      localStorage.setItem('motion-notifications', s.notifications ? '1' : '0');
      localStorage.setItem('motion-confirm-close', s.confirmClose ? '1' : '0');
      localStorage.setItem('motion-right-click-paste', s.rightClickPaste ? '1' : '0');
      if (s.projectParent) localStorage.setItem('motion-project-parent', s.projectParent);
      else localStorage.removeItem('motion-project-parent');
      for (const id of CLI_IDS) {
        const pref = s.cliPrefs[id];
        if (pref?.model) localStorage.setItem(`motion-model-${id}`, pref.model);
        else localStorage.removeItem(`motion-model-${id}`);
        if (pref?.effort) localStorage.setItem(`motion-effort-${id}`, pref.effort);
        else localStorage.removeItem(`motion-effort-${id}`);
      }
    } catch { /* ignore quota errors */ }
  }

  function scheduleDiskSync(immediate = false) {
    if (!window.motion?.writeSettings) return;
    clearTimeout(diskTimer);
    if (immediate) {
      window.motion.writeSettings(state).catch(() => {});
      return;
    }
    diskTimer = setTimeout(() => {
      diskTimer = null;
      window.motion.writeSettings(state).catch(() => {});
    }, 320);
  }

  // A change made right before the window closes must still reach settings.json, otherwise the
  // older file is reloaded on the next launch. Best effort: the IPC is fire-and-forget here.
  function flushDiskSync() {
    if (!diskTimer) return;
    clearTimeout(diskTimer);
    diskTimer = null;
    window.motion?.writeSettings?.(state).catch(() => {});
  }
  window.addEventListener('pagehide', flushDiskSync);
  window.addEventListener('beforeunload', flushDiskSync);

  function emit(changedKeys) {
    for (const fn of listeners) {
      try { fn(state, changedKeys); } catch { /* ignore listener errors */ }
    }
  }

  function set(patch, { persistDisk = true, notify = true } = {}) {
    const next = sanitize({
      ...state,
      ...patch,
      cliPrefs: patch.cliPrefs !== undefined ? patch.cliPrefs : state.cliPrefs,
      shortcuts: patch.shortcuts !== undefined ? patch.shortcuts : state.shortcuts,
    });
    const changed = Object.keys(patch || {});
    state = next;
    mirrorToLegacyKeys(state);
    if (persistDisk) scheduleDiskSync(false);
    if (notify) emit(changed);
    return state;
  }

  function setCliPref(cliId, partial) {
    if (!CLI_IDS.includes(cliId)) return state;
    const prev = state.cliPrefs[cliId] || { model: '', effort: '', extraArgs: '' };
    const merged = { ...prev, ...partial };
    const nextMap = { ...state.cliPrefs, [cliId]: merged };
    return set({ cliPrefs: nextMap });
  }

  function getCliPref(cliId) {
    return state.cliPrefs[cliId] || { model: '', effort: '', extraArgs: '' };
  }

  /**
   * Parse space-separated CLI extra arguments supporting basic double/single quotes.
   */
  function parseExtraArgs(raw) {
    const text = (raw || '').trim();
    if (!text) return [];
    const args = [];
    let current = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) quote = '';
        else current += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (/\s/.test(ch)) {
        if (current) {
          args.push(current);
          current = '';
        }
      } else {
        current += ch;
      }
    }
    if (current) args.push(current);
    return args.slice(0, 16);
  }

  async function hydrateFromDisk() {
    if (!window.motion?.readSettings) return false;
    try {
      const disk = await window.motion.readSettings();
      if (disk && typeof disk === 'object' && !Array.isArray(disk)) {
        const needsSchemaWrite = Number(disk.schemaVersion || 0) < SCHEMA_VERSION;
        state = sanitize(migrateSchema({ ...state, ...disk }));
        mirrorToLegacyKeys(state);
        if (needsSchemaWrite) scheduleDiskSync(true);
        emit(Object.keys(state));
        return true;
      }
      // First-run migration: write current settings to settings.json
      mirrorToLegacyKeys(state);
      scheduleDiskSync(true);
    } catch { /* ignore */ }
    return false;
  }

  function exportJson() {
    return JSON.stringify(state, null, 2);
  }

  function importJson(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new Error('JSON 格式无效，请检查文件内容。');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置文件根节点必须是 JSON 对象。');
    }
    state = sanitize(parsed);
    mirrorToLegacyKeys(state);
    scheduleDiskSync(true);
    emit(Object.keys(state));
    return state;
  }

  function resetAll() {
    state = sanitize(DEFAULTS);
    mirrorToLegacyKeys(state);
    scheduleDiskSync(true);
    emit(Object.keys(state));
    return state;
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  mirrorToLegacyKeys(state);

  window.MotionSettings = {
    DEFAULTS,
    CLI_IDS,
    VALID_SCROLLBACK,
    getAll: () => state,
    get: (key) => state[key],
    set,
    getCliPref,
    setCliPref,
    parseExtraArgs,
    hydrateFromDisk,
    exportJson,
    importJson,
    resetAll,
    subscribe,
  };
})();
