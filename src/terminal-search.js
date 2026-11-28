function createTerminalSearch({ bar, input, countEl, prevBtn, nextBtn, closeBtn, getActiveSession }) {
  let matches = [];
  let index = -1;

  function updateCount() {
    countEl.textContent = matches.length ? `${index + 1}/${matches.length}` : '0/0';
    prevBtn.disabled = matches.length === 0;
    nextBtn.disabled = matches.length === 0;
  }

  function collectMatches(terminal, query) {
    const found = [];
    if (!terminal || !query) return found;
    const needle = query.toLowerCase();
    const buffer = terminal.buffer.active;
    for (let row = 0; row < buffer.length; row++) {
      const line = buffer.getLine(row);
      if (!line) continue;
      const text = line.translateToString(true);
      if (!text) continue;
      const lower = text.toLowerCase();
      let offset = 0;
      while (offset < lower.length) {
        const hit = lower.indexOf(needle, offset);
        if (hit === -1) break;
        found.push({ row, col: hit, length: query.length });
        offset = hit + Math.max(1, needle.length);
      }
    }
    return found;
  }

  function highlightCurrent() {
    const session = getActiveSession();
    if (!session || index < 0 || index >= matches.length) {
      session?.terminal.clearSelection();
      updateCount();
      return;
    }
    const match = matches[index];
    const targetLine = Math.max(0, match.row - Math.floor(session.terminal.rows / 3));
    session.terminal.scrollToLine(targetLine);
    session.terminal.select(match.col, match.row, match.length);
    updateCount();
  }

  function runSearch(direction = 1, resetToLast = true) {
    const session = getActiveSession();
    const query = input.value;
    matches = collectMatches(session?.terminal, query);
    if (!matches.length) {
      index = -1;
      session?.terminal.clearSelection();
      updateCount();
      return;
    }
    if (resetToLast) {
      index = direction < 0 ? matches.length - 1 : 0;
    } else {
      index = (index + direction + matches.length) % matches.length;
    }
    highlightCurrent();
  }

  function step(direction) {
    if (!input.value) return;
    if (!matches.length) {
      runSearch(direction, true);
      return;
    }
    index = (index + direction + matches.length) % matches.length;
    highlightCurrent();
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
    runSearch(1, true);
  }

  function close() {
    if (bar.hidden) return;
    bar.hidden = true;
    matches = [];
    index = -1;
    const session = getActiveSession();
    session?.terminal.clearSelection();
    session?.terminal.focus();
  }

  input.addEventListener('input', () => runSearch(1, true));
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      step(event.shiftKey ? -1 : 1);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  });
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  closeBtn.addEventListener('click', close);

  return {
    open,
    close,
    refresh() {
      if (!bar.hidden) runSearch(1, true);
    },
    isOpen() {
      return !bar.hidden;
    },
  };
}
