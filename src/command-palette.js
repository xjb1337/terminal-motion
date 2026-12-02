function createCommandPalette({
  dialog,
  input,
  list,
  closeBtn,
  tabsEl,
  crumbEl,
  crumbTitleEl,
  crumbSubEl,
  searchGlyphEl,
  bannerEl,
  footerEl,
  escLabelEl,
  tabs = [],
  defaultTab = 'featured',
  getItems,
  onClose,
}) {
  const MRU_STORAGE_KEY = 'motion-palette-mru';
  const MAX_MRU = 24;
  const DEFAULT_PLACEHOLDER = input.getAttribute('placeholder') || '搜索命令、项目、对话、CLI 或主题…';

  let visibleItems = [];
  let selectedIndex = 0;
  let executed = false;
  let ignoreHover = false;
  let activeTab = defaultTab || (tabs[0]?.id ?? 'all');

  // Subview state (single-level drill-down with standalone support)
  let subview = null;
  let subviewItems = [];
  let subviewLoading = false;
  let subviewError = '';
  let subviewBusy = false;
  let subviewCommitted = false;
  let subviewLoadSeq = 0;
  let lastHighlightedId = null;

  function loadMru() {
    try {
      const parsed = JSON.parse(localStorage.getItem(MRU_STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  let mruList = loadMru();

  function getItemKey(item) {
    return item?.id || `${item?.group || ''}:${item?.label || ''}`;
  }

  function recordMru(item) {
    if (!item || item.skipMru) return;
    const key = getItemKey(item);
    if (!key) return;
    mruList = [key, ...mruList.filter((id) => id !== key)].slice(0, MAX_MRU);
    try { localStorage.setItem(MRU_STORAGE_KEY, JSON.stringify(mruList)); } catch { /* ignore */ }
  }

  function mruBoost(item) {
    const key = getItemKey(item);
    const idx = mruList.indexOf(key);
    if (idx < 0) return 0;
    return (MAX_MRU - idx) / (MAX_MRU * 10);
  }

  // Fallback for browsers without native <dialog closedby="any"> light-dismiss
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    const isOutside = (event) => {
      const rect = dialog.getBoundingClientRect();
      return (
        event.clientX < rect.left
        || event.clientX > rect.right
        || event.clientY < rect.top
        || event.clientY > rect.bottom
      );
    };
    dialog.addEventListener('pointerdown', (event) => {
      pressedOutside = isOutside(event);
    });
    dialog.addEventListener('pointerup', (event) => {
      if (pressedOutside && isOutside(event) && !subviewBusy) dialog.close();
      pressedOutside = false;
    });
  }

  list.addEventListener('pointermove', () => {
    ignoreHover = false;
  });

  function setBanner(banner) {
    if (!bannerEl) return;
    if (!banner || !banner.text) {
      bannerEl.hidden = true;
      bannerEl.textContent = '';
      delete bannerEl.dataset.tone;
      return;
    }
    bannerEl.hidden = false;
    bannerEl.textContent = banner.text;
    if (banner.tone) bannerEl.dataset.tone = banner.tone;
    else delete bannerEl.dataset.tone;
  }

  function syncChrome() {
    const inSubview = Boolean(subview);
    if (crumbEl) {
      crumbEl.hidden = !inSubview;
      if (inSubview) {
        crumbEl.title = subview.standalone ? '关闭' : '返回命令列表 (Backspace / Esc)';
      }
    }
    if (crumbTitleEl) crumbTitleEl.textContent = inSubview ? (subview.title || '') : '';
    if (crumbSubEl) {
      const subText = inSubview ? (subview.subtitle || '') : '';
      crumbSubEl.textContent = subText;
      crumbSubEl.hidden = !subText;
    }
    if (searchGlyphEl) searchGlyphEl.hidden = inSubview;
    if (tabsEl) tabsEl.hidden = inSubview || !tabs.length;

    input.placeholder = inSubview
      ? (subview.placeholder || '筛选…')
      : DEFAULT_PLACEHOLDER;

    if (footerEl) {
      footerEl.querySelectorAll('[data-footer-scope="root"]').forEach((el) => {
        el.hidden = inSubview || tabs.length <= 1;
      });
      footerEl.querySelectorAll('[data-footer-scope="subview"]').forEach((el) => {
        el.hidden = !inSubview || Boolean(subview?.standalone);
      });
    }
    if (escLabelEl) {
      escLabelEl.textContent = inSubview && !subview.standalone ? '返回' : '关闭';
    }
  }

  function renderTabs() {
    if (!tabsEl || !tabs.length) return;
    tabsEl.replaceChildren();
    for (const tab of tabs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'palette-tab';
      btn.setAttribute('role', 'tab');
      btn.dataset.tabId = tab.id;
      const isSelected = tab.id === activeTab;
      btn.setAttribute('aria-selected', String(isSelected));
      btn.tabIndex = -1;
      btn.textContent = tab.label;
      btn.addEventListener('click', () => {
        if (activeTab === tab.id) {
          input.focus();
          return;
        }
        setActiveTab(tab.id);
      });
      tabsEl.append(btn);
    }
  }

  function syncTabsSelection() {
    if (!tabsEl) return;
    tabsEl.querySelectorAll('.palette-tab').forEach((btn) => {
      const selected = btn.dataset.tabId === activeTab;
      btn.setAttribute('aria-selected', String(selected));
      if (selected) {
        btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    });
  }

  function setActiveTab(tabId) {
    if (!tabs.some((t) => t.id === tabId)) return;
    activeTab = tabId;
    selectedIndex = 0;
    ignoreHover = false;
    syncTabsSelection();
    render();
    input.focus();
  }

  function cycleTab(delta) {
    if (tabs.length <= 1) return;
    const idx = Math.max(0, tabs.findIndex((t) => t.id === activeTab));
    const next = (idx + delta + tabs.length) % tabs.length;
    setActiveTab(tabs[next].id);
  }

  function parsePrefixedQuery(raw) {
    const trimmed = (raw || '').trim();
    if (trimmed.startsWith('>')) return { mode: 'command', query: trimmed.slice(1).trim() };
    if (trimmed.startsWith('@')) return { mode: 'project', query: trimmed.slice(1).trim() };
    if (trimmed.startsWith('#')) return { mode: 'theme', query: trimmed.slice(1).trim() };
    return { mode: 'all', query: trimmed };
  }

  function matchesPrefixMode(item, mode) {
    if (mode === 'all') return true;
    const kind = item.kind || 'command';
    if (mode === 'command') return kind === 'command' || kind === 'session' || kind === 'launch';
    if (mode === 'project') return kind === 'project' || kind === 'history';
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

  function notifyHighlight() {
    if (!subview || typeof subview.onHighlight !== 'function') return;
    const item = visibleItems[selectedIndex];
    if (!item) return;
    const key = getItemKey(item);
    if (key === lastHighlightedId) return;
    lastHighlightedId = key;
    try { subview.onHighlight(item); } catch { /* ignore */ }
  }

  function renderListRows(ordered, query, emptyMessage) {
    visibleItems = ordered;
    selectedIndex = visibleItems.length ? Math.min(Math.max(selectedIndex, 0), visibleItems.length - 1) : -1;

    list.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    if (!visibleItems.length) {
      const empty = document.createElement('div');
      empty.className = 'palette-empty';
      empty.textContent = emptyMessage || '没有匹配的命令';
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
      label.className = 'palette-item-label';
      appendHighlightedText(label, item.label, query);
      main.append(label);
      row.append(main);

      const right = document.createElement('span');
      right.className = 'palette-item-right';
      if (item.sub) {
        const sub = document.createElement('span');
        sub.className = 'palette-item-sub';
        appendHighlightedText(sub, item.sub, query);
        right.append(sub);
      }
      if (item.active && window.MotionIcons) {
        const checkBadge = document.createElement('span');
        checkBadge.className = 'palette-item-badge';
        checkBadge.setAttribute('aria-label', '当前已选');
        checkBadge.append(window.MotionIcons.createIcon('check', 13));
        right.append(checkBadge);
      }
      if (item.shortcut) {
        const kbd = document.createElement('kbd');
        kbd.className = 'keycap';
        kbd.textContent = item.shortcut;
        right.append(kbd);
      }
      if ((item.hasSubmenu || typeof item.subview === 'function') && window.MotionIcons) {
        const chev = document.createElement('span');
        chev.className = 'palette-item-chevron';
        chev.setAttribute('aria-hidden', 'true');
        chev.append(window.MotionIcons.createIcon('chevronRight', 12));
        right.append(chev);
      }
      if (right.childElementCount > 0) row.append(right);

      row.addEventListener('mouseenter', () => {
        if (ignoreHover || subviewBusy) return;
        selectedIndex = idx;
        syncSelection(false);
        notifyHighlight();
      });
      row.addEventListener('click', () => execute(idx));
      list.append(row);
    });

    syncSelection(false);
    notifyHighlight();
  }

  function render() {
    if (subview) {
      const query = (input.value || '').trim();
      if (subviewLoading) {
        renderListRows([], '', subview.loadingText || '正在加载…');
        return;
      }
      if (subviewError) {
        renderListRows([], '', subviewError);
        return;
      }
      let ordered = subviewItems;
      if (query) {
        const scored = subviewItems
          .map((item) => ({ item, score: scoreItem(item, query) }))
          .filter((entry) => entry.score > 0);
        scored.sort((a, b) => b.score - a.score);
        ordered = scored.map((entry) => entry.item);
      }
      renderListRows(ordered, query, subview.emptyText || '没有匹配项');
      return;
    }

    const { mode, query } = parsePrefixedQuery(input.value);
    const raw = getItems({
      tab: activeTab,
      query,
      prefixMode: mode,
      mruList,
    }) || [];
    const filtered = mode === 'all' ? raw : raw.filter((item) => matchesPrefixMode(item, mode));

    let ordered = [];
    if (!query && mode === 'all') {
      ordered = filtered;
    } else {
      const scored = filtered
        .map((item) => ({ item, score: scoreItem(item, query) }))
        .filter((entry) => entry.score > 0);
      scored.sort((a, b) => b.score - a.score);
      ordered = scored.map((entry) => entry.item);
    }

    renderListRows(ordered, query, '没有匹配的命令');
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
    if (!visibleItems.length || subviewBusy) return;
    ignoreHover = true;
    selectedIndex = Math.max(0, Math.min(visibleItems.length - 1, nextIndex));
    syncSelection(true);
    notifyHighlight();
  }

  function cleanupSubview({ cancelled = false } = {}) {
    const prev = subview;
    subviewLoadSeq++;
    subview = null;
    subviewItems = [];
    subviewLoading = false;
    subviewError = '';
    subviewBusy = false;
    lastHighlightedId = null;
    setBanner(null);
    if (cancelled && prev && !subviewCommitted && typeof prev.onCancel === 'function') {
      try { prev.onCancel(); } catch { /* ignore */ }
    }
    subviewCommitted = false;
  }

  async function loadSubviewData(spec) {
    const seq = ++subviewLoadSeq;
    subviewItems = [];
    subviewError = '';
    lastHighlightedId = null;

    if (Array.isArray(spec.items)) {
      subviewLoading = false;
      subviewItems = spec.items;
      const activeIdx = subviewItems.findIndex((item) => item.active);
      selectedIndex = activeIdx >= 0 ? activeIdx : 0;
      render();
      if (activeIdx > 0) syncSelection(true);
      return;
    }

    if (typeof spec.loadItems === 'function') {
      subviewLoading = true;
      selectedIndex = 0;
      render();
      try {
        const loaded = await spec.loadItems();
        if (seq !== subviewLoadSeq || subview !== spec) return;
        subviewLoading = false;
        subviewItems = Array.isArray(loaded) ? loaded : [];
        const activeIdx = subviewItems.findIndex((item) => item.active);
        selectedIndex = activeIdx >= 0 ? activeIdx : 0;
        render();
        if (activeIdx > 0) syncSelection(true);
      } catch (err) {
        if (seq !== subviewLoadSeq || subview !== spec) return;
        subviewLoading = false;
        subviewError = err?.message || '加载失败';
        render();
      }
      return;
    }

    subviewLoading = false;
    render();
  }

  function pushSubview(spec, { standalone = false } = {}) {
    if (!spec) return;
    if (subview) cleanupSubview({ cancelled: true });
    subview = { ...spec, standalone };
    subviewCommitted = false;
    subviewBusy = false;
    input.value = '';
    ignoreHover = false;
    setBanner(spec.initialBanner || null);
    syncChrome();
    loadSubviewData(subview);
    input.focus();
  }

  function popSubview() {
    if (!subview || subviewBusy) return;
    if (subview.standalone) {
      close();
      return;
    }
    cleanupSubview({ cancelled: true });
    input.value = '';
    selectedIndex = 0;
    ignoreHover = false;
    syncChrome();
    syncTabsSelection();
    render();
    input.focus();
  }

  async function execute(idx) {
    if (subviewBusy) return;
    const item = visibleItems[idx];
    if (!item) return;

    if (subview) {
      const currentSubview = subview;
      if (typeof currentSubview.onSelect !== 'function') {
        if (typeof item.run === 'function') {
          subviewCommitted = true;
          executed = true;
          cleanupSubview({ cancelled: false });
          dialog.close();
          item.run();
        }
        return;
      }

      subviewBusy = true;
      try {
        const res = await currentSubview.onSelect(item, {
          setBanner,
          close: () => {
            subviewCommitted = true;
            executed = true;
            cleanupSubview({ cancelled: false });
            dialog.close();
          },
        });
        if (subview !== currentSubview) return;
        if (res && typeof res === 'object' && res.keepOpen) {
          if ('banner' in res) setBanner(res.banner);
          if (res.refresh) await loadSubviewData(currentSubview);
          input.focus();
          return;
        }
        if (res === false) {
          input.focus();
          return;
        }
        subviewCommitted = true;
        executed = true;
        cleanupSubview({ cancelled: false });
        dialog.close();
      } catch (err) {
        if (subview === currentSubview) {
          setBanner({ tone: 'error', text: err?.message || '操作失败' });
          input.focus();
        }
      } finally {
        subviewBusy = false;
      }
      return;
    }

    recordMru(item);
    if (typeof item.subview === 'function') {
      pushSubview(item.subview(), { standalone: false });
      return;
    }
    executed = true;
    dialog.close();
    item.run?.();
  }

  function open({ tab } = {}) {
    if (dialog.open) {
      if (subview) cleanupSubview({ cancelled: true });
    } else {
      executed = false;
      dialog.showModal();
      input.setAttribute('aria-expanded', 'true');
    }
    activeTab = tab && tabs.some((t) => t.id === tab)
      ? tab
      : (defaultTab || (tabs[0]?.id ?? 'all'));
    ignoreHover = false;
    input.value = '';
    selectedIndex = 0;
    setBanner(null);
    renderTabs();
    syncChrome();
    render();
    input.focus();
  }

  function openSubview(spec) {
    if (!spec) return;
    if (!dialog.open) {
      executed = false;
      dialog.showModal();
      input.setAttribute('aria-expanded', 'true');
    }
    renderTabs();
    pushSubview(spec, { standalone: true });
  }

  function close() {
    if (subviewBusy) return;
    if (dialog.open) dialog.close();
  }

  crumbEl?.addEventListener('click', () => {
    popSubview();
  });

  input.addEventListener('input', () => {
    selectedIndex = 0;
    ignoreHover = false;
    if (subview && typeof subview.onInputChange === 'function') {
      subview.onInputChange(input.value, { setBanner });
    }
    render();
  });

  input.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      if (!subview) {
        cycleTab(event.shiftKey ? -1 : 1);
      }
      return;
    }
    if (event.key === 'Backspace' && !input.value && subview && !subview.standalone) {
      event.preventDefault();
      popSubview();
      return;
    }
    if (event.key === 'Escape' && subview) {
      if (subviewBusy) {
        event.preventDefault();
        return;
      }
      if (!subview.standalone) {
        event.preventDefault();
        event.stopPropagation();
        popSubview();
        return;
      }
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (visibleItems.length && !subviewBusy) {
        ignoreHover = true;
        selectedIndex = (selectedIndex + 1) % visibleItems.length;
        syncSelection(true);
        notifyHighlight();
      }
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (visibleItems.length && !subviewBusy) {
        ignoreHover = true;
        selectedIndex = (selectedIndex - 1 + visibleItems.length) % visibleItems.length;
        syncSelection(true);
        notifyHighlight();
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
      if (selectedIndex >= 0) execute(selectedIndex);
    }
  });

  dialog.addEventListener('cancel', (event) => {
    if (subviewBusy) {
      event.preventDefault();
      return;
    }
    if (subview && !subview.standalone) {
      event.preventDefault();
      popSubview();
    }
  });

  closeBtn.addEventListener('click', close);
  dialog.addEventListener('close', () => {
    if (subview) cleanupSubview({ cancelled: true });
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
    onClose?.({ executed });
  });

  return {
    open,
    openSubview,
    pushSubview: (spec) => pushSubview(spec, { standalone: false }),
    popSubview,
    close,
    isOpen: () => dialog.open,
  };
}
