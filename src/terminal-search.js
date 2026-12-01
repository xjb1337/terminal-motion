function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function createTerminalSearch({
  bar,
  input,
  countEl,
  prevBtn,
  nextBtn,
  closeBtn,
  caseBtn,
  regexBtn,
  getActiveSession,
}) {
  let matches = [];
  let index = -1;
  let caseSensitive = false;
  let useRegex = false;
  let regexInvalid = false;
  let debounceTimer = null;

  function syncToggleButtons() {
    if (caseBtn) caseBtn.setAttribute('aria-pressed', String(caseSensitive));
    if (regexBtn) regexBtn.setAttribute('aria-pressed', String(useRegex));
  }

  function updateCount() {
    if (regexInvalid) {
      countEl.textContent = '正则无效';
      input.dataset.invalid = 'true';
    } else {
      delete input.dataset.invalid;
      countEl.textContent = matches.length ? `${index + 1}/${matches.length}` : '0/0';
    }
    prevBtn.disabled = matches.length === 0;
    nextBtn.disabled = matches.length === 0;
  }

  function buildPattern(query) {
    regexInvalid = false;
    if (!query) return null;
    const flags = caseSensitive ? 'gu' : 'giu';
    try {
      const source = useRegex ? query : escapeRegExp(query);
      return new RegExp(source, flags);
    } catch {
      regexInvalid = true;
      return null;
    }
  }

  function collectMatches(terminal, query) {
    const found = [];
    if (!terminal || !query) {
      regexInvalid = false;
      return found;
    }
    const pattern = buildPattern(query);
    if (!pattern) return found;
    const testPattern = new RegExp(pattern.source, caseSensitive ? 'u' : 'iu');
    const buffer = terminal.buffer.active;
    const cell = buffer.getNullCell();
    // String offsets count UTF-16 units; xterm selections count screen cells.
    // Collect one logical line so a soft wrap can be part of the same match.
    let text = '';
    const starts = [];
    const ends = [];
    for (let row = 0; row < buffer.length; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const next = buffer.getLine(row + 1);
      const wraps = next?.isWrapped;
      if (!wraps && !text && !testPattern.test(line.translateToString(true))) continue;
      for (let col = 0; col < terminal.cols; col++) {
        line.getCell(col, cell);
        const width = cell.getWidth();
        if (!width) continue;
        const chars = cell.getChars();
        // A wide character that wraps can leave one unused cell at the edge.
        if (!chars && wraps && col === terminal.cols - 1 && next.getCell(0)?.getWidth() === 2) continue;
        const value = chars || ' ';
        const start = row * terminal.cols + col;
        text += value;
        for (let i = 0; i < value.length; i++) {
          starts.push(start);
          ends.push(start + width);
        }
      }
      if (wraps) continue;
      const trimmed = text.trimEnd();
      pattern.lastIndex = 0;
      for (const match of trimmed.matchAll(pattern)) {
        if (!match[0].length) continue;
        const start = starts[match.index];
        const end = ends[match.index + match[0].length - 1];
        if (start === undefined || end === undefined) continue;
        found.push({ row: Math.floor(start / terminal.cols), col: start % terminal.cols, length: end - start });
      }
      text = '';
      starts.length = 0;
      ends.length = 0;
    }
    return found;
  }

  function highlightCurrent({ scroll = true } = {}) {
    const session = getActiveSession();
    if (!session || index < 0 || index >= matches.length) {
      session?.terminal.clearSelection();
      updateCount();
      return;
    }
    const match = matches[index];
    if (scroll) {
      const targetLine = Math.max(0, match.row - Math.floor(session.terminal.rows / 3));
      session.terminal.scrollToLine(targetLine);
    }
    session.terminal.select(match.col, match.row, match.length);
    updateCount();
  }

  function runSearch(direction = -1, resetToEdge = true, { scroll = true } = {}) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    const session = getActiveSession();
    const query = input.value;
    matches = collectMatches(session?.terminal, query);
    if (!matches.length) {
      index = -1;
      if (scroll) session?.terminal.clearSelection();
      updateCount();
      return;
    }
    if (resetToEdge) {
      index = direction < 0 ? matches.length - 1 : 0;
    } else if (index < 0 || index >= matches.length) {
      index = direction < 0 ? matches.length - 1 : 0;
    } else {
      index = (index + direction + matches.length) % matches.length;
    }
    if (scroll) highlightCurrent({ scroll: true });
    else updateCount();
  }

  function step(direction) {
    if (!input.value) return;
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
      runSearch(direction, true, { scroll: true });
      return;
    }
    if (!matches.length) {
      runSearch(direction, true, { scroll: true });
      return;
    }
    index = (index + direction + matches.length) % matches.length;
    highlightCurrent({ scroll: true });
  }

  function open() {
    const session = getActiveSession();
    if (!session) return;
    bar.hidden = false;
    const selected = session.terminal.getSelection().trim();
    if (selected && !selected.includes('\n') && selected.length <= 80) {
      input.value = selected;
    }
    input.focus();
    input.select();
    runSearch(-1, true, { scroll: true });
  }

  function close() {
    clearTimeout(debounceTimer);
    debounceTimer = null;
    if (bar.hidden) return;
    bar.hidden = true;
    matches = [];
    index = -1;
    regexInvalid = false;
    delete input.dataset.invalid;
    const session = getActiveSession();
    session?.terminal.clearSelection();
    session?.terminal.focus();
  }

  function refresh({ scroll = false } = {}) {
    if (bar.hidden) return;
    const session = getActiveSession();
    if (!session || !input.value) {
      matches = [];
      index = -1;
      updateCount();
      return;
    }
    const prevMatch = index >= 0 && index < matches.length ? matches[index] : null;
    matches = collectMatches(session.terminal, input.value);
    if (!matches.length) {
      index = -1;
      if (scroll) session.terminal.clearSelection();
      updateCount();
      return;
    }
    if (scroll) {
      index = matches.length - 1;
      highlightCurrent({ scroll: true });
    } else {
      if (prevMatch) {
        const same = matches.findIndex((m) => m.row === prevMatch.row && m.col === prevMatch.col);
        index = same >= 0 ? same : Math.min(Math.max(index, 0), matches.length - 1);
      } else {
        index = matches.length - 1;
      }
      updateCount();
    }
  }

  input.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      runSearch(-1, true, { scroll: true });
    }, 100);
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    const key = event.key.toLowerCase();
    if (event.key === 'Enter') {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === 'F3') {
      // The document listener handles F3 as well; stepping here must not be repeated there.
      event.preventDefault();
      event.stopPropagation();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.ctrlKey && !event.altKey && key === 'f') {
      event.preventDefault();
      input.select();
    }
  });

  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  closeBtn.addEventListener('click', close);

  if (caseBtn) {
    caseBtn.addEventListener('click', () => {
      caseSensitive = !caseSensitive;
      syncToggleButtons();
      runSearch(-1, true, { scroll: true });
      input.focus();
    });
  }

  if (regexBtn) {
    regexBtn.addEventListener('click', () => {
      useRegex = !useRegex;
      syncToggleButtons();
      runSearch(-1, true, { scroll: true });
      input.focus();
    });
  }

  syncToggleButtons();

  return {
    open,
    close,
    step,
    refresh,
    isOpen() {
      return !bar.hidden;
    },
  };
}
