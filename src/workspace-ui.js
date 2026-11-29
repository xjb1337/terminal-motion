let projectParent = '';
let releaseData = {};
const checkedCliIds = new Set();

async function workspaceAction(action, args) {
  const result = await window.motion.workspace(action, args);
  if (result.error) throw Error(result.error);
  return result.value;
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
  const label = item.installed ? '更新' : '安装';
  const btn = button(label, () => {
    const running = [...sessions.values()].find(session => session.cliId === item.id && session.operation && !session.ended);
    if (running) {
      setView('terminal');
      selectSession(running);
      return;
    }
    const dialog = $('maintenance-dialog');
    if (dialog.open) return;
    const current = item.installed ? '当前版本 ' + (item.version || '未知') : '本机尚未检测到此 CLI';
    $('maintenance-heading').textContent = label + ' ' + item.name;
    $('maintenance-version').textContent = current + (releaseData[item.id] ? ' · 公开版 ' + releaseData[item.id] : '');
    $('maintenance-command').textContent = item.installed ? item.updateCommand : item.installCommand;
    $('maintenance-confirm').textContent = '确认' + label;
    dialog.returnValue = '';
    dialog.addEventListener('close', () => {
      if (dialog.returnValue !== 'confirm') return;
      openSession('maintenance', label + ' ' + item.name, {
        cliId: item.id, operation: item.installed ? 'update' : 'install', cwd: homeDir,
      });
    }, { once: true });
    dialog.showModal();
  });
  btn.className = 'button ' + (item.installed ? 'secondary' : 'primary') + ' compact';
  return btn;
}

