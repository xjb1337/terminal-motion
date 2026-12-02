let projectParent = '';
let releaseData = {};
const checkedCliIds = new Set();
let projectOpSeq = 0;

async function workspaceAction(action, args) {
  const result = await window.motion.workspace(action, args);
  if (result.error) throw Error(result.error);
  return result.value;
}

function resetVersionChecks(ids) {
  if (Array.isArray(ids) && ids.length) {
    for (const id of ids) {
      checkedCliIds.delete(id);
      delete releaseData[id];
    }
  } else {
    checkedCliIds.clear();
    releaseData = {};
  }
}

function availableUpdate(item) {
  const latest = releaseData[item.id];
  const installed = item.version?.match(/\b(\d+\.\d+\.\d+)\b/)?.[1];
  if (!latest || !installed) return '';
  const local = installed.split('.').map(Number);
  const remote = latest.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if (remote[i] !== local[i]) return remote[i] > local[i] ? latest : '';
  }
  return '';
}

function maintenanceButton(item) {
  const running = [...sessions.values()].find(
    (session) => session.cliId === item.id && session.operation && !session.ended,
  );
  const baseLabel = item.installed ? '更新' : '安装';
  const label = running ? (item.installed ? '更新中…' : '安装中…') : baseLabel;
  const btn = button(label, () => {
    const live = [...sessions.values()].find(
      (session) => session.cliId === item.id && session.operation && !session.ended,
    );
    if (live) {
      setView('terminal');
      selectSession(live);
      return;
    }
    if (sessions.size >= maxSessions) {
      setView('terminal');
      setTransientStatus(`最多可同时打开 ${maxSessions} 个终端，请先关闭一个标签。`);
      return;
    }
    const dialog = $('maintenance-dialog');
    if (dialog.open) return;
    const current = item.installed ? '当前版本 ' + (item.version || '未知') : '本机尚未检测到此 CLI';
    $('maintenance-heading').textContent = baseLabel + ' ' + item.name;
    $('maintenance-version').textContent = current + (releaseData[item.id] ? ' · 公开版 ' + releaseData[item.id] : '');
    $('maintenance-command').textContent = item.installed ? item.updateCommand : item.installCommand;
    $('maintenance-confirm').textContent = '确认' + baseLabel;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => {
      if (dialog.returnValue !== 'confirm') return;
      openSession('maintenance', baseLabel + ' ' + item.name, {
        cliId: item.id,
        operation: item.installed ? 'update' : 'install',
        cwd: homeDir,
      });
    }, { once: true });
    dialog.showModal();
  });
  btn.className = 'button ' + (item.installed ? 'secondary' : 'primary') + ' compact';
  return btn;
}

function renderVersionList() {
  const list = $('versions-list');
  if (!list) return;
  list.replaceChildren();
  for (const item of catalog) {
    const next = availableUpdate(item);
    const status = next ? '有新版 ' + next : !Object.hasOwn(releaseData, item.id) ? '正在检查…'
      : !releaseData[item.id] ? '公开版本暂不可用' : '公开版 ' + releaseData[item.id];
    const row = document.createElement('div');
    row.className = 'version-row';
    row.append(textSpan('', item.name), textSpan('mono', item.installed ? item.version || '本机版本未知' : '未安装'));
    if (item.installed) row.append(textSpan(next ? 'new-version' : '', status));
    row.append(maintenanceButton(item));
    list.append(row);
  }
  if (!list.childElementCount) list.textContent = catalogState === 'loading' ? '正在检测…' : 'CLI 目录暂不可用';
}

async function checkPublicVersions(force = false) {
  if (force) resetVersionChecks();
  const ids = catalog.filter((item) => item.installed && !checkedCliIds.has(item.id)).map((item) => item.id);
  if (!ids.length) return;
  ids.forEach((id) => checkedCliIds.add(id));
  try {
    Object.assign(releaseData, await workspaceAction('versions', { ids }));
  } catch {
    ids.forEach((id) => { releaseData[id] = null; });
  }
  renderLaunchpad();
  renderEmptyStateActions();
  renderVersionList();
}

let resourceRequest = 0;

function findSendTargetSession(cliId) {
  if (active && !active.ended && !active.disposed && (!cliId || active.target === cliId)) {
    return active;
  }
  if (cliId) {
    const matching = [...sessions.values()].findLast((s) => s.target === cliId && !s.ended && !s.disposed);
    if (matching) return matching;
  }
  if (active && !active.ended && !active.disposed) return active;
  return null;
}

