let fontPreview;
let previewFit;
let contextMenuBound = false;
let contextMenuState = null;

const BUILTIN_TERMINAL_FONTS = [
  'Cascadia Mono',
  'JetBrains Mono',
  'Consolas',
  'Cascadia Code',
  'Sarasa Mono SC',
];

function isRightClickPasteEnabled() {
  return localStorage.getItem('motion-right-click-paste') === '1';
}

function sanitizeFontName(raw) {
  return (raw || '').trim().replace(/["';{}\r\n]/g, '').slice(0, 80);
}

function terminalFontFamily() {
  const custom = sanitizeFontName(localStorage.getItem('motion-custom-font'));
  const saved = localStorage.getItem('motion-terminal-font') || 'Cascadia Mono';
  const primary = BUILTIN_TERMINAL_FONTS.includes(saved) ? saved : 'Cascadia Mono';
  const ordered = [
    custom,
    primary,
    'Cascadia Mono',
    'Sarasa Mono SC',
    'Consolas',
    'Motion Symbols',
    'NSimSun',
    'Microsoft YaHei UI',
    'Segoe UI Symbol',
  ];
  const seen = new Set();
  const families = [];
  for (const name of ordered) {
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    families.push('"' + name + '"');
  }
  families.push('monospace');
  return families.join(', ');
}

function fitFontPreview() {
  if (!fontPreview || !previewFit || $('settings-view').hidden) return;
  const host = $('font-preview');
  const rowHeight = Math.ceil(fontSize * activeLineHeight.value);
  const targetHeight = Math.max(84, rowHeight * 3 + 24);
  if (host) host.style.height = targetHeight + 'px';
  const dims = previewFit.proposeDimensions();
  if (dims && Number.isFinite(dims.cols) && dims.cols >= 10) {
    fontPreview.resize(dims.cols, 3);
  }
}

function updateFontPreview() {
  if (!fontPreview) return;
  const termTheme = activeTheme.terminal || activeTheme.theme;
  Object.assign(fontPreview.options, {
    fontFamily: terminalFontFamily(),
    fontSize,
    lineHeight: activeLineHeight.value,
    theme: termTheme,
  });
  fitFontPreview();
}

function showFontPreview() {
  const font = $('terminal-font');
  if (font) {
    const existing = new Set(Array.from(font.options, (opt) => opt.value || opt.textContent));
    for (const family of BUILTIN_TERMINAL_FONTS) {
      if (!existing.has(family)) font.add(new Option(family, family));
    }
    const saved = localStorage.getItem('motion-terminal-font') || 'Cascadia Mono';
    font.value = BUILTIN_TERMINAL_FONTS.includes(saved) ? saved : 'Cascadia Mono';
  }
  const customInput = $('setting-custom-font');
  if (customInput) {
    customInput.value = localStorage.getItem('motion-custom-font') || '';
  }

  if (!fontPreview) {
    if (font) {
      font.onchange = () => {
        localStorage.setItem('motion-terminal-font', font.value);
        applyAppearance();
      };
    }
    if (customInput) {
      let customTimer = null;
      const commitCustomFont = () => {
        clearTimeout(customTimer);
        customTimer = null;
        const cleaned = sanitizeFontName(customInput.value);
        localStorage.setItem('motion-custom-font', cleaned);
        applyAppearance();
      };
      customInput.addEventListener('input', () => {
        clearTimeout(customTimer);
        customTimer = setTimeout(commitCustomFont, 180);
      });
      customInput.addEventListener('change', commitCustomFont);
    }
    fontPreview = new Terminal({ disableStdin: true, scrollback: 0, cursorBlink: false, rows: 3 });
    previewFit = new FitAddon.FitAddon();
    fontPreview.loadAddon(previewFit);
    fontPreview.open($('font-preview'));
    let lastPreviewWidth = 0;
    new ResizeObserver((entries) => {
      if ($('settings-view').hidden) return;
      const width = Math.round(entries[0]?.contentRect?.width || 0);
      if (width > 0 && width !== lastPreviewWidth) {
        lastPreviewWidth = width;
        fitFontPreview();
      }
    }).observe($('font-preview'));
    document.fonts.load('14px "Motion Symbols"', '\ue0a0').then(updateFontPreview);
    fontPreview.write('\x1b[?25l中文终端  Aa0O  1Il\r\n┌──┬──┐  \ue0a0 main  \ue0b0');
  }
  updateFontPreview();
}

function showReader(session, selection) {
  if (!selection || session !== active || $('reader-dialog').open) return;
  const dialog = $('reader-dialog');
  const reader = $('reader-text');
  const copyBtn = $('reader-copy');
  const smallerBtn = $('reader-smaller');
  const largerBtn = $('reader-larger');
  let copyTimer = null;

  const savedSize = Number(localStorage.getItem('motion-reader-font-size'));
  let readerSize = Number.isInteger(savedSize) && savedSize >= 13 && savedSize <= 30 ? savedSize : 16;

  const applyReaderSize = (size) => {
    readerSize = Math.min(30, Math.max(13, size));
    reader.style.fontSize = readerSize + 'px';
    localStorage.setItem('motion-reader-font-size', String(readerSize));
    smallerBtn.disabled = readerSize === 13;
    largerBtn.disabled = readerSize === 30;
  };

  reader.textContent = selection;
  applyReaderSize(readerSize);
  copyBtn.textContent = '复制原文';
  copyBtn.onclick = async () => {
    clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText(selection);
      copyBtn.textContent = '已复制';
    } catch {
      copyBtn.textContent = '复制失败';
    }
    copyTimer = setTimeout(() => {
      if (dialog.open) copyBtn.textContent = '复制原文';
    }, 1500);
  };
  smallerBtn.onclick = () => applyReaderSize(readerSize - 1);
  largerBtn.onclick = () => applyReaderSize(readerSize + 1);
  dialog.addEventListener('close', () => {
    clearTimeout(copyTimer);
    reader.textContent = '';
    copyBtn.onclick = null;
    smallerBtn.onclick = null;
    largerBtn.onclick = null;
    active?.terminal.focus();
  }, { once: true });
  dialog.showModal();
  reader.scrollTop = 0;
  reader.focus();
}

function pasteText(session, raw) {
  if (session !== active || session.ended || session.disposed) return;
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  if (!text) return;
  const bracketed = Boolean(session.terminal.modes.bracketedPasteMode);
  const directLimit = 60000;
  if ((!text.includes('\n') || bracketed) && text.length <= directLimit) {
    session.terminal.paste(text);
    return;
  }

  const dialog = $('paste-dialog');
  if (dialog.open) return;
  const draft = $('paste-draft');
  const confirmBtn = $('paste-confirm');
  const statsEl = $('paste-stats');
  const warningPill = $('paste-warning-pill');
  const noteEl = $('paste-note');
  const id = session.id;
  const lifetime = new AbortController();

  const updateStats = () => {
    const val = draft.value;
    const chars = val.length;
    const lines = val ? val.split('\n').length : 0;
    const overLimit = chars > inputEventLimit;
    if (statsEl) {
      statsEl.textContent = overLimit
        ? `${lines} 行 · ${chars.toLocaleString('zh-CN')} / ${inputEventLimit.toLocaleString('zh-CN')} 字符（超出上限）`
        : `${lines} 行 · ${chars.toLocaleString('zh-CN')} 字符`;
      statsEl.dataset.overLimit = String(overLimit);
    }
    confirmBtn.disabled = !chars || overLimit;
  };

  draft.value = text;
  confirmBtn.textContent = bracketed ? '插入终端' : '确认发送至终端';
  if (warningPill) {
    warningPill.hidden = bracketed;
  }
  if (noteEl) {
    noteEl.hidden = bracketed;
    if (!bracketed) noteEl.textContent = '当前终端未启用括号粘贴，换行可能逐行执行。';
  }
  updateStats();

  const submitPaste = () => {
    if (confirmBtn.disabled) return;
    if (active === session && !session.ended && !session.disposed && id === session.id
      && bracketed === Boolean(session.terminal.modes.bracketedPasteMode)) {
      session.terminal.paste(draft.value);
    } else {
      setTransientStatus('终端输入状态已改变，请重新粘贴。');
    }
    dialog.close();
  };

  draft.addEventListener('input', updateStats, { signal: lifetime.signal });
  draft.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey && event.key === 'Enter') {
      event.preventDefault();
      submitPaste();
    }
  }, { signal: lifetime.signal });
  confirmBtn.addEventListener('click', submitPaste, { signal: lifetime.signal });
  dialog.addEventListener('close', () => {
    lifetime.abort();
    draft.value = '';
    confirmBtn.disabled = false;
    active?.terminal.focus();
  }, { once: true });
  dialog.showModal();
  draft.focus();
}

