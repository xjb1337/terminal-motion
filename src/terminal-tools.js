let fontPreview;
let previewFit;
let contextMenuBound = false;
let contextMenuState = null;

const BUILTIN_TERMINAL_FONTS = [
  'OpenMono',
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
  const saved = localStorage.getItem('motion-terminal-font') || 'OpenMono';
  const primary = BUILTIN_TERMINAL_FONTS.includes(saved) ? saved : 'OpenMono';
  const ordered = [
    custom,
    primary,
    'OpenMono',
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
  const termTheme = typeof buildTerminalTheme === 'function'
    ? buildTerminalTheme(activeTheme, { material: selectedMaterial, opacity: (typeof bgOpacity === 'number' ? bgOpacity : 78) / 100 })
    : (activeTheme.terminal || activeTheme.theme);
  Object.assign(fontPreview.options, {
    fontFamily: terminalFontFamily(),
    fontSize,
    lineHeight: activeLineHeight.value,
    cursorStyle: typeof cursorStyle === 'string' ? cursorStyle : 'block',
    cursorBlink: typeof cursorBlink === 'boolean' ? (cursorBlink && !motionPreference.matches) : false,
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
    const saved = localStorage.getItem('motion-terminal-font') || 'OpenMono';
    font.value = BUILTIN_TERMINAL_FONTS.includes(saved) ? saved : 'OpenMono';
  }
  const customInput = $('setting-custom-font');
  if (customInput) {
    customInput.value = localStorage.getItem('motion-custom-font') || '';
  }

  if (!fontPreview) {
    if (font) {
      font.onchange = () => {
        if (window.MotionSettings) window.MotionSettings.set({ terminalFont: font.value });
        else localStorage.setItem('motion-terminal-font', font.value);
        applyAppearance();
      };
    }
    if (customInput) {
      let customTimer = null;
      const commitCustomFont = () => {
        clearTimeout(customTimer);
        customTimer = null;
        const cleaned = sanitizeFontName(customInput.value);
        if (window.MotionSettings) window.MotionSettings.set({ customFont: cleaned });
        else localStorage.setItem('motion-custom-font', cleaned);
        applyAppearance();
      };
      customInput.addEventListener('input', () => {
        clearTimeout(customTimer);
        customTimer = setTimeout(commitCustomFont, 180);
      });
      customInput.addEventListener('change', commitCustomFont);
    }
    fontPreview = new Terminal({
      allowTransparency: true,
      disableStdin: true,
      scrollback: 0,
      cursorBlink: false,
      rows: 3,
    });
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

const AnswerReaderController = (() => {
  let readerOpen = false;
  let readerSession = null;
  // Monotonic token for openLatest / openHistoryLatest loads, so stale responses are dropped.
  let loadSeq = 0;
  let readerRawText = '';
  let readerRawMode = false;
  let readerSourceKind = 'selection';
  let copyTimer = null;
  let bound = false;

  const savedSize = Number(localStorage.getItem('motion-reader-font-size'));
  let readerSize = Number.isInteger(savedSize) && savedSize >= 13 && savedSize <= 30 ? savedSize : 16;

  function applyReaderSize(size) {
    readerSize = Math.min(30, Math.max(13, size));
    localStorage.setItem('motion-reader-font-size', String(readerSize));
    const rendered = $('reader-rendered');
    const raw = $('reader-raw');
    if (rendered) rendered.style.fontSize = readerSize + 'px';
    if (raw) raw.style.fontSize = Math.max(12, readerSize - 1) + 'px';
    const smaller = $('reader-smaller');
    const larger = $('reader-larger');
    if (smaller) smaller.disabled = readerSize <= 13;
    if (larger) larger.disabled = readerSize >= 30;
  }

  function syncMode() {
    const rendered = $('reader-rendered');
    const raw = $('reader-raw');
    const toggle = $('reader-mode-toggle');
    if (rendered) rendered.hidden = readerRawMode;
    if (raw) raw.hidden = !readerRawMode;
    if (toggle) {
      toggle.setAttribute('aria-pressed', String(readerRawMode));
      toggle.textContent = readerRawMode ? '渲染' : '原文';
    }
  }

  function renderContent(text, { title, sourceLabel, sourceKind = 'selection' } = {}) {
    readerRawText = String(text || '');
    readerSourceKind = sourceKind;
    const titleEl = $('reader-title');
    const badgeEl = $('reader-source-badge');
    const rendered = $('reader-rendered');
    const raw = $('reader-raw');
    if (titleEl) titleEl.textContent = title || '沉浸阅读';
    if (badgeEl) {
      if (sourceLabel) {
        badgeEl.textContent = sourceLabel;
        badgeEl.hidden = false;
      } else {
        badgeEl.hidden = true;
      }
    }
    if (raw) raw.textContent = readerRawText;
    if (rendered) {
      if (window.AnswerReaderEngine?.renderMarkdownToElement) {
        window.AnswerReaderEngine.renderMarkdownToElement(readerRawText, rendered, {
          onOpenLink: (url) => {
            window.motion?.openTarget?.({ target: url, cwd: readerSession?.cwd || '' });
          },
        });
      } else {
        rendered.textContent = readerRawText;
      }
    }
    applyReaderSize(readerSize);
    syncMode();
  }

  function bindOnce() {
    if (bound) return;
    bound = true;
    $('reader-back')?.addEventListener('click', () => close());
    $('reader-mode-toggle')?.addEventListener('click', () => {
      readerRawMode = !readerRawMode;
      syncMode();
    });
    $('reader-smaller')?.addEventListener('click', () => applyReaderSize(readerSize - 1));
    $('reader-larger')?.addEventListener('click', () => applyReaderSize(readerSize + 1));
    $('reader-copy')?.addEventListener('click', async () => {
      const btn = $('reader-copy');
      clearTimeout(copyTimer);
      try {
        await navigator.clipboard.writeText(readerRawText);
        if (btn) btn.textContent = '已复制';
      } catch {
        if (btn) btn.textContent = '复制失败';
      }
      copyTimer = setTimeout(() => {
        if (btn) btn.textContent = '复制原文';
      }, 1500);
    });
    $('reader-refresh')?.addEventListener('click', () => {
      if (readerSession && !readerSession.disposed) {
        openLatest(readerSession);
      }
    });
    document.addEventListener('keydown', (event) => {
      if (!readerOpen) return;
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        close();
      }
    });
  }

  function open(session, text, meta = {}) {
    const host = $('answer-reader');
    if (!host || !text) return;
    bindOnce();
    if (currentViewName !== 'terminal') setView('terminal');
    terminalSearch?.close?.();
    window.WorkspaceDrawer?.closePreview?.({ restoreFocus: false });
    readerSession = session || null;
    readerOpen = true;
    readerRawMode = false;

    const attentionEl = $('reader-attention-banner');
    const updatedEl = $('reader-new-output-banner');
    if (attentionEl) attentionEl.hidden = !session || session.agentState !== 'attention';
    if (updatedEl) updatedEl.hidden = true;

    renderContent(text, meta);
    host.hidden = false;
    $('terminals').hidden = true;
    $('terminal-empty').hidden = true;
    const readBtn = $('read-answer-btn');
    if (readBtn) readBtn.setAttribute('aria-pressed', 'true');
    const scroll = host.querySelector('.reader-scroll');
    if (scroll) scroll.scrollTop = 0;
    $('reader-rendered')?.focus();
  }

  function close({ restoreFocus = true } = {}) {
    // Also cancels loads still in flight for a reader that has not opened yet.
    loadSeq++;
    if (!readerOpen) return;
    readerOpen = false;
    clearTimeout(copyTimer);
    const host = $('answer-reader');
    if (host) host.hidden = true;
    $('terminals').hidden = false;
    $('terminal-empty').hidden = Boolean(active);
    const readBtn = $('read-answer-btn');
    if (readBtn) readBtn.setAttribute('aria-pressed', 'false');
    const attentionEl = $('reader-attention-banner');
    const updatedEl = $('reader-new-output-banner');
    if (attentionEl) attentionEl.hidden = true;
    if (updatedEl) updatedEl.hidden = true;
    readerSession = null;
    if (restoreFocus && currentViewName === 'terminal' && active && !active.disposed) {
      requestAnimationFrame(() => {
        active?.fit?.fit();
        active?.terminal?.focus();
      });
    }
  }

  async function openLatest(session) {
    if (!session || session.disposed) return;
    const seq = ++loadSeq;
    const cli = getCliById(session.target);
    const supportsTranscript = ['codex', 'claude', 'pi', 'antigravity'].includes(session.target);

    // The transcript read is async: by the time it settles the user may have switched tabs,
    // closed the reader or moved to another view, and stale content must not replace theirs.
    const isStale = () => seq !== loadSeq || session.disposed || session !== active;

    if (supportsTranscript && typeof window.motion?.latestAnswer === 'function') {
      try {
        const res = await window.motion.latestAnswer({
          sessionId: session.id,
          cliId: session.target,
          cwd: session.cwd || '',
          resumeId: session.resumeId || session.resolvedSessionRef || null,
          startedAtMs: session.startedAtMs || Date.now(),
          mode: session.mode || null,
        });
        if (isStale()) return;
        if (res?.content) {
          open(session, res.content, {
            title: `${res.cliName || cli?.name || session.title} · 最近完整回答`,
            sourceLabel: '原文日志',
            sourceKind: 'latest',
          });
          return;
        }
      } catch {
        if (isStale()) return;
        // Fall through to terminal buffer extraction
      }
    }

    const fallbackText = window.AnswerReaderEngine?.extractRecentTerminalOutput?.(session.terminal) || '';
    if (!fallbackText) {
      showMotionToast('当前终端暂无可阅读的输出', { tone: 'info' });
      return;
    }
    open(session, fallbackText, {
      title: `${session.title} · 最近输出`,
      sourceLabel: '终端缓冲区',
      sourceKind: 'latest',
    });
  }

  async function openHistoryLatest(conv) {
    if (!conv || !conv.id) return;
    const seq = ++loadSeq;
    const cli = getCliById(conv.cliId);
    const cliName = cli?.name || conv.cliId || '历史对话';
    // Another history pick or a closed reader invalidates this load (see openLatest).
    const isStale = () => seq !== loadSeq;
    if (typeof window.motion?.latestAnswer === 'function') {
      try {
        const res = await window.motion.latestAnswer({
          sessionId: 0,
          cliId: conv.cliId,
          cwd: conv.cwd || '',
          resumeId: conv.id,
          startedAtMs: conv.updatedAt || Date.now(),
          mode: 'resume',
        });
        if (isStale()) return;
        if (res?.content) {
          open(null, res.content, {
            title: `${res.cliName || cliName} · ${conv.title || '最近完整回答'}`,
            sourceLabel: '原文日志',
            sourceKind: 'history',
          });
          return;
        }
      } catch {
        if (isStale()) return;
        // Fall through to local extracted digest
      }
    }
    const fallback = [
      conv.firstPrompt ? `### 起始需求\n\n${conv.firstPrompt}` : '',
      conv.lastReply ? `### 最新进展\n\n${conv.lastReply}` : (conv.lastPrompt ? `### 最新追问\n\n${conv.lastPrompt}` : ''),
    ].filter(Boolean).join('\n\n') || conv.summary || conv.title || '';
    if (!fallback) {
      showMotionToast('该对话暂无可阅读内容', { tone: 'info' });
      return;
    }
    open(null, fallback, {
      title: `${cliName} · ${conv.title || '对话摘要'}`,
      sourceLabel: '本地摘要',
      sourceKind: 'history',
    });
  }

  return {
    isOpen: () => readerOpen,
    openSelection: (session, selection) => {
      if (!selection || !session) return;
      open(session, selection, {
        title: `${session.title} · 选中内容`,
        sourceLabel: '选区',
        sourceKind: 'selection',
      });
    },
    openLatest,
    openHistoryLatest,
    close,
    notifySessionState(session, state) {
      if (!readerOpen || session !== readerSession) return;
      const attentionEl = $('reader-attention-banner');
      if (attentionEl) {
        attentionEl.hidden = state !== 'attention';
      }
    },
    notifyNewOutput(session) {
      if (!readerOpen || session !== readerSession) return;
      if (readerSourceKind !== 'latest') return;
      const updatedEl = $('reader-new-output-banner');
      if (updatedEl) updatedEl.hidden = false;
    },
  };
})();

window.AnswerReaderController = AnswerReaderController;

function showReader(session, selection) {
  if (!selection || session !== active) return;
  AnswerReaderController.openSelection(session, selection);
}

function openLatestReader(session) {
  const target = session || active;
  if (!target) return;
  AnswerReaderController.openLatest(target);
}

function isSessionInteractive(session) {
  if (!session || session.ended || session.disposed) return false;
  if (session === active) return true;
  if (typeof currentViewName !== 'undefined' && currentViewName === 'collab') {
    const host = $('collab-terminal-host');
    return Boolean(host && session.pane && !session.pane.hidden && host.contains(session.pane));
  }
  return false;
}

function pasteText(session, raw) {
  if (!isSessionInteractive(session)) return;
  const text = raw.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  if (!text) return;
  const bracketed = Boolean(session.terminal.modes.bracketedPasteMode);
  const directLimit = 60000;
  const confirmMultiline = window.MotionSettings ? window.MotionSettings.get('confirmMultilinePaste') !== false : true;
  if ((!text.includes('\n') || bracketed || !confirmMultiline) && text.length <= directLimit) {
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
    if (isSessionInteractive(session) && id === session.id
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
    if (!isSessionInteractive(session) || session.id !== id) return;
    if (result.error) return setTransientStatus(result.error);
    if (result.imagePath) pasteText(session, '"' + result.imagePath + '" ');
    else if (result.text) pasteText(session, result.text);
  } catch {
    if (isSessionInteractive(session)) setTransientStatus('剪贴板暂不可用。');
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

const MOTION_FILE_PATH_MIME = 'application/x-motion-file-path';
const AT_MENTION_TARGETS = new Set(['antigravity', 'claude', 'pi', 'gemini', 'codex', 'opencode']);

function stripWinVerbatimPrefix(p) {
  const s = String(p || '');
  if (/^\\\\\?\\[A-Za-z]:/.test(s) || /^\/\/\?\/[A-Za-z]:/.test(s)) {
    return s.slice(4);
  }
  return s;
}

function normalizePathForCompare(p) {
  let s = stripWinVerbatimPrefix(String(p || '').trim()).replace(/\\/g, '/');
  if (s.startsWith('//')) {
    s = '//' + s.slice(2).replace(/\/+/g, '/');
  } else {
    s = s.replace(/\/+/g, '/');
  }
  while (s.length > 1 && s.endsWith('/') && !/^[A-Za-z]:\/$/.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

function isWindowsStylePath(p) {
  return /^[A-Za-z]:\//.test(p) || p.startsWith('//');
}

function extractDroppedPaths(dataTransfer) {
  if (!dataTransfer) return [];
  const paths = [];
  const customRaw = dataTransfer.getData(MOTION_FILE_PATH_MIME) || '';
  if (customRaw) {
    try {
      const parsed = JSON.parse(customRaw);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === 'string' && entry.trim()) paths.push(entry.trim());
          else if (entry && typeof entry.path === 'string' && entry.path.trim()) paths.push(entry);
        }
      } else if (typeof parsed === 'string' && parsed.trim()) {
        paths.push(parsed.trim());
      } else if (parsed && typeof parsed.path === 'string' && parsed.path.trim()) {
        paths.push(parsed);
      }
    } catch {
      for (const rawLine of customRaw.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line) paths.push(line);
      }
    }
  }
  if (!paths.length && dataTransfer.files?.length) {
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

function normalizeTerminalFileItem(item) {
  if (typeof item === 'string') {
    const p = stripWinVerbatimPrefix(item.trim());
    return p ? { path: p, lineStart: 0, lineEnd: 0 } : null;
  }
  if (item && typeof item === 'object' && typeof item.path === 'string') {
    const p = stripWinVerbatimPrefix(item.path.trim());
    if (!p) return null;
    const rawStart = Number(item.lineStart);
    const rawEnd = Number(item.lineEnd);
    const start = Number.isInteger(rawStart) && rawStart > 0 ? rawStart : 0;
    const end = start > 0 && Number.isInteger(rawEnd) && rawEnd > 0 ? rawEnd : 0;
    return {
      path: p,
      lineStart: start > 0 && end > 0 ? Math.min(start, end) : start,
      lineEnd: start > 0 && end > 0 && end !== start ? Math.max(start, end) : 0,
    };
  }
  return null;
}

function formatTerminalPath(rawPath, session, { lineStart, lineEnd } = {}) {
  const cleaned = stripWinVerbatimPrefix(String(rawPath || '').trim());
  if (!cleaned) return '';

  const startNum = Number(lineStart);
  const endNum = Number(lineEnd);
  let lineSuffix = '';
  if (Number.isInteger(startNum) && startNum > 0) {
    if (Number.isInteger(endNum) && endNum > 0 && endNum !== startNum) {
      const lo = Math.min(startNum, endNum);
      const hi = Math.max(startNum, endNum);
      lineSuffix = `:${lo}-${hi}`;
    } else {
      lineSuffix = `:${startNum}`;
    }
  }

  const cwdRaw = session && typeof session.cwd === 'string' ? session.cwd.trim() : '';
  let relPath = null;
  if (cwdRaw) {
    const cwdNorm = normalizePathForCompare(cwdRaw);
    const rawNorm = normalizePathForCompare(cleaned);
    if (cwdNorm && rawNorm) {
      const isWin = isWindowsStylePath(cwdNorm)
        || isWindowsStylePath(rawNorm)
        || (typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent || ''))
        || (typeof process !== 'undefined' && process.platform === 'win32');
      const cwdCmp = isWin ? cwdNorm.toLowerCase() : cwdNorm;
      const rawCmp = isWin ? rawNorm.toLowerCase() : rawNorm;

      if (cwdCmp.endsWith('/')) {
        if (rawCmp.startsWith(cwdCmp) && rawCmp.length > cwdCmp.length) {
          relPath = rawNorm.slice(cwdNorm.length).replace(/^\/+/, '');
        }
      } else if (rawCmp.startsWith(cwdCmp + '/') && rawCmp.length > cwdCmp.length + 1) {
        relPath = rawNorm.slice(cwdNorm.length + 1).replace(/^\/+/, '');
      }
    }
  }

  if (relPath) {
    const target = String(session?.target || '').toLowerCase();
    const escapedRel = relPath.replace(/"/g, '\\"');
    if (AT_MENTION_TARGETS.has(target)) {
      if (/\s|["']/.test(relPath)) {
        return `@"${escapedRel}${lineSuffix}"`;
      }
      return `@${relPath}${lineSuffix}`;
    }
    if (/\s|[&|<>()^;'"]/.test(relPath)) {
      return `"${escapedRel}${lineSuffix}"`;
    }
    return `${relPath}${lineSuffix}`;
  }

  return `"${cleaned.replace(/"/g, '\\"')}${lineSuffix}"`;
}

function quoteTerminalPaths(paths, session = null) {
  const formatted = [];
  for (const entry of Array.isArray(paths) ? paths : []) {
    const item = normalizeTerminalFileItem(entry);
    if (!item) continue;
    const out = formatTerminalPath(item.path, session, {
      lineStart: item.lineStart,
      lineEnd: item.lineEnd,
    });
    if (out) formatted.push(out);
  }
  return formatted.length ? formatted.join(' ') + ' ' : '';
}

function fileBasename(filePath) {
  const normalized = String(filePath || '').replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

function insertFilesIntoSession(session, rawItems) {
  if (!isSessionInteractive(session)) return false;
  const uniqueItems = [];
  const seen = new Set();
  for (const entry of Array.isArray(rawItems) ? rawItems : []) {
    const item = normalizeTerminalFileItem(entry);
    if (!item) continue;
    const key = `${item.path}#${item.lineStart}#${item.lineEnd}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniqueItems.push(item);
  }
  if (!uniqueItems.length) return false;
  const text = quoteTerminalPaths(uniqueItems, session);
  if (!text) return false;
  pasteText(session, text);
  session.terminal.focus();
  if (typeof showMotionToast === 'function') {
    let label;
    if (uniqueItems.length === 1) {
      const only = uniqueItems[0];
      const suffix = only.lineStart > 0
        ? (only.lineEnd > 0 && only.lineEnd !== only.lineStart
          ? `:${only.lineStart}-${only.lineEnd}`
          : `:${only.lineStart}`)
        : '';
      label = `已添加 ${fileBasename(only.path)}${suffix}`;
    } else {
      label = `已添加 ${uniqueItems.length} 个文件`;
    }
    showMotionToast(label, { tone: 'success', duration: 1800 });
  }
  return true;
}

if (typeof window !== 'undefined') {
  window.formatTerminalPath = formatTerminalPath;
  window.quoteTerminalPaths = quoteTerminalPaths;
  window.insertFilesIntoSession = insertFilesIntoSession;
}

let filePickerBusy = false;

async function pickFilesForSession(session) {
  if (!isSessionInteractive(session) || filePickerBusy) return false;
  if (typeof window.motion?.pickFiles !== 'function') {
    showMotionToast?.('当前环境不支持原生文件选择。', { tone: 'warning' });
    return false;
  }
  const id = session.id;
  filePickerBusy = true;
  try {
    const result = await window.motion.pickFiles(session.cwd || activeProject || '');
    if (!result || result.canceled || !Array.isArray(result.paths) || !result.paths.length) {
      if (isSessionInteractive(session)) session.terminal.focus();
      return false;
    }
    if (!isSessionInteractive(session) || session.id !== id) return false;
    return insertFilesIntoSession(session, result.paths);
  } catch {
    showMotionToast?.('无法打开文件选择框。', { tone: 'error' });
    return false;
  } finally {
    filePickerBusy = false;
  }
}

let nativeFileDropBound = false;

function initNativeFileDrop() {
  if (nativeFileDropBound || typeof window.motion?.onDragDrop !== 'function') return;
  nativeFileDropBound = true;

  let activeDropPane = null;
  let pendingDropCount = 0;

  const clearDropHighlight = () => {
    if (activeDropPane) {
      activeDropPane.classList.remove('drag-over');
      delete activeDropPane.dataset.dropHint;
      activeDropPane = null;
    }
    document.querySelectorAll('.terminal-pane.drag-over').forEach((el) => {
      el.classList.remove('drag-over');
      delete el.dataset.dropHint;
    });
  };

  const findSessionByPane = (paneEl) => {
    if (!paneEl) return null;
    for (const s of sessions.values()) {
      if (s.pane === paneEl) return s;
    }
    return null;
  };

  const resolveDropSession = (x, y) => {
    if (typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)) {
      const hitElements = document.elementsFromPoint(x, y);
      for (const el of hitElements) {
        if ((el.id === 'answer-reader' || el.id === 'file-preview-overlay' || el.id === 'workspace-drawer') && !el.hidden) return null;
        const pane = el.classList?.contains('terminal-pane') ? el : el.closest?.('.terminal-pane');
        if (pane && !pane.hidden) {
          const hitSession = findSessionByPane(pane);
          if (isSessionInteractive(hitSession)) return hitSession;
        }
      }
      if (currentViewName === 'terminal' && !$('terminal')?.hidden && !window.AnswerReaderController?.isOpen?.() && !window.WorkspaceDrawer?.isPreviewOpen?.()) {
        const stage = $('terminal')?.getBoundingClientRect();
        if (stage && x >= stage.left && x <= stage.right && y >= stage.top && y <= stage.bottom) {
          if (isSessionInteractive(active)) return active;
        }
      }
      if (currentViewName === 'collab' && !$('collab-workspace')?.hidden) {
        const host = $('collab-terminal-host');
        const rect = host?.getBoundingClientRect();
        if (rect && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          const visiblePane = host.querySelector(':scope > .terminal-pane:not([hidden])');
          const hitSession = findSessionByPane(visiblePane);
          if (isSessionInteractive(hitSession)) return hitSession;
        }
      }
    }
    return null;
  };

  const setDropHighlight = (session, count) => {
    const nextPane = session?.pane || null;
    if (activeDropPane && activeDropPane !== nextPane) {
      activeDropPane.classList.remove('drag-over');
      delete activeDropPane.dataset.dropHint;
    }
    activeDropPane = nextPane;
    if (nextPane) {
      nextPane.dataset.dropHint = count > 1 ? `松开添加 ${count} 个文件` : '松开添加到对话';
      nextPane.classList.add('drag-over');
    }
  };

  window.motion.onDragDrop((payload) => {
    if (!payload || !payload.type) return;
    if (payload.type === 'enter') {
      pendingDropCount = Array.isArray(payload.paths) ? payload.paths.length : 0;
      const target = resolveDropSession(payload.x, payload.y);
      setDropHighlight(target, pendingDropCount);
      return;
    }
    if (payload.type === 'over') {
      const target = resolveDropSession(payload.x, payload.y);
      setDropHighlight(target, pendingDropCount);
      return;
    }
    if (payload.type === 'leave') {
      pendingDropCount = 0;
      clearDropHighlight();
      return;
    }
    if (payload.type === 'drop') {
      pendingDropCount = 0;
      clearDropHighlight();
      const paths = Array.isArray(payload.paths) ? payload.paths.filter(Boolean) : [];
      if (!paths.length) return;
      const target = resolveDropSession(payload.x, payload.y);
      if (target) {
        insertFilesIntoSession(target, paths);
      } else if (currentViewName === 'terminal' && !active) {
        showMotionToast?.('请先打开终端或 AI 对话再拖入文件', { tone: 'info', duration: 2200 });
      }
    }
  });

  window.addEventListener('blur', () => {
    pendingDropCount = 0;
    clearDropHighlight();
  });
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
    } else if (action === 'attach-file') {
      if (!session.ended) await pickFilesForSession(session);
      else session.terminal.focus();
    } else if (action === 'read' && selection) {
      showReader(session, selection);
    } else if (action === 'read-latest') {
      openLatestReader(session);
    } else if (action === 'search') {
      terminalSearch.open();
    } else if (action === 'clear') {
      session.terminal.clear();
      terminalSearch.refresh({ scroll: false });
      session.terminal.focus();
    } else if (action === 'open-explorer') {
      if (session.cwd) {
        const res = await window.motion?.openDirInExplorer?.(session.cwd);
        if (res && !res.ok) showMotionToast?.(res.error || '打开目录失败', { tone: 'error' });
      }
      session.terminal.focus();
    } else if (action === 'copy-cwd') {
      if (session.cwd) {
        try {
          await navigator.clipboard.writeText(session.cwd);
          showMotionToast?.('已复制当前目录', { tone: 'success' });
        } catch {
          showMotionToast?.('复制目录失败', { tone: 'error' });
        }
      }
      session.terminal.focus();
    } else if (action === 'new-tab') {
      openDefaultShell(session.cwd);
    }
  });
}

function openTerminalContextMenu(session, event, selection) {
  hideSelectionFloatingBar();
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
    setDisabled('attach-file', session.ended);
    setDisabled('open-explorer', !session.cwd);
    setDisabled('copy-cwd', !session.cwd);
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

const bindTerminalLinks = (() => {
  const MAX_WRAPPED_LINES = 8;
  const MAX_LINE_CHARS = 2400;
  const MAX_LINE_NUMBER = 1000000;
  const MAX_COL_NUMBER = 100000;

  const KNOWN_FILE_EXTENSIONS = new Set([
    'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx',
    'rs', 'py', 'pyw', 'go', 'java', 'kt', 'kts', 'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh',
    'cs', 'rb', 'php', 'swift', 'scala', 'zig', 'lua', 'dart', 'ex', 'exs', 'erl', 'hs', 'ml', 'r', 'jl', 'pl', 'pm',
    'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd',
    'html', 'htm', 'css', 'scss', 'sass', 'less', 'vue', 'svelte', 'astro', 'svg', 'wasm',
    'json', 'jsonc', 'json5', 'toml', 'yaml', 'yml', 'xml', 'ini', 'cfg', 'conf', 'env', 'properties',
    'md', 'mdx', 'markdown', 'txt', 'rst', 'csv', 'tsv', 'lock', 'log', 'diff', 'patch',
    'sql', 'graphql', 'gql', 'proto', 'prisma', 'tf', 'tfvars', 'hcl',
    'cmake', 'gradle', 'sln', 'csproj', 'vcxproj', 'plist',
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp', 'pdf', 'zip', 'tar', 'gz', 'tgz', '7z', 'mp4',
  ]);

  const KNOWN_ROOT_FILES = new Set([
    'readme', 'license', 'licence', 'changelog', 'makefile', 'dockerfile', 'procfile', 'justfile', 'vagrantfile',
    '.gitignore', '.gitattributes', '.dockerignore', '.editorconfig',
    '.env', '.env.local', '.env.example', '.env.development', '.env.production',
    '.npmrc', '.nvmrc', '.prettierrc', '.eslintrc', '.babelrc',
  ]);

  const URL_REGEX = /\bhttps?:\/\/[^\s<>"'`\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+/gi;
  const GENERIC_URI_REGEX = /\b[A-Za-z][A-Za-z0-9+.-]{1,15}:\/\/[^\s<>"'`\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+/g;
  const GIT_SCP_REGEX = /\b[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[^\s<>"'`\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+/g;
  const QUOTED_WIN_PATH_REGEX = /"([A-Za-z]:[\\/][^"<>|?*\x00-\x1f\r\n]+)"/g;
  const WIN_PATH_REGEX = /[A-Za-z]:[\\/][^\s"'`<>|?*\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+/g;
  const REL_PATH_REGEX = /(?:\.\.?[\\/])+[^\s"'`<>|?*\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+|[A-Za-z0-9_.\-\u4e00-\u9fff@][^\s"'`<>|?*\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]*[\\/][^\s"'`<>|?*\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]+/g;
  const BARE_FILE_REGEX = /[A-Za-z0-9_.\-\u4e00-\u9fff]+(?::\d+(?::\d+)?|\(\d+(?:,\s*\d+)?\))?/g;

  const URL_TRAILING_PUNCT = /[.,;:!?'"`]+$/;
  const PATH_TRAILING_PUNCT = /[.,;:!?'"`]+$/;
  const VALID_HTTP_HOST = /^https?:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*|\[[0-9a-fA-F:]+\])(?::\d{1,5})?(?:[/?#].*)?$/i;

  const HIDE_DELAY_MS = 80;

  let tooltipEl = null;
  let activeHover = null;
  let hideTimer = null;
  let ctrlKeyHeld = false;
  let modifierListenersBound = false;

  function cancelHideTimer() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function linkHoverKey(kind, link) {
    const start = link?.range?.start;
    return `${kind}:${link?.text || ''}:${start?.y ?? ''}:${start?.x ?? ''}`;
  }

  function getTooltipEl() {
    if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
    const existing = document.querySelector('.terminal-link-tooltip');
    if (existing) {
      tooltipEl = existing;
      return existing;
    }
    const el = document.createElement('div');
    el.className = 'terminal-link-tooltip';
    el.setAttribute('role', 'tooltip');
    el.hidden = true;
    document.body.append(el);
    tooltipEl = el;
    return el;
  }

  function positionTooltip(el, event) {
    if (!el || !event || typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return;
    const rect = el.getBoundingClientRect();
    const width = rect.width || 136;
    const height = rect.height || 26;
    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    const maxTop = Math.max(margin, window.innerHeight - height - margin);

    let left = event.clientX + 12;
    let top = event.clientY - height - 10;
    if (top < margin) top = event.clientY + 18;

    el.style.left = Math.round(Math.max(margin, Math.min(left, maxLeft))) + 'px';
    el.style.top = Math.round(Math.max(margin, Math.min(top, maxTop))) + 'px';
  }

  function syncActiveHoverCursor() {
    if (!activeHover) return;
    const { session, link } = activeHover;
    if (session.disposed) {
      clearActiveHover(session);
      return;
    }
    if (link.decorations) {
      try { link.decorations.pointerCursor = ctrlKeyHeld; } catch { /* ignore */ }
    }
    if (tooltipEl && !tooltipEl.hidden) {
      tooltipEl.dataset.armed = String(ctrlKeyHeld);
    }
  }

  function showTooltip(session, link, event, kind) {
    cancelHideTimer();
    const el = getTooltipEl();
    const label = kind === 'url' ? 'Ctrl+点击 打开链接' : 'Ctrl+点击 跳转文件';
    const key = linkHoverKey(kind, link);
    const wasVisible = !el.hidden;
    const pointerX = typeof event?.clientX === 'number' ? event.clientX : null;
    const pointerY = typeof event?.clientY === 'number' ? event.clientY : null;
    const sameLink = Boolean(wasVisible && activeHover && activeHover.session === session && activeHover.key === key);
    const pointerMoved = pointerX !== null && pointerY !== null && (
      !activeHover || activeHover.pointerX !== pointerX || activeHover.pointerY !== pointerY
    );

    if (el.textContent !== label) el.textContent = label;
    el.dataset.armed = String(ctrlKeyHeld);
    if (!wasVisible) {
      el.hidden = false;
    }
    if (!sameLink || pointerMoved) {
      positionTooltip(el, event);
    }
    activeHover = { session, link, key, pointerX, pointerY };
  }

  function scheduleHideTooltip(session, link) {
    if (!activeHover || activeHover.session !== session || (link && activeHover.link !== link)) {
      return;
    }
    cancelHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (activeHover && activeHover.session === session && (!link || activeHover.link === link)) {
        activeHover = null;
        if (tooltipEl) tooltipEl.hidden = true;
      }
    }, HIDE_DELAY_MS);
  }

  function hideTooltip(session) {
    if (session && activeHover && activeHover.session !== session) return;
    cancelHideTimer();
    if (tooltipEl) tooltipEl.hidden = true;
  }

  function clearActiveHover(session) {
    if (session && activeHover && activeHover.session !== session) return;
    cancelHideTimer();
    activeHover = null;
    if (tooltipEl) tooltipEl.hidden = true;
  }

  function ensureModifierListeners() {
    if (modifierListenersBound) return;
    modifierListenersBound = true;

    const updateModifier = (next) => {
      if (ctrlKeyHeld === next) return;
      ctrlKeyHeld = next;
      syncActiveHoverCursor();
    };

    window.addEventListener('keydown', (event) => {
      if (event.key === 'Control' || event.key === 'Meta' || event.ctrlKey || event.metaKey) {
        updateModifier(Boolean(event.ctrlKey || event.metaKey));
      }
    }, true);
    window.addEventListener('keyup', (event) => {
      if (event.key === 'Control' || event.key === 'Meta' || (!event.ctrlKey && !event.metaKey)) {
        updateModifier(Boolean(event.ctrlKey || event.metaKey));
      }
    }, true);
    window.addEventListener('blur', () => {
      ctrlKeyHeld = false;
      clearActiveHover();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        ctrlKeyHeld = false;
        clearActiveHover();
      }
    });
  }

  function countChar(str, ch) {
    let count = 0;
    for (let i = 0; i < str.length; i += 1) {
      if (str[i] === ch) count += 1;
    }
    return count;
  }

  function trimBalancedClosing(raw, trailingPunctRegex) {
    let value = raw;
    while (value.length > 0) {
      const stripped = value.replace(trailingPunctRegex, '');
      if (stripped.length !== value.length) {
        value = stripped;
        continue;
      }
      const last = value[value.length - 1];
      if (last === ')' && countChar(value, ')') > countChar(value, '(')) {
        value = value.slice(0, -1);
        continue;
      }
      if (last === ']' && countChar(value, ']') > countChar(value, '[')) {
        value = value.slice(0, -1);
        continue;
      }
      if (last === '}' && countChar(value, '}') > countChar(value, '{')) {
        value = value.slice(0, -1);
        continue;
      }
      break;
    }
    return value;
  }

  function extendSpacedParenLocation(text, start, end) {
    const slice = text.slice(start, end);
    if (!/\(\d+,$/.test(slice)) return end;
    const rest = text.slice(end).match(/^\s+\d+\)/);
    return rest ? end + rest[0].length : end;
  }

  const SPACED_PATH_SEG_STOP = /[\s"'`<>|?*\x00-\x1f\x7f\u3000-\u303f\uff00-\uffef]/;

  function segmentLooksLikeDirectory(token) {
    if (!token || (!token.includes('/') && !token.includes('\\'))) return false;
    const cleaned = token.replace(/[\\/]+$/, '');
    const lastSeg = cleaned.split(/[\\/]/).pop() || '';
    if (!lastSeg || lastSeg === '.' || lastSeg === '..') return false;
    return !hasFileExtension(lastSeg, false) && !isKnownRootFile(lastSeg);
  }

  function extendSpacedWinPathRight(text, start, initialEnd) {
    let end = initialEnd;
    for (let step = 0; step < 4; step += 1) {
      const current = text.slice(start, end);
      if (!segmentLooksLikeDirectory(current)) break;
      if (text[end] !== ' ') break;
      let nextEnd = end + 1;
      if (nextEnd >= text.length || SPACED_PATH_SEG_STOP.test(text[nextEnd])) break;
      while (nextEnd < text.length && !SPACED_PATH_SEG_STOP.test(text[nextEnd])) {
        nextEnd += 1;
      }
      const nextToken = text.slice(end + 1, nextEnd);
      if (!nextToken || /^[A-Za-z]:[\\/]/.test(nextToken) || nextToken.includes('://')) break;
      const cleanedNext = trimBalancedClosing(nextToken, PATH_TRAILING_PUNCT);
      const parsedNext = parsePathLocation(cleanedNext);
      const continuesPath = nextToken.includes('/')
        || nextToken.includes('\\')
        || hasFileExtension(parsedNext.filePath, false)
        || isKnownRootFile(parsedNext.filePath);
      if (!continuesPath) break;
      end = nextEnd;
    }
    return end;
  }

  function extendSpacedPathLeft(text, initialStart, occupied) {
    let start = initialStart;
    for (let step = 0; step < 4; step += 1) {
      if (start < 2 || text[start - 1] !== ' ') break;
      let prevStart = start - 1;
      while (prevStart > 0 && !SPACED_PATH_SEG_STOP.test(text[prevStart - 1])) {
        prevStart -= 1;
      }
      const prevToken = text.slice(prevStart, start - 1);
      if (!prevToken || prevToken.includes('://')) break;
      if (!segmentLooksLikeDirectory(prevToken)) break;
      if (overlapsAny(occupied, prevStart, start - 1)) break;
      const before = prevStart > 0 ? text[prevStart - 1] : '';
      const isWinPrefix = /^[A-Za-z]:[\\/]/.test(prevToken);
      if (isWinPrefix) {
        if (before && /[A-Za-z0-9_/@\\]/.test(before)) break;
        start = prevStart;
        break;
      }
      if (!isPathStartBoundary(before)) break;
      start = prevStart;
    }
    return start;
  }

  function parseOscLinkUri(rawUri) {
    const uri = String(rawUri || '').trim();
    if (!uri) return null;
    if (/^https?:\/\//i.test(uri)) {
      if (!VALID_HTTP_HOST.test(uri)) return null;
      return { kind: 'url', target: uri, text: uri };
    }
    if (/^file:\/\//i.test(uri)) {
      let target = uri;
      let line;
      let col;
      const hashIdx = target.indexOf('#');
      if (hashIdx >= 0) {
        const frag = target.slice(hashIdx + 1);
        const lineMatch = frag.match(/^L?(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i);
        if (lineMatch) {
          const parsedLine = Number(lineMatch[1]);
          if (parsedLine >= 1 && parsedLine <= MAX_LINE_NUMBER) line = parsedLine;
          if (lineMatch[2]) {
            const parsedCol = Number(lineMatch[2]);
            if (parsedCol >= 1 && parsedCol <= MAX_COL_NUMBER) col = parsedCol;
          }
        }
        target = target.slice(0, hashIdx);
      }
      const queryIdx = target.indexOf('?');
      if (queryIdx >= 0) {
        target = target.slice(0, queryIdx);
      }
      if (!target || target.length <= 7) return null;
      return { kind: 'file', target, text: uri, line, col };
    }
    return null;
  }

  function parsePathLocation(token) {
    let match = token.match(/:(\d+):(\d+)$/);
    if (match) {
      const line = Number(match[1]);
      const col = Number(match[2]);
      const filePath = token.slice(0, match.index);
      if (filePath && !/^[A-Za-z]:$/.test(filePath) && line >= 1 && line <= MAX_LINE_NUMBER && col >= 1 && col <= MAX_COL_NUMBER) {
        return { filePath, line, col };
      }
    }
    match = token.match(/:(\d+)$/);
    if (match) {
      const line = Number(match[1]);
      const filePath = token.slice(0, match.index);
      if (filePath && !/^[A-Za-z]:$/.test(filePath) && line >= 1 && line <= MAX_LINE_NUMBER) {
        return { filePath, line, col: undefined };
      }
    }
    match = token.match(/\((\d+),\s*(\d+)\)$/);
    if (match) {
      const line = Number(match[1]);
      const col = Number(match[2]);
      const filePath = token.slice(0, match.index);
      if (filePath && line >= 1 && line <= MAX_LINE_NUMBER && col >= 1 && col <= MAX_COL_NUMBER) {
        return { filePath, line, col };
      }
    }
    match = token.match(/\((\d+)\)$/);
    if (match) {
      const line = Number(match[1]);
      const filePath = token.slice(0, match.index);
      if (filePath && line >= 1 && line <= MAX_LINE_NUMBER) {
        return { filePath, line, col: undefined };
      }
    }
    return { filePath: token, line: undefined, col: undefined };
  }

  function hasFileExtension(name, strictKnown = false) {
    const dot = name.lastIndexOf('.');
    if (dot <= 0 || dot >= name.length - 1) return false;
    const ext = name.slice(dot + 1).toLowerCase();
    if (strictKnown) return KNOWN_FILE_EXTENSIONS.has(ext);
    return KNOWN_FILE_EXTENSIONS.has(ext) || /^[a-z][a-z0-9]{0,7}$/.test(ext);
  }

  function isKnownRootFile(name) {
    return KNOWN_ROOT_FILES.has(name.toLowerCase());
  }

  function isValidRelativePath(filePath, hasLocation) {
    if (!filePath || filePath.includes('://')) return false;
    const anchored = /^\.\.?[\\/]/.test(filePath);
    if (anchored) {
      const rest = filePath.replace(/^(?:\.\.?[\\/])+/, '');
      return rest.length > 0 && !/^[\\/]+$/.test(rest);
    }
    if (filePath.startsWith('/') || filePath.startsWith('\\')) return false;
    const segments = filePath.split(/[\\/]/).filter(Boolean);
    if (segments.length < 2) return false;
    if (segments.every((seg) => /^\d+$/.test(seg))) return false;
    const base = segments[segments.length - 1];
    if (!base || base === '.' || base === '..') return false;
    if (hasLocation) return true;
    return hasFileExtension(base, false) || isKnownRootFile(base);
  }

  function isValidBareFilename(filePath) {
    if (!filePath || filePath.includes('/') || filePath.includes('\\')) return false;
    const lower = filePath.toLowerCase();
    if (lower === 'console.log') return false;
    if (isKnownRootFile(filePath)) return true;
    return hasFileExtension(filePath, true);
  }

  function overlapsAny(spans, start, end) {
    for (let i = 0; i < spans.length; i += 1) {
      if (start < spans[i][1] && end > spans[i][0]) return true;
    }
    return false;
  }

  function isPathStartBoundary(ch) {
    if (!ch) return true;
    return /[\s([{"'`,;=>:|+\u3000-\u303f\uff00-\uffef]/.test(ch);
  }

  function isBareFileStartBoundary(ch) {
    if (!ch) return true;
    return /[\s([{"'`,;=>:|\u3000-\u303f\uff00-\uffef]/.test(ch);
  }

  function extractTerminalLinks(text) {
    if (!text || (!text.includes('.') && !text.includes('/') && !text.includes('\\') && !text.includes(':'))) {
      return [];
    }

    const links = [];
    const occupied = [];
    let match;

    // 1. HTTP / HTTPS URLs
    URL_REGEX.lastIndex = 0;
    while ((match = URL_REGEX.exec(text)) !== null) {
      const raw = match[0];
      const cleaned = trimBalancedClosing(raw, URL_TRAILING_PUNCT);
      if (!cleaned || !VALID_HTTP_HOST.test(cleaned)) continue;
      const start = match.index;
      const end = start + cleaned.length;
      occupied.push([start, end]);
      links.push({
        start,
        end,
        text: cleaned,
        kind: 'url',
        target: cleaned,
      });
    }

    // Reserve non-HTTP URI schemes and SCP-style git URLs so path matchers do not partially match them
    GENERIC_URI_REGEX.lastIndex = 0;
    while ((match = GENERIC_URI_REGEX.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (!overlapsAny(occupied, start, end)) {
        occupied.push([start, end]);
      }
    }
    GIT_SCP_REGEX.lastIndex = 0;
    while ((match = GIT_SCP_REGEX.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (!overlapsAny(occupied, start, end)) {
        occupied.push([start, end]);
      }
    }

    // 2. Quoted Windows absolute paths (supports spaces inside quotes)
    QUOTED_WIN_PATH_REGEX.lastIndex = 0;
    while ((match = QUOTED_WIN_PATH_REGEX.exec(text)) !== null) {
      const inner = match[1];
      const start = match.index + 1;
      const end = start + inner.length;
      if (overlapsAny(occupied, start, end)) continue;
      const trimmed = trimBalancedClosing(inner, PATH_TRAILING_PUNCT);
      if (!trimmed || trimmed.length <= 3) continue;
      const parsed = parsePathLocation(trimmed);
      if (!parsed.filePath || parsed.filePath.length <= 3) continue;
      const finalEnd = start + trimmed.length;
      occupied.push([start, finalEnd]);
      links.push({
        start,
        end: finalEnd,
        text: trimmed,
        kind: 'file',
        target: parsed.filePath,
        line: parsed.line,
        col: parsed.col,
      });
    }

    // 3. Unquoted Windows absolute paths (also supports spaces inside intermediate directory segments)
    WIN_PATH_REGEX.lastIndex = 0;
    while ((match = WIN_PATH_REGEX.exec(text)) !== null) {
      const start = match.index;
      const prevCh = start > 0 ? text[start - 1] : '';
      if (prevCh && /[A-Za-z0-9_/@\\]/.test(prevCh)) continue;
      const spacedEnd = extendSpacedWinPathRight(text, start, start + match[0].length);
      const rawEnd = extendSpacedParenLocation(text, start, spacedEnd);
      const raw = text.slice(start, rawEnd);
      const cleaned = trimBalancedClosing(raw, PATH_TRAILING_PUNCT);
      if (!cleaned || cleaned.length <= 3) continue;
      const end = start + cleaned.length;
      if (overlapsAny(occupied, start, end)) continue;
      const parsed = parsePathLocation(cleaned);
      if (!parsed.filePath || parsed.filePath.length <= 3) continue;
      occupied.push([start, end]);
      links.push({
        start,
        end,
        text: cleaned,
        kind: 'file',
        target: parsed.filePath,
        line: parsed.line,
        col: parsed.col,
      });
      if (end > WIN_PATH_REGEX.lastIndex) {
        WIN_PATH_REGEX.lastIndex = end;
      }
    }

    // 4. Relative paths with '/' or '\' (supports extending left across spaced directory segments)
    REL_PATH_REGEX.lastIndex = 0;
    while ((match = REL_PATH_REGEX.exec(text)) !== null) {
      let start = match.index;
      const prevCh = start > 0 ? text[start - 1] : '';
      if (!isPathStartBoundary(prevCh)) continue;
      const rawEnd = extendSpacedParenLocation(text, start, start + match[0].length);
      const rawBase = text.slice(start, rawEnd);
      const cleanedBase = trimBalancedClosing(rawBase, PATH_TRAILING_PUNCT);
      if (!cleanedBase) continue;
      const parsedBase = parsePathLocation(cleanedBase);
      if (!isValidRelativePath(parsedBase.filePath, parsedBase.line != null)) continue;

      start = extendSpacedPathLeft(text, start, occupied);
      const raw = text.slice(start, rawEnd);
      const cleaned = trimBalancedClosing(raw, PATH_TRAILING_PUNCT);
      if (!cleaned) continue;
      const end = start + cleaned.length;
      if (overlapsAny(occupied, start, end)) continue;
      const parsed = parsePathLocation(cleaned);
      const isWinAbs = /^[A-Za-z]:[\\/]/.test(parsed.filePath);
      if (!isWinAbs && !isValidRelativePath(parsed.filePath, parsed.line != null)) continue;
      occupied.push([start, end]);
      links.push({
        start,
        end,
        text: cleaned,
        kind: 'file',
        target: parsed.filePath,
        line: parsed.line,
        col: parsed.col,
      });
    }

    // 5. Common bare root filenames with known extension or well-known root filename
    BARE_FILE_REGEX.lastIndex = 0;
    while ((match = BARE_FILE_REGEX.exec(text)) !== null) {
      const start = match.index;
      const prevCh = start > 0 ? text[start - 1] : '';
      if (!isBareFileStartBoundary(prevCh)) continue;
      const raw = match[0];
      const cleaned = trimBalancedClosing(raw, PATH_TRAILING_PUNCT);
      if (!cleaned) continue;
      const end = start + cleaned.length;
      const nextCh = end < text.length ? text[end] : '';
      // Avoid matching function calls like console.log(...) or obj.md(...)
      if (nextCh === '(' || (nextCh && /[A-Za-z0-9_@/-]/.test(nextCh))) continue;
      if (overlapsAny(occupied, start, end)) continue;
      const parsed = parsePathLocation(cleaned);
      if (!isValidBareFilename(parsed.filePath)) continue;
      occupied.push([start, end]);
      links.push({
        start,
        end,
        text: cleaned,
        kind: 'file',
        target: parsed.filePath,
        line: parsed.line,
        col: parsed.col,
      });
    }

    links.sort((a, b) => a.start - b.start);
    return links;
  }

  function readLogicalBufferLine(buffer, bufferLineNumber) {
    const lineIndex = bufferLineNumber - 1;
    if (lineIndex < 0 || lineIndex >= buffer.length) return null;
    if (!buffer.getLine(lineIndex)) return null;

    let startIdx = lineIndex;
    let backSteps = 0;
    while (startIdx > 0 && backSteps < MAX_WRAPPED_LINES - 1) {
      const curr = buffer.getLine(startIdx);
      if (!curr || !curr.isWrapped) break;
      startIdx -= 1;
      backSteps += 1;
    }

    let endIdx = lineIndex;
    while (endIdx + 1 < buffer.length && (endIdx - startIdx + 1) < MAX_WRAPPED_LINES) {
      const next = buffer.getLine(endIdx + 1);
      if (!next || !next.isWrapped) break;
      endIdx += 1;
    }

    const cell = typeof buffer.getNullCell === 'function' ? buffer.getNullCell() : undefined;
    const positions = [];
    let text = '';

    for (let y0 = startIdx; y0 <= endIdx; y0 += 1) {
      const line = buffer.getLine(y0);
      if (!line) break;
      const y = y0 + 1;
      let colLimit = line.length;

      if (y0 === endIdx) {
        while (colLimit > 0) {
          const c = line.getCell(colLimit - 1, cell);
          if (!c) {
            colLimit -= 1;
            continue;
          }
          if (c.getChars() !== '' || c.getWidth() === 0) break;
          colLimit -= 1;
        }
      }

      for (let col = 0; col < colLimit; col += 1) {
        const c = line.getCell(col, cell);
        if (!c) continue;
        const width = c.getWidth();
        if (width === 0) continue; // Trailing cell of a wide CJK / emoji character
        let chars = c.getChars();
        if (chars === '') {
          // Skip trailing padding cell on wrapped lines before a wide char on the next row
          if (y0 < endIdx && col === line.length - 1) continue;
          chars = ' ';
        }
        const startX = col + 1;
        const endX = col + Math.max(1, width);
        for (let i = 0; i < chars.length; i += 1) {
          positions.push({ startX, endX, y });
        }
        text += chars;
        if (text.length >= MAX_LINE_CHARS) break;
      }
      if (text.length >= MAX_LINE_CHARS) break;
    }

    return { text, positions };
  }

  async function activateTerminalLink(session, item, event) {
    if (!event || !(event.ctrlKey || event.metaKey)) return;
    if (session.disposed) return;
    event.preventDefault?.();

    const openTarget = window.motion?.openTarget;
    if (typeof openTarget !== 'function') {
      window.showMotionToast?.('当前环境不支持打开目标', { tone: 'warning' });
      return;
    }

    const payload = item.kind === 'url'
      ? { target: item.target }
      : {
        target: item.target,
        ...(session.cwd ? { cwd: session.cwd } : {}),
        ...(item.line != null ? { line: item.line } : {}),
        ...(item.col != null ? { col: item.col } : {}),
      };

    try {
      const res = await openTarget(payload);
      if (session.disposed) return;
      if (!res?.ok) {
        window.showMotionToast?.(res?.error || '无法打开目标', { tone: 'warning' });
        return;
      }
      if (res.revealed) {
        window.showMotionToast?.('可执行文件不会直接运行，已在资源管理器中定位', { tone: 'info', duration: 2600 });
      } else if (res.openedWith === 'cursor' || res.openedWith === 'code') {
        window.showMotionToast?.(
          `已用 ${res.openedWith === 'cursor' ? 'Cursor' : 'VS Code'} 打开`,
          { tone: 'info', duration: 1800 },
        );
      }
    } catch {
      if (!session.disposed) {
        window.showMotionToast?.('无法打开目标', { tone: 'warning' });
      }
    }
  }

  function bind(session) {
    const { pane, terminal } = session;
    if (!terminal || typeof terminal.registerLinkProvider !== 'function') return null;

    ensureModifierListeners();

    const provider = {
      provideLinks(bufferLineNumber, callback) {
        try {
          if (session.disposed) {
            callback(undefined);
            return;
          }
          const buffer = terminal.buffer?.active;
          if (!buffer) {
            callback(undefined);
            return;
          }
          const logical = readLogicalBufferLine(buffer, bufferLineNumber);
          if (!logical || !logical.text) {
            callback(undefined);
            return;
          }
          const extracted = extractTerminalLinks(logical.text);
          if (!extracted.length) {
            callback(undefined);
            return;
          }

          const results = [];
          for (const item of extracted) {
            const startPos = logical.positions[item.start];
            const endPos = logical.positions[item.end - 1];
            if (!startPos || !endPos) continue;
            if (endPos.y < bufferLineNumber || startPos.y > bufferLineNumber) continue;

            const linkObj = {
              range: {
                start: { x: startPos.startX, y: startPos.y },
                end: { x: endPos.endX, y: endPos.y },
              },
              text: item.text,
              decorations: {
                underline: true,
                pointerCursor: ctrlKeyHeld,
              },
              activate(event) {
                return activateTerminalLink(session, item, event);
              },
              hover(event) {
                if (session.disposed) return;
                ctrlKeyHeld = Boolean(event?.ctrlKey || event?.metaKey);
                showTooltip(session, linkObj, event, item.kind);
                queueMicrotask(() => {
                  if (activeHover?.link === linkObj) syncActiveHoverCursor();
                });
              },
              leave() {
                if (activeHover?.link === linkObj) {
                  scheduleHideTooltip(session, linkObj);
                }
              },
              dispose() {
                if (activeHover?.link === linkObj) {
                  scheduleHideTooltip(session, linkObj);
                }
              },
            };
            results.push(linkObj);
          }

          callback(results.length ? results : undefined);
        } catch {
          callback(undefined);
        }
      },
    };

    if (terminal.options) {
      terminal.options.linkHandler = {
        allowNonHttpProtocols: true,
        activate(event, uri) {
          const parsed = parseOscLinkUri(uri);
          if (!parsed) return;
          return activateTerminalLink(session, parsed, event);
        },
        hover(event, uri, range) {
          if (session.disposed) return;
          const parsed = parseOscLinkUri(uri);
          if (!parsed) return;
          ctrlKeyHeld = Boolean(event?.ctrlKey || event?.metaKey);
          const oscLink = { text: uri, range };
          showTooltip(session, oscLink, event, parsed.kind);
        },
        leave() {
          if (activeHover && activeHover.session === session) {
            scheduleHideTooltip(session, activeHover.link);
          }
        },
      };
    }

    let disposable = null;
    try {
      disposable = terminal.registerLinkProvider(provider);
    } catch {
      return null;
    }

    session.linkProviderDisposable = disposable;

    const handleLeave = () => clearActiveHover(session);
    const handleWheel = () => hideTooltip(session);
    pane.addEventListener('mouseleave', handleLeave);
    pane.addEventListener('wheel', handleWheel, { passive: true });

    if (typeof terminal.dispose === 'function') {
      const origDispose = terminal.dispose.bind(terminal);
      terminal.dispose = () => {
        clearActiveHover(session);
        pane.removeEventListener('mouseleave', handleLeave);
        pane.removeEventListener('wheel', handleWheel);
        if (terminal.options) {
          try { terminal.options.linkHandler = null; } catch { /* ignore */ }
        }
        if (disposable) {
          try { disposable.dispose?.(); } catch { /* ignore */ }
          disposable = null;
          session.linkProviderDisposable = null;
        }
        return origDispose();
      };
    }

    return disposable;
  }

  return bind;
})();

let selectionBarBound = false;
let selectionBarState = null;

function hideSelectionFloatingBar() {
  selectionBarState = null;
  const bar = $('selection-tools');
  if (!bar) return;
  try {
    if (bar.matches(':popover-open')) bar.hidePopover();
  } catch { /* ignore */ }
}

function ensureSelectionBarBound() {
  const bar = $('selection-tools');
  if (!bar || selectionBarBound) return;
  selectionBarBound = true;
  $('selection-copy')?.addEventListener('click', async () => {
    const st = selectionBarState;
    hideSelectionFloatingBar();
    if (!st?.text) return;
    try {
      await navigator.clipboard.writeText(st.text);
      showMotionToast?.('已复制选中内容', { tone: 'success', duration: 1500 });
    } catch {
      showMotionToast?.('复制失败', { tone: 'error' });
    }
    st.session?.terminal?.focus();
  });
  $('selection-read')?.addEventListener('click', () => {
    const st = selectionBarState;
    hideSelectionFloatingBar();
    if (!st?.text || !st.session) return;
    showReader(st.session, st.text);
  });
  $('selection-search')?.addEventListener('click', () => {
    const st = selectionBarState;
    hideSelectionFloatingBar();
    if (!st?.text) return;
    const firstLine = st.text.split(/\r?\n/)[0].trim().slice(0, 80);
    if (!firstLine) return;
    terminalSearch.open();
    const input = $('search-input');
    if (input) {
      input.value = firstLine;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  document.addEventListener('keydown', () => {
    if (selectionBarState) hideSelectionFloatingBar();
  }, true);
  document.addEventListener('pointerdown', (ev) => {
    if (selectionBarState && !bar.contains(ev.target)) {
      hideSelectionFloatingBar();
    }
  }, true);
}

function showSelectionFloatingBar(session, text, clientX, clientY) {
  const bar = $('selection-tools');
  if (!bar || !text || text.trim().length < 2) {
    hideSelectionFloatingBar();
    return;
  }
  ensureSelectionBarBound();
  selectionBarState = { session, text };
  try {
    if (!bar.matches(':popover-open')) bar.showPopover();
  } catch { return; }
  const width = bar.offsetWidth || 168;
  const height = bar.offsetHeight || 30;
  const left = Math.max(10, Math.min(clientX - width / 2, innerWidth - width - 10));
  const preferredTop = clientY - height - 12;
  const top = preferredTop >= 48 ? preferredTop : Math.min(innerHeight - height - 10, clientY + 14);
  bar.style.left = `${Math.round(left)}px`;
  bar.style.top = `${Math.round(top)}px`;
}

let scrollBottomBound = false;

function isSessionScrolledUp(session) {
  if (!session || session.disposed || !session.terminal?.buffer?.active) return false;
  const buf = session.terminal.buffer.active;
  if (buf.type === 'alternate') return false;
  return (buf.baseY - buf.viewportY) > 2;
}

function syncScrollBottomButton(session = active) {
  const btn = $('scroll-bottom-btn');
  if (!btn) return;
  if (!scrollBottomBound) {
    scrollBottomBound = true;
    btn.addEventListener('click', () => {
      if (!active || active.disposed) return;
      active.hasUnreadBelow = false;
      active.terminal.scrollToBottom();
      active.terminal.focus();
      syncScrollBottomButton(active);
    });
  }
  const visible = Boolean(
    session
    && session === active
    && !$('terminal')?.hidden
    && !session.lazy
    && isSessionScrolledUp(session),
  );
  btn.hidden = !visible;
  if (visible) {
    const hasNew = Boolean(session.hasUnreadBelow);
    btn.dataset.hasNew = String(hasNew);
    const label = $('scroll-bottom-label');
    if (label) label.textContent = hasNew ? '有新输出 · 回到底部' : '回到底部';
  }
}

function bindTerminalScrollbar(session) {
  const { pane, terminal } = session;
  const viewport = pane.querySelector('.xterm-viewport');
  let scrollTimer = null;

  const revealScrolling = () => {
    if (session.disposed) return;
    pane.classList.add('is-scrolling');
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      pane.classList.remove('is-scrolling');
    }, 900);
    if (!isSessionScrolledUp(session)) {
      session.hasUnreadBelow = false;
    }
    if (session === active) {
      syncScrollBottomButton(session);
      if (selectionBarState) hideSelectionFloatingBar();
    }
  };

  viewport?.addEventListener('scroll', revealScrolling, { passive: true });
  terminal.onScroll(revealScrolling);
  terminal.onWriteParsed(() => {
    if (session.disposed) return;
    if (isSessionScrolledUp(session)) {
      session.hasUnreadBelow = true;
      if (session === active) syncScrollBottomButton(session);
    }
  });

  pane.addEventListener('pointermove', (event) => {
    const rect = pane.getBoundingClientRect();
    const nearEdge = rect.right - event.clientX <= 28;
    pane.classList.toggle('is-near-scrollbar', nearEdge);
  }, { passive: true });

  pane.addEventListener('pointerleave', () => {
    pane.classList.remove('is-near-scrollbar');
  });
}

function bindTerminalTools(session) {
  const { pane, terminal } = session;
  bindTerminalLinks(session);
  bindTerminalScrollbar(session);
  terminal.onSelectionChange(() => {
    if (active === session) {
      const hasSel = terminal.hasSelection();
      const readBtn = $('read-answer-btn');
      if (readBtn) {
        readBtn.dataset.hasSelection = String(hasSel);
        readBtn.title = hasSel ? '阅读选中内容' : '阅读最近输出或选中文本';
      }
      if (!hasSel) hideSelectionFloatingBar();
    }
  });

  pane.addEventListener('mouseup', (event) => {
    if (event.button !== 0 || session !== active || session.disposed) return;
    setTimeout(() => {
      if (session !== active || session.disposed) return;
      const text = terminal.getSelection();
      if (!text || text.trim().length < 2) {
        hideSelectionFloatingBar();
        return;
      }
      const copyOnSelect = window.MotionSettings?.get?.('copyOnSelect') === true;
      const showToolbar = window.MotionSettings ? window.MotionSettings.get('selectionToolbar') !== false : true;
      if (copyOnSelect) {
        navigator.clipboard.writeText(text).then(() => {
          showMotionToast?.('已自动复制选中文本', { tone: 'success', duration: 1400 });
        }).catch(() => {});
      }
      if (showToolbar) {
        showSelectionFloatingBar(session, text, event.clientX, event.clientY);
      }
    }, 10);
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
    const types = Array.from(event.dataTransfer?.types || []);
    if (types.includes(MOTION_FILE_PATH_MIME) || types.includes('Files') || types.includes('text/uri-list')) {
      pane.dataset.dropHint = '松开添加到对话';
    }
    pane.classList.add('drag-over');
  });
  pane.addEventListener('dragleave', (event) => {
    if (!pane.contains(event.relatedTarget)) {
      pane.classList.remove('drag-over');
      delete pane.dataset.dropHint;
    }
  });
  pane.addEventListener('dragend', () => {
    pane.classList.remove('drag-over');
    delete pane.dataset.dropHint;
  });
  pane.addEventListener('drop', (event) => {
    pane.classList.remove('drag-over');
    delete pane.dataset.dropHint;
    if (session.ended || session.disposed) return;
    event.preventDefault();
    const paths = extractDroppedPaths(event.dataTransfer);
    if (paths.length) {
      insertFilesIntoSession(session, paths);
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