function commandCopies(container, commands, { cliId = '', closeDialogId = '' } = {}) {
  if (!container) return;
  container.replaceChildren();
  const targetSession = findSendTargetSession(cliId);
  for (const command of commands) {
    if (targetSession) {
      const sendBtn = button('发送 ' + command, () => {
        if (closeDialogId) {
          const dlg = $(closeDialogId);
          if (dlg?.open) dlg.close();
        }
        setView('terminal');
        selectSession(targetSession);
        sendInput(targetSession, command + '\r');
        targetSession.terminal.focus();
      });
      sendBtn.className = 'button primary mini pill-cmd';
      sendBtn.title = `直接发送到 ${targetSession.title}`;
      container.append(sendBtn);
    }

    let copyTimer = null;
    const copy = button('复制 ' + command, async () => {
      clearTimeout(copyTimer);
      try {
        await navigator.clipboard.writeText(command);
        copy.textContent = '已复制';
      } catch {
        copy.textContent = '复制失败';
      }
      copyTimer = setTimeout(() => {
        copy.textContent = '复制 ' + command;
      }, 1500);
    });
    copy.className = 'button secondary mini pill-cmd';
    container.append(copy);
  }
}

async function renderProjectResources() {
  const request = ++resourceRequest;
  const cwd = activeProject || homeDir;
  const cliSelect = $('resource-cli');
  const cli = cliSelect ? cliSelect.value : 'antigravity';
  const cmdsMap = {
    pi: ['/mcp'],
    claude: ['/mcp', '/skills', '/memory'],
    codex: ['/mcp', '/status'],
    gemini: ['/mcp', '/memory'],
    opencode: ['/mcp'],
    antigravity: ['/skills', '/plugin', '/mcp'],
  };
  const cmds = cmdsMap[cli] || ['/mcp'];
  commandCopies($('resource-commands'), cmds, { cliId: cli });
  if ($('settings-project')) $('settings-project').textContent = cwd || '尚未选择项目';
  const nativeNote = $('resource-native');
  if (nativeNote) {
    nativeNote.textContent = cli === 'antigravity'
      ? '会话内输入 /skills、/plugin 或 /mcp 查看实际加载项。'
      : '会话内输入 /mcp 或对应斜杠命令查看实际加载项。';
  }
  const list = $('resource-list');
  if (!list) return;
  list.textContent = '正在读取…';
  try {
    const { groups, notices } = await workspaceAction('resources', { cwd, cli });
    if (request !== resourceRequest) return;
    list.replaceChildren();
    for (const [type, entries] of Object.entries(groups)) {
      const group = document.createElement('details');
      group.open = entries.length > 0;
      const heading = document.createElement('summary');
      heading.textContent = type + ' · ' + entries.length;
      group.append(heading, textSpan('resource-values', entries.length ? entries.join('\n') : '未发现项目条目'));
      list.append(group);
    }
    for (const notice of notices) list.append(textSpan('resource-values', notice));
  } catch (err) {
    if (request === resourceRequest) list.textContent = err.message;
  }
}