async function pasteClipboard(session) {
  const id = session.id;
  try {
    const result = await window.motion.pasteClipboard(id);
    if (session !== active || session.disposed || session.ended || session.id !== id) return;
    if (result.error) return setTransientStatus(result.error);
    if (result.imagePath) pasteText(session, '"' + result.imagePath + '" ');
    else if (result.text) pasteText(session, result.text);
  } catch {
    if (active === session) setTransientStatus('剪贴板暂不可用。');
  }
}

function decodeFileUriToPath(uri) {
  if (!uri || !uri.toLowerCase().startsWith('file://')) return '';
  try {
    let pathname = decodeURIComponent(new URL(uri).pathname);
    if (/^\/[a-zA-Z]:\//.test(pathname)) pathname = pathname.slice(1);
    return pathname.replace(/\//g, '\\');
  } catch {
    return '';
  }
}

function extractDroppedPaths(dataTransfer) {
  if (!dataTransfer) return [];
  const paths = [];
  if (dataTransfer.files?.length) {
    for (const file of dataTransfer.files) {
      const candidate = typeof file.path === 'string' ? file.path : '';
      if (candidate) paths.push(candidate);
    }
  }
  if (!paths.length) {
    const uriList = dataTransfer.getData('text/uri-list') || '';
    for (const rawLine of uriList.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const decoded = decodeFileUriToPath(line);
      if (decoded) paths.push(decoded);
    }
  }
  return paths;
}

function quoteTerminalPaths(paths) {
  return paths.map((p) => '"' + p.replace(/"/g, '\\"') + '"').join(' ') + ' ';
}

function ensureContextMenuBound() {
  const menu = $('terminal-context-menu');
  if (!menu || contextMenuBound) return;
  contextMenuBound = true;
  menu.addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-context-action]');
    if (!btn || btn.disabled || !contextMenuState) return;
    const action = btn.dataset.contextAction;
    const { session, selection } = contextMenuState;
    try { menu.hidePopover(); } catch { /* already closed */ }
    if (!session || session.disposed) return;

    if (action === 'copy' && selection) {
      try {
        await navigator.clipboard.writeText(selection);
      } catch {
        setTransientStatus('复制失败。');
      }
      session.terminal.focus();
    } else if (action === 'paste') {
      if (!session.ended) await pasteClipboard(session);
      session.terminal.focus();
    } else if (action === 'read' && selection) {
      showReader(session, selection);
    } else if (action === 'search') {
      terminalSearch.open();
    } else if (action === 'clear') {
      session.terminal.clear();
      terminalSearch.refresh({ scroll: false });
      session.terminal.focus();
    } else if (action === 'new-tab') {
      openDefaultShell(session.cwd);
    }
  });
}

function openTerminalContextMenu(session, event, selection) {
  const menu = $('terminal-context-menu');
  if (menu) {
    ensureContextMenuBound();
    contextMenuState = { session, selection };
    const setDisabled = (action, disabled) => {
      const btn = menu.querySelector(`[data-context-action="${action}"]`);
      if (btn) btn.disabled = Boolean(disabled);
    };
    setDisabled('copy', !selection);
    setDisabled('read', !selection);
    setDisabled('paste', session.ended);
    setDisabled('new-tab', sessions.size >= maxSessions);

    menu.showPopover();
    const maxLeft = Math.max(8, innerWidth - menu.offsetWidth - 8);
    const maxTop = Math.max(8, innerHeight - menu.offsetHeight - 8);
    menu.style.left = Math.max(8, Math.min(event.clientX, maxLeft)) + 'px';
    menu.style.top = Math.max(8, Math.min(event.clientY, maxTop)) + 'px';
    return;
  }

  // Fallback for legacy markup without #terminal-context-menu
  const fallback = $('selection-tools');
  if (!fallback || !selection) {
    if (!session.ended) pasteClipboard(session);
    session.terminal.focus();
    return;
  }
  fallback.showPopover();
  const maxLeft = Math.max(8, innerWidth - fallback.offsetWidth - 8);
  const maxTop = Math.max(8, innerHeight - fallback.offsetHeight - 8);
  fallback.style.left = Math.max(8, Math.min(event.clientX, maxLeft)) + 'px';
  fallback.style.top = Math.max(8, Math.min(event.clientY, maxTop)) + 'px';
  $('selection-copy').onclick = async () => {
    fallback.hidePopover();
    try { await navigator.clipboard.writeText(selection); } catch { setTransientStatus('复制失败。'); }
    session.terminal.focus();
  };
  $('selection-read').onclick = () => {
    fallback.hidePopover();
    showReader(session, selection);
  };
}

function bindTerminalTools(session) {
  const { pane, terminal } = session;
  terminal.onSelectionChange(() => {
    if (active === session) {
      const readBtn = $('read-selection');
      if (readBtn) readBtn.hidden = !terminal.hasSelection();
    }
  });
  pane.addEventListener('paste', (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.clipboardData || [...event.clipboardData.items].some((item) => item.type.startsWith('image/'))) {
      pasteClipboard(session);
    } else {
      pasteText(session, event.clipboardData.getData('text/plain'));
    }
  }, true);

  pane.addEventListener('dragover', (event) => {
    if (session.ended || session.disposed) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    pane.classList.add('drag-over');
  });
  pane.addEventListener('dragleave', (event) => {
    if (!pane.contains(event.relatedTarget)) pane.classList.remove('drag-over');
  });
  pane.addEventListener('dragend', () => {
    pane.classList.remove('drag-over');
  });
  pane.addEventListener('drop', (event) => {
    pane.classList.remove('drag-over');
    if (session.ended || session.disposed) return;
    event.preventDefault();
    const paths = extractDroppedPaths(event.dataTransfer);
    if (paths.length) {
      pasteText(session, quoteTerminalPaths(paths));
      terminal.focus();
      return;
    }
    const plain = event.dataTransfer?.getData('text/plain');
    if (plain) {
      pasteText(session, plain);
      terminal.focus();
    }
  });

  pane.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    const selection = terminal.getSelection();
    if (!selection && isRightClickPasteEnabled()) {
      if (!session.ended) pasteClipboard(session);
      terminal.focus();
      return;
    }
    openTerminalContextMenu(session, event, selection);
  });
}
