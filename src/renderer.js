const $ = (id) => document.getElementById(id);
const motionPreference = matchMedia('(prefers-reduced-motion: reduce)');
const canvas = $('motion-canvas');
const context = canvas.getContext('2d');
const speeds = [.5, 1, 1.5, 2];
const inputEventLimit = 64 * 1024;
const outputAckWatermark = 64 * 1024;
const presetButtons = new Map();
const speedButtons = new Map();
let phaseButtons = [];
let preset = presets.find(({ id }) => localStorage.getItem('motion-preset') === id) || presets[0];
let speed = Number(localStorage.getItem('motion-speed'));
if (!speeds.includes(speed)) speed = 1;
let elapsed = 0;
let phase = -1;
let previousTime;
let frame;
let lastPaint = 0;
let playing = !motionPreference.matches;
let availability;
let availabilityPending;

function textSpan(className, text) {
  const span = document.createElement('span');
  span.className = className;
  span.textContent = text;
  return span;
}

function button(text, onClick) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = text;
  element.addEventListener('click', onClick);
  return element;
}

for (const item of presets) {
  const entry = button('', () => selectPreset(item));
  entry.className = 'preset';
  entry.style.setProperty('--preset-color', item.color);
  const mark = textSpan('preset-mark', item.mark);
  mark.setAttribute('aria-hidden', 'true');
  const name = textSpan('preset-text', '');
  name.append(textSpan('preset-name', item.name), textSpan('preset-effect', item.effect));
  entry.append(mark, name);
  presetButtons.set(item.id, entry);
  $('presets').append(entry);
}

for (const rate of speeds) {
  const entry = button(`${rate}×`, () => {
    speed = rate;
    localStorage.setItem('motion-speed', String(rate));
    showSpeed();
  });
  speedButtons.set(rate, entry);
  $('speeds').append(entry);
}

function showSpeed() {
  for (const [rate, entry] of speedButtons) entry.setAttribute('aria-pressed', String(rate === speed));
}

function showAvailability() {
  const installed = availability?.[preset.id];
  $('run-cli').disabled = !installed;
  $('availability').textContent = installed ? `已检测到 ${preset.command}` :
    availability ? `未检测到 ${preset.command}` : '正在检测 CLI…';
}

function refreshAvailability() {
  if (availabilityPending) return availabilityPending;
  availabilityPending = window.motion.availability().then((result) => {
    availability = result;
  }).catch(() => {
    availability = {};
  }).finally(() => {
    availabilityPending = undefined;
    showAvailability();
  });
  return availabilityPending;
}

function selectPreset(item) {
  preset = item;
  elapsed = 0;
  previousTime = undefined;
  phase = -1;
  localStorage.setItem('motion-preset', item.id);
  document.documentElement.style.setProperty('--accent', item.color);
  document.documentElement.style.setProperty('--accent-rgb', item.rgb.join(', '));
  for (const [id, entry] of presetButtons) entry.setAttribute('aria-pressed', String(id === item.id));
  $('preset-title').textContent = item.name;
  $('preset-description').textContent = item.description;
  $('run-label').textContent = `运行 ${item.name}`;
  $('preview-filename').textContent = `${item.command}.motion`;
  $('effect-title').textContent = `${item.effect} · 原创预览`;
  phaseButtons = item.phases.map((step) => {
    const entry = button('', () => {
      elapsed = step.start;
      previousTime = undefined;
      draw();
    });
    const symbol = textSpan('phase-symbol', step.symbol);
    symbol.setAttribute('aria-hidden', 'true');
    entry.append(symbol, textSpan('', step.label));
    return entry;
  });
  $('phases').replaceChildren(...phaseButtons);
  showAvailability();
  draw();
}