function extractRepoNameFromGitUrl(rawUrl) {
  const trimmed = (rawUrl || '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  // HTTPS / SSH URLs: https://host/org/repo(.git) or ssh://git@host/org/repo(.git)
  const urlMatch = trimmed.match(/^(?:https|ssh):\/\/[^/\s]+\/.+\/([^/\s]+?)(?:\.git)?$/i);
  if (urlMatch) return urlMatch[1];
  // SCP-style SSH: git@host:org/repo(.git)
  const scpMatch = trimmed.match(/^[a-zA-Z0-9._-]+@[^:\s]+:(?:.+\/)?([^/\s:]+?)(?:\.git)?$/);
  if (scpMatch) return scpMatch[1];
  return '';
}

function isValidGitCloneUrl(rawUrl) {
  const url = (rawUrl || '').trim();
  if (!url || url.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(url)) return false;
  if (/^file:/i.test(url)) return false;
  return /^(?:https|ssh):\/\/[^/\s]+\/\S+/i.test(url)
    || /^[a-zA-Z0-9._-]+@[^:\s]+:\S+/.test(url);
}

function openProjectDialog(mode = 'init') {
  const resolvedMode = mode === 'clone' ? 'clone' : 'init';
  $('project-form').reset();
  delete $('project-name').dataset.edited;
  $('project-mode').value = resolvedMode;
  $('project-mode').onchange();
  $('project-error').textContent = '';
  delete $('project-error').dataset.tone;
  projectParent = localStorage.getItem('motion-project-parent') || '';
  $('project-parent').textContent = projectParent || '选择父目录';
  $('project-dialog').showModal();
  $(resolvedMode === 'clone' ? 'project-url' : 'project-name').focus();
}

function getEffortLevelsForCli(cliId) {
  if (cliId === 'pi') return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (cliId === 'antigravity') return ['low', 'medium', 'high', 'xhigh', 'max'];
  if (cliId === 'codex') return ['low', 'medium', 'high', 'xhigh'];
  return [];
}

async function chooseLaunch(target, cwd, defaults = {}) {
  const dialog = $('launch-dialog');
  if (dialog.open) return null;
  const cliInfo = target ? getCliById(target) : null;
  const isCliTarget = Boolean(target && target !== 'shell' && target !== 'maintenance');
  const effortLevels = isCliTarget ? getEffortLevelsForCli(target) : [];
  const savedPref = isCliTarget ? (window.MotionSettings?.getCliPref?.(target) || {}) : {};
  $('launch-heading').textContent = target ? '配置并启动 ' + (cliInfo?.name || target) : '切换项目分支';
  $('launch-model').parentElement.hidden = !isCliTarget;
  $('launch-effort').parentElement.hidden = !effortLevels.length;
  if ($('launch-extra-args')) $('launch-extra-args').parentElement.hidden = !isCliTarget;
  if ($('launch-context')) $('launch-context').hidden = !isCliTarget;
  $('launch-submit').textContent = target ? '启动终端' : '使用此分支';
  $('launch-cwd').textContent = cwd;
  const errorEl = $('launch-error');
  errorEl.textContent = '';
  delete errorEl.dataset.tone;

  const branch = $('launch-branch');
  branch.disabled = true;
  branch.replaceChildren(new Option('正在读取分支…', ''));
  const effort = $('launch-effort');
  effort.replaceChildren(new Option('使用 CLI 默认值', ''));
  if (isCliTarget) {
    effortLevels.forEach((level) => effort.add(new Option(level, level)));
    effort.value = effortLevels.length ? (defaults.effort ?? savedPref.effort ?? '') : '';
    $('launch-model').value = defaults.model ?? savedPref.model ?? '';
    if ($('launch-extra-args')) {
      const defArgs = Array.isArray(defaults.extraArgs) ? defaults.extraArgs.join(' ') : (defaults.extraArgs ?? savedPref.extraArgs ?? '');
      $('launch-extra-args').value = defArgs;
    }
  } else {
    effort.value = '';
    $('launch-model').value = '';
    if ($('launch-extra-args')) $('launch-extra-args').value = '';
  }
  // Never block launch submit while branches are loading
  $('launch-submit').disabled = false;
  dialog.showModal();
  if (isCliTarget) $('launch-model').focus();
  else $('launch-submit').focus();

  let choice = null;
  let original = '';
  let branchSwitchWarned = false;
  const lifetime = new AbortController();
  const done = new Promise((resolve) => dialog.addEventListener('close', () => {
    lifetime.abort();
    resolve(choice);
  }, { once: true }));

  const runningInSameCwd = () => [...sessions.values()].filter(
    (s) => !s.ended && !s.disposed && normalizeKey(s.cwd) === normalizeKey(cwd),
  );

  branch.addEventListener('change', () => {
    branchSwitchWarned = false;
    if (branch.value && branch.value !== original) {
      const activeCount = runningInSameCwd().length;
      if (activeCount > 0) {
        errorEl.textContent = `注意：当前目录还有 ${activeCount} 个运行中的会话，切换分支会直接影响其工作树。`;
        errorEl.dataset.tone = 'warning';
        return;
      }
    }
    if (errorEl.dataset.tone === 'warning') {
      errorEl.textContent = '';
      delete errorEl.dataset.tone;
    }
  }, { signal: lifetime.signal });

  workspaceAction('branches', { cwd }).then((info) => {
    if (lifetime.signal.aborted) return;
    branch.disabled = false;
    branch.replaceChildren();
    if (!info.current) branch.add(new Option('保持当前提交', ''));
    for (const name of info.local) branch.add(new Option(name, 'local:' + name));
    for (const name of info.remote) {
      if (!info.local.includes(name.slice(name.indexOf('/') + 1))) {
        branch.add(new Option(name + '（远端跟踪）', 'remote:' + name));
      }
    }
    original = info.current ? 'local:' + info.current : '';
    branch.value = original;
  }).catch((err) => {
    if (lifetime.signal.aborted) return;
    const notGit = /not a git repository/i.test(err.message);
    branch.replaceChildren(new Option(notGit ? '非 Git 目录（跳过分支）' : '使用当前目录', ''));
    branch.disabled = notGit;
    if (!notGit) {
      errorEl.textContent = err.message;
      delete errorEl.dataset.tone;
    }
  });

  $('launch-form').addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.target.tagName === 'SELECT')) {
      event.preventDefault();
      $('launch-form').requestSubmit();
    }
  }, { signal: lifetime.signal });

  $('launch-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = $('launch-submit');
    if (submit.disabled) return;
    const model = isCliTarget ? $('launch-model').value.trim() : '';
    if (isCliTarget && model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) {
      errorEl.textContent = '请输入 CLI 支持的模型 ID。';
      delete errorEl.dataset.tone;
      return;
    }
    const extraRaw = isCliTarget && $('launch-extra-args') ? $('launch-extra-args').value.trim() : '';
    const extraArgs = window.MotionSettings?.parseExtraArgs?.(extraRaw) || [];
    const wantsSwitch = Boolean(branch.value && branch.value !== original && !branch.disabled);
    if (wantsSwitch && !branchSwitchWarned) {
      const activeCount = runningInSameCwd().length;
      if (activeCount > 0) {
        branchSwitchWarned = true;
        errorEl.textContent = `当前目录有 ${activeCount} 个运行中会话，再次点击“${submit.textContent}”确认切换分支。`;
        errorEl.dataset.tone = 'warning';
        return;
      }
    }
    const strength = effortLevels.length ? effort.value : '';
    submit.disabled = true;
    dialog.dataset.busy = 'true';
    try {
      if (wantsSwitch) {
        const switched = await workspaceAction('switch', { cwd, ref: branch.value });
        gitBranches[normalizeKey(cwd)] = gitBranches[cwd] = switched;
        syncProjectHeaders();
        renderProjectTree();
        window.WorkspaceDrawer?.onContextChanged?.();
        if (window.WorkspaceDrawer?.isOpen?.()) {
          window.WorkspaceDrawer.refresh?.({ silent: true });
        }
      }
      choice = isCliTarget ? { model, effort: strength, extraArgs } : {};
      if (isCliTarget) {
        window.MotionSettings?.setCliPref?.(target, { model, effort: strength, extraArgs: extraRaw });
      }
      dialog.close();
    } catch (err) {
      errorEl.textContent = err.message;
      delete errorEl.dataset.tone;
    } finally {
      submit.disabled = false;
      delete dialog.dataset.busy;
    }
  }, { signal: lifetime.signal });
  return done;
}

