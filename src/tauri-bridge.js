(() => {
  if (window.motion || !window.__TAURI__?.core?.invoke) return;

  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const currentWindow = window.__TAURI__.window?.getCurrentWindow?.();

  document.documentElement.dataset.runtime = 'tauri';

  const dataCallbacks = [];
  const exitCallbacks = [];
  const focusSessionCallbacks = [];
  const contextUsageCallbacks = [];
  const dragDropCallbacks = [];
  const unlistenFns = [];

  function subscribe(list, callback) {
    if (typeof callback !== 'function') return () => {};
    list.push(callback);
    return () => {
      const idx = list.indexOf(callback);
      if (idx >= 0) list.splice(idx, 1);
    };
  }

  const listenersReady = Promise.all([
    listen('motion:data', (event) => {
      const payload = event.payload;
      if (!payload) return;
      for (const cb of [...dataCallbacks]) cb(payload.id, payload.data, payload.bytes);
    }).then((unlisten) => {
      unlistenFns.push(unlisten);
    }).catch(() => {}),
    listen('motion:exit', (event) => {
      const payload = event.payload;
      if (!payload) return;
      for (const cb of [...exitCallbacks]) cb(payload.id, payload.code);
    }).then((unlisten) => {
      unlistenFns.push(unlisten);
    }).catch(() => {}),
    listen('motion:focus-session', (event) => {
      const payload = event.payload;
      if (!payload || payload.sessionId == null) return;
      for (const cb of [...focusSessionCallbacks]) cb({ sessionId: payload.sessionId });
    }).then((unlisten) => {
      unlistenFns.push(unlisten);
    }).catch(() => {}),
    listen('motion:context-usage', (event) => {
      const payload = event.payload;
      if (!payload || payload.sessionId == null || !payload.snapshot) return;
      for (const cb of [...contextUsageCallbacks]) cb(payload.sessionId, payload.snapshot);
    }).then((unlisten) => {
      unlistenFns.push(unlisten);
    }).catch(() => {}),
    listen('motion:drag-drop', (event) => {
      const payload = event.payload;
      if (!payload || !payload.type) return;
      for (const cb of [...dragDropCallbacks]) cb(payload);
    }).then((unlisten) => {
      unlistenFns.push(unlisten);
    }).catch(() => {}),
  ]);

  window.addEventListener('pagehide', () => {
    while (unlistenFns.length) {
      const fn = unlistenFns.pop();
      try { fn(); } catch {}
    }
  });

  window.motion = Object.freeze({
    appInfo: () => invoke('motion_app_info'),
    workspace: (action, args) => invoke('motion_workspace', { action, args: args ?? {} }),
    catalog: () => invoke('motion_catalog'),
    shells: () => invoke('motion_shells'),
    history: () => invoke('motion_history'),
    contextUsage: (req) => invoke('motion_context_usage', { req }),
    exportHandoff: (req) => invoke('motion_export_handoff', { req }),
    latestAnswer: (req) => invoke('motion_latest_answer', { req }),
    collab: Object.freeze({
      list: () => invoke('motion_collab_list'),
      create: (req) => invoke('motion_collab_create', { req }),
      sync: (taskId) => invoke('motion_collab_sync', { taskId }),
      updatePlan: (req) => invoke('motion_collab_update_plan', { req }),
      dispatch: (taskId) => invoke('motion_collab_dispatch', { taskId }),
      memberLaunch: (taskId, memberId) => invoke('motion_collab_member_launch', { taskId, memberId }),
      workerDiff: (taskId, memberId) => invoke('motion_collab_worker_diff', { taskId, memberId }),
      prepareRework: (taskId, memberId, feedback) => invoke('motion_collab_prepare_rework', { taskId, memberId, feedback }),
      markMember: (taskId, memberId, status) => invoke('motion_collab_mark_member', { taskId, memberId, status }),
      mergeWorker: (taskId, memberId) => invoke('motion_collab_merge_worker', { taskId, memberId }),
      abortMerge: (taskId) => invoke('motion_collab_abort_merge', { taskId }),
      prepareIntegrate: (taskId, extraNote) => invoke('motion_collab_prepare_integrate', { taskId, extraNote: extraNote ?? '' }),
      cleanup: (taskId) => invoke('motion_collab_cleanup', { taskId }),
      complete: (taskId, cleanup) => invoke('motion_collab_complete', { taskId, cleanup: Boolean(cleanup) }),
      delete: (taskId) => invoke('motion_collab_delete', { taskId }),
    }),
    watchContextUsage: (req) => invoke('motion_watch_context_usage', { req }).catch(() => {}),
    unwatchContextUsage: () => invoke('motion_unwatch_context_usage').catch(() => {}),
    gitBranches: (dirs) => invoke('motion_git_branches', { dirs: Array.isArray(dirs) ? dirs : [] }),
    listDir: (rootDir, relDir) => invoke('motion_list_dir', {
      rootDir: rootDir ?? '',
      relDir: relDir ?? '',
    }).catch((err) => ({
      ok: false,
      entries: [],
      truncated: false,
      error: typeof err === 'string' ? err : '读取目录失败',
    })),
    searchFiles: (rootDir, query, limit) => invoke('motion_search_files', {
      rootDir: rootDir ?? '',
      query: query ?? '',
      limit: typeof limit === 'number' ? limit : null,
    }).catch((err) => ({
      ok: false,
      items: [],
      truncated: false,
      error: typeof err === 'string' ? err : '搜索文件失败',
    })),
    readFilePreview: (rootDir, relPath) => invoke('motion_read_file_preview', {
      rootDir: rootDir ?? '',
      relPath: relPath ?? '',
    }).catch((err) => ({
      ok: false,
      relPath: relPath ?? '',
      fullPath: '',
      size: 0,
      isBinary: false,
      truncated: false,
      totalLines: 0,
      content: '',
      language: 'text',
      error: typeof err === 'string' ? err : '读取文件预览失败',
    })),
    gitChanges: (rootDir) => invoke('motion_git_changes', {
      rootDir: rootDir ?? '',
    }).catch((err) => ({
      ok: false,
      isGitRepo: false,
      branch: '',
      staged: [],
      unstaged: [],
      untracked: [],
      totalCount: 0,
      error: typeof err === 'string' ? err : '读取 Git 变更失败',
    })),
    gitDiff: (rootDir, relPath, scope) => invoke('motion_git_diff', {
      rootDir: rootDir ?? '',
      relPath: relPath ?? '',
      scope: scope ?? 'unstaged',
    }).catch((err) => ({
      ok: false,
      relPath: relPath ?? '',
      fullPath: '',
      diff: '',
      truncated: false,
      isBinary: false,
      error: typeof err === 'string' ? err : '读取 Git 差异失败',
    })),
    pickDirectory: (defaultPath) => invoke('motion_pick_directory', { defaultPath: defaultPath ?? '' }),
    pickFiles: (defaultPath) => invoke('motion_pick_files', { defaultPath: defaultPath ?? '' }),
    start: async (details) => {
      await listenersReady;
      return invoke('motion_start', { details });
    },
    input: (id, data) => {
      invoke('motion_input', { id, data }).catch(() => {});
    },
    pasteClipboard: (id) => invoke('motion_paste_clipboard', { id }),
    resize: (id, cols, rows) => {
      invoke('motion_resize', { id, cols, rows }).catch(() => {});
    },
    close: (id) => {
      invoke('motion_close', { id }).catch(() => {});
    },
    acknowledgeOutput: (id, bytes) => {
      invoke('motion_acknowledge_output', { id, bytes }).catch(() => {});
    },
    notify: (payload) => invoke('motion_notify', { payload: payload ?? {} }).catch(() => ({ ok: false })),
    setTheme: (payload) => invoke('motion_set_theme', { payload: payload ?? {} }).catch(() => ({ ok: false, nativeMica: false })),
    openTarget: (payload) => invoke('motion_open_target', payload || {}).catch((err) => ({
      ok: false,
      error: typeof err === 'string' ? err : '无法打开目标',
    })),
    readSettings: () => invoke('motion_read_settings').catch(() => null),
    writeSettings: (data) => invoke('motion_write_settings', { data }).catch(() => ({ ok: false })),
    openDataDir: () => invoke('motion_open_data_dir').catch(() => ({ ok: false })),
    editors: () => invoke('motion_editors').catch(() => ({ editors: [] })),
    openDirInExplorer: (path) => invoke('motion_open_dir_in_explorer', { path }).catch(() => ({ ok: false })),
    openDirInEditor: (path, editorId) => invoke('motion_open_dir_in_editor', { path, editorId: editorId || null }).catch(() => ({ ok: false })),
    onData: (callback) => subscribe(dataCallbacks, callback),
    onExit: (callback) => subscribe(exitCallbacks, callback),
    onFocusSession: (callback) => subscribe(focusSessionCallbacks, callback),
    onContextUsage: (callback) => subscribe(contextUsageCallbacks, callback),
    onDragDrop: (callback) => subscribe(dragDropCallbacks, callback),
  });

  function setupWindowControls() {
    const controls = document.getElementById('window-controls');
    if (!controls || !currentWindow) return;
    controls.hidden = false;

    const minBtn = document.getElementById('win-minimize');
    const maxBtn = document.getElementById('win-maximize');
    const closeBtn = document.getElementById('win-close');
    const maxIcon = document.getElementById('win-maximize-icon');
    const restoreIcon = document.getElementById('win-restore-icon');

    const syncMaximized = async () => {
      try {
        const maximized = await currentWindow.isMaximized();
        if (maxIcon) maxIcon.hidden = maximized;
        if (restoreIcon) restoreIcon.hidden = !maximized;
        if (maxBtn) {
          const label = maximized ? '还原' : '最大化';
          maxBtn.setAttribute('aria-label', label);
          maxBtn.title = label;
        }
      } catch {
        // Ignore transient window state query errors.
      }
    };

    minBtn?.addEventListener('click', () => {
      currentWindow.minimize().catch(() => {});
    });
    maxBtn?.addEventListener('click', () => {
      currentWindow.toggleMaximize().then(syncMaximized).catch(() => {});
    });
    closeBtn?.addEventListener('click', () => {
      currentWindow.close().catch(() => {});
    });

    const titlebar = document.querySelector('.titlebar');
    titlebar?.addEventListener('mousedown', (event) => {
      if (event.button !== 0) return;
      if (event.target.closest('button, input, select, textarea, a, .views, .window-controls, .session-list, .session-tab, .topbar-actions, .usage-capsule')) return;
      if (event.detail === 2) {
        currentWindow.toggleMaximize().then(syncMaximized).catch(() => {});
      } else {
        currentWindow.startDragging().catch(() => {});
      }
    });

    window.addEventListener('resize', () => {
      syncMaximized();
    });
    syncMaximized();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupWindowControls, { once: true });
  } else {
    setupWindowControls();
  }
})();
