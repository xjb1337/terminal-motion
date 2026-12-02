const SUPPORTED_CONTEXT_CLIS = new Set(['antigravity', 'codex', 'claude', 'pi']);

const USAGE_POLL_INTERVAL_MS = 2500;
const USAGE_OUTPUT_SCAN_DEBOUNCE_MS = 280;

const CLI_QUICK_ACTIONS = {
  antigravity: [
    { command: '/compact', label: '/compact', primary: true },
    { command: '/context', label: '/context', primary: false },
  ],
  claude: [
    { command: '/compact', label: '/compact', primary: true },
    { command: '/context', label: '/context', primary: false },
  ],
  codex: [
    { command: '/compact', label: '/compact', primary: true },
    { command: '/status', label: '/status', primary: false },
  ],
  pi: [
    { command: '/compact', label: '/compact', primary: true },
    { command: '/session', label: '/session', primary: false },
  ],
};

const CLI_FALLBACK_META = {
  antigravity: { name: 'Antigravity', mark: 'AG', color: '#828fff' },
  claude: { name: 'Claude Code', mark: 'CC', color: '#e89b68' },
  codex: { name: 'Codex', mark: 'CX', color: '#34b86a' },
  pi: { name: 'Pi', mark: 'π', color: '#7fb5f9' },
};

function isSupportedContextCli(target) {
  return Boolean(target && SUPPORTED_CONTEXT_CLIS.has(target));
}

function clampPercent(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return null;
  const clamped = Math.max(0, Math.min(100, Number(value)));
  return Math.round(clamped * 10) / 10;
}

function usageLevelFromPercent(percent) {
  if (percent === null || percent === undefined || !Number.isFinite(Number(percent))) return 'normal';
  const n = Number(percent);
  if (n >= 90) return 'danger';
  if (n >= 75) return 'warn';
  return 'normal';
}

function formatCompactTokens(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '--';
  const n = Math.max(0, Number(value));
  if (n < 1000) return String(Math.round(n));
  if (n < 100_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  if (n < 1_000_000) {
    const k = n / 1000;
    const rounded = Math.round(k);
    if (Math.abs(k - rounded) < 0.05) return `${rounded}k`;
    return `${k.toFixed(1).replace(/\.0$/, '')}k`;
  }
  const m = n / 1_000_000;
  return `${m.toFixed(m >= 10 ? 1 : 2).replace(/\.?0+$/, '')}M`;
}

function formatExactTokens(value) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '';
  return Math.round(Number(value)).toLocaleString('en-US');
}