let detectedEditors = [];
let recordingShortcutId = null;
let recordingShortcutListener = null;

const SCROLLBACK_OPTIONS = [
  { id: '2000', label: '2K' },
  { id: '4000', label: '4K' },
  { id: '10000', label: '10K' },
  { id: '30000', label: '30K' },
];

const RESTORE_SESSION_OPTIONS = [
  { id: 'lazy', label: '自动恢复' },
  { id: 'off', label: '不恢复' },
];

async function refreshDetectedEditors() {
  if (!window.motion?.editors) return;
  try {
    const res = await window.motion.editors();
    if (Array.isArray(res?.editors)) {
      detectedEditors = res.editors;
      renderDefaultEditorSelect();
    }
  } catch { /* ignore */ }
}

function getPreferredEditorInfo() {
  const pref = window.MotionSettings?.get?.('defaultEditor') || 'auto';
  if (pref && pref !== 'auto') {
    const found = detectedEditors.find((e) => e.id === pref);
    if (found) return found;
  }
  return detectedEditors[0] || null;
}

function renderDefaultEditorSelect() {
  const sel = $('setting-default-editor');
  if (!sel) return;
  const saved = window.MotionSettings?.get?.('defaultEditor') || 'auto';
  sel.replaceChildren();
  const autoLabel = detectedEditors.length
    ? `自动选择（当前：${detectedEditors[0].name}）`
    : '自动探测（未检测到常见编辑器）';
  sel.add(new Option(autoLabel, 'auto'));
  for (const ed of detectedEditors) {
    sel.add(new Option(`${ed.name} (${ed.command})`, ed.id));
  }
  if (saved !== 'auto' && !detectedEditors.some((e) => e.id === saved)) {
    sel.add(new Option(`${saved}（未检测到）`, saved));
  }
  sel.value = saved;
}

function renderDefaultShellSelect() {
  const sel = $('setting-default-shell');
  if (!sel) return;
  const saved = window.MotionSettings?.get?.('defaultShell') || '';
  sel.replaceChildren();
  const autoLabel = availableShells.length
    ? `自动（${availableShells[0].label}）`
    : '自动选择首个可用 Shell';
  sel.add(new Option(autoLabel, ''));
  for (const sh of availableShells) {
    sel.add(new Option(sh.label, sh.id));
  }
  sel.value = saved;
}