function draw() {
  const nextPhase = preset.phases.findLastIndex(({ start }) => start <= elapsed);
  if (phase !== nextPhase) {
    phase = nextPhase;
    const step = preset.phases[phase];
    $('phase-title').textContent = step.label;
    $('phase-symbol').textContent = step.symbol;
    $('phase-detail').textContent = step.detail;
    phaseButtons.forEach((entry, index) => entry.setAttribute('aria-current', index === phase ? 'step' : 'false'));
  }
  const stamp = `${(elapsed / 1000).toFixed(1)} / ${(loopDuration / 1000).toFixed(1)} s`;
  if ($('timestamp').textContent !== stamp) $('timestamp').textContent = stamp;
  $('time-fill').style.transform = `scaleX(${elapsed / loopDuration})`;
  if (!canvas.clientWidth || !canvas.clientHeight) return;

  const scale = Math.min(canvas.width / 414, canvas.height / 280);
  context.resetTransform();
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.translate(canvas.width / 2, canvas.height * .44);
  context.scale(scale, scale);
  preset.draw(context, elapsed / 1000, phase, preset.rgb);
}

function tick(time) {
  frame = undefined;
  if (previousTime !== undefined) elapsed = (elapsed + (time - previousTime) * speed) % loopDuration;
  previousTime = time;
  if (time - lastPaint >= 1000 / 45) {
    draw();
    lastPaint = time;
  }
  frame = requestAnimationFrame(tick);
}

function syncAnimation() {
  if (playing && !$('gallery').hidden && !document.hidden) {
    frame ??= requestAnimationFrame(tick);
    return;
  }
  cancelAnimationFrame(frame);
  frame = previousTime = undefined;
}

function setPlaying(value) {
  playing = value;
  $('play-state').textContent = playing ? '播放中' : '已暂停';
  $('play-state').parentElement.toggleAttribute('data-paused', !playing);
  $('play-icon').toggleAttribute('data-paused', !playing);
  $('play-label').textContent = playing ? '暂停' : '播放';
  syncAnimation();
}

new ResizeObserver(() => {
  if (!canvas.clientWidth || !canvas.clientHeight) return;
  canvas.width = Math.round(canvas.clientWidth * devicePixelRatio);
  canvas.height = Math.round(canvas.clientHeight * devicePixelRatio);
  draw();
}).observe(canvas);

$('toggle-play').addEventListener('click', () => setPlaying(!playing));
$('replay').addEventListener('click', () => {
  elapsed = 0;
  previousTime = undefined;
  draw();
  setPlaying(true);
});
motionPreference.addEventListener('change', ({ matches }) => { if (matches) setPlaying(false); });
document.addEventListener('visibilitychange', syncAnimation);

// Terminal sessions stay alive while the animation library is open.
const sessions = new Map();
let sessionCounter = 0;
let active;

function sendInput(session, data) {
  if (data.length > inputEventLimit) {
    setStatus(`单次输入超过 ${inputEventLimit.toLocaleString('zh-CN')} 个字符，请分段粘贴。`);
    return;
  }
  window.motion.input(session.id, data);
}

function acknowledgeOutput(session, force = false) {
  const pendingAck = session.acknowledgedOutput - session.acknowledgedToMain;
  if (!pendingAck || (!force && pendingAck < outputAckWatermark)) return;
  window.motion.acknowledgeOutput(session.id, session.acknowledgedOutput);
  session.acknowledgedToMain = session.acknowledgedOutput;
}

function pumpOutput(session) {
  if (session.writing || session.disposed || sessions.get(session.id) !== session) return;
  const next = session.outputQueue.shift();
  if (!next) {
    acknowledgeOutput(session, true);
    return;
  }
  session.writing = true;
  session.terminal.write(next.data, () => {
    if (session.disposed) return;
    session.writing = false;
    session.acknowledgedOutput += next.bytes;
    acknowledgeOutput(session);
    pumpOutput(session);
  });
}

function setView(terminalVisible) {
  $('gallery-view').setAttribute('aria-pressed', String(!terminalVisible));
  $('terminal-view').setAttribute('aria-pressed', String(terminalVisible));
  $('gallery').hidden = terminalVisible;
  $('terminal').hidden = !terminalVisible;
  syncAnimation();
}

function setStatus(message = '') {
  $('terminal-status').textContent = message;
  $('terminal-status').hidden = !message;
}

