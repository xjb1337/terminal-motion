function createCommandPalette({ dialog, input, list, closeBtn, getItems, onClose }) {
  const MRU_STORAGE_KEY = 'motion-palette-mru';
  const MAX_MRU = 24;

  let visibleItems = [];
  let selectedIndex = 0;
  let executed = false;
  let ignoreHover = false;

  function loadMru() {
    try {
      const parsed = JSON.parse(localStorage.getItem(MRU_STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  let mruList = loadMru();

  function recordMru(item) {
    const key = item?.id || `${item?.group || ''}:${item?.label || ''}`;
    if (!key) return;
    mruList = [key, ...mruList.filter((id) => id !== key)].slice(0, MAX_MRU);
    try { localStorage.setItem(MRU_STORAGE_KEY, JSON.stringify(mruList)); } catch { /* ignore */ }
  }

  function mruBoost(item) {
    const key = item?.id || `${item?.group || ''}:${item?.label || ''}`;
    const idx = mruList.indexOf(key);
    if (idx < 0) return 0;
    return (MAX_MRU - idx) / (MAX_MRU * 10); // subtle tie-breaker & recent ranking
  }

  // Fallback for browsers without native <dialog closedby="any"> light-dismiss
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const inside = (
        rect.top <= event.clientY
        && event.clientY <= rect.top + rect.height
        && rect.left <= event.clientX
        && event.clientX <= rect.left + rect.width
      );
      if (!inside) dialog.close();
    });
  }

  list.addEventListener('pointermove', () => {
    ignoreHover = false;
  });

  function parsePrefixedQuery(raw) {
    const trimmed = (raw || '').trim();
    if (trimmed.startsWith('>')) return { mode: 'command', query: trimmed.slice(1).trim() };
    if (trimmed.startsWith('@')) return { mode: 'project', query: trimmed.slice(1).trim() };
    if (trimmed.startsWith('#')) return { mode: 'theme', query: trimmed.slice(1).trim() };
    return { mode: 'all', query: trimmed };
  }

  function matchesMode(item, mode) {
    if (mode === 'all') return true;
    const kind = item.kind || 'command';
    if (mode === 'command') return kind === 'command' || kind === 'session';
    if (mode === 'project') return kind === 'project';
    if (mode === 'theme') return kind === 'theme';
    return true;
  }

  function scoreItem(item, query) {
    if (!query) return 1 + mruBoost(item);
    const labelLower = (item.label || '').toLowerCase();
    const hay = `${item.label || ''} ${item.sub || ''} ${item.keywords || ''}`.toLowerCase();
    const q = query.toLowerCase();
    if (labelLower === q) return 6 + mruBoost(item);
    if (labelLower.startsWith(q)) return 5 + mruBoost(item);
    if (labelLower.includes(q)) return 4 + mruBoost(item);
    if (hay.includes(q)) return 3 + mruBoost(item);
    let qi = 0;
    for (let i = 0; i < hay.length && qi < q.length; i++) {
      if (hay[i] === q[qi]) qi++;
    }
    return qi === q.length ? 2 + mruBoost(item) : 0;
  }

  function appendHighlightedText(container, text, query) {
    const src = String(text || '');
    if (!query) {
      container.textContent = src;
      return;
    }
    const lowerSrc = src.toLowerCase();
    const lowerQ = query.toLowerCase();
    const exactIdx = lowerSrc.indexOf(lowerQ);
    if (exactIdx >= 0) {
      if (exactIdx > 0) container.append(document.createTextNode(src.slice(0, exactIdx)));
      const mark = document.createElement('mark');
      mark.className = 'palette-match';
      mark.textContent = src.slice(exactIdx, exactIdx + lowerQ.length);
      container.append(mark);
      if (exactIdx + lowerQ.length < src.length) {
        container.append(document.createTextNode(src.slice(exactIdx + lowerQ.length)));
      }
      return;
    }
    // Highlight subsequence characters
    let qi = 0;
    let buf = '';
    for (let i = 0; i < src.length; i++) {
      if (qi < lowerQ.length && lowerSrc[i] === lowerQ[qi]) {
        if (buf) {
          container.append(document.createTextNode(buf));
          buf = '';
        }
        const mark = document.createElement('mark');
        mark.className = 'palette-match';
        mark.textContent = src[i];
        container.append(mark);
        qi++;
      } else {
        buf += src[i];
      }
    }
    if (buf) container.append(document.createTextNode(buf));
  }

  function render() {
    const { mode, query } = parsePrefixedQuery(input.value);
    const raw = getItems(query).filter((item) => matchesMode(item, mode));

    let ordered = [];
    if (!query && mode === 'all') {
      // Surface top 4 recently used commands when query is empty
      const recent = [];
      for (const mruKey of mruList) {
        const found = raw.find((item) => (item.id || `${item.group || ''}:${item.label || ''}`) === mruKey);
        if (found && recent.length < 4) {
          recent.push({ ...found, group: '最近使用', _fromMru: true });
        }
      }
      ordered = [...recent, ...raw];
    } else {
      const scored = raw
        .map((item) => ({ item, score: scoreItem(item, query) }))
        .filter((entry) => entry.score > 0);
      scored.sort((a, b) => b.score - a.score);
      ordered = scored.map((entry) => entry.item);
    }

    visibleItems = ordered;
    selectedIndex = visibleItems.length ? Math.min(Math.max(selectedIndex, 0), visibleItems.length - 1) : -1;

    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    if (!visibleItems.length) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = '没有匹配的命令';
      list.append(empty);
      return;
    }

    let currentGroup = '';
    visibleItems.forEach((item, idx) => {
      if (!query && item.group && item.group !== currentGroup) {
        currentGroup = item.group;
        const header = document.createElement('div');
        header.className = 'palette-group';
        header.textContent = currentGroup;
        list.append(header);
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'palette-item';
      row.role = 'option';
      row.id = `palette-option-${idx}`;
      row.tabIndex = -1;
      row.setAttribute('aria-selected', String(idx === selectedIndex));

      const main = document.createElement('span');
      main.className = 'palette-item-main';
      if (item.brand && window.MotionIcons) {
        main.append(window.MotionIcons.createBrandBadge(item.brand, {
          shellId: item.shellId || '',
          color: item.color || '',
          size: 13,
          variant: 'pill',
          className: 'quick-glyph',
        }));
      } else if (item.icon && window.MotionIcons) {
        const iconWrap = document.createElement('span');
        iconWrap.className = 'quick-glyph is-ui-icon';
        if (item.color) iconWrap.style.setProperty('--item-color', item.color);
        iconWrap.append(window.MotionIcons.createIcon(item.icon, 13));
        main.append(iconWrap);
      } else if (item.glyph) {
        const glyph = document.createElement('span');
        glyph.className = 'quick-glyph';
        glyph.textContent = item.glyph;
        if (item.color) glyph.style.setProperty('--item-color', item.color);
        main.append(glyph);
      }
      const label = document.createElement('span');
      appendHighlightedText(label, item.label, query);
      main.append(label);
      row.append(main);

      if (item.sub) {
        const sub = document.createElement('span');
        sub.className = 'palette-item-sub';
        appendHighlightedText(sub, item.sub, query);
        row.append(sub);
      }
      if (item.shortcut) {
        const kbd = document.createElement('kbd');
        kbd.className = 'keycap';
        kbd.textContent = item.shortcut;
        row.append(kbd);
      }

      row.addEventListener('mouseenter', () => {
        if (ignoreHover) return;
        selectedIndex = idx;
        syncSelection(false);
      });
      row.addEventListener('click', () => execute(idx));
      list.append(row);
    });
    syncSelection(false);
  }

  function syncSelection(scroll = true) {
    const rows = list.querySelectorAll('.palette-item');
    rows.forEach((row, idx) => {
      const active = idx === selectedIndex;
      row.setAttribute('aria-selected', String(active));
      if (active) {
        input.setAttribute('aria-activedescendant', row.id);
        if (scroll) row.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  function moveSelection(nextIndex) {
    if (!visibleItems.length) return;
    ignoreHover = true;
    selectedIndex = Math.max(0, Math.min(visibleItems.length - 1, nextIndex));
    syncSelection(true);
  }

  function execute(idx) {
    const item = visibleItems[idx];
    if (!item) return;
    recordMru(item);
    executed = true;
    dialog.close();
    item.run();
  }

  function open() {
    if (dialog.open) return;
    executed = false;
    ignoreHover = false;
    input.value = '';
    selectedIndex = 0;
    dialog.showModal();
    input.setAttribute('aria-expanded', 'true');
    render();
    input.focus();
  }

  function close() {
    if (dialog.open) dialog.close();
  }

  input.addEventListener('input', () => {
    selectedIndex = 0;
    ignoreHover = false;
    render();
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visibleItems.length) {
        ignoreHover = true;
        selectedIndex = (selectedIndex + 1) % visibleItems.length;
        syncSelection(true);
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleItems.length) {
        ignoreHover = true;
        selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length;
        syncSelection(true);
      }
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveSelection(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveSelection(visibleItems.length - 1);
    } else if (event.key === 'PageDown') {
      event.preventDefault();
      moveSelection(selectedIndex + 8);
    } else if (event.key === 'PageUp') {
      event.preventDefault();
      moveSelection(selectedIndex - 8);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      execute(selectedIndex);
    }
  });

  closeBtn.addEventListener('click', close);
  dialog.addEventListener('close', () => {
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    onClose?.({ executed });
  });

  return {
    open,
    close,
    isOpen() {
      return dialog.open;
    },
  };
}