function renderCliPrefsSection() {
  const container = $('cli-prefs-list');
  if (!container) return;
  container.replaceChildren();
  const items = catalog.length ? catalog : [
    { id: 'pi', name: 'Pi', color: '#9aefd1' },
    { id: 'antigravity', name: 'Antigravity', color: '#b9b5ff' },
    { id: 'claude', name: 'Claude Code', color: '#e8a882' },
    { id: 'codex', name: 'Codex', color: '#f2c88e' },
    { id: 'gemini', name: 'Gemini CLI', color: '#8ec5ff' },
    { id: 'opencode', name: 'OpenCode', color: '#7ee7a8' },
  ];

  for (const item of items) {
    const pref = window.MotionSettings?.getCliPref?.(item.id) || { model: '', effort: '', extraArgs: '' };
    const effortLevels = getEffortLevelsForCli(item.id);

    const card = document.createElement('div');
    card.className = 'cli-pref-card';
    card.dataset.searchText = `${item.name} ${item.id} cli model effort args 模型 参数`;

    const head = document.createElement('div');
    head.className = 'cli-pref-head';
    const idWrap = document.createElement('div');
    idWrap.className = 'cli-pref-identity';
    if (window.MotionIcons) {
      idWrap.append(window.MotionIcons.createBrandBadge(item.id, { cli: item, size: 14, variant: 'pill' }));
    }
    const nameEl = document.createElement('strong');
    nameEl.textContent = item.name;
    idWrap.append(nameEl);
    head.append(idWrap);
    if (item.installed === false) {
      head.append(textSpan('cli-pref-tag', '未安装'));
    }

    const fields = document.createElement('div');
    fields.className = 'cli-pref-fields';

    const modelWrap = document.createElement('label');
    modelWrap.className = 'cli-pref-field';
    modelWrap.append(textSpan('cli-pref-label', '模型'));
    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.className = 'settings-input compact';
    modelInput.placeholder = '默认模型';
    modelInput.maxLength = 128;
    modelInput.autocomplete = 'off';
    modelInput.spellcheck = false;
    modelInput.value = pref.model || '';
    modelInput.addEventListener('change', () => {
      const val = modelInput.value.trim();
      if (val && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(val)) {
        showMotionToast?.('模型 ID 格式无效', { tone: 'error' });
        modelInput.value = window.MotionSettings?.getCliPref?.(item.id)?.model || '';
        return;
      }
      window.MotionSettings?.setCliPref?.(item.id, { model: val });
    });
    modelWrap.append(modelInput);
    fields.append(modelWrap);

    if (effortLevels.length) {
      const effortWrap = document.createElement('label');
      effortWrap.className = 'cli-pref-field is-narrow';
      effortWrap.append(textSpan('cli-pref-label', '推理'));
      const effortSel = document.createElement('select');
      effortSel.add(new Option('默认', ''));
      for (const lv of effortLevels) effortSel.add(new Option(lv, lv));
      effortSel.value = pref.effort || '';
      effortSel.addEventListener('change', () => {
        window.MotionSettings?.setCliPref?.(item.id, { effort: effortSel.value });
      });
      effortWrap.append(effortSel);
      fields.append(effortWrap);
    }

    const argsWrap = document.createElement('label');
    argsWrap.className = 'cli-pref-field is-wide';
    argsWrap.append(textSpan('cli-pref-label', '额外参数'));
    const argsInput = document.createElement('input');
    argsInput.type = 'text';
    argsInput.className = 'settings-input compact mono';
    argsInput.placeholder = '如 --verbose';
    argsInput.maxLength = 256;
    argsInput.autocomplete = 'off';
    argsInput.spellcheck = false;
    argsInput.value = pref.extraArgs || '';
    argsInput.addEventListener('change', () => {
      const val = argsInput.value.trim();
      if (/[&|<>^%!\r\n]/.test(val)) {
        showMotionToast?.('额外参数包含不安全字符（如 & | < > ^ % !）', { tone: 'error' });
        argsInput.value = window.MotionSettings?.getCliPref?.(item.id)?.extraArgs || '';
        return;
      }
      window.MotionSettings?.setCliPref?.(item.id, { extraArgs: val });
    });
    argsWrap.append(argsInput);
    fields.append(argsWrap);

    card.append(head, fields);
    container.append(card);
  }
}

function stopShortcutRecording() {
  if (recordingShortcutListener) {
    window.removeEventListener('keydown', recordingShortcutListener, true);
    recordingShortcutListener = null;
  }
  recordingShortcutId = null;
  // The capture-phase listener swallowed every keydown in the app; make sure no button is
  // left showing the recording state once it is gone.
  document.querySelectorAll('.shortcut-record-btn[data-recording="true"]').forEach((b) => {
    b.dataset.recording = 'false';
    b.textContent = window.MotionShortcuts.getDisplayBadge(b.dataset.actionId);
  });
}

function setShortcutsFeedback(text, tone = '') {
  const el = $('shortcuts-feedback');
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.textContent = '';
    delete el.dataset.tone;
    return;
  }
  el.hidden = false;
  el.textContent = text;
  if (tone) el.dataset.tone = tone;
  else delete el.dataset.tone;
}

