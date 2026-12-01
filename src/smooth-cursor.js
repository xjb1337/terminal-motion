(() => {
  function createSmoothCursor(session, getConfig) {
    const pane = session.pane;
    const terminal = session.terminal;
    const overlay = document.createElement('div');
    overlay.className = 'smooth-cursor-layer';
    overlay.setAttribute('aria-hidden', 'true');

    const caret = document.createElement('div');
    caret.className = 'smooth-cursor-caret';
    overlay.append(caret);

    let mounted = false;
    let disposed = false;
    let rafId = null;
    let lastCol = -1;
    let lastRow = -1;
    let lastScrollY = -1;
    let hasFocus = false;
    let blinkTimer = null;
    let blinkOn = true;

    function ensureMounted() {
      if (mounted || disposed) return;
      const screen = pane.querySelector('.xterm-screen');
      if (!screen) return;
      screen.append(overlay);
      mounted = true;
    }

    function stopBlink() {
      clearInterval(blinkTimer);
      blinkTimer = null;
      blinkOn = true;
      // Visibility is driven by the data attribute; clear it so the caret is not left dimmed.
      caret.dataset.blinkOff = 'false';
    }

    function resetBlink(cfg) {
      stopBlink();
      if (!hasFocus || !cfg.smooth || !cfg.blink) return;
      blinkOn = true;
      caret.dataset.blinkOff = 'false';
      blinkTimer = setInterval(() => {
        blinkOn = !blinkOn;
        caret.dataset.blinkOff = String(!blinkOn);
      }, 540);
    }

    function measureCell() {
      const dims = terminal?._core?._renderService?.dimensions?.css?.cell;
      if (dims && dims.width > 0 && dims.height > 0) {
        return { width: dims.width, height: dims.height };
      }
      const screen = pane.querySelector('.xterm-screen');
      if (screen && terminal.cols > 0 && terminal.rows > 0) {
        const rect = screen.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return { width: rect.width / terminal.cols, height: rect.height / terminal.rows };
        }
      }
      return null;
    }

    function sync(forceSnap = false) {
      rafId = null;
      if (disposed) return;
      const cfg = getConfig();
      const activeSmooth = Boolean(cfg.smooth && !cfg.reducedMotion);
      pane.dataset.smoothCursor = activeSmooth ? 'active' : 'off';

      if (!activeSmooth) {
        overlay.hidden = true;
        stopBlink();
        return;
      }

      ensureMounted();
      if (!mounted) return;

      const buf = terminal?.buffer?.active;
      const cell = measureCell();
      if (!buf || !cell || pane.hidden) {
        overlay.hidden = true;
        return;
      }

      // Hide overlay when viewport is scrolled away from cursor line or terminal is scrolled up
      const cursorAbsY = buf.baseY + buf.cursorY;
      const screenY = cursorAbsY - buf.viewportY;
      if (screenY < 0 || screenY >= terminal.rows) {
        overlay.hidden = true;
        return;
      }

      // Respect DECTCEM (cursor hidden by TUI apps like Claude/Codex full-screen spinners)
      const cursorHidden = Boolean(terminal?._core?.coreService?.isCursorHidden);
      if (cursorHidden) {
        overlay.hidden = true;
        return;
      }

      const col = Math.max(0, Math.min(terminal.cols - 1, buf.cursorX));
      const x = Math.round(col * cell.width * 10) / 10;
      const y = Math.round(screenY * cell.height * 10) / 10;

      const jumpDistance = lastCol < 0
        ? Infinity
        : Math.abs(col - lastCol) + Math.abs(screenY - lastRow) * 6;
      const scrolled = lastScrollY !== buf.viewportY;
      const snap = forceSnap || scrolled || jumpDistance > 28 || Math.abs(screenY - lastRow) > 3;

      caret.dataset.style = cfg.style || 'block';
      caret.dataset.focused = String(hasFocus);
      caret.style.setProperty('--cursor-w', `${Math.max(2, Math.round(cell.width))}px`);
      caret.style.setProperty('--cursor-h', `${Math.max(10, Math.round(cell.height))}px`);
      caret.style.setProperty('--cursor-color', cfg.color || '#7cb7ff');
      caret.classList.toggle('no-transition', snap);
      caret.style.transform = `translate3d(${x}px, ${y}px, 0)`;

      overlay.hidden = false;
      if (snap) {
        void caret.offsetWidth;
        caret.classList.remove('no-transition');
      }

      if (col !== lastCol || screenY !== lastRow) {
        resetBlink(cfg);
      }
      lastCol = col;
      lastRow = screenY;
      lastScrollY = buf.viewportY;
    }

    function schedule(forceSnap = false) {
      if (disposed) return;
      if (forceSnap) {
        if (rafId) cancelAnimationFrame(rafId);
        sync(true);
        return;
      }
      if (!rafId) {
        rafId = requestAnimationFrame(() => sync(false));
      }
    }

    const disposables = [
      terminal.onCursorMove(() => schedule(false)),
      terminal.onRender(() => schedule(false)),
      terminal.onResize(() => schedule(true)),
      terminal.onScroll(() => schedule(true)),
    ];

    const textarea = pane.querySelector('.xterm-helper-textarea');
    const onFocus = () => {
      hasFocus = true;
      resetBlink(getConfig());
      schedule(true);
    };
    const onBlur = () => {
      hasFocus = false;
      stopBlink();
      caret.dataset.focused = 'false';
      caret.dataset.blinkOff = 'false';
    };
    textarea?.addEventListener('focus', onFocus);
    textarea?.addEventListener('blur', onBlur);
    hasFocus = document.activeElement === textarea;

    schedule(true);

    return {
      refresh(forceSnap = true) {
        resetBlink(getConfig());
        schedule(forceSnap);
      },
      dispose() {
        disposed = true;
        if (rafId) cancelAnimationFrame(rafId);
        stopBlink();
        for (const d of disposables) {
          try { d.dispose(); } catch {}
        }
        textarea?.removeEventListener('focus', onFocus);
        textarea?.removeEventListener('blur', onBlur);
        overlay.remove();
        delete pane.dataset.smoothCursor;
      },
    };
  }

  window.createSmoothCursor = createSmoothCursor;
})();
