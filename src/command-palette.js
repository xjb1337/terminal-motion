function createCommandPalette({ dialog, input, list, closeBtn, getItems, onClose }) {
  let visibleItems = [];
  let selectedIndex = 0;
  let executed = false;
  let ignoreHover = false;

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

  function scoreItem(item, query) {
    if (!query) return 1;
    const hay = `${item.label} ${item.sub || ''} ${item.keywords || ''}`.toLowerCase();
    const q = query.toLowerCase();
    if (item.label.toLowerCase().startsWith(q)) return 4;
    if (hay.includes(q)) return 3;
    // Simple subsequence match
    let qi = 0;
    for (let i = 0; i < hay.length && qi < q.length; i++) {
      if (hay[i] === q[qi]) qi++;
    }
    return qi === q.length ? 2 : 0;
  }

  function render() {
    const query = input.value.trim();
    const raw = getItems(query);
    const scored = raw
      .map((item) => ({ item, score: scoreItem(item, query) }))
      .filter((entry) => entry.score > 0);
    if (query) scored.sort((a, b) => b.score - a.score);
    visibleItems = scored.map((entry) => entry.item);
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
      if (item.glyph) {
        const glyph = document.createElement('span');
        glyph.className = 'quick-glyph';
        glyph.textContent = item.glyph;
        if (item.color) glyph.style.setProperty('--item-color', item.color);
        main.append(glyph);
      }
      const label = document.createElement('span');
      label.textContent = item.label;
      main.append(label);
      row.append(main);

      if (item.sub) {
        const sub = document.createElement('span');
        sub.className = 'palette-item-sub';
        sub.textContent = item.sub;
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