function renderShortcutsSection(filterQuery = '') {
  const container = $('shortcuts-list');
  if (!container || !window.MotionShortcuts) return;
  stopShortcutRecording();
  container.replaceChildren();
  const q = (filterQuery || '').trim().toLowerCase();

  const grouped = new Map();
  for (const def of window.MotionShortcuts.DEFS) {
    const combo = window.MotionShortcuts.getCombo(def.id);
    const hay = `${def.label} ${def.group} ${def.keywords || ''} ${combo}`.toLowerCase();
    if (q && !hay.includes(q)) continue;
    if (!grouped.has(def.group)) grouped.set(def.group, []);
    grouped.get(def.group).push(def);
  }

  if (!grouped.size) {
    const empty = document.createElement('div');
    empty.className = 'palette-empty';
    empty.textContent = '没有匹配的快捷键';
    container.append(empty);
    return;
  }

  for (const [groupName, defs] of grouped.entries()) {
    const heading = document.createElement('h3');
    heading.className = 'shortcuts-group-title';
    heading.textContent = groupName;
    container.append(heading);

    const card = document.createElement('div');
    card.className = 'settings-rail-card';

    for (const def of defs) {
      const row = document.createElement('div');
      row.className = 'settings-item shortcut-row';

      const info = document.createElement('div');
      info.className = 'settings-item-info';
      const label = textSpan('settings-item-label', def.label);
      info.append(label);

      const controls = document.createElement('div');
      controls.className = 'shortcut-controls';

      const bindBtn = document.createElement('button');
      bindBtn.type = 'button';
      bindBtn.className = 'shortcut-record-btn mono';
      bindBtn.dataset.actionId = def.id;
      const customized = window.MotionShortcuts.isCustomized(def.id);
      bindBtn.dataset.customized = String(customized);
      bindBtn.textContent = window.MotionShortcuts.getDisplayBadge(def.id);
      bindBtn.title = '点击录制新快捷键（Esc 取消）';

      bindBtn.addEventListener('click', () => {
        if (recordingShortcutId === def.id) {
          stopShortcutRecording();
          bindBtn.dataset.recording = 'false';
          bindBtn.textContent = window.MotionShortcuts.getDisplayBadge(def.id);
          setShortcutsFeedback('');
          return;
        }
        stopShortcutRecording();
        container.querySelectorAll('.shortcut-record-btn[data-recording="true"]').forEach((b) => {
          b.dataset.recording = 'false';
          b.textContent = window.MotionShortcuts.getDisplayBadge(b.dataset.actionId);
        });
        recordingShortcutId = def.id;
        bindBtn.dataset.recording = 'true';
        bindBtn.textContent = '请按下组合键…';
        setShortcutsFeedback('正在录制「' + def.label + '」，按 Esc 取消。', 'info');

        recordingShortcutListener = (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          if (ev.key === 'Escape') {
            stopShortcutRecording();
            bindBtn.dataset.recording = 'false';
            bindBtn.textContent = window.MotionShortcuts.getDisplayBadge(def.id);
            setShortcutsFeedback('');
            return;
          }
          const combo = window.MotionShortcuts.eventToCombo(ev);
          if (!combo) return;
          const res = window.MotionShortcuts.setCombo(def.id, combo);
          if (!res.ok) {
            setShortcutsFeedback(res.reason, 'error');
            return;
          }
          stopShortcutRecording();
          setShortcutsFeedback(`已更新「${def.label}」为 ${window.MotionShortcuts.formatBadge(res.combo)}`, 'success');
          renderShortcutsSection($('settings-search')?.value || '');
          syncShortcutTooltips?.();
        };
        window.addEventListener('keydown', recordingShortcutListener, true);
      });

      controls.append(bindBtn);

      if (customized) {
        const resetBtn = document.createElement('button');
        resetBtn.type = 'button';
        resetBtn.className = 'icon-btn mini';
        resetBtn.title = `恢复默认（${window.MotionShortcuts.formatBadge(def.defaultCombo)}）`;
        resetBtn.setAttribute('aria-label', `恢复 ${def.label} 默认快捷键`);
        if (window.MotionIcons) resetBtn.append(window.MotionIcons.createIcon('undo', 12));
        else resetBtn.textContent = '↺';
        resetBtn.addEventListener('click', () => {
          window.MotionShortcuts.resetOne(def.id);
          setShortcutsFeedback(`已恢复「${def.label}」默认快捷键`, 'info');
          renderShortcutsSection($('settings-search')?.value || '');
          syncShortcutTooltips?.();
        });
        controls.append(resetBtn);
      }

      row.append(info, controls);
      card.append(row);
    }

    container.append(card);
  }
}

function applySettingsSearch(rawQuery) {
  const q = (rawQuery || '').trim().toLowerCase();
  const panels = document.querySelectorAll('[data-settings-panel]');
  const navItems = document.querySelectorAll('.settings-nav-item');

  if (!q) {
    navItems.forEach((btn) => { btn.hidden = false; });
    panels.forEach((panel) => {
      panel.querySelectorAll('.settings-item, .cli-pref-card').forEach((row) => {
        row.hidden = false;
      });
      panel.querySelectorAll('.settings-group-title, .settings-rail-card').forEach((el) => {
        el.hidden = false;
      });
    });
    setSettingsSection(activeSettingsSection);
    renderShortcutsSection('');
    return;
  }

  renderShortcutsSection(q);
  panels.forEach((panel) => {
    let matchedCount = 0;
    const rows = panel.querySelectorAll('.settings-item, .cli-pref-card');
    rows.forEach((row) => {
      const text = `${row.textContent || ''} ${row.dataset.searchText || ''}`.toLowerCase();
      const matched = text.includes(q);
      row.hidden = !matched;
      if (matched) matchedCount++;
    });
    if (panel.dataset.settingsPanel === 'shortcuts') {
      matchedCount = panel.querySelectorAll('.shortcut-row').length;
    }
    panel.hidden = matchedCount === 0;
  });
}