function renderVersionList() {
  const list = $('versions-list');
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
async function checkPublicVersions() {
  const ids = catalog.filter(item => item.installed && !checkedCliIds.has(item.id)).map(item => item.id);
  if (!ids.length) return;
  ids.forEach(id => checkedCliIds.add(id));
  try { Object.assign(releaseData, await workspaceAction('versions', { ids })); }
  catch { ids.forEach(id => { releaseData[id] = null; }); }
  renderLaunchpad();
  renderEmptyStateActions();
  renderVersionList();
}

let resourceRequest = 0;
function commandCopies(container, commands) {
  container.replaceChildren();
  for (const command of commands) {
    const copy = button('复制 ' + command, async () => {
      try {
        await navigator.clipboard.writeText(command);
        copy.textContent = '已复制 ' + command;
      } catch { copy.textContent = '请手动输入 ' + command; }
    });
    copy.className = 'button secondary mini';
    container.append(copy);
  }
}
async function renderProjectResources() {
  const request = ++resourceRequest;
  const cwd = activeProject || homeDir;
  const cli = $('resource-cli').value;
  commandCopies($('resource-commands'), cli === 'pi' ? ['/mcp'] : ['/skills', '/plugin', '/mcp']);
  $('settings-project').textContent = cwd || '尚未选择项目';
  $('resource-native').textContent = cli === 'antigravity'
    ? '会话内输入 /skills、/plugin 或 /mcp 查看实际加载项。'
    : '会话内输入 /mcp 查看服务器状态；输入 / 可查找已加载的技能和扩展命令。';
  const list = $('resource-list');
  list.textContent = '正在读取…';
  try {
    const { groups, notices } = await workspaceAction('resources', { cwd, cli });
    if (request !== resourceRequest) return;
    list.replaceChildren();
    for (const [type, entries] of Object.entries(groups)) {
      const heading = document.createElement('h4');
      heading.textContent = type;
      list.append(heading, textSpan('resource-values', entries.length ? entries.join('\n') : '未发现项目条目'));
    }
    for (const notice of notices) list.append(textSpan('resource-values', notice));
  } catch (err) { if (request === resourceRequest) list.textContent = err.message; }
}

function openProjectDialog() {
  $('project-form').reset();
  $('project-url-row').hidden = true;
  $('project-url').required = false;
  $('project-error').textContent = '';
  $('project-submit').textContent = '创建项目';
  projectParent = localStorage.getItem('motion-project-parent') || '';
  $('project-parent').textContent = projectParent || '选择父目录';
  $('project-dialog').showModal();
  $('project-name').focus();
}

async function chooseLaunch(target, cwd, defaults = {}) {
  const dialog = $('launch-dialog');
  if (dialog.open) return null;
  $('launch-heading').textContent = target ? '启动 ' + getCliById(target).name : '切换项目分支';
  $('launch-model').parentElement.hidden = !target;
  $('launch-effort').parentElement.hidden = !target;
  $('launch-submit').textContent = target ? '启动终端' : '使用此分支';
  $('launch-cwd').textContent = cwd;
  $('launch-error').textContent = '';
  const branch = $('launch-branch');
  branch.replaceChildren(new Option('正在读取…', ''));
  const effort = $('launch-effort');
  effort.replaceChildren(new Option('使用 CLI 默认值', ''));
  const levels = target === 'pi' ? ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max'];
  levels.forEach(level => effort.add(new Option(level, level)));
  effort.value = defaults.effort ?? localStorage.getItem('motion-effort-' + target) ?? '';
  $('launch-model').value = defaults.model ?? localStorage.getItem('motion-model-' + target) ?? '';
  $('launch-submit').disabled = true;
  dialog.showModal();
  let choice = null;
  let original = '';
  const lifetime = new AbortController();
  const done = new Promise(resolve => dialog.addEventListener('close', () => {
    lifetime.abort();
    resolve(choice);
  }, { once: true }));
  workspaceAction('branches', { cwd }).then(info => {
    if (lifetime.signal.aborted) return;
    branch.replaceChildren();
    if (!info.current) branch.add(new Option('保持当前提交', ''));
    for (const name of info.local) branch.add(new Option(name, 'local:' + name));
    for (const name of info.remote) {
      if (!info.local.includes(name.slice(name.indexOf('/') + 1))) branch.add(new Option(name + '（远端跟踪）', 'remote:' + name));
    }
    original = info.current ? 'local:' + info.current : '';
    branch.value = original;
  }).catch(err => {
    if (lifetime.signal.aborted) return;
    branch.replaceChildren(new Option('使用当前目录', ''));
    $('launch-error').textContent = /not a git repository/i.test(err.message) ? '当前目录尚未初始化 Git。' : err.message;
  }).finally(() => { if (!lifetime.signal.aborted) $('launch-submit').disabled = false; });

  $('launch-form').addEventListener('submit', async event => {
    event.preventDefault();
    const submit = $('launch-submit');
    if (submit.disabled) return;
    const model = $('launch-model').value.trim();
    if (model && !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)) {
      $('launch-error').textContent = '请输入 CLI 支持的模型 ID。'; return;
    }
    const strength = effort.value;
    submit.disabled = true;
    dialog.dataset.busy = 'true';
    try {
      if (branch.value && branch.value !== original) {
        const switched = await workspaceAction('switch', { cwd, ref: branch.value });
        gitBranches[normalizeKey(cwd)] = gitBranches[cwd] = switched;
        syncProjectHeaders();
        renderProjectTree();
      }
      choice = { model, effort: strength };
      if (target) {
        localStorage.setItem('motion-model-' + target, model);
        localStorage.setItem('motion-effort-' + target, strength);
      }
      dialog.close();
    } catch (err) { $('launch-error').textContent = err.message; }
    finally { submit.disabled = false; delete dialog.dataset.busy; }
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
    if (match && Number(match[1]) <= 100) return 'Pi 页脚 · 已用 ' + match[1] + '%，剩余约 ' + Number((100 - Number(match[1])).toFixed(1)) + '% · 容量 ' + match[2];
  }
  return '';
}

function initWorkspaceUI() {
  for (const close of document.querySelectorAll('[data-close]')) close.onclick = () => {
    const dialog = close.closest('dialog');
    if (!dialog.dataset.busy) dialog.close();
  };
  for (const id of ['project-dialog', 'launch-dialog']) $(id).addEventListener('cancel', event => {
    if ($(id).dataset.busy) event.preventDefault();
  });
  $('create-project').onclick = openProjectDialog;
  $('branch-picker').onclick = () => chooseLaunch(null, activeProject || homeDir);
  $('settings-parent').onclick = async () => {
    const result = await window.motion.pickDirectory(localStorage.getItem('motion-project-parent') || homeDir);
    if (result.path) {
      localStorage.setItem('motion-project-parent', result.path);
      $('settings-parent').textContent = result.path;
    }
  };
  $('project-existing').onclick = async () => {
    if ($('project-dialog').dataset.busy) return;
    const result = await window.motion.pickDirectory(activeProject || homeDir);
    if (result.path) { setActiveProject(result.path); $('project-dialog').close(); setView('terminal'); }
  };
  $('project-parent').onclick = async () => {
    const result = await window.motion.pickDirectory(projectParent || homeDir);
    if (result.path) { projectParent = result.path; $('project-parent').textContent = result.path; }
  };
  $('project-mode').onchange = () => {
    const clone = $('project-mode').value === 'clone';
    $('project-url-row').hidden = !clone;
    $('project-url').required = clone;
    $('project-submit').textContent = clone ? '克隆项目' : '创建项目';
  };
  $('project-url').oninput = () => {
    if (!$('project-name').value) $('project-name').value = $('project-url').value.match(/^https:\/\/github\.com\/[\w-]+\/([\w.-]+)\/?$/i)?.[1]?.replace(/\.git$/, '') || '';
  };
  $('project-form').onsubmit = async event => {
    event.preventDefault();
    if (!projectParent) { $('project-error').textContent = '请选择保存项目的父目录。'; return; }
    const dialog = $('project-dialog');
    if (dialog.dataset.busy) return;
    dialog.dataset.busy = 'true';
    $('project-submit').disabled = true;
    const args = { parent: projectParent, name: $('project-name').value.trim(), url: $('project-url').value.trim(), mode: $('project-mode').value };
    $('project-error').textContent = args.mode === 'clone' ? '正在克隆公开仓库…' : '正在初始化 Git…';
    try {
      const cwd = await workspaceAction('create', args);
      localStorage.setItem('motion-project-parent', args.parent);
      setActiveProject(cwd);
      dialog.close();
      setView('terminal');
      if (active) {
        $('new-conv-btn').focus();
        $('new-conv-popover').showPopover({ source: $('new-conv-btn') });
      }
    } catch (err) { $('project-error').textContent = err.message; }
    finally { delete dialog.dataset.busy; $('project-submit').disabled = false; }
  };
  $('workspace-settings').onclick = () => {
    setView('settings');
    $('settings-parent').textContent = localStorage.getItem('motion-project-parent') || '选择父目录';
    renderVersionList();
    renderProjectResources();
  };
  $('resource-cli').onchange = renderProjectResources;
  $('usage-button').onclick = () => {
    commandCopies($('usage-command'), [active?.target === 'pi' ? '/session' : '/context']);
    $('usage-info').textContent = active?.target === 'pi' ? nativeUsage(active) || 'Pi 尚未在页脚报告上下文占用。可在原生会话输入 /session 查看统计。'
      : '在当前 Antigravity 输入框输入 /context 并回车。原生用量面板显示已用 token、剩余空间和当前模型容量。';
    $('usage-dialog').showModal();
  };
}
