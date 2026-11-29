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
  const cmds = cli === 'pi' ? ['/mcp'] : cli === 'claude' ? ['/mcp', '/skills'] : ['/skills', '/plugin', '/mcp'];
  commandCopies($('resource-commands'), cmds, { cliId: cli });
  if ($('settings-project')) $('settings-project').textContent = cwd || '尚未选择项目';
  const nativeNote = $('resource-native');
  if (nativeNote) {
    nativeNote.textContent = cli === 'antigravity'
      ? '会话内输入 /skills、/plugin 或 /mcp 查看实际加载项。'
      : '会话内输入 /mcp 查看服务器状态；输入 / 可查找已加载的技能和扩展命令。';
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

async function chooseLaunch(target, cwd, defaults = {}) {
  const dialog = $('launch-dialog');
  if (dialog.open) return null;
  const cliInfo = target ? getCliById(target) : null;
  const supportsModelConfig = target === 'pi' || target === 'antigravity';
  $('launch-heading').textContent = target ? '配置并启动 ' + (cliInfo?.name || target) : '切换项目分支';
  $('launch-model').parentElement.hidden = !supportsModelConfig;
  $('launch-effort').parentElement.hidden = !supportsModelConfig;
  if ($('launch-context')) $('launch-context').hidden = !supportsModelConfig;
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
  if (supportsModelConfig) {
    const levels = target === 'pi'
      ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
      : ['low', 'medium', 'high', 'xhigh', 'max'];
    levels.forEach((level) => effort.add(new Option(level, level)));
    effort.value = defaults.effort ?? localStorage.getItem('motion-effort-' + target) ?? '';
    $('launch-model').value = defaults.model ?? localStorage.getItem('motion-model-' + target) ?? '';
  } else {
    effort.value = '';
    $('launch-model').value = '';
  }
  // Never block launch submit while branches are loading
  $('launch-submit').disabled = false;
  dialog.showModal();
  if (supportsModelConfig) $('launch-model').focus();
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
    const model = supportsModelConfig ? $('launch-model').value.trim() : '';
    if (supportsModelConfig && model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) {
      errorEl.textContent = '请输入 CLI 支持的模型 ID。';
      delete errorEl.dataset.tone;
      return;
    }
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
    const strength = supportsModelConfig ? effort.value : '';
    submit.disabled = true;
    dialog.dataset.busy = 'true';
    try {
      if (wantsSwitch) {
        const switched = await workspaceAction('switch', { cwd, ref: branch.value });
        gitBranches[normalizeKey(cwd)] = gitBranches[cwd] = switched;
        syncProjectHeaders();
        renderProjectTree();
      }
      choice = supportsModelConfig ? { model, effort: strength } : {};
      if (supportsModelConfig) {
        localStorage.setItem('motion-model-' + target, model);
        localStorage.setItem('motion-effort-' + target, strength);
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

function nativeUsage(session) {
  if (session?.target !== 'pi') return '';
  const buffer = session.terminal.buffer.active;
  // Pi's footer prints the used percentage and model capacity on its stats line.
  for (let row = buffer.length - 1; row >= Math.max(0, buffer.length - 3); row--) {
    const text = buffer.getLine(row)?.translateToString(true) || '';
    const match = text.match(/(?:^|\s)(\d+(?:\.\d+)?)%\/(\d+(?:\.\d+)?[kKmM]?)(?=\s|$)/);
    if (match && Number(match[1]) <= 100) {
      return `${match[1]}% / ${match[2]}`;
    }
  }
  return '';
}

function nativeUsageDetail(session) {
  if (session?.target !== 'pi') return '';
  const compact = nativeUsage(session);
  if (!compact) return '';
  const [usedPart, cap] = compact.split(' / ');
  const pct = Number(usedPart.replace('%', ''));
  const left = Number((100 - pct).toFixed(1));
  return `已用 ${usedPart} · 剩余约 ${left}% · 容量 ${cap}`;
}

function openSettingsView() {
  setView('settings');
  if ($('settings-parent')) {
    $('settings-parent').textContent = localStorage.getItem('motion-project-parent') || '选择父目录';
  }
  syncPreferenceCheckboxes();
  renderVersionList();
  renderProjectResources();
  showFontPreview();
}

function syncPreferenceCheckboxes() {
  const notifBox = $('setting-notifications');
  if (notifBox) notifBox.checked = localStorage.getItem('motion-notifications') !== '0';
  const rclickBox = $('setting-right-click-paste');
  if (rclickBox) rclickBox.checked = localStorage.getItem('motion-right-click-paste') === '1';
  const confirmCloseBox = $('setting-confirm-close');
  if (confirmCloseBox) confirmCloseBox.checked = localStorage.getItem('motion-confirm-close') !== '0';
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

  // Allow both HTTPS and SSH Git URLs in project-url input
  if ($('project-url')) {
    $('project-url').type = 'text';
    $('project-url').placeholder = 'https://github.com/owner/repo 或 git@github.com:owner/repo.git';
  }

  $('create-project').onclick = () => openProjectDialog('init');
  $('clone-project').onclick = () => openProjectDialog('clone');
  $('branch-picker').onclick = () => chooseLaunch(null, activeProject || homeDir);
  $('settings-parent').onclick = async () => {
    try {
      const result = await window.motion.pickDirectory(localStorage.getItem('motion-project-parent') || homeDir);
      if (result?.path) {
        localStorage.setItem('motion-project-parent', result.path);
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
      localStorage.setItem('motion-project-parent', args.parent);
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

  $('workspace-settings').onclick = openSettingsView;
  if ($('resource-cli')) $('resource-cli').onchange = renderProjectResources;

  const notifBox = $('setting-notifications');
  if (notifBox) {
    notifBox.addEventListener('change', () => {
      localStorage.setItem('motion-notifications', notifBox.checked ? '1' : '0');
    });
  }
  const rclickBox = $('setting-right-click-paste');
  if (rclickBox) {
    rclickBox.addEventListener('change', () => {
      localStorage.setItem('motion-right-click-paste', rclickBox.checked ? '1' : '0');
    });
  }
  const confirmCloseBox = $('setting-confirm-close');
  if (confirmCloseBox) {
    confirmCloseBox.addEventListener('change', () => {
      localStorage.setItem('motion-confirm-close', confirmCloseBox.checked ? '1' : '0');
    });
  }
  syncPreferenceCheckboxes();

  const usageBtn = $('usage-button');
  if (usageBtn) {
    usageBtn.onclick = () => {
      const target = active?.target;
      const cmd = target === 'pi' ? '/session' : target === 'codex' ? '/status' : '/context';
      commandCopies($('usage-command'), [cmd], { cliId: target, closeDialogId: 'usage-dialog' });
      const infoEl = $('usage-info');
      if (infoEl) {
        if (target === 'pi') {
          infoEl.textContent = nativeUsageDetail(active) || '尚未检测到 Pi 上下文统计，可直接发送 /session 查看。';
        } else {
          infoEl.textContent = `发送 ${cmd} 到当前会话查看上下文用量。`;
        }
      }
      $('usage-dialog').showModal();
    };
  }
}