function openSettingsView() {
  setView('settings');
  if ($('settings-parent')) {
    $('settings-parent').textContent = window.MotionSettings?.get?.('projectParent') || '选择父目录';
  }
  syncPreferenceCheckboxes();
  renderDefaultShellSelect();
  renderDefaultEditorSelect();
  renderCliPrefsSection();
  renderShortcutsSection($('settings-search')?.value || '');
  renderVersionList();
  renderProjectResources();
  showFontPreview();
  requestAnimationFrame(() => syncAllSlidingIndicators?.({ immediate: true }));
}

function syncPreferenceCheckboxes() {
  const S = window.MotionSettings;
  const setChecked = (id, val) => {
    const el = $(id);
    if (el) el.checked = Boolean(val);
  };
  setChecked('setting-notifications', S ? S.get('notifications') : localStorage.getItem('motion-notifications') !== '0');
  setChecked('setting-right-click-paste', S ? S.get('rightClickPaste') : localStorage.getItem('motion-right-click-paste') === '1');
  setChecked('setting-confirm-close', S ? S.get('confirmClose') : localStorage.getItem('motion-confirm-close') !== '0');
  setChecked('setting-selection-toolbar', S ? S.get('selectionToolbar') : true);
  setChecked('setting-copy-on-select', S ? S.get('copyOnSelect') : false);
  setChecked('setting-confirm-multiline-paste', S ? S.get('confirmMultilinePaste') : true);

  if (typeof renderSegmentedOptions === 'function') {
    renderSegmentedOptions($('scrollback-list'), SCROLLBACK_OPTIONS, String(S?.get?.('scrollback') || 4000), (opt) => {
      const nextVal = Number(opt.id);
      S?.set?.({ scrollback: nextVal });
      for (const s of sessions.values()) {
        try { s.terminal.options.scrollback = nextVal; } catch { /* ignore */ }
      }
      syncPreferenceCheckboxes();
    });
    renderSegmentedOptions($('restore-sessions-list'), RESTORE_SESSION_OPTIONS, S?.get?.('restoreSessions') || 'lazy', (opt) => {
      S?.set?.({ restoreSessions: opt.id });
      syncPreferenceCheckboxes();
    });
  }
}