function formatUsd(value) {
  const n = Number(value);
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function formatPercentShort(percent) {
  const p = clampPercent(percent);
  if (p === null) return '';
  if (p > 0 && p < 1) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

function formatPercentDetailed(percent) {
  const p = clampPercent(percent);
  if (p === null) return '--';
  return `${p.toFixed(1).replace(/\.0$/, '')}%`;
}

function formatSpeed(tps) {
  if (tps === null || tps === undefined || !Number.isFinite(Number(tps))) return '--';
  const n = Math.max(0, Number(tps));
  return `${n.toFixed(1).replace(/\.0$/, '')} tok/s`;
}

function formatDurationMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '';
  const n = Math.max(0, Number(ms));
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) {
    return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  }
  const totalSec = Math.round(n / 1000);
  const days = Math.floor(totalSec / 86_400);
  const hours = Math.floor((totalSec % 86_400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function formatClockTime(tsMs) {
  if (tsMs === null || tsMs === undefined || !Number.isFinite(Number(tsMs))) return '';
  const dt = new Date(Number(tsMs));
  if (Number.isNaN(dt.getTime())) return '';
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  const ss = String(dt.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function shortSessionRef(ref) {
  const cleaned = String(ref || '').trim();
  if (!cleaned) return '';
  if (cleaned.length <= 10) return cleaned;
  return cleaned.slice(0, 8);
}

function formatRateLimitReset(rawTs) {
  if (rawTs === null || rawTs === undefined || !Number.isFinite(Number(rawTs))) return '';
  const num = Number(rawTs);
  if (num <= 0) return '';
  const ms = num < 1e11 ? num * 1000 : num;
  const dt = new Date(ms);
  if (Number.isNaN(dt.getTime())) return '';
  const now = new Date();
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  const sameDay = dt.getFullYear() === now.getFullYear()
    && dt.getMonth() === now.getMonth()
    && dt.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm} 重置`;
  return `${dt.getMonth() + 1}/${dt.getDate()} ${hh}:${mm} 重置`;
}

function parseCompactTokenCount(raw) {
  if (!raw) return null;
  const cleaned = String(raw).trim().replace(/,/g, '');
  const match = cleaned.match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!match) return null;
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base < 0) return null;
  const unit = (match[2] || '').toLowerCase();
  const mult = unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1;
  return Math.round(base * mult);
}

function scanTerminalUsage(session) {
  const buffer = session?.terminal?.buffer?.active;
  if (!buffer || !isSupportedContextCli(session.target)) return null;

  const totalRows = buffer.length;
  if (!totalRows) return null;

  // 1. Pi status footer: e.g. "42% / 200k" or "42%/200k" in the bottom lines.
  if (session.target === 'pi') {
    const startRow = Math.max(0, totalRows - 4);
    for (let row = totalRows - 1; row >= startRow; row--) {
      const text = (buffer.getLine(row)?.translateToString(true) || '').trim();
      if (!text) continue;
      const match = text.match(/(?:^|\s)(\d+(?:\.\d+)?)%\s*\/\s*(\d+(?:\.\d+)?[kKmM])(?=\s|$)/);
      if (!match) continue;
      const pct = clampPercent(Number(match[1]));
      const cap = parseCompactTokenCount(match[2]);
      if (pct !== null && cap !== null && cap >= 1000 && cap <= 20_000_000) {
        return {
          contextTokens: Math.round((cap * pct) / 100),
          contextWindow: cap,
          percent: pct,
          windowEstimated: false,
          kind: 'pi-footer',
          signature: `pi:${pct}/${cap}`,
          observedAtMs: Date.now(),
        };
      }
    }
  }

  // 2. Passive scan of recent lines for /context or /status outputs.
  const scanStart = Math.max(0, totalRows - 40);
  const lines = [];
  for (let row = totalRows - 1; row >= scanStart; row--) {
    const text = (buffer.getLine(row)?.translateToString(true) || '').trim();
    lines.push({ row, text });
  }

  const contextCueRe = /(?:context|token|tok\b|window|usage|ctx\b|上下文|容量|已用|剩余|%)/i;
  const nonTokenUnitRe = /\b\d+(?:\.\d+)?\s*(?:kb|mb|gb|tb|kib|mib|gib|ms|px|fps|\/s)\b/i;

  for (let i = 0; i < lines.length; i++) {
    const { row, text } = lines[i];
    if (!text) continue;

    // 2a. Explicit token ratio: "84.2k / 200k", "12,345 / 1,000,000", "Context: 84k/200k (42%)"
    const ratioRe = /(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)\s*\/\s*(\d[\d,]*(?:\.\d+)?\s*[kKmM]?)(?![a-zA-Z])/g;
    let ratioMatch;
    while ((ratioMatch = ratioRe.exec(text)) !== null) {
      const usedRaw = ratioMatch[1];
      const capRaw = ratioMatch[2];
      const used = parseCompactTokenCount(usedRaw);
      const cap = parseCompactTokenCount(capRaw);
      if (used === null || cap === null) continue;
      if (cap < 4000 || cap > 20_000_000) continue;
      if (used < 0 || used > cap * 1.15) continue;
      if (nonTokenUnitRe.test(text)) continue;

      const hasUnitOnCap = /[kKmM]\s*$/.test(capRaw);
      const hasCue = contextCueRe.test(text);
      if (!hasCue && !(hasUnitOnCap && cap >= 16_000)) continue;

      const percent = clampPercent((used / cap) * 100);
      return {
        contextTokens: used,
        contextWindow: cap,
        percent,
        windowEstimated: false,
        kind: 'terminal-ratio',
        signature: `ratio:${row}:${used}/${cap}`,
        observedAtMs: Date.now(),
      };
    }

    // 2b. Explicit percentage left / used (e.g. "Context window: 42% left", "58% used")
    const prevText = lines[i + 1]?.text || '';
    const directPct = text.match(/(?:context(?:\s+window)?|上下文|窗口)[^%\r\n]{0,28}?(\d+(?:\.\d+)?)%\s*(left|remaining|剩余|used|已用)/i)
      || (/(?:context|window|ctx\b|上下文|token)/i.test(text) || /(?:context|window|上下文)/i.test(prevText)
        ? text.match(/(?:^|[\s(·|])(\d+(?:\.\d+)?)%\s*(?:context\s+)?(left|remaining|剩余|used|已用)(?=\s|$|[),·|])/i)
        : null);

    if (directPct) {
      const rawVal = Number(directPct[1]);
      if (Number.isFinite(rawVal) && rawVal >= 0 && rawVal <= 100) {
        const mode = directPct[2].toLowerCase();
        const isLeft = mode === 'left' || mode === 'remaining' || mode === '剩余';
        const percent = clampPercent(isLeft ? 100 - rawVal : rawVal);
        return {
          contextTokens: null,
          contextWindow: null,
          percent,
          windowEstimated: false,
          kind: 'terminal-percent',
          signature: `pct:${row}:${percent}`,
          observedAtMs: Date.now(),
        };
      }
    }
  }

  return null;
}

function getSessionUsageState(session) {
  if (!session._usageState) {
    session._usageState = {
      backend: null,
      calibration: null,
      calibrationSignature: '',
      calibrationAnchorTurn: null,
      calibrationAnchorTokens: null,
    };
  }
  return session._usageState;
}

function mergeSessionUsage(session) {
  const state = getSessionUsageState(session);
  const backend = state.backend;
  const cal = state.calibration;
  const backendAvailable = Boolean(backend && backend.available);

  if (!backendAvailable && !cal) {
    return {
      available: false,
      cliId: session.target,
      source: 'none',
      sessionRef: backend?.sessionRef || '',
      model: backend?.model || session.model || null,
      contextTokens: null,
      contextWindow: null,
      percent: null,
      windowEstimated: false,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      turns: null,
      rateLimitUsedPercent: backend?.rateLimitUsedPercent ?? null,
      rateLimitResetsAt: backend?.rateLimitResetsAt ?? null,
      updatedAtMs: backend?.updatedAtMs || Date.now(),
    };
  }

  if (!backendAvailable && cal) {
    return {
      available: true,
      cliId: session.target,
      source: 'terminal',
      sessionRef: backend?.sessionRef || '',
      model: backend?.model || session.model || null,
      contextTokens: cal.contextTokens,
      contextWindow: cal.contextWindow,
      percent: cal.percent,
      windowEstimated: false,
      inputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      totalTokens: null,
      totalInputTokens: null,
      totalOutputTokens: null,
      turns: null,
      rateLimitUsedPercent: backend?.rateLimitUsedPercent ?? null,
      rateLimitResetsAt: backend?.rateLimitResetsAt ?? null,
      updatedAtMs: cal.observedAtMs,
    };
  }

  if (!cal) {
    const percent = backend.percent !== null && backend.percent !== undefined
      ? clampPercent(backend.percent)
      : (backend.contextTokens != null && backend.contextWindow
        ? clampPercent((backend.contextTokens / backend.contextWindow) * 100)
        : null);
    return {
      ...backend,
      cliId: backend.cliId || session.target,
      model: backend.model || session.model || null,
      percent,
      windowEstimated: Boolean(backend.windowEstimated),
    };
  }

  // Both backend and terminal calibration exist.
  const hasAnchor = state.calibrationAnchorTurn != null || state.calibrationAnchorTokens != null;
  const backendTurnAdvanced = backend.turns != null
    && state.calibrationAnchorTurn != null
    && backend.turns > state.calibrationAnchorTurn;
  const backendTokensChanged = backend.contextTokens != null
    && state.calibrationAnchorTokens != null
    && backend.contextTokens !== state.calibrationAnchorTokens;
  const backendNewerWithoutAnchor = !hasAnchor
    && Number.isFinite(backend.updatedAtMs)
    && backend.updatedAtMs > (cal.observedAtMs || 0);
  const backendHasNewerTurn = backendTurnAdvanced || backendTokensChanged || backendNewerWithoutAnchor;

  if (!backendHasNewerTurn) {
    const contextWindow = cal.contextWindow ?? backend.contextWindow ?? null;
    const windowEstimated = cal.contextWindow != null ? false : Boolean(backend.windowEstimated);
    const contextTokens = cal.contextTokens
      ?? (cal.percent != null && contextWindow != null ? Math.round((contextWindow * cal.percent) / 100) : backend.contextTokens ?? null);
    const percent = cal.percent
      ?? (contextTokens != null && contextWindow ? clampPercent((contextTokens / contextWindow) * 100) : clampPercent(backend.percent));
    return {
      ...backend,
      cliId: backend.cliId || session.target,
      source: 'hybrid',
      model: backend.model || session.model || null,
      contextTokens,
      contextWindow,
      percent,
      windowEstimated,
      updatedAtMs: Math.max(backend.updatedAtMs || 0, cal.observedAtMs || 0),
    };
  }

  // Backend reported newer turn data: use backend tokens, while preserving an exact calibrated window if backend's window is missing or estimated.
  const useCalibratedWindow = cal.contextWindow != null && (backend.contextWindow == null || backend.windowEstimated);
  const contextWindow = useCalibratedWindow ? cal.contextWindow : (backend.contextWindow ?? null);
  const windowEstimated = useCalibratedWindow ? false : Boolean(backend.windowEstimated);
  const contextTokens = backend.contextTokens ?? null;
  const percent = contextTokens != null && contextWindow
    ? clampPercent((contextTokens / contextWindow) * 100)
    : clampPercent(backend.percent);

  return {
    ...backend,
    cliId: backend.cliId || session.target,
    source: useCalibratedWindow ? 'hybrid' : (backend.source || 'jsonl'),
    model: backend.model || session.model || null,
    contextTokens,
    contextWindow,
    percent,
    windowEstimated,
  };
}

function createContextUsageController({
  buttonEl,
  popoverEl,
  dockHostEl,
  getActiveSession,
  getSessionById,
  getCliMeta,
  isTerminalViewVisible,
  onSessionRefResolved,
  onLayoutChanged,
  sendCommand,
}) {
  const pillTrackEl = document.getElementById('usage-pill-track');
  const pillFillEl = document.getElementById('usage-pill-fill');
  const pillTextEl = document.getElementById('usage-pill-text');
  const pillCacheEl = document.getElementById('usage-pill-cache');
  const pillCacheValEl = document.getElementById('usage-pill-cache-val');
  const pillSpeedEl = document.getElementById('usage-pill-speed');
  const pillSpeedValEl = document.getElementById('usage-pill-speed-val');
  const pinBtnEl = document.getElementById('usage-pin-btn');

  const popGlyphEl = document.getElementById('usage-pop-glyph');
  const popCliEl = document.getElementById('usage-pop-cli');
  const popMetaEl = document.getElementById('usage-pop-meta');
  const popModelEl = document.getElementById('usage-pop-model');
  const popSessionEl = document.getElementById('usage-pop-session');
  const popSourceEl = document.getElementById('usage-pop-source');
  const popEstimatedEl = document.getElementById('usage-pop-estimated');
  const popPercentEl = document.getElementById('usage-pop-percent');
  const popRatioEl = document.getElementById('usage-pop-ratio');
  const popRemainingEl = document.getElementById('usage-pop-remaining');
  const popMeterEl = document.getElementById('usage-pop-meter');
  const popMeterFillEl = document.getElementById('usage-pop-meter-fill');
  const popHeroBreakdownEl = document.getElementById('usage-hero-breakdown');
  const popEmptyEl = document.getElementById('usage-pop-empty');
  const popMetricsEl = document.getElementById('usage-pop-metrics');
  const popRateLimitEl = document.getElementById('usage-pop-ratelimit');
  const popRateLimitValueEl = document.getElementById('usage-ratelimit-value');
  const popRateLimitFillEl = document.getElementById('usage-ratelimit-fill');
  const popActionsEl = document.getElementById('usage-pop-actions');

  let pollTimer = null;
  let outputScanTimer = null;
  let followUpTimer = null;
  let pulseClearTimer = null;
  let sessionCopyTimer = null;
  let pollInFlight = false;
  let pendingForcePoll = false;
  let pollSeq = 0;
  let watchedKey = '';
  let isPinned = false;
  try {
    isPinned = localStorage.getItem('motion-usage-pinned') === '1';
  } catch { /* ignore */ }

  const hasPushWatcher = typeof window.motion?.watchContextUsage === 'function'
    && typeof window.motion?.onContextUsage === 'function';

  const supportsAnchorPositioning = typeof CSS !== 'undefined'
    && typeof CSS.supports === 'function'
    && CSS.supports('position-area: block-start');

  function isSessionTrackable(session) {
    return Boolean(session && !session.disposed && !session.lazy && isSupportedContextCli(session.target));
  }

  function isDockedVisible() {
    return Boolean(isPinned && dockHostEl && !dockHostEl.hidden && popoverEl?.dataset.docked === 'true');
  }

  function isPopoverOpen() {
    if (!popoverEl) return false;
    if (isDockedVisible()) return true;
    try {
      return popoverEl.matches(':popover-open');
    } catch {
      return popoverEl.classList.contains(':popover-open');
    }
  }

  function closePopover() {
    if (!popoverEl || popoverEl.dataset.docked === 'true') return;
    let open = false;
    try { open = popoverEl.matches(':popover-open'); } catch { open = popoverEl.classList.contains(':popover-open'); }
    if (!open) return;
    if (typeof popoverEl.hidePopover === 'function') {
      try { popoverEl.hidePopover(); } catch { /* already closed */ }
    }
  }

  function syncPinButtonUi() {
    if (pinBtnEl) {
      pinBtnEl.setAttribute('aria-pressed', String(isPinned));
      const label = isPinned ? '取消固定面板' : '固定到右侧实时查看';
      pinBtnEl.title = label;
      pinBtnEl.setAttribute('aria-label', label);
    }
    if (buttonEl) {
      buttonEl.dataset.pinned = String(isPinned);
      if (isPinned) {
        buttonEl.removeAttribute('popovertarget');
      } else {
        buttonEl.setAttribute('popovertarget', 'usage-popover');
      }
    }
  }

  function syncDockMount(session = getActiveSession()) {
    if (!popoverEl || !dockHostEl) return;
    const supported = isSessionTrackable(session)
      && (!isTerminalViewVisible || isTerminalViewVisible());
    const wantDocked = isPinned && supported;
    const currentlyDocked = popoverEl.dataset.docked === 'true';

    syncPinButtonUi();

    if (wantDocked) {
      if (!currentlyDocked || dockHostEl.hidden) {
        window.WorkspaceDrawer?.close?.();
      }
      if (!currentlyDocked) {
        closePopover();
        clearPopoverInlinePosition();
        popoverEl.removeAttribute('popover');
        popoverEl.dataset.docked = 'true';
        dockHostEl.append(popoverEl);
      }
      const wasHidden = dockHostEl.hidden;
      dockHostEl.hidden = false;
      if (buttonEl) buttonEl.setAttribute('aria-expanded', 'true');
      renderPopover(session);
      if (wasHidden || !currentlyDocked) onLayoutChanged?.();
    } else {
      const wasVisible = !dockHostEl.hidden;
      dockHostEl.hidden = true;
      if (currentlyDocked) {
        popoverEl.dataset.docked = 'false';
        popoverEl.setAttribute('popover', 'auto');
        document.body.append(popoverEl);
        if (buttonEl) buttonEl.setAttribute('aria-expanded', 'false');
      }
      if (wasVisible || currentlyDocked) onLayoutChanged?.();
    }
  }

  function setPinned(nextPinned) {
    const target = Boolean(nextPinned);
    if (isPinned === target) return;
    isPinned = target;
    try {
      localStorage.setItem('motion-usage-pinned', isPinned ? '1' : '0');
    } catch { /* ignore */ }
    const session = getActiveSession();
    syncDockMount(session);
    if (isSessionTrackable(session)) {
      renderCapsule(session);
      if (isPopoverOpen()) renderPopover(session);
    }
  }

  function closeDock() {
    if (isPinned) {
      setPinned(false);
    } else if (dockHostEl && (!dockHostEl.hidden || popoverEl?.dataset.docked === 'true')) {
      syncDockMount(null);
    }
    closePopover();
  }

  function flashUpdatedIndicator() {
    if (!buttonEl && !popoverEl) return;
    clearTimeout(pulseClearTimer);
    if (buttonEl) buttonEl.dataset.updated = 'true';
    if (popoverEl) popoverEl.dataset.updated = 'true';
    pulseClearTimer = setTimeout(() => {
      pulseClearTimer = null;
      if (buttonEl) buttonEl.dataset.updated = 'false';
      if (popoverEl) popoverEl.dataset.updated = 'false';
    }, 650);
  }

  function clearPopoverInlinePosition() {
    if (!popoverEl) return;
    popoverEl.style.position = '';
    popoverEl.style.inset = '';
    popoverEl.style.margin = '';
    popoverEl.style.left = '';
    popoverEl.style.top = '';
    popoverEl.style.right = '';
    popoverEl.style.bottom = '';
  }

  function positionPopover() {
    if (!popoverEl || !buttonEl || popoverEl.dataset.docked === 'true' || !isPopoverOpen()) return;
    clearPopoverInlinePosition();

    const btnRect = buttonEl.getBoundingClientRect();
    const gap = 6;
    const margin = 8;

    if (supportsAnchorPositioning) {
      const rect = popoverEl.getBoundingClientRect();
      const withinViewport = rect.width > 0
        && rect.left >= margin - 1
        && rect.right <= window.innerWidth - margin + 1
        && rect.top >= margin - 1
        && rect.bottom <= window.innerHeight - margin + 1;
      const anchoredNearTrigger = Math.abs(rect.bottom - (btnRect.top - gap)) <= 24
        || Math.abs(rect.top - (btnRect.bottom + gap)) <= 24;
      if (withinViewport && anchoredNearTrigger) return;
    }

    const popW = popoverEl.offsetWidth || 368;
    const popH = popoverEl.offsetHeight || 280;
    const left = Math.max(margin, Math.min(btnRect.left, window.innerWidth - popW - margin));
    let top = btnRect.top - popH - gap;
    if (top < margin) {
      const below = btnRect.bottom + gap;
      top = below + popH <= window.innerHeight - margin ? below : margin;
    }

    popoverEl.style.position = 'fixed';
    popoverEl.style.inset = 'auto';
    popoverEl.style.margin = '0';
    popoverEl.style.left = `${Math.round(left)}px`;
    popoverEl.style.top = `${Math.round(top)}px`;
  }

  function applyTerminalCalibration(session) {
    if (!session || session.disposed || !isSupportedContextCli(session.target)) return false;
    const cal = scanTerminalUsage(session);
    if (!cal) return false;

    const state = getSessionUsageState(session);
    if (cal.signature === state.calibrationSignature) return false;

    state.calibration = cal;
    state.calibrationSignature = cal.signature;
    state.calibrationAnchorTurn = state.backend?.turns ?? null;
    state.calibrationAnchorTokens = state.backend?.contextTokens ?? null;
    session.contextUsage = mergeSessionUsage(session);
    return true;
  }

  function formatCapsuleReadout(snapshot) {
    if (!snapshot || !snapshot.available) {
      return { text: '上下文 · --', showBar: false, percent: null };
    }
    const pct = clampPercent(snapshot.percent);
    const used = snapshot.contextTokens;
    const cap = snapshot.contextWindow;

    if (pct !== null && cap !== null && cap !== undefined) {
      const usedCount = used !== null && used !== undefined ? used : Math.round((cap * pct) / 100);
      return {
        text: `${formatPercentShort(pct)} · ${formatCompactTokens(usedCount)}/${formatCompactTokens(cap)}`,
        showBar: true,
        percent: pct,
      };
    }
    if (pct !== null) {
      const extra = used !== null && used !== undefined ? ` · ${formatCompactTokens(used)}` : '';
      return {
        text: `${formatPercentShort(pct)}${extra}`,
        showBar: true,
        percent: pct,
      };
    }
    if (used !== null && used !== undefined) {
      return {
        text: `${formatCompactTokens(used)} tok`,
        showBar: false,
        percent: null,
      };
    }
    return { text: '上下文 · --', showBar: false, percent: null };
  }

  function renderCapsule(session = getActiveSession()) {
    if (!buttonEl) return;
    const supported = isSessionTrackable(session);
    buttonEl.hidden = !supported;
    if (!supported) {
      closePopover();
      syncDockMount(null);
      return;
    }

    const snapshot = session.contextUsage || mergeSessionUsage(session);
    const { text, showBar, percent } = formatCapsuleReadout(snapshot);
    const level = usageLevelFromPercent(percent);
    const isLive = Boolean(!session.ended && !session.lazy && session.agentState === 'running');

    buttonEl.dataset.level = level;
    buttonEl.dataset.hasData = String(Boolean(snapshot.available));
    buttonEl.dataset.live = String(isLive);
    if (pillTextEl) pillTextEl.textContent = text;
    if (pillTrackEl && pillFillEl) {
      pillTrackEl.hidden = !showBar;
      if (showBar && percent !== null) {
        pillFillEl.style.width = `${Math.max(2, Math.min(100, percent))}%`;
      } else {
        pillFillEl.style.width = '0%';
      }
    }

    const pillCachePct = snapshot.available
      ? clampPercent(snapshot.cacheHitPercent ?? snapshot.totalCacheHitPercent)
      : null;
    if (pillCacheEl && pillCacheValEl) {
      if (pillCachePct !== null) {
        pillCacheEl.hidden = false;
        pillCacheValEl.textContent = formatPercentDetailed(pillCachePct);
        pillCacheEl.dataset.hitLevel = pillCachePct >= 75 ? 'high' : pillCachePct >= 40 ? 'mid' : 'low';
        const kEl = pillCacheEl.querySelector('.usage-pill-k');
        if (kEl) kEl.textContent = snapshot.cacheHitPercent != null ? '缓存' : '均缓存';
      } else {
        pillCacheEl.hidden = true;
        delete pillCacheEl.dataset.hitLevel;
      }
    }

    const pillSpeedVal = snapshot.available
      ? (snapshot.outputTokensPerSec ?? snapshot.avgOutputTokensPerSec ?? null)
      : null;
    if (pillSpeedEl && pillSpeedValEl) {
      if (pillSpeedVal !== null && Number.isFinite(Number(pillSpeedVal))) {
        pillSpeedEl.hidden = false;
        pillSpeedValEl.textContent = formatSpeed(pillSpeedVal);
        const kEl = pillSpeedEl.querySelector('.usage-pill-k');
        if (kEl) kEl.textContent = snapshot.outputTokensPerSec != null ? '速度' : '均速';
      } else {
        pillSpeedEl.hidden = true;
      }
    }

    const cliMeta = getCliMeta?.(session.target) || CLI_FALLBACK_META[session.target];
    const parts = [cliMeta?.name || session.target];
    if (snapshot.model) parts.push(snapshot.model);
    if (snapshot.available) {
      parts.push(`上下文 ${text}`);
      if (pillCachePct !== null) parts.push(`缓存命中 ${formatPercentDetailed(pillCachePct)}`);
      if (pillSpeedVal !== null && Number.isFinite(Number(pillSpeedVal))) {
        parts.push(`输出速度 ${formatSpeed(pillSpeedVal)}`);
      }
    }
    buttonEl.title = parts.join(' · ');
  }

  function createMetricTile(label, value, { title = '', sub = '' } = {}) {
    const tile = document.createElement('div');
    tile.className = 'usage-metric-tile';
    if (title) tile.title = title;
    const labelEl = document.createElement('span');
    labelEl.className = 'usage-metric-label';
    labelEl.textContent = label;
    const valEl = document.createElement('span');
    valEl.className = 'usage-metric-value mono';
    valEl.textContent = value;
    tile.append(labelEl, valEl);
    if (sub) {
      const subEl = document.createElement('span');
      subEl.className = 'usage-metric-sub mono';
      subEl.textContent = sub;
      tile.append(subEl);
    }
    return tile;
  }

  function renderPopover(session = getActiveSession()) {
    if (!popoverEl) return;
    if (!isSessionTrackable(session)) {
      closePopover();
      syncDockMount(null);
      return;
    }

    const snapshot = session.contextUsage || mergeSessionUsage(session);
    const pct = clampPercent(snapshot.percent);
    const level = usageLevelFromPercent(pct);
    const isLive = Boolean(!session.ended && !session.lazy && session.agentState === 'running');
    popoverEl.dataset.level = level;
    popoverEl.dataset.live = String(isLive);

    // Header: CLI identity + model badge + source/estimated tags
    const cliMeta = getCliMeta?.(session.target) || CLI_FALLBACK_META[session.target] || {
      name: session.target,
      mark: '›_',
      color: 'var(--accent)',
    };
    if (popGlyphEl) {
      if (window.MotionIcons) {
        popGlyphEl.replaceChildren(window.MotionIcons.createBrandBadge(session.target, {
          cli: cliMeta,
          shellId: session.shellId || '',
          size: 14,
          variant: 'plain',
        }));
      } else {
        popGlyphEl.textContent = cliMeta.mark || '›_';
      }
      if (cliMeta.color) popGlyphEl.style.setProperty('--item-color', cliMeta.color);
    }
    if (popCliEl) popCliEl.textContent = cliMeta.name || session.target;
    const modelName = snapshot.model || '';
    const sessionRef = snapshot.sessionRef || '';
    if (popModelEl) {
      popModelEl.hidden = !modelName;
      popModelEl.textContent = modelName;
      popModelEl.title = modelName;
    }
    if (popSessionEl) {
      const shortRef = shortSessionRef(sessionRef);
      popSessionEl.hidden = !shortRef;
      popSessionEl.dataset.sessionRef = sessionRef;
      if (popSessionEl.dataset.copied !== 'true') {
        popSessionEl.textContent = shortRef ? `#${shortRef}` : '';
      }
      popSessionEl.title = sessionRef ? `会话 ID: ${sessionRef}（点击复制）` : '';
    }
    if (popMetaEl) {
      popMetaEl.hidden = !modelName && !sessionRef;
    }
    if (popSourceEl) {
      const src = snapshot.source;
      if (src === 'terminal' || src === 'hybrid') {
        popSourceEl.textContent = '终端校准';
        popSourceEl.dataset.source = 'calibrated';
      } else if (snapshot.available && (src === 'jsonl' || src === 'transcript')) {
        popSourceEl.textContent = hasPushWatcher ? '实时追踪' : '自动追踪';
        popSourceEl.dataset.source = 'auto';
      } else {
        popSourceEl.textContent = isLive ? '监听中' : '待检测';
        popSourceEl.dataset.source = isLive ? 'auto' : 'none';
      }
    }
    if (popEstimatedEl) {
      popEstimatedEl.hidden = !(snapshot.available && snapshot.windowEstimated && snapshot.contextWindow != null);
    }

    // Hero progress block
    const used = snapshot.contextTokens;
    const cap = snapshot.contextWindow;
    if (popPercentEl) {
      if (pct !== null) {
        popPercentEl.textContent = formatPercentDetailed(pct);
      } else if (used != null) {
        popPercentEl.textContent = formatCompactTokens(used);
      } else {
        popPercentEl.textContent = '--';
      }
    }
    if (popRatioEl) {
      if (used != null && cap != null) {
        popRatioEl.textContent = `${formatCompactTokens(used)} / ${formatCompactTokens(cap)}`;
        popRatioEl.title = `${formatExactTokens(used)} / ${formatExactTokens(cap)} tokens`;
      } else if (pct !== null && cap != null) {
        const estUsed = Math.round((cap * pct) / 100);
        popRatioEl.textContent = `${formatCompactTokens(estUsed)} / ${formatCompactTokens(cap)}`;
        popRatioEl.title = `${formatExactTokens(estUsed)} / ${formatExactTokens(cap)} tokens`;
      } else if (used != null) {
        popRatioEl.textContent = `${formatCompactTokens(used)} tok`;
        popRatioEl.title = `${formatExactTokens(used)} tokens`;
      } else {
        popRatioEl.textContent = '-- / --';
        popRatioEl.title = '';
      }
    }
    if (popRemainingEl) {
      if (used != null && cap != null) {
        const rem = Math.max(0, cap - used);
        popRemainingEl.hidden = false;
        popRemainingEl.textContent = rem === 0 ? '已达上限' : `剩余约 ${formatCompactTokens(rem)}`;
        popRemainingEl.title = rem === 0 ? '' : `剩余约 ${formatExactTokens(rem)} tokens`;
      } else if (pct !== null && cap != null) {
        const rem = Math.max(0, Math.round(cap * (1 - pct / 100)));
        popRemainingEl.hidden = false;
        popRemainingEl.textContent = rem === 0 ? '已达上限' : `剩余约 ${formatCompactTokens(rem)}`;
        popRemainingEl.title = rem === 0 ? '' : `剩余约 ${formatExactTokens(rem)} tokens`;
      } else if (pct !== null) {
        const remPct = Math.max(0, Math.round((100 - pct) * 10) / 10);
        popRemainingEl.hidden = false;
        popRemainingEl.textContent = remPct === 0 ? '已达上限' : `剩余约 ${remPct}%`;
        popRemainingEl.title = '';
      } else {
        popRemainingEl.hidden = true;
        popRemainingEl.textContent = '';
      }
    }

    if (popMeterEl && popMeterFillEl) {
      if (pct !== null) {
        popMeterEl.hidden = false;
        popMeterEl.setAttribute('aria-valuenow', String(Math.round(pct)));
        popMeterFillEl.style.width = `${Math.max(1.5, Math.min(100, pct))}%`;
      } else {
        popMeterEl.hidden = true;
        popMeterEl.setAttribute('aria-valuenow', '0');
        popMeterFillEl.style.width = '0%';
      }
    }

    // Hero token composition breakdown
    if (popHeroBreakdownEl) {
      popHeroBreakdownEl.replaceChildren();
      const breakdownItems = [];
      if (snapshot.available) {
        if (snapshot.cacheReadTokens != null && snapshot.cacheReadTokens > 0) {
          breakdownItems.push({ kind: 'cache', label: '缓存', value: formatCompactTokens(snapshot.cacheReadTokens), title: `缓存读取 ${formatExactTokens(snapshot.cacheReadTokens)} tokens` });
        }
        if (snapshot.inputTokens != null) {
          breakdownItems.push({ kind: 'input', label: '新增', value: formatCompactTokens(snapshot.inputTokens), title: `新增输入 ${formatExactTokens(snapshot.inputTokens)} tokens` });
        }
        if (snapshot.cacheWriteTokens != null && snapshot.cacheWriteTokens > 0) {
          breakdownItems.push({ kind: 'write', label: '写入', value: formatCompactTokens(snapshot.cacheWriteTokens), title: `缓存写入 ${formatExactTokens(snapshot.cacheWriteTokens)} tokens` });
        }
        if (snapshot.reasoningTokens != null && snapshot.reasoningTokens > 0) {
          breakdownItems.push({ kind: 'reason', label: '推理', value: formatCompactTokens(snapshot.reasoningTokens), title: `推理思考 ${formatExactTokens(snapshot.reasoningTokens)} tokens` });
        }
      }
      popHeroBreakdownEl.hidden = breakdownItems.length === 0;
      for (const item of breakdownItems) {
        const chip = document.createElement('span');
        chip.className = 'usage-breakdown-item';
        chip.dataset.kind = item.kind;
        chip.title = item.title;
        const dot = document.createElement('span');
        dot.className = 'usage-breakdown-dot';
        dot.setAttribute('aria-hidden', 'true');
        const textNode = document.createTextNode(`${item.label} ${item.value}`);
        chip.append(dot, textNode);
        popHeroBreakdownEl.append(chip);
      }
    }

    // Metrics breakdown grid
    const hasMetrics = Boolean(snapshot.available);
    if (popEmptyEl) popEmptyEl.hidden = hasMetrics;

    if (popMetricsEl) {
      popMetricsEl.replaceChildren();
      const tiles = [];

      const latestPrompt = (snapshot.inputTokens || 0)
        + (snapshot.cacheReadTokens || 0)
        + (snapshot.cacheWriteTokens || 0);

      if (snapshot.inputTokens != null) {
        const hasLargerPrompt = latestPrompt > snapshot.inputTokens;
        const inputSub = hasLargerPrompt
          ? `总输入 ${formatCompactTokens(latestPrompt)}`
          : `${formatExactTokens(snapshot.inputTokens)} tok`;
        const inputTitle = hasLargerPrompt
          ? `本轮新增 ${formatExactTokens(snapshot.inputTokens)} tokens · 本轮总输入 ${formatExactTokens(latestPrompt)} tokens`
          : `本轮输入 ${formatExactTokens(snapshot.inputTokens)} tokens`;
        tiles.push(createMetricTile('当前输入', formatCompactTokens(snapshot.inputTokens), {
          title: inputTitle,
          sub: inputSub,
        }));
      }
      if (snapshot.cacheReadTokens != null) {
        const hitSub = [formatCompactTokens(snapshot.cacheReadTokens)];
        if (snapshot.totalCacheHitPercent != null) {
          hitSub.push(`累计 ${formatPercentDetailed(snapshot.totalCacheHitPercent)}`);
        } else if (snapshot.totalCacheReadTokens != null && snapshot.totalCacheReadTokens > snapshot.cacheReadTokens) {
          hitSub.push(`共 ${formatCompactTokens(snapshot.totalCacheReadTokens)}`);
        }
        const cacheTitleParts = [`本轮缓存读取 ${formatExactTokens(snapshot.cacheReadTokens)} tokens`];
        if (snapshot.cacheHitPercent != null) {
          cacheTitleParts.push(`命中率 ${formatPercentDetailed(snapshot.cacheHitPercent)}`);
        }
        if (snapshot.totalCacheReadTokens != null) {
          cacheTitleParts.push(`会话累计 ${formatExactTokens(snapshot.totalCacheReadTokens)} tokens`);
        }
        tiles.push(createMetricTile(
          '缓存命中',
          snapshot.cacheHitPercent != null
            ? formatPercentDetailed(snapshot.cacheHitPercent)
            : formatCompactTokens(snapshot.cacheReadTokens),
          {
            title: cacheTitleParts.join(' · '),
            sub: snapshot.cacheHitPercent != null ? hitSub.join(' · ') : `${formatExactTokens(snapshot.cacheReadTokens)} tok`,
          },
        ));
      }
      if (snapshot.cacheWriteTokens != null && snapshot.cacheWriteTokens > 0) {
        const cwSub = snapshot.totalCacheWriteTokens != null && snapshot.totalCacheWriteTokens > snapshot.cacheWriteTokens
          ? `累计 ${formatCompactTokens(snapshot.totalCacheWriteTokens)}`
          : `${formatExactTokens(snapshot.cacheWriteTokens)} tok`;
        tiles.push(createMetricTile('缓存写入', formatCompactTokens(snapshot.cacheWriteTokens), {
          title: `本轮缓存写入 ${formatExactTokens(snapshot.cacheWriteTokens)} tokens`,
          sub: cwSub,
        }));
      }
      if (snapshot.outputTokens != null) {
        const outSubParts = [];
        if (snapshot.reasoningTokens != null && snapshot.reasoningTokens > 0) {
          outSubParts.push(`推理 ${formatCompactTokens(snapshot.reasoningTokens)}`);
        }
        if (snapshot.latestDurationMs != null) {
          outSubParts.push(`耗时 ${formatDurationMs(snapshot.latestDurationMs)}`);
        }
        if (outSubParts.length === 0) {
          if (snapshot.totalOutputTokens != null) {
            outSubParts.push(`累计出 ${formatCompactTokens(snapshot.totalOutputTokens)}`);
          } else {
            outSubParts.push(`${formatExactTokens(snapshot.outputTokens)} tok`);
          }
        }
        const outTitleParts = [`本轮输出 ${formatExactTokens(snapshot.outputTokens)} tokens`];
        if (snapshot.latestDurationMs != null) {
          outTitleParts.push(`响应耗时 ${formatDurationMs(snapshot.latestDurationMs)}`);
        }
        tiles.push(createMetricTile('本轮输出', formatCompactTokens(snapshot.outputTokens), {
          title: outTitleParts.join(' · '),
          sub: outSubParts.join(' · '),
        }));
      }
      if (snapshot.outputTokensPerSec != null || snapshot.avgOutputTokensPerSec != null) {
        const primarySpeed = snapshot.outputTokensPerSec ?? snapshot.avgOutputTokensPerSec;
        const speedSub = snapshot.outputTokensPerSec != null
          ? (snapshot.avgOutputTokensPerSec != null
            ? `平均 ${formatSpeed(snapshot.avgOutputTokensPerSec)}`
            : (snapshot.latestDurationMs != null ? `耗时 ${formatDurationMs(snapshot.latestDurationMs)}` : ''))
          : '会话平均';
        const speedTitleParts = ['本轮输出 token ÷ 响应耗时（含首字等待时间）'];
        if (snapshot.totalDurationMs != null) {
          speedTitleParts.push(`累计生成耗时 ${formatDurationMs(snapshot.totalDurationMs)}`);
        }
        tiles.push(createMetricTile('输出速度', formatSpeed(primarySpeed), {
          title: speedTitleParts.join(' · '),
          sub: speedSub,
        }));
      }
      if (snapshot.reasoningTokens != null && snapshot.reasoningTokens > 0) {
        const reasonSub = snapshot.outputTokens != null && snapshot.outputTokens > 0
          ? `占输出 ${formatPercentDetailed((snapshot.reasoningTokens / snapshot.outputTokens) * 100)}`
          : `${formatExactTokens(snapshot.reasoningTokens)} tok`;
        tiles.push(createMetricTile('推理 Token', formatCompactTokens(snapshot.reasoningTokens), {
          title: `本轮推理 ${formatExactTokens(snapshot.reasoningTokens)} tokens`,
          sub: reasonSub,
        }));
      }
      if (snapshot.costUsd != null) {
        const costTag = snapshot.costEstimated ? '标价估算' : '日志记录';
        const costSub = snapshot.turns != null && snapshot.turns > 0
          ? `${formatUsd(snapshot.costUsd / snapshot.turns)}/轮 · ${costTag}`
          : (snapshot.costEstimated ? '按标价估算' : '日志记录');
        tiles.push(createMetricTile('会话费用', formatUsd(snapshot.costUsd), {
          title: snapshot.costEstimated
            ? '按模型官方 API 标价（标准档、短上下文）估算，未计订阅额度、中转平台折扣和长上下文加价'
            : '会话日志记录的费用',
          sub: costSub,
        }));
      }

      const cumulativeTotal = snapshot.totalTokens
        ?? (snapshot.totalInputTokens != null || snapshot.totalOutputTokens != null
          ? (snapshot.totalInputTokens || 0) + (snapshot.totalOutputTokens || 0)
          : null);

      if (cumulativeTotal != null) {
        const subParts = [];
        if (snapshot.totalInputTokens != null) subParts.push(`入 ${formatCompactTokens(snapshot.totalInputTokens)}`);
        if (snapshot.totalOutputTokens != null) subParts.push(`出 ${formatCompactTokens(snapshot.totalOutputTokens)}`);
        const totalTitleParts = [`累计 ${formatExactTokens(cumulativeTotal)} tokens`];
        if (snapshot.totalInputTokens != null) totalTitleParts.push(`输入 ${formatExactTokens(snapshot.totalInputTokens)}`);
        if (snapshot.totalOutputTokens != null) totalTitleParts.push(`输出 ${formatExactTokens(snapshot.totalOutputTokens)}`);
        if (snapshot.totalCacheReadTokens != null) totalTitleParts.push(`缓存读 ${formatExactTokens(snapshot.totalCacheReadTokens)}`);
        tiles.push(createMetricTile('累计消耗', formatCompactTokens(cumulativeTotal), {
          title: totalTitleParts.join(' · '),
          sub: subParts.join(' · '),
        }));
      }
      if (snapshot.turns != null) {
        const turnSub = cumulativeTotal != null && snapshot.turns > 0
          ? `均 ${formatCompactTokens(Math.round(cumulativeTotal / snapshot.turns))}/轮`
          : (snapshot.updatedAtMs ? `更新 ${formatClockTime(snapshot.updatedAtMs)}` : '');
        const turnTitleParts = [`共 ${snapshot.turns} 轮对话`];
        if (snapshot.totalOutputTokens != null && snapshot.turns > 0) {
          turnTitleParts.push(`平均每轮输出 ${formatCompactTokens(Math.round(snapshot.totalOutputTokens / snapshot.turns))} tokens`);
        }
        tiles.push(createMetricTile('对话轮次', `${snapshot.turns} 轮`, {
          title: turnTitleParts.join(' · '),
          sub: turnSub,
        }));
      }
      if (snapshot.available) {
        const startMs = snapshot.startedAtMs || session.startedAtMs || null;
        const updatedMs = snapshot.updatedAtMs || null;
        if (startMs != null) {
          const endMs = session.ended
            ? Math.max(startMs, updatedMs || startMs)
            : Math.max(Date.now(), updatedMs || startMs);
          const elapsedMs = Math.max(0, endMs - startMs);
          const durSub = snapshot.totalDurationMs != null
            ? `生成 ${formatDurationMs(snapshot.totalDurationMs)}`
            : (updatedMs ? `更新 ${formatClockTime(updatedMs)}` : '');
          const durTitleParts = [`开始于 ${formatClockTime(startMs)}`];
          if (updatedMs) durTitleParts.push(`最后更新 ${formatClockTime(updatedMs)}`);
          if (snapshot.totalDurationMs != null) {
            durTitleParts.push(`模型累计生成耗时 ${formatDurationMs(snapshot.totalDurationMs)}`);
          }
          tiles.push(createMetricTile('会话时长', formatDurationMs(elapsedMs), {
            title: durTitleParts.join(' · '),
            sub: durSub,
          }));
        } else if (snapshot.totalDurationMs != null) {
          tiles.push(createMetricTile('生成耗时', formatDurationMs(snapshot.totalDurationMs), {
            title: `模型累计生成耗时 ${formatDurationMs(snapshot.totalDurationMs)}`,
            sub: updatedMs ? `更新 ${formatClockTime(updatedMs)}` : '',
          }));
        } else if (updatedMs) {
          tiles.push(createMetricTile('最后更新', formatClockTime(updatedMs), {
            title: new Date(updatedMs).toLocaleString(),
          }));
        }
      }

      popMetricsEl.hidden = tiles.length === 0;
      for (const tile of tiles) popMetricsEl.append(tile);
    }

    // Rate limit progress (e.g. Codex)
    if (popRateLimitEl) {
      const rlPct = clampPercent(snapshot.rateLimitUsedPercent);
      if (rlPct !== null) {
        popRateLimitEl.hidden = false;
        popRateLimitEl.dataset.level = usageLevelFromPercent(rlPct);
        const resetLabel = formatRateLimitReset(snapshot.rateLimitResetsAt);
        if (popRateLimitValueEl) {
          popRateLimitValueEl.textContent = resetLabel
            ? `${formatPercentDetailed(rlPct)} · ${resetLabel}`
            : formatPercentDetailed(rlPct);
        }
        if (popRateLimitFillEl) {
          popRateLimitFillEl.style.width = `${Math.max(1.5, Math.min(100, rlPct))}%`;
        }
      } else {
        popRateLimitEl.hidden = true;
      }
    }

    // Quick action footer
    if (popActionsEl) {
      popActionsEl.replaceChildren();
      const actions = CLI_QUICK_ACTIONS[session.target] || [];
      const highPressure = level === 'warn' || level === 'danger';
      for (const action of actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const variant = action.primary ? (highPressure ? 'primary' : 'accent-soft') : 'secondary';
        btn.className = `button ${variant} mini usage-action-btn mono`;
        btn.textContent = action.label;
        btn.disabled = Boolean(session.ended || session.disposed);
        btn.title = session.ended
          ? '会话已结束'
          : `发送 ${action.command} 到当前会话`;
        btn.addEventListener('click', () => {
          if (session.ended || session.disposed) return;
          if (!isDockedVisible()) closePopover();
          sendCommand(session, action.command);
          clearTimeout(followUpTimer);
          followUpTimer = setTimeout(() => {
            followUpTimer = null;
            if (getActiveSession() === session && !session.disposed) {
              refreshActive({ scanBuffer: true, forcePoll: true });
            }
          }, 950);
        });
        popActionsEl.append(btn);
      }
    }

    if (isPopoverOpen()) {
      positionPopover();
    }
  }

  function shouldPollActive() {
    if (document.hidden) return false;
    if (isTerminalViewVisible && !isTerminalViewVisible()) return false;
    const session = getActiveSession();
    if (!isSessionTrackable(session) || session.ended) return false;
    return true;
  }

  function buildUsageReq(session) {
    return {
      sessionId: session.id,
      cliId: session.target,
      cwd: session.cwd || '',
      resumeId: session.resumeId || null,
      startedAtMs: session.startedAtMs || Date.now(),
      mode: session.mode || null,
    };
  }

  function stopBackendWatch() {
    if (!watchedKey) return;
    watchedKey = '';
    if (typeof window.motion?.unwatchContextUsage === 'function') {
      window.motion.unwatchContextUsage();
    }
  }

  function syncBackendWatch({ force = false } = {}) {
    if (!hasPushWatcher) return;
    if (!shouldPollActive()) {
      stopBackendWatch();
      return;
    }
    const session = getActiveSession();
    if (!session) {
      stopBackendWatch();
      return;
    }
    const key = `${session.id}|${session.target}|${session.cwd || ''}|${session.resumeId || ''}|${session.mode || ''}`;
    if (!force && key === watchedKey) return;
    watchedKey = key;
    window.motion.watchContextUsage(buildUsageReq(session));
  }

  function syncPollTimer() {
    if (hasPushWatcher) {
      stopPollTimer();
      syncBackendWatch();
      return;
    }
    if (shouldPollActive()) {
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          if (!shouldPollActive()) {
            stopPollTimer();
            return;
          }
          refreshActive({ scanBuffer: true, forcePoll: false });
        }, USAGE_POLL_INTERVAL_MS);
      }
    } else {
      stopPollTimer();
    }
  }

  function stopPollTimer() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function applyBackendSnapshot(session, snap) {
    if (!session || session.disposed || !snap || typeof snap !== 'object') return;
    const state = getSessionUsageState(session);
    const prevMerged = session.contextUsage;
    if (state.calibration
      && state.calibrationAnchorTurn == null
      && state.calibrationAnchorTokens == null
      && snap.available
      && (!Number.isFinite(snap.updatedAtMs) || snap.updatedAtMs <= (state.calibration.observedAtMs || 0))) {
      state.calibrationAnchorTurn = snap.turns ?? null;
      state.calibrationAnchorTokens = snap.contextTokens ?? null;
    }
    state.backend = snap;
    const merged = mergeSessionUsage(session);
    session.contextUsage = merged;

    if (snap.sessionRef) {
      onSessionRefResolved?.(session, snap.sessionRef);
    }

    const tokensChanged = merged.available && (
      prevMerged?.contextTokens !== merged.contextTokens
      || prevMerged?.percent !== merged.percent
      || prevMerged?.turns !== merged.turns
      || prevMerged?.cacheHitPercent !== merged.cacheHitPercent
      || prevMerged?.outputTokensPerSec !== merged.outputTokensPerSec
    );

    if (getActiveSession() === session) {
      renderCapsule(session);
      if (isPopoverOpen()) renderPopover(session);
      if (tokensChanged) flashUpdatedIndicator();
    }
  }

  async function pollSessionBackend(session, { priority = false } = {}) {
    if (!isSessionTrackable(session)) return;
    if (typeof window.motion?.contextUsage !== 'function') return;
    if (pollInFlight) {
      if (priority) pendingForcePoll = true;
      return;
    }

    pollInFlight = true;
    const seq = ++pollSeq;
    const targetId = session.id;
    const req = buildUsageReq(session);

    try {
      const snap = await window.motion.contextUsage(req);
      if (seq !== pollSeq || session.disposed || session.id !== targetId) return;
      applyBackendSnapshot(session, snap);
    } catch {
      // Ignore transient IPC errors; retain last known usage or terminal calibration.
    } finally {
      pollInFlight = false;
      if (pendingForcePoll) {
        pendingForcePoll = false;
        const current = getActiveSession();
        if (isSessionTrackable(current)
          && !document.hidden && (!isTerminalViewVisible || isTerminalViewVisible())) {
          pollSessionBackend(current, { priority: false });
        }
      }
    }
  }

  function refreshActive({ scanBuffer = true, forcePoll = false } = {}) {
    const session = getActiveSession();
    if (!isSessionTrackable(session)) {
      renderCapsule(null);
      stopPollTimer();
      stopBackendWatch();
      return;
    }

    if (scanBuffer) {
      const changed = applyTerminalCalibration(session);
      if (changed) flashUpdatedIndicator();
    }
    if (!session.contextUsage) {
      session.contextUsage = mergeSessionUsage(session);
    }

    syncDockMount(session);
    renderCapsule(session);
    if (isPopoverOpen()) renderPopover(session);
    syncPollTimer();

    if (forcePoll || (!hasPushWatcher && shouldPollActive())) {
      pollSessionBackend(session, { priority: forcePoll });
    }
  }

  function onActiveSessionChanged(session) {
    clearTimeout(outputScanTimer);
    outputScanTimer = null;
    pollSeq++;
    if (!isSessionTrackable(session)) {
      closePopover();
      renderCapsule(null);
      syncDockMount(null);
      stopPollTimer();
      stopBackendWatch();
      return;
    }
    applyTerminalCalibration(session);
    if (!session.contextUsage) {
      session.contextUsage = mergeSessionUsage(session);
    }
    syncDockMount(session);
    renderCapsule(session);
    if (isPopoverOpen()) renderPopover(session);
    syncPollTimer();
    if (!hasPushWatcher && !document.hidden && (!isTerminalViewVisible || isTerminalViewVisible())) {
      pollSessionBackend(session, { priority: true });
    } else if (hasPushWatcher && session.ended && !document.hidden && (!isTerminalViewVisible || isTerminalViewVisible())) {
      pollSessionBackend(session, { priority: true });
    }
  }

  function onTerminalOutput(session) {
    if (!isSessionTrackable(session) || session !== getActiveSession()) return;
    if (outputScanTimer) return;
    outputScanTimer = setTimeout(() => {
      outputScanTimer = null;
      if (session !== getActiveSession() || session.disposed) return;
      const changed = applyTerminalCalibration(session);
      if (changed) {
        renderCapsule(session);
        if (isPopoverOpen()) renderPopover(session);
        flashUpdatedIndicator();
      }
    }, USAGE_OUTPUT_SCAN_DEBOUNCE_MS);
  }

  function onSessionIdle(session) {
    if (!isSessionTrackable(session) || session !== getActiveSession()) return;
    refreshActive({ scanBuffer: true, forcePoll: true });
  }

  function onSessionStateChanged(session) {
    if (!session || session !== getActiveSession()) return;
    syncDockMount(session);
    renderCapsule(session);
    if (isPopoverOpen()) renderPopover(session);
    syncPollTimer();
    if (session.ended && isSessionTrackable(session)
      && !document.hidden && (!isTerminalViewVisible || isTerminalViewVisible())) {
      pollSessionBackend(session);
    }
  }

  function onSessionRemoved(session) {
    if (session) {
      delete session._usageState;
    }
    syncPollTimer();
  }

  function onViewChanged(viewName) {
    if (viewName !== 'terminal') {
      closePopover();
      syncDockMount(null);
      stopPollTimer();
      stopBackendWatch();
      return;
    }
    const session = getActiveSession();
    syncDockMount(session);
    syncPollTimer();
    if (isSessionTrackable(session)) {
      refreshActive({ scanBuffer: true, forcePoll: !hasPushWatcher && !session.ended });
    }
  }

  if (hasPushWatcher) {
    window.motion.onContextUsage((sessionId, snap) => {
      const target = getSessionById?.(sessionId)
        || (getActiveSession()?.id === sessionId ? getActiveSession() : null);
      if (!target || target.disposed) return;
      applyBackendSnapshot(target, snap);
    });
  }

  if (popSessionEl) {
    popSessionEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const ref = popSessionEl.dataset.sessionRef || '';
      if (!ref) return;
      const showCopied = () => {
        clearTimeout(sessionCopyTimer);
        popSessionEl.dataset.copied = 'true';
        popSessionEl.textContent = '已复制';
        sessionCopyTimer = setTimeout(() => {
          sessionCopyTimer = null;
          delete popSessionEl.dataset.copied;
          const latestRef = popSessionEl.dataset.sessionRef || '';
          popSessionEl.textContent = latestRef ? `#${shortSessionRef(latestRef)}` : '';
        }, 1200);
      };
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        navigator.clipboard.writeText(ref).then(showCopied).catch(() => {});
      }
    });
  }

  if (pinBtnEl) {
    pinBtnEl.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      setPinned(!isPinned);
      const activeSession = getActiveSession();
      if (activeSession && !activeSession.lazy && !activeSession.ended) {
        activeSession.terminal?.focus();
      }
    });
  }

  if (buttonEl) {
    buttonEl.addEventListener('click', () => {
      if (!isPinned) return;
      setPinned(false);
      const activeSession = getActiveSession();
      if (activeSession && !activeSession.lazy && !activeSession.ended) {
        activeSession.terminal?.focus();
      }
    });
  }

  if (popoverEl) {
    popoverEl.addEventListener('toggle', (event) => {
      if (popoverEl.dataset.docked === 'true') return;
      const opened = event.newState === 'open';
      if (buttonEl) buttonEl.setAttribute('aria-expanded', String(opened));
      if (opened) {
        const session = getActiveSession();
        if (!isSessionTrackable(session)) {
          closePopover();
          return;
        }
        applyTerminalCalibration(session);
        renderPopover(session);
        requestAnimationFrame(() => positionPopover());
        pollSessionBackend(session, { priority: true });
      } else {
        clearPopoverInlinePosition();
      }
    });
  }

  window.addEventListener('resize', () => {
    if (isPopoverOpen() && !isDockedVisible()) positionPopover();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPollTimer();
      stopBackendWatch();
    } else {
      syncPollTimer();
      if (shouldPollActive()) {
        refreshActive({ scanBuffer: true, forcePoll: !hasPushWatcher });
      }
    }
  });

  syncPinButtonUi();

  return {
    isSupportedCli: isSupportedContextCli,
    renderCapsule,
    renderPopover,
    refreshActive,
    setPinned,
    isPinned: () => isPinned,
    onActiveSessionChanged,
    onTerminalOutput,
    onSessionIdle,
    onSessionStateChanged,
    onSessionRemoved,
    onViewChanged,
    repositionPopover: positionPopover,
    closePopover,
    closeDock,
  };
}

if (typeof window !== 'undefined') {
  window.createContextUsageController = createContextUsageController;
  window.scanTerminalUsage = scanTerminalUsage;
}