function selectSession(session) {
  active = session;
  for (const current of sessions.values()) {
    current.pane.hidden = current !== session;
    current.tab.setAttribute('aria-pressed', String(current === session));
  }
  $('terminal-empty').hidden = Boolean(session);
  $('new-shell').disabled = sessions.size >= 8;
  setStatus(session?.status);
  if (session) {
    session.fit.fit();
    session.terminal.focus();
  }
}

function removeSession(session) {
  session.disposed = true;
  session.outputQueue.length = 0;
  window.motion.close(session.id);
  sessions.delete(session.id);
  session.terminal.dispose();
  session.pane.remove();
  session.tab.parentElement.remove();
  selectSession(session === active ? Array.from(sessions.values()).at(-1) : active);
  if (!active) $('new-shell').focus();
}

async function openSession(target, title) {
  setView(true);
  const existing = target !== 'shell' && Array.from(sessions.values()).find((session) =>
    session.target === target && !session.ended,
  );
  if (existing) {
    selectSession(existing);
    return;
  }
  if (sessions.size >= 8) {
    setStatus('最多可同时打开 8 个终端。');
    return;
  }

  const id = ++sessionCounter;
  const pane = document.createElement('div');
  pane.className = 'terminal-pane';
  $('terminals').append(pane);

  const terminal = new Terminal({
    cursorBlink: !motionPreference.matches,
    fontFamily: 'Cascadia Mono, Consolas, Microsoft YaHei UI, monospace',
    fontSize: 14,
    scrollback: 2500,
    theme: { background: '#0d1315', foreground: '#ebf2f0', cursor: '#9aefd1', selectionBackground: '#344b49' },
    windowsPty: { backend: 'conpty' },
  });
  const fit = new FitAddon.FitAddon();
  terminal.loadAddon(fit);
  terminal.open(pane);

  const wrapper = document.createElement('div');
  wrapper.className = 'session-tab';
  const tab = button(title, () => selectSession(session));
  const close = button('×', () => removeSession(session));
  close.className = 'close';
  close.disabled = true;
  close.setAttribute('aria-label', `关闭 ${title} 会话`);
  wrapper.append(tab, close);
  $('session-list').append(wrapper);

  const session = {
    id, target, pane, tab, terminal, fit, status: '正在启动终端…',
    outputQueue: [], writing: false, disposed: false,
    acknowledgedOutput: 0, acknowledgedToMain: 0,
  };
  sessions.set(id, session);
  selectSession(session);

  terminal.onData((data) => sendInput(session, data));
  terminal.onResize(({ cols, rows }) => window.motion.resize(id, cols, rows));
  let result;
  try {
    result = await window.motion.start({ id, target, cols: terminal.cols, rows: terminal.rows });
  } catch {
    result = { error: '终端服务暂时不可用。' };
  }
  close.disabled = false;
  if (!session.ended) session.status = result.error || '';
  if (result.error) session.ended = terminal.options.disableStdin = true;
  if (session === active) setStatus(session.status);
}

window.motion.onData((id, data, bytes) => {
  const session = sessions.get(id);
  if (!session || session.disposed) return;
  session.outputQueue.push({ data, bytes });
  pumpOutput(session);
});
window.motion.onExit((id, code) => {
  const session = sessions.get(id);
  if (!session) return;
  session.ended = session.terminal.options.disableStdin = true;
  session.status = `进程已退出 · ${code}`;
  if (session === active) setStatus(session.status);
});

new ResizeObserver(() => {
  if (!$('terminal').hidden) active?.fit.fit();
}).observe($('terminals'));

$('gallery-view').addEventListener('click', () => {
  setView(false);
  refreshAvailability();
});
$('terminal-view').addEventListener('click', () => {
  setView(true);
  if (active) selectSession(active);
  else openSession('shell', 'PowerShell');
});
$('new-shell').addEventListener('click', () => openSession('shell', 'PowerShell'));
$('run-cli').addEventListener('click', () => openSession(preset.id, preset.name));

selectPreset(preset);
showSpeed();
setPlaying(playing);
refreshAvailability();