function initWorkspaceUI() {
  for (const close of document.querySelectorAll('[data-close]')) {
    close.onclick = () => {
      const dialog = close.closest('dialog');
      if (!dialog) return;
      if (dialog.id === 'project-dialog' && dialog.dataset.busy) {
        projectOpSeq++;
        delete dialog.dataset.busy;
        $('project-submit').disabled = false;
        dialog.close();
        return;
      }
      if (!dialog.dataset.busy) dialog.close();
    };
  }
  $('launch-dialog').addEventListener('cancel', (event) => {
    if ($('launch-dialog').dataset.busy) event.preventDefault();
  });
  $('project-dialog').addEventListener('cancel', () => {
    if ($('project-dialog').dataset.busy) {
      projectOpSeq++;
      delete $('project-dialog').dataset.busy;
      $('project-submit').disabled = false;
    }
  });

  if ($('project-url')) {
    $('project-url').type = 'text';
    $('project-url').placeholder = 'https://github.com/owner/repo 或 git@github.com:owner/repo.git';
  }

  $('create-project').onclick = () => openProjectDialog('init');
  $('clone-project').onclick = () => openProjectDialog('clone');
  $('branch-picker').onclick = () => {
    const cwd = activeProject || homeDir;
    if (typeof window.openBranchPicker === 'function') {
      window.openBranchPicker(cwd);
    } else {
      chooseLaunch(null, cwd);
    }
  };
  $('settings-parent').onclick = async () => {
    try {
      const current = window.MotionSettings?.get?.('projectParent') || homeDir;
      const result = await window.motion.pickDirectory(current);
      if (result?.path) {
        window.MotionSettings?.set?.({ projectParent: result.path });
        $('settings-parent').textContent = result.path;
      }
    } catch { /* ignore */ }
  };
  $('project-existing').onclick = async () => {
    if ($('project-dialog').dataset.busy) return;
    try {
      const result = await window.motion.pickDirectory(activeProject || homeDir);
      if (result?.path) {
        $('project-dialog').close();
        showProject(result.path);
      }
    } catch { /* ignore */ }
  };
  $('project-parent').onclick = async () => {
    try {
      const result = await window.motion.pickDirectory(projectParent || homeDir);
      if (result?.path) {
        projectParent = result.path;
        $('project-parent').textContent = result.path;
      }
    } catch { /* ignore */ }
  };
  $('project-mode').onchange = () => {
    const clone = $('project-mode').value === 'clone';
    $('project-url-row').hidden = !clone;
    $('project-url').required = clone;
    $('project-submit').textContent = clone ? '克隆项目' : '创建项目';
    $('project-heading').textContent = clone ? '克隆 Git 仓库' : '新建项目';
  };
  $('project-name').oninput = () => {
    $('project-name').dataset.edited = $('project-name').value ? 'yes' : '';
  };
  $('project-url').oninput = () => {
    if (!$('project-name').dataset.edited) {
      $('project-name').value = extractRepoNameFromGitUrl($('project-url').value);
    }
  };
  $('project-form').onsubmit = async (event) => {
    event.preventDefault();
    const errorEl = $('project-error');
    if (!projectParent) {
      errorEl.textContent = '请选择保存项目的父目录。';
      delete errorEl.dataset.tone;
      return;
    }
    const mode = $('project-mode').value;
    const url = $('project-url').value.trim();
    if (mode === 'clone' && !isValidGitCloneUrl(url)) {
      errorEl.textContent = '请输入有效的 HTTPS 或 SSH Git 仓库地址。';
      delete errorEl.dataset.tone;
      return;
    }
    const dialog = $('project-dialog');
    if (dialog.dataset.busy) return;
    const seq = ++projectOpSeq;
    dialog.dataset.busy = 'true';
    $('project-submit').disabled = true;
    const args = {
      parent: projectParent,
      name: $('project-name').value.trim(),
      url,
      mode,
    };
    errorEl.textContent = args.mode === 'clone' ? '正在克隆仓库…（可按 Esc 或取消关闭窗口）' : '正在初始化 Git…';
    errorEl.dataset.tone = 'info';
    try {
      const cwd = await workspaceAction('create', args);
      if (seq !== projectOpSeq) return;
      window.MotionSettings?.set?.({ projectParent: args.parent });
      dialog.close();
      showProject(cwd);
    } catch (err) {
      if (seq !== projectOpSeq) return;
      errorEl.textContent = err.message;
      delete errorEl.dataset.tone;
    } finally {
      if (seq === projectOpSeq) {
        delete dialog.dataset.busy;
        $('project-submit').disabled = false;
      }
    }
  };

  $('workspace-settings').onclick = () => {
    if (currentViewName === 'settings') setView('terminal');
    else openSettingsView();
  };
  if ($('resource-cli')) $('resource-cli').onchange = renderProjectResources;

  const bindToggle = (id, key) => {
    const box = $(id);
    if (!box) return;
    box.addEventListener('change', () => {
      window.MotionSettings?.set?.({ [key]: box.checked });
    });
  };
  bindToggle('setting-notifications', 'notifications');
  bindToggle('setting-right-click-paste', 'rightClickPaste');
  bindToggle('setting-confirm-close', 'confirmClose');
  bindToggle('setting-selection-toolbar', 'selectionToolbar');
  bindToggle('setting-copy-on-select', 'copyOnSelect');
  bindToggle('setting-confirm-multiline-paste', 'confirmMultilinePaste');

  $('setting-default-shell')?.addEventListener('change', (ev) => {
    window.MotionSettings?.set?.({ defaultShell: ev.target.value });
  });
  $('setting-default-editor')?.addEventListener('change', (ev) => {
    window.MotionSettings?.set?.({ defaultEditor: ev.target.value });
  });

  $('settings-search')?.addEventListener('input', (ev) => {
    applySettingsSearch(ev.target.value);
  });

  $('shortcuts-reset-all')?.addEventListener('click', () => {
    window.MotionShortcuts?.resetAll?.();
    setShortcutsFeedback('已恢复全部默认快捷键', 'info');
    renderShortcutsSection($('settings-search')?.value || '');
    syncShortcutTooltips?.();
  });

  $('settings-export-btn')?.addEventListener('click', () => {
    if (!window.MotionSettings) return;
    const blob = new Blob([window.MotionSettings.exportJson()], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'terminal-motion-settings.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showMotionToast?.('已导出配置文件 terminal-motion-settings.json', { tone: 'success' });
  });

  $('settings-import-btn')?.addEventListener('click', () => {
    $('settings-import-file')?.click();
  });
  $('settings-import-file')?.addEventListener('change', async (ev) => {
    const file = ev.target.files?.[0];
    ev.target.value = '';
    if (!file || !window.MotionSettings) return;
    try {
      const text = await file.text();
      window.MotionSettings.importJson(text);
      applySettingsSnapshotToRuntime?.();
      showMotionToast?.('配置已导入并同步生效', { tone: 'success' });
    } catch (err) {
      showMotionToast?.(err?.message || '导入配置失败', { tone: 'error' });
    }
  });

  $('settings-reset-btn')?.addEventListener('click', () => {
    if (!window.MotionSettings) return;
    window.MotionSettings.resetAll();
    applySettingsSnapshotToRuntime?.();
    showMotionToast?.('已恢复全部默认设置', { tone: 'info' });
  });

  $('about-open-data-dir')?.addEventListener('click', async () => {
    const res = await window.motion?.openDataDir?.();
    if (!res?.ok) {
      showMotionToast?.(res?.error || '打开数据目录失败', { tone: 'error' });
    }
  });

  syncPreferenceCheckboxes();
  refreshDetectedEditors();
}
