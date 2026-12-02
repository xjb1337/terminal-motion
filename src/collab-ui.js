/* Multi-CLI Collaboration Workspace (Leader + Workers, stage-gated) */
(() => {
  const $id = (id) => document.getElementById(id);

  const PRESETS = [
    {
      id: 'dev-review',
      label: '开发 + 审查',
      desc: '1 主控拆单 · 1 实现 · 1 只读审查',
      leader: { name: '架构主控', role: '拆解任务、协调接口并做最终验收' },
      workers: [
        { name: '功能实现', role: '核心代码开发与自测', access: 'write' },
        { name: '代码审查', role: '只读审阅实现、边界条件与风险', access: 'readonly' },
      ],
    },
    {
      id: 'parallel-dev',
      label: '多路并行开发',
      desc: '1 主控 · 2 并行编码 · 1 测试验收',
      leader: { name: '架构主控', role: '拆分互不冲突的模块并统筹整合' },
      workers: [
        { name: '模块 A 开发', role: '负责核心逻辑/后端模块实现', access: 'write' },
        { name: '模块 B 开发', role: '负责界面/前端或外围模块实现', access: 'write' },
        { name: '测试与验证', role: '补充测试并核对验收标准', access: 'write' },
      ],
    },
    {
      id: 'research-build',
      label: '调研 + 实现',
      desc: '1 主控 · 1 只读调研 · 1 编码落地',
      leader: { name: '任务主控', role: '明确方案边界并验收结果' },
      workers: [
        { name: '代码调研', role: '梳理依赖、调用链与潜在回归点', access: 'readonly' },
        { name: '编码实现', role: '按方案修改代码并验证', access: 'write' },
      ],
    },
  ];

  const STAGES = [
    { id: 'planning', label: '规划' },
    { id: 'plan_review', label: '确认计划' },
    { id: 'executing', label: '并行执行' },
    { id: 'review', label: '审阅合入' },
    { id: 'completed', label: '完成' },
  ];

  const STAGE_INDEX = {
    planning: 0,
    plan_review: 1,
    executing: 2,
    review: 3,
    integrating: 3,
    completed: 4,
  };

  const STATUS_META = {
    pending: { label: '待启动', tone: 'muted' },
    running: { label: '执行中', tone: 'running' },
    ready: { label: '已就绪', tone: 'ready' },
    rework: { label: '返工中', tone: 'warn' },
    merged: { label: '已合并', tone: 'merged' },
    conflict: { label: '有冲突', tone: 'danger' },
    error: { label: '异常', tone: 'danger' },
  };

  const api = {
    getCatalog: () => [],
    getActiveProject: () => '',
    getHomeDir: () => '',
    pickDirectory: async () => ({ canceled: true }),
    openSession: async () => null,
    sendInput: () => {},
    getSession: () => null,
    getSessionsForTask: () => [],
    selectInTerminalView: () => {},
    fitSession: () => {},
    clearSession: () => {},
    closeSession: () => {},
    toast: () => {},
    setView: () => {},
    getCurrentView: () => 'terminal',
    shortDirName: (p) => p,
  };

  let tasks = [];
  let selectedTaskId = localStorage.getItem('motion-collab-task') || '';
  let selectedMemberId = 'leader';
  let planDraft = null;
  let planDraftTaskKey = '';
  let pollTimer = null;
  let pollingInFlight = false;
  let inspectingMemberId = '';
  // Monotonic token so a slow diff response never lands in a dialog that now shows another member.
  let inspectSeq = 0;
  let reworkMemberId = '';
  let createProjectCwd = '';
  let resizeObserver = null;
  let bound = false;

  function activeTask() {
    return tasks.find((t) => t.id === selectedTaskId) || tasks[0] || null;
  }

  function cliCatalog() {
    const list = api.getCatalog() || [];
    const installed = list.filter((c) => c.installed);
    return installed.length ? installed : list;
  }

  function cliMeta(cliId) {
    const list = api.getCatalog() || [];
    return list.find((c) => c.id === cliId) || { id: cliId, name: cliId, mark: '›_', color: 'var(--accent)' };
  }

  function pickCliByIndex(idx) {
    const pool = cliCatalog();
    if (!pool.length) return 'claude';
    return pool[idx % pool.length].id;
  }

  function getMember(task, memberId) {
    if (!task) return null;
    if (memberId === 'leader') return task.leader;
    return task.workers.find((w) => w.id === memberId) || null;
  }

  function allMembers(task) {
    if (!task) return [];
    return [task.leader, ...task.workers];
  }

  function updateCollabBadge() {
    const pill = $id('collab-count');
    if (!pill) return;
    const activeCount = tasks.filter((t) => t.stage !== 'completed').length;
    pill.textContent = String(activeCount);
    pill.hidden = activeCount === 0;
  }

  function populateCliSelect(selectEl, selectedId) {
    selectEl.replaceChildren();
    const list = api.getCatalog() || [];
    const installed = list.filter((c) => c.installed);
    const missing = list.filter((c) => !c.installed);
    const ordered = [...installed, ...missing];
    for (const cli of ordered) {
      const opt = document.createElement('option');
      opt.value = cli.id;
      opt.textContent = cli.installed ? `${cli.name} (${cli.command})` : `${cli.name}（未安装）`;
      if (cli.id === selectedId) opt.selected = true;
      selectEl.append(opt);
    }
    if (!selectEl.value && ordered.length) {
      selectEl.value = ordered[0].id;
    }
  }

  function createWorkerFormRow(initial = {}) {
    const row = document.createElement('div');
    row.className = 'collab-member-row';

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'cw-name';
    nameInput.maxLength = 24;
    nameInput.placeholder = '角色名称';
    nameInput.value = initial.name || '';
    nameInput.setAttribute('aria-label', 'Worker 角色名称');

    const cliSelect = document.createElement('select');
    cliSelect.className = 'cw-cli';
    cliSelect.setAttribute('aria-label', 'Worker CLI');
    populateCliSelect(cliSelect, initial.cliId || pickCliByIndex(1));

    const accessSelect = document.createElement('select');
    accessSelect.className = 'cw-access';
    accessSelect.setAttribute('aria-label', '目录权限');
    for (const [val, label] of [['write', '可写代码'], ['readonly', '只读评审']]) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = label;
      if ((initial.access || 'write') === val) opt.selected = true;
      accessSelect.append(opt);
    }

    const modelInput = document.createElement('input');
    modelInput.type = 'text';
    modelInput.className = 'cw-model';
    modelInput.maxLength = 128;
    modelInput.placeholder = '模型（可选）';
    modelInput.value = initial.model || '';
    modelInput.setAttribute('aria-label', 'Worker 模型');

    const roleInput = document.createElement('input');
    roleInput.type = 'text';
    roleInput.className = 'cw-role';
    roleInput.maxLength = 120;
    roleInput.placeholder = '职责简述（给 Leader 拆单参考）';
    roleInput.value = initial.role || '';
    roleInput.setAttribute('aria-label', 'Worker 职责');

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'icon-btn mini cw-remove';
    removeBtn.textContent = '×';
    removeBtn.setAttribute('aria-label', '移除该 Worker');
    removeBtn.addEventListener('click', () => {
      const container = $id('collab-worker-rows');
      if (container && container.children.length > 1) {
        row.remove();
      }
    });

    row.append(nameInput, cliSelect, accessSelect, modelInput, removeBtn, roleInput);
    return row;
  }

  function applyPresetToCreateForm(presetId) {
    const preset = PRESETS.find((p) => p.id === presetId) || PRESETS[0];
    const leaderName = $id('collab-leader-name');
    const leaderCli = $id('collab-leader-cli');
    if (leaderName) leaderName.value = preset.leader.name;
    if (leaderCli) populateCliSelect(leaderCli, pickCliByIndex(0));

    const rows = $id('collab-worker-rows');
    if (!rows) return;
    rows.replaceChildren();
    preset.workers.forEach((w, idx) => {
      rows.append(createWorkerFormRow({
        name: w.name,
        role: w.role,
        access: w.access,
        cliId: pickCliByIndex(idx + 1),
      }));
    });

    document.querySelectorAll('#collab-dialog-presets button').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.preset === preset.id));
    });
  }

  function openCreateDialog(presetId = 'dev-review') {
    const dialog = $id('collab-create-dialog');
    if (!dialog) return;
    createProjectCwd = api.getActiveProject() || api.getHomeDir() || '';
    const projectPathEl = $id('collab-input-project-path');
    if (projectPathEl) {
      projectPathEl.textContent = createProjectCwd || '未选择项目目录';
      projectPathEl.title = createProjectCwd;
    }
    const errEl = $id('collab-create-error');
    if (errEl) errEl.textContent = '';

    const presetsWrap = $id('collab-dialog-presets');
    if (presetsWrap && !presetsWrap.children.length) {
      for (const preset of PRESETS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'filter-pill';
        btn.dataset.preset = preset.id;
        btn.textContent = preset.label;
        btn.addEventListener('click', () => applyPresetToCreateForm(preset.id));
        presetsWrap.append(btn);
      }
    }
    applyPresetToCreateForm(presetId);

    if (!dialog.open) {
      dialog.showModal();
    }
    $id('collab-input-title')?.focus();
  }

  function renderEmptyPresets() {
    const wrap = $id('collab-empty-presets');
    if (!wrap) return;
    wrap.replaceChildren();
    for (const preset of PRESETS) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'collab-preset-card';
      const title = document.createElement('strong');
      title.textContent = preset.label;
      const desc = document.createElement('span');
      desc.textContent = preset.desc;
      card.append(title, desc);
      card.addEventListener('click', () => openCreateDialog(preset.id));
      wrap.append(card);
    }
  }

  function upsertTask(task) {
    if (!task?.id) return;
    const idx = tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) tasks[idx] = task;
    else tasks.unshift(task);
    tasks.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0));
    updateCollabBadge();
  }

  function selectTask(taskId) {
    selectedTaskId = taskId || '';
    if (selectedTaskId) {
      localStorage.setItem('motion-collab-task', selectedTaskId);
    }
    const task = activeTask();
    if (task && !getMember(task, selectedMemberId)) {
      selectedMemberId = 'leader';
    }
    planDraft = null;
    planDraftTaskKey = '';
    renderAll();
    syncTerminalHost();
  }

  function selectMember(memberId) {
    const task = activeTask();
    if (!task || !getMember(task, memberId)) return;
    selectedMemberId = memberId;
    renderRoster(task);
    syncTerminalHost(true);
  }

  async function launchMemberSpec(taskId, spec, selectIt = false) {
    const existing = api.getSession(taskId, spec.memberId);
    if (existing && !existing.disposed && !existing.ended) {
      if (selectIt) {
        selectedMemberId = spec.memberId;
        syncTerminalHost(true);
      }
      return existing;
    }
    const session = await api.openSession(spec.cliId, spec.title, {
      cwd: spec.cwd,
      mode: 'new',
      model: spec.model || undefined,
      effort: spec.effort || undefined,
      collabPromptPath: spec.promptPath,
      stayInView: true,
      select: false,
      collabSelect: selectIt,
      collab: {
        taskId,
        memberId: spec.memberId,
        branchName: spec.branchName || '',
      },
    });
    if (session && selectIt) {
      selectedMemberId = spec.memberId;
    }
    renderAll();
    syncTerminalHost(selectIt);
    return session;
  }

  async function ensureMemberTerminal(task, memberId, selectIt = true) {
    const existing = api.getSession(task.id, memberId);
    if (existing && !existing.disposed && !existing.ended) {
      if (selectIt) selectMember(memberId);
      return existing;
    }
    try {
      const spec = await window.motion.collab.memberLaunch(task.id, memberId);
      return await launchMemberSpec(task.id, spec, selectIt);
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '无法启动该成员终端。', { tone: 'error' });
      return null;
    }
  }

  async function handleCreateSubmit(event) {
    event.preventDefault();
    const errEl = $id('collab-create-error');
    const submitBtn = $id('collab-create-submit');
    if (errEl) errEl.textContent = '';

    const title = ($id('collab-input-title')?.value || '').trim();
    const goal = ($id('collab-input-goal')?.value || '').trim();
    const isolationMode = $id('collab-input-isolation')?.value || 'worktree';
    const leaderName = ($id('collab-leader-name')?.value || '').trim() || '架构主控';
    const leaderCli = $id('collab-leader-cli')?.value || pickCliByIndex(0);
    const leaderModel = ($id('collab-leader-model')?.value || '').trim();

    const workerRows = Array.from(document.querySelectorAll('#collab-worker-rows .collab-member-row'));
    const workers = workerRows.map((row, idx) => ({
      id: `worker-${idx + 1}`,
      name: row.querySelector('.cw-name')?.value.trim() || `Worker ${idx + 1}`,
      role: row.querySelector('.cw-role')?.value.trim() || '',
      cliId: row.querySelector('.cw-cli')?.value || pickCliByIndex(idx + 1),
      access: row.querySelector('.cw-access')?.value || 'write',
      model: row.querySelector('.cw-model')?.value.trim() || '',
      effort: '',
    }));

    if (!title || !goal) {
      if (errEl) errEl.textContent = '请填写任务标题和总任务目标。';
      return;
    }
    if (!createProjectCwd) {
      if (errEl) errEl.textContent = '请先选择目标项目目录。';
      return;
    }
    if (!workers.length) {
      if (errEl) errEl.textContent = '请至少保留 1 个 Worker。';
      return;
    }

    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await window.motion.collab.create({
        title,
        goal,
        projectCwd: createProjectCwd,
        isolationMode,
        leader: {
          id: 'leader',
          name: leaderName,
          role: '任务规划、接口协调与最终验收',
          cliId: leaderCli,
          model: leaderModel,
          effort: '',
          access: 'write',
        },
        workers,
      });
      upsertTask(res.task);
      selectedTaskId = res.task.id;
      localStorage.setItem('motion-collab-task', res.task.id);
      selectedMemberId = 'leader';
      planDraft = null;
      planDraftTaskKey = '';

      const dialog = $id('collab-create-dialog');
      if (dialog?.open) dialog.close('created');
      $id('collab-input-title').value = '';
      $id('collab-input-goal').value = '';

      api.setView('collab');
      renderAll();
      await launchMemberSpec(res.task.id, res.leaderLaunch, true);
      api.toast(`已启动 ${cliMeta(res.leaderLaunch.cliId).name} 进行任务规划`, { tone: 'success' });
      ensurePolling();
    } catch (err) {
      if (errEl) errEl.textContent = typeof err === 'string' ? err : '创建协同任务失败。';
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  function buildPlanDraft(task) {
    const key = `${task.id}:${task.updatedAtMs}:${task.stage}`;
    if (planDraft && planDraftTaskKey === key) return planDraft;
    planDraftTaskKey = key;
    planDraft = {
      isolationMode: task.isolationMode,
      planSummary: task.planSummary || '',
      workers: task.workers.map((w) => ({
        id: w.id,
        name: w.name,
        role: w.role || '',
        cliId: w.cliId,
        model: w.model || '',
        effort: w.effort || '',
        access: w.access || 'write',
        subtaskTitle: w.subtaskTitle || w.name,
        subtaskPrompt: w.subtaskPrompt || '',
        fileScope: [...(w.fileScope || [])],
        acceptance: [...(w.acceptance || [])],
      })),
    };
    return planDraft;
  }

  async function savePlanDraft(task, silent = false) {
    if (!planDraft) return task;
    const updated = await window.motion.collab.updatePlan({
      taskId: task.id,
      isolationMode: planDraft.isolationMode,
      planSummary: planDraft.planSummary,
      workers: planDraft.workers,
    });
    upsertTask(updated);
    planDraft = null;
    planDraftTaskKey = '';
    if (!silent) api.toast('计划修改已保存', { tone: 'success' });
    renderAll();
    return updated;
  }

  async function handleDispatch(task) {
    try {
      await savePlanDraft(task, true);
      const res = await window.motion.collab.dispatch(task.id);
      upsertTask(res.task);
      renderAll();
      if (res.warnings?.length) {
        api.toast(res.warnings[0], { tone: 'warning' });
      }
      for (let i = 0; i < res.launches.length; i++) {
        await launchMemberSpec(res.task.id, res.launches[i], i === 0);
      }
      api.toast(`已派发 ${res.launches.length} 个 Worker 并行执行`, { tone: 'success' });
      ensurePolling();
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '派发 Worker 失败。', { tone: 'error' });
    }
  }

  async function handleMergeWorker(task, memberId) {
    try {
      const res = await window.motion.collab.mergeWorker(task.id, memberId);
      upsertTask(res.task);
      renderAll();
      if (res.conflicted) {
        api.toast(res.message || '合并存在冲突，可交给 Leader 解决。', { tone: 'error' });
      } else {
        api.toast(res.message || '已合并到主分支。', { tone: 'success' });
      }
      return res;
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '合并失败。', { tone: 'error' });
      return null;
    }
  }

  async function handleMergeAllReady(task) {
    const candidates = task.workers.filter(
      (w) => w.worktreePath && !w.merged && w.status === 'ready',
    );
    if (!candidates.length) {
      api.toast('没有待合并的 Worktree Worker。', { tone: 'info' });
      return;
    }
    for (const w of candidates) {
      const res = await handleMergeWorker(activeTask() || task, w.id);
      if (!res || res.conflicted) break;
    }
  }

  async function handleAbortMerge(task) {
    try {
      const updated = await window.motion.collab.abortMerge(task.id);
      upsertTask(updated);
      renderAll();
      api.toast('已中止冲突合并并恢复主工作区。', { tone: 'info' });
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '中止合并失败。', { tone: 'error' });
    }
  }

  async function handleIntegrate(task, extraNote = '') {
    try {
      const res = await window.motion.collab.prepareIntegrate(task.id, extraNote);
      upsertTask(res.task);
      selectedMemberId = 'leader';
      renderAll();
      const leaderSession = api.getSession(task.id, 'leader');
      if (leaderSession && !leaderSession.disposed && !leaderSession.ended) {
        api.sendInput(leaderSession, res.inlinePrompt + '\r');
        syncTerminalHost(true);
        api.toast('已将汇总材料发送给 Leader 终端', { tone: 'success' });
      } else {
        await launchMemberSpec(task.id, res.launch, true);
        api.toast('已启动 Leader 进行汇总验收', { tone: 'success' });
      }
      ensurePolling();
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '发送给 Leader 失败。', { tone: 'error' });
    }
  }

  async function handleCleanup(task, alsoComplete = false) {
    try {
      // Close live worker sessions running inside worktrees before removing directories on Windows!
      for (const w of task.workers) {
        if (w.worktreePath) {
          const s = api.getSession(task.id, w.id);
          if (s && !s.disposed) api.closeSession(s);
        }
      }
      const updated = alsoComplete
        ? await window.motion.collab.complete(task.id, true)
        : await window.motion.collab.cleanup(task.id);
      upsertTask(updated);
      renderAll();
      syncTerminalHost();
      api.toast(alsoComplete ? '协同任务已完成并清理 Worktree' : '已清理临时 Worktree 与分支', { tone: 'success' });
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '清理失败。', { tone: 'error' });
    }
  }

  async function handleCompleteOnly(task) {
    try {
      const updated = await window.motion.collab.complete(task.id, false);
      upsertTask(updated);
      renderAll();
      api.toast('已标记协同任务完成', { tone: 'success' });
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '操作失败。', { tone: 'error' });
    }
  }

  async function handleDeleteTask(task) {
    if (!task) return;
    try {
      for (const s of api.getSessionsForTask(task.id)) {
        if (!s.disposed) api.closeSession(s);
      }
      await window.motion.collab.delete(task.id);
      tasks = tasks.filter((t) => t.id !== task.id);
      selectedTaskId = tasks[0]?.id || '';
      selectedMemberId = 'leader';
      updateCollabBadge();
      renderAll();
      syncTerminalHost();
      api.toast('已删除协同任务记录', { tone: 'info' });
    } catch (err) {
      api.toast(typeof err === 'string' ? err : '删除任务失败。', { tone: 'error' });
    }
  }

  function openReworkDialog(task, memberId) {
    const member = getMember(task, memberId);
    if (!member) return;
    reworkMemberId = memberId;
    const targetEl = $id('collab-rework-target');
    if (targetEl) targetEl.textContent = `${member.name} · ${cliMeta(member.cliId).name}`;
    const input = $id('collab-rework-input');
    if (input) input.value = '';
    const errEl = $id('collab-rework-error');
    if (errEl) errEl.textContent = '';
    const dialog = $id('collab-rework-dialog');
    if (dialog && !dialog.open) {
      dialog.showModal();
      input?.focus();
    }
  }

  async function handleReworkSubmit(event) {
    event.preventDefault();
    const task = activeTask();
    if (!task || !reworkMemberId) return;
    const feedback = ($id('collab-rework-input')?.value || '').trim();
    const errEl = $id('collab-rework-error');
    if (!feedback) {
      if (errEl) errEl.textContent = '请输入具体的修改要求。';
      return;
    }
    const submitBtn = $id('collab-rework-submit');
    if (submitBtn) submitBtn.disabled = true;
    try {
      const res = await window.motion.collab.prepareRework(task.id, reworkMemberId, feedback);
      upsertTask(res.task);
      const dialog = $id('collab-rework-dialog');
      if (dialog?.open) dialog.close('sent');

      selectedMemberId = reworkMemberId;
      renderAll();
      const session = api.getSession(task.id, reworkMemberId);
      if (session && !session.disposed && !session.ended) {
        api.sendInput(session, res.inlinePrompt + '\r');
        syncTerminalHost(true);
        api.toast('已向该 Worker 终端注入返工要求', { tone: 'success' });
      } else {
        await launchMemberSpec(task.id, res.launch, true);
        api.toast('已重启该 Worker 执行返工修改', { tone: 'success' });
      }
      ensurePolling();
    } catch (err) {
      if (errEl) errEl.textContent = typeof err === 'string' ? err : '发送返工指令失败。';
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  function renderColoredDiff(preEl, diffText) {
    preEl.replaceChildren();
    if (!diffText || !diffText.trim()) {
      preEl.textContent = '暂无代码变更 Diff。';
      return;
    }
    const frag = document.createDocumentFragment();
    for (const line of diffText.split('\n')) {
      const span = document.createElement('span');
      span.className = 'diff-line';
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff --git')) {
        span.classList.add('diff-meta');
      } else if (line.startsWith('@@')) {
        span.classList.add('diff-hunk');
      } else if (line.startsWith('+')) {
        span.classList.add('diff-add');
      } else if (line.startsWith('-')) {
        span.classList.add('diff-del');
      }
      span.textContent = line + '\n';
      frag.append(span);
    }
    preEl.append(frag);
  }

  function setInspectTab(tab) {
    const isReport = tab === 'report';
    $id('collab-tab-report')?.setAttribute('aria-selected', String(isReport));
    $id('collab-tab-diff')?.setAttribute('aria-selected', String(!isReport));
    const reportPanel = $id('collab-panel-report');
    const diffPanel = $id('collab-panel-diff');
    if (reportPanel) reportPanel.hidden = !isReport;
    if (diffPanel) diffPanel.hidden = isReport;
  }

  async function openInspectDialog(task, memberId, defaultTab = 'report') {
    const member = getMember(task, memberId);
    if (!member) return;
    const seq = ++inspectSeq;
    inspectingMemberId = memberId;
    const dialog = $id('collab-inspect-dialog');
    if (!dialog) return;
    // Whatever is shown when this request settles must still be the member it was made for.
    const isStale = () =>
      seq !== inspectSeq
      || !dialog.open
      || inspectingMemberId !== memberId
      || activeTask()?.id !== task.id;

    $id('collab-inspect-title').textContent = `${member.name} · ${member.subtaskTitle || member.role || cliMeta(member.cliId).name}`;
    $id('collab-inspect-meta').textContent = member.branchName
      ? `分支 ${member.branchName} · ${member.worktreePath}`
      : task.projectCwd;
    $id('collab-inspect-report').textContent = '加载中…';
    $id('collab-inspect-files').replaceChildren();
    $id('collab-inspect-diff').textContent = '加载中…';

    const mergeBtn = $id('collab-inspect-merge');
    if (mergeBtn) {
      mergeBtn.hidden = !(member.worktreePath && !member.merged && member.access === 'write');
    }

    setInspectTab(defaultTab);
    if (!dialog.open) dialog.showModal();

    try {
      const info = await window.motion.collab.workerDiff(task.id, memberId);
      if (isStale()) return;
      $id('collab-inspect-report').textContent = info.reportContent?.trim()
        ? info.reportContent
        : '该 Worker 尚未写入交付报告文件。';

      const filesWrap = $id('collab-inspect-files');
      filesWrap.replaceChildren();
      if (info.files?.length) {
        for (const f of info.files) {
          const chip = document.createElement('div');
          chip.className = 'collab-file-chip mono';
          const st = document.createElement('span');
          st.className = 'file-status';
          st.textContent = f.status;
          const p = document.createElement('span');
          p.className = 'file-path';
          p.textContent = f.path;
          chip.append(st, p);
          if (f.additions != null || f.deletions != null) {
            const stat = document.createElement('span');
            stat.className = 'file-stat';
            stat.textContent = `+${f.additions ?? 0} -${f.deletions ?? 0}`;
            chip.append(stat);
          }
          filesWrap.append(chip);
        }
      } else {
        const none = document.createElement('span');
        none.className = 'collab-muted';
        none.textContent = '未检测到文件改动';
        filesWrap.append(none);
      }

      renderColoredDiff($id('collab-inspect-diff'), info.diff);
    } catch (err) {
      if (isStale()) return;
      $id('collab-inspect-diff').textContent = typeof err === 'string' ? err : '读取 Diff 失败。';
    }
  }

  function renderTaskSelector() {
    const select = $id('collab-task-select');
    const delBtn = $id('collab-delete-btn');
    if (!select) return;
    select.replaceChildren();
    if (!tasks.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无协同任务';
      select.append(opt);
      select.disabled = true;
      if (delBtn) delBtn.hidden = true;
      return;
    }
    select.disabled = false;
    if (delBtn) delBtn.hidden = false;
    const current = activeTask();
    for (const task of tasks) {
      const opt = document.createElement('option');
      opt.value = task.id;
      const doneTag = task.stage === 'completed' ? ' [已完成]' : '';
      opt.textContent = `${task.title}${doneTag}`;
      if (current && task.id === current.id) opt.selected = true;
      select.append(opt);
    }
  }

  function renderStepper(task) {
    const ol = $id('collab-stepper');
    if (!ol) return;
    ol.replaceChildren();
    const curIdx = STAGE_INDEX[task.stage] ?? 0;
    STAGES.forEach((st, idx) => {
      const li = document.createElement('li');
      li.className = 'collab-step';
      if (idx < curIdx) li.dataset.state = 'done';
      else if (idx === curIdx) li.dataset.state = 'active';
      else li.dataset.state = 'upcoming';
      const dot = document.createElement('span');
      dot.className = 'collab-step-dot';
      dot.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.textContent = st.label;
      li.append(dot, label);
      ol.append(li);
    });
  }

  function memberEffectiveStatus(task, member) {
    const session = api.getSession(task.id, member.id);
    if (member.status === 'conflict') return STATUS_META.conflict;
    if (member.status === 'merged') return STATUS_META.merged;
    if (member.status === 'ready') return STATUS_META.ready;
    if (session && !session.disposed && !session.ended) {
      if (session.agentState === 'attention') return { label: '需关注', tone: 'warn' };
      if (session.agentState === 'idle') return { label: '待输入', tone: 'info' };
      if (member.status === 'rework') return STATUS_META.rework;
      return { label: '运行中', tone: 'running' };
    }
    return STATUS_META[member.status] || STATUS_META.pending;
  }

  function renderRoster(task) {
    const container = $id('collab-roster');
    if (!container) return;
    container.replaceChildren();

    const doneWorkers = task.workers.filter((w) => ['ready', 'merged'].includes(w.status)).length;
    const progressEl = $id('collab-progress-pill');
    if (progressEl) {
      progressEl.textContent = `${doneWorkers}/${task.workers.length} 就绪`;
    }

    for (const member of allMembers(task)) {
      const isLeader = member.id === 'leader';
      const isSelected = selectedMemberId === member.id;
      const cli = cliMeta(member.cliId);
      const eff = memberEffectiveStatus(task, member);
      const session = api.getSession(task.id, member.id);
      const live = Boolean(session && !session.disposed && !session.ended);

      const card = document.createElement('div');
      card.className = 'collab-member-card';
      card.dataset.selected = String(isSelected);
      card.dataset.tone = eff.tone;

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'collab-member-select';
      mainBtn.setAttribute('aria-pressed', String(isSelected));
      mainBtn.addEventListener('click', () => selectMember(member.id));

      const topRow = document.createElement('div');
      topRow.className = 'collab-member-top';

      const mark = window.MotionIcons
        ? window.MotionIcons.createBrandBadge(member.cliId, {
          cli,
          size: 13,
          variant: 'pill',
          className: 'collab-member-mark',
        })
        : (() => {
          const el = document.createElement('span');
          el.className = 'collab-member-mark mono';
          el.textContent = cli.mark;
          el.style.color = cli.color;
          return el;
        })();

      const nameEl = document.createElement('strong');
      nameEl.className = 'collab-member-name';
      nameEl.textContent = member.name;

      const roleTag = document.createElement('span');
      roleTag.className = 'collab-access-tag';
      roleTag.textContent = isLeader ? '主控' : (member.access === 'readonly' ? '只读' : '可写');

      const statusPill = document.createElement('span');
      statusPill.className = 'collab-status-pill';
      statusPill.dataset.tone = eff.tone;
      statusPill.textContent = eff.label;

      topRow.append(mark, nameEl, roleTag, statusPill);

      const subRow = document.createElement('div');
      subRow.className = 'collab-member-sub';
      const subTitle = document.createElement('span');
      subTitle.className = 'collab-member-task';
      subTitle.textContent = member.subtaskTitle || member.role || cli.name;
      const cliLabel = document.createElement('span');
      cliLabel.className = 'collab-member-cli mono';
      cliLabel.textContent = member.model ? `${cli.name} · ${member.model}` : cli.name;
      subRow.append(subTitle, cliLabel);

      mainBtn.append(topRow, subRow);
      card.append(mainBtn);

      const actions = document.createElement('div');
      actions.className = 'collab-member-actions';

      if (!live) {
        const startBtn = document.createElement('button');
        startBtn.type = 'button';
        startBtn.className = 'button ghost mini';
        startBtn.textContent = session?.ended ? '重启' : '启动';
        startBtn.addEventListener('click', () => ensureMemberTerminal(task, member.id, true));
        actions.append(startBtn);
      }

      if (!isLeader) {
        if (task.stage !== 'planning' && task.stage !== 'plan_review') {
          const inspectBtn = document.createElement('button');
          inspectBtn.type = 'button';
          inspectBtn.className = 'button ghost mini';
          inspectBtn.textContent = member.reportContent ? '报告 / Diff' : 'Diff';
          inspectBtn.addEventListener('click', () => openInspectDialog(task, member.id, member.reportContent ? 'report' : 'diff'));
          actions.append(inspectBtn);

          const reworkBtn = document.createElement('button');
          reworkBtn.type = 'button';
          reworkBtn.className = 'button ghost mini';
          reworkBtn.textContent = member.reworkCount > 0 ? `返工 (${member.reworkCount})` : '返工';
          reworkBtn.addEventListener('click', () => openReworkDialog(task, member.id));
          actions.append(reworkBtn);

          if (member.worktreePath && !member.merged && member.access === 'write') {
            const mergeBtn = document.createElement('button');
            mergeBtn.type = 'button';
            mergeBtn.className = 'button secondary mini';
            mergeBtn.textContent = member.status === 'conflict' ? '重试合并' : '合并';
            mergeBtn.addEventListener('click', () => handleMergeWorker(task, member.id));
            actions.append(mergeBtn);
          }

          if (['running', 'rework', 'pending'].includes(member.status)) {
            const doneBtn = document.createElement('button');
            doneBtn.type = 'button';
            doneBtn.className = 'button ghost mini';
            doneBtn.textContent = '标为就绪';
            doneBtn.addEventListener('click', async () => {
              try {
                const updated = await window.motion.collab.markMember(task.id, member.id, 'ready');
                upsertTask(updated);
                renderAll();
              } catch (err) {
                api.toast(typeof err === 'string' ? err : '标记失败。', { tone: 'error' });
              }
            });
            actions.append(doneBtn);
          }
        }
      }

      if (actions.children.length) {
        card.append(actions);
      }

      container.append(card);
    }
  }

  function renderStagePanel(task) {
    const panel = $id('collab-stage-panel');
    if (!panel) return;
    panel.replaceChildren();

    if (task.stage === 'planning') {
      const head = document.createElement('div');
      head.className = 'collab-section-head';
      const h2 = document.createElement('h2');
      h2.textContent = '等待 Leader 输出计划';
      head.append(h2);

      const note = document.createElement('p');
      note.className = 'collab-stage-note mono';
      note.textContent = `.terminal-motion/collab/${task.id}/plan.json`;

      const row = document.createElement('div');
      row.className = 'collab-stage-actions';

      const syncBtn = document.createElement('button');
      syncBtn.type = 'button';
      syncBtn.className = 'button secondary compact';
      syncBtn.textContent = '立即检测计划';
      syncBtn.addEventListener('click', () => syncActiveTask(true));

      const manualBtn = document.createElement('button');
      manualBtn.type = 'button';
      manualBtn.className = 'button ghost compact';
      manualBtn.textContent = '手动编辑子任务';
      manualBtn.addEventListener('click', async () => {
        try {
          const updated = await window.motion.collab.markMember(task.id, 'leader', 'ready');
          upsertTask(updated);
          renderAll();
        } catch (err) {
          api.toast(typeof err === 'string' ? err : '操作失败。', { tone: 'error' });
        }
      });

      row.append(syncBtn, manualBtn);
      panel.append(head, note, row);
      return;
    }

    if (task.stage === 'plan_review') {
      const draft = buildPlanDraft(task);
      const head = document.createElement('div');
      head.className = 'collab-section-head';
      const h2 = document.createElement('h2');
      h2.textContent = '确认拆解计划';
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'button ghost mini';
      addBtn.textContent = '+ 子任务';
      addBtn.addEventListener('click', () => {
        // Ids must stay unique: after removing a worker, `length + 1` can collide with an
        // existing one (shared worktree, branch and report paths).
        const used = new Set(draft.workers.map((w) => w.id));
        let n = draft.workers.length + 1;
        while (used.has(`worker-${n}`)) n++;
        draft.workers.push({
          id: `worker-${n}`,
          name: `Worker ${n}`,
          role: '',
          cliId: pickCliByIndex(n),
          model: '',
          effort: '',
          access: 'write',
          subtaskTitle: `子任务 ${n}`,
          subtaskPrompt: '',
          fileScope: [],
          acceptance: [],
        });
        renderStagePanel(task);
      });
      head.append(h2, addBtn);

      const summaryInput = document.createElement('textarea');
      summaryInput.className = 'collab-plan-summary';
      summaryInput.rows = 2;
      summaryInput.placeholder = '整体方案摘要…';
      summaryInput.value = draft.planSummary;
      summaryInput.setAttribute('aria-label', '整体方案摘要');
      summaryInput.addEventListener('input', () => { draft.planSummary = summaryInput.value; });

      const list = document.createElement('div');
      list.className = 'collab-plan-list';

      draft.workers.forEach((w, idx) => {
        const item = document.createElement('div');
        item.className = 'collab-plan-card';

        const r1 = document.createElement('div');
        r1.className = 'collab-plan-row';

        const titleInput = document.createElement('input');
        titleInput.type = 'text';
        titleInput.value = w.subtaskTitle;
        titleInput.placeholder = '子任务标题';
        titleInput.setAttribute('aria-label', `${w.name} 子任务标题`);
        titleInput.addEventListener('input', () => { w.subtaskTitle = titleInput.value; });

        const cliSel = document.createElement('select');
        cliSel.setAttribute('aria-label', `${w.name} CLI`);
        populateCliSelect(cliSel, w.cliId);
        cliSel.addEventListener('change', () => { w.cliId = cliSel.value; });

        const accSel = document.createElement('select');
        accSel.setAttribute('aria-label', `${w.name} 权限`);
        for (const [val, label] of [['write', '可写'], ['readonly', '只读']]) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = label;
          if (w.access === val) opt.selected = true;
          accSel.append(opt);
        }
        accSel.addEventListener('change', () => { w.access = accSel.value; });

        const rmBtn = document.createElement('button');
        rmBtn.type = 'button';
        rmBtn.className = 'icon-btn mini';
        rmBtn.textContent = '×';
        rmBtn.disabled = draft.workers.length <= 1;
        rmBtn.setAttribute('aria-label', `删除 ${w.name}`);
        rmBtn.addEventListener('click', () => {
          if (draft.workers.length <= 1) return;
          draft.workers.splice(idx, 1);
          renderStagePanel(task);
        });

        r1.append(titleInput, cliSel, accSel, rmBtn);

        const filesInput = document.createElement('input');
        filesInput.type = 'text';
        filesInput.className = 'mono';
        filesInput.placeholder = '负责文件范围（逗号分隔，可选）';
        filesInput.value = (w.fileScope || []).join(', ');
        filesInput.setAttribute('aria-label', `${w.name} 文件范围`);
        filesInput.addEventListener('input', () => {
          w.fileScope = filesInput.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
        });

        const promptInput = document.createElement('textarea');
        promptInput.rows = 3;
        promptInput.placeholder = '给该 Worker 的执行指令…';
        promptInput.value = w.subtaskPrompt;
        promptInput.setAttribute('aria-label', `${w.name} 指令`);
        promptInput.addEventListener('input', () => { w.subtaskPrompt = promptInput.value; });

        item.append(r1, filesInput, promptInput);
        list.append(item);
      });

      const foot = document.createElement('div');
      foot.className = 'collab-stage-actions';

      if (task.isGitRepo && task.baseCommit) {
        const isoSel = document.createElement('select');
        isoSel.className = 'collab-iso-inline';
        isoSel.setAttribute('aria-label', '隔离模式');
        for (const [val, label] of [['worktree', 'Worktree 隔离'], ['shared', '共享目录']]) {
          const opt = document.createElement('option');
          opt.value = val;
          opt.textContent = label;
          if (draft.isolationMode === val) opt.selected = true;
          isoSel.append(opt);
        }
        isoSel.addEventListener('change', () => { draft.isolationMode = isoSel.value; });
        foot.append(isoSel);
      }

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'button secondary compact';
      saveBtn.textContent = '保存修改';
      saveBtn.addEventListener('click', () => {
        savePlanDraft(task).catch((err) => {
          api.toast(typeof err === 'string' ? err : '保存计划失败。', { tone: 'error' });
        });
      });

      const dispatchBtn = document.createElement('button');
      dispatchBtn.type = 'button';
      dispatchBtn.className = 'button primary compact';
      dispatchBtn.textContent = '确认并派发 Workers';
      dispatchBtn.addEventListener('click', () => handleDispatch(task));

      foot.append(saveBtn, dispatchBtn);
      panel.append(head, summaryInput, list, foot);
      return;
    }

    if (task.stage === 'executing' || task.stage === 'review') {
      const head = document.createElement('div');
      head.className = 'collab-section-head';
      const h2 = document.createElement('h2');
      h2.textContent = task.stage === 'review' ? '审阅与合入' : '并行执行中';
      head.append(h2);

      const row = document.createElement('div');
      row.className = 'collab-stage-actions';

      const unmergedReady = task.workers.filter((w) => w.worktreePath && !w.merged && w.status === 'ready');
      if (unmergedReady.length) {
        const mergeAllBtn = document.createElement('button');
        mergeAllBtn.type = 'button';
        mergeAllBtn.className = 'button secondary compact';
        mergeAllBtn.textContent = `全部合并 (${unmergedReady.length})`;
        mergeAllBtn.addEventListener('click', () => handleMergeAllReady(task));
        row.append(mergeAllBtn);
      }

      const integrateBtn = document.createElement('button');
      integrateBtn.type = 'button';
      integrateBtn.className = 'button primary compact';
      integrateBtn.textContent = '交给 Leader 汇总验收';
      integrateBtn.addEventListener('click', () => handleIntegrate(task));
      row.append(integrateBtn);

      panel.append(head, row);
      return;
    }

    if (task.stage === 'integrating') {
      const head = document.createElement('div');
      head.className = 'collab-section-head';
      const h2 = document.createElement('h2');
      h2.textContent = 'Leader 汇总验收';
      head.append(h2);
      panel.append(head);

      if (task.integrationSummary) {
        const pre = document.createElement('pre');
        pre.className = 'collab-summary-box';
        pre.textContent = task.integrationSummary;
        panel.append(pre);
      }

      const row = document.createElement('div');
      row.className = 'collab-stage-actions';

      const hasWorktrees = task.workers.some((w) => w.worktreePath || w.branchName);
      if (hasWorktrees && !task.worktreesCleaned) {
        const finishCleanBtn = document.createElement('button');
        finishCleanBtn.type = 'button';
        finishCleanBtn.className = 'button primary compact';
        finishCleanBtn.textContent = '完成并清理 Worktree';
        finishCleanBtn.addEventListener('click', () => handleCleanup(task, true));
        row.append(finishCleanBtn);
      }

      const doneBtn = document.createElement('button');
      doneBtn.type = 'button';
      doneBtn.className = hasWorktrees && !task.worktreesCleaned ? 'button secondary compact' : 'button primary compact';
      doneBtn.textContent = '标记完成';
      doneBtn.addEventListener('click', () => handleCompleteOnly(task));
      row.append(doneBtn);

      panel.append(row);
      return;
    }

    // Completed
    const head = document.createElement('div');
    head.className = 'collab-section-head';
    const h2 = document.createElement('h2');
    h2.textContent = '任务已完成';
    head.append(h2);
    panel.append(head);

    if (task.integrationSummary) {
      const pre = document.createElement('pre');
      pre.className = 'collab-summary-box';
      pre.textContent = task.integrationSummary;
      panel.append(pre);
    }

    const row = document.createElement('div');
    row.className = 'collab-stage-actions';
    const hasWorktrees = task.workers.some((w) => w.worktreePath || w.branchName);
    if (hasWorktrees && !task.worktreesCleaned) {
      const cleanBtn = document.createElement('button');
      cleanBtn.type = 'button';
      cleanBtn.className = 'button secondary compact';
      cleanBtn.textContent = '清理临时 Worktree';
      cleanBtn.addEventListener('click', () => handleCleanup(task, false));
      row.append(cleanBtn);
    }
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'button primary compact';
    newBtn.textContent = '新建协同任务';
    newBtn.addEventListener('click', () => openCreateDialog());
    row.append(newBtn);
    panel.append(row);
  }

  function renderAll() {
    renderTaskSelector();
    const task = activeTask();
    const emptyEl = $id('collab-empty');
    const bodyEl = $id('collab-task-body');
    if (!task) {
      if (emptyEl) emptyEl.hidden = false;
      if (bodyEl) bodyEl.hidden = true;
      renderEmptyPresets();
      syncTerminalHost();
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    if (bodyEl) bodyEl.hidden = false;

    $id('collab-task-title').textContent = task.title;
    const isoPill = $id('collab-isolation-pill');
    if (isoPill) {
      isoPill.textContent = task.isolationMode === 'worktree' ? 'Worktree' : '共享目录';
      isoPill.dataset.mode = task.isolationMode;
    }
    const projEl = $id('collab-task-project');
    if (projEl) {
      projEl.textContent = api.shortDirName(task.projectCwd);
      projEl.title = task.projectCwd;
    }
    const branchEl = $id('collab-task-branch');
    if (branchEl) {
      branchEl.textContent = task.baseBranch || '';
      branchEl.hidden = !task.baseBranch;
    }

    renderStepper(task);

    const conflicts = task.workers.filter((w) => w.status === 'conflict');
    const conflictBanner = $id('collab-conflict-banner');
    if (conflictBanner) {
      conflictBanner.hidden = conflicts.length === 0;
      if (conflicts.length) {
        const files = conflicts.flatMap((w) => w.conflictFiles || []);
        $id('collab-conflict-files').textContent = files.join(', ') || '主仓库存在未解决冲突';
      }
    }

    renderRoster(task);
    renderStagePanel(task);
  }

  function syncTerminalHost(focusTerminal = false) {
    const host = $id('collab-terminal-host');
    const mainTerminals = $id('terminals');
    const emptyOverlay = $id('collab-terminal-empty');
    const emptyMsg = $id('collab-terminal-empty-msg');
    const emptyBtn = $id('collab-terminal-empty-btn');
    const markEl = $id('collab-term-mark');
    const nameEl = $id('collab-term-name');
    const stateEl = $id('collab-term-state');
    const cwdEl = $id('collab-term-cwd');
    const launchBtn = $id('collab-term-launch');
    const popoutBtn = $id('collab-term-popout');
    const attachBtn = $id('collab-term-attach');
    const clearBtn = $id('collab-term-clear');

    if (!host || !mainTerminals) return;
    const inCollabView = api.getCurrentView() === 'collab';

    // When leaving collab view, move all panes back to #terminals cleanly.
    if (!inCollabView) {
      for (const pane of Array.from(host.children)) {
        mainTerminals.append(pane);
      }
      return;
    }

    const task = activeTask();
    const member = getMember(task, selectedMemberId);
    const selectedSession = task && member ? api.getSession(task.id, member.id) : null;

    // Move panes of non-selected sessions back or hide them inside host.
    for (const pane of Array.from(host.children)) {
      if (!selectedSession || pane !== selectedSession.pane) {
        pane.hidden = true;
      }
    }

    if (!task || !member) {
      if (markEl) markEl.textContent = '';
      if (nameEl) nameEl.textContent = '未选择成员';
      if (stateEl) stateEl.hidden = true;
      if (cwdEl) cwdEl.textContent = '';
      if (launchBtn) launchBtn.hidden = true;
      if (popoutBtn) popoutBtn.hidden = true;
      if (attachBtn) attachBtn.hidden = true;
      if (clearBtn) clearBtn.hidden = true;
      if (emptyOverlay) emptyOverlay.hidden = false;
      if (emptyMsg) emptyMsg.textContent = '新建或选择一个协同任务后，可在此直接操作各 CLI 终端。';
      if (emptyBtn) emptyBtn.hidden = true;
      return;
    }

    const cli = cliMeta(member.cliId);
    const eff = memberEffectiveStatus(task, member);
    if (markEl) {
      if (window.MotionIcons) {
        markEl.replaceChildren(window.MotionIcons.createBrandBadge(member.cliId, {
          cli,
          size: 13,
          variant: 'pill',
        }));
      } else {
        markEl.textContent = cli.mark;
        markEl.style.color = cli.color;
      }
    }
    if (nameEl) nameEl.textContent = `${member.name} · ${cli.name}`;
    if (stateEl) {
      stateEl.hidden = false;
      stateEl.dataset.tone = eff.tone;
      stateEl.textContent = eff.label;
    }
    if (cwdEl) {
      const displayPath = member.branchName ? `${member.branchName} · ${member.worktreePath}` : task.projectCwd;
      cwdEl.textContent = displayPath;
      cwdEl.title = member.worktreePath || task.projectCwd;
    }

    if (selectedSession && !selectedSession.disposed) {
      if (selectedSession.pane.parentElement !== host) {
        host.append(selectedSession.pane);
      }
      selectedSession.pane.hidden = false;
      if (emptyOverlay) emptyOverlay.hidden = true;
      if (launchBtn) launchBtn.hidden = !selectedSession.ended;
      if (launchBtn && selectedSession.ended) launchBtn.textContent = '重启终端';
      if (popoutBtn) popoutBtn.hidden = false;
      if (attachBtn) attachBtn.hidden = Boolean(selectedSession.ended);
      if (clearBtn) clearBtn.hidden = false;
      requestAnimationFrame(() => {
        api.fitSession(selectedSession);
        if (focusTerminal && !selectedSession.ended) {
          selectedSession.terminal.focus();
        }
      });
    } else {
      if (emptyOverlay) emptyOverlay.hidden = false;
      if (emptyMsg) {
        emptyMsg.textContent = `${member.name}（${cli.name}）终端尚未运行。`;
      }
      if (emptyBtn) {
        emptyBtn.hidden = false;
        emptyBtn.textContent = `启动 ${member.name} 终端`;
      }
      if (launchBtn) {
        launchBtn.hidden = false;
        launchBtn.textContent = '启动终端';
      }
      if (popoutBtn) popoutBtn.hidden = true;
      if (attachBtn) attachBtn.hidden = true;
      if (clearBtn) clearBtn.hidden = true;
    }
  }

  async function syncActiveTask(manual = false) {
    const task = activeTask();
    if (!task || pollingInFlight) return;
    pollingInFlight = true;
    try {
      const prevStage = task.stage;
      const prevReady = task.workers.filter((w) => w.status === 'ready').length;
      const updated = await window.motion.collab.sync(task.id);
      upsertTask(updated);
      const nextReady = updated.workers.filter((w) => w.status === 'ready').length;
      if (prevStage === 'planning' && updated.stage === 'plan_review') {
        api.toast('Leader 计划已生成，请确认并派发 Workers', { tone: 'success' });
        renderAll();
      } else if (nextReady > prevReady) {
        api.toast(`已有 ${nextReady}/${updated.workers.length} 个 Worker 提交报告`, { tone: 'success' });
        renderAll();
      } else if (manual) {
        renderAll();
        api.toast('协同状态已同步', { tone: 'info' });
      } else if (updated.updatedAtMs !== task.updatedAtMs) {
        renderAll();
      }
    } catch {
      if (manual) api.toast('同步协同状态失败', { tone: 'error' });
    } finally {
      pollingInFlight = false;
    }
  }

  function ensurePolling() {
    const shouldPoll = tasks.some((t) => ['planning', 'executing', 'integrating'].includes(t.stage));
    if (!shouldPoll) {
      clearInterval(pollTimer);
      pollTimer = null;
      return;
    }
    if (!pollTimer) {
      pollTimer = setInterval(() => {
        if (!document.hidden) syncActiveTask(false);
      }, 2500);
    }
  }

  async function loadTasks() {
    if (!window.motion?.collab?.list) return;
    try {
      tasks = await window.motion.collab.list();
      if (!selectedTaskId && tasks.length) {
        selectedTaskId = tasks[0].id;
      }
      updateCollabBadge();
      renderAll();
      ensurePolling();
    } catch {
      // Ignore startup errors.
    }
  }

  function bindEvents() {
    if (bound) return;
    bound = true;

    $id('collab-task-select')?.addEventListener('change', (e) => selectTask(e.target.value));
    $id('collab-new-btn')?.addEventListener('click', () => openCreateDialog());
    $id('collab-empty-create')?.addEventListener('click', () => openCreateDialog());
    $id('collab-sync-btn')?.addEventListener('click', () => syncActiveTask(true));
    $id('collab-delete-btn')?.addEventListener('click', () => handleDeleteTask(activeTask()));

    $id('collab-resolve-conflict-btn')?.addEventListener('click', () => {
      const task = activeTask();
      if (task) handleIntegrate(task, '请优先解决当前主工作区的 Git 合并冲突并完成提交。');
    });
    $id('collab-abort-merge-btn')?.addEventListener('click', () => {
      const task = activeTask();
      if (task) handleAbortMerge(task);
    });

    $id('collab-term-launch')?.addEventListener('click', () => {
      const task = activeTask();
      if (task) ensureMemberTerminal(task, selectedMemberId, true);
    });
    $id('collab-terminal-empty-btn')?.addEventListener('click', () => {
      const task = activeTask();
      if (task) ensureMemberTerminal(task, selectedMemberId, true);
    });
    $id('collab-term-popout')?.addEventListener('click', () => {
      const task = activeTask();
      const session = task ? api.getSession(task.id, selectedMemberId) : null;
      if (session) api.selectInTerminalView(session);
    });
    $id('collab-term-attach')?.addEventListener('click', () => {
      const task = activeTask();
      const session = task ? api.getSession(task.id, selectedMemberId) : null;
      if (session && !session.ended) api.attachFilesToSession?.(session);
    });
    $id('collab-term-clear')?.addEventListener('click', () => {
      const task = activeTask();
      const session = task ? api.getSession(task.id, selectedMemberId) : null;
      if (session) api.clearSession(session);
    });

    $id('collab-add-worker-btn')?.addEventListener('click', () => {
      const rows = $id('collab-worker-rows');
      if (!rows || rows.children.length >= 8) return;
      const n = rows.children.length + 1;
      rows.append(createWorkerFormRow({
        name: `Worker ${n}`,
        cliId: pickCliByIndex(n),
        access: 'write',
      }));
    });

    $id('collab-input-project-btn')?.addEventListener('click', async () => {
      try {
        const res = await api.pickDirectory(createProjectCwd);
        if (res && !res.canceled && res.path) {
          createProjectCwd = res.path;
          const el = $id('collab-input-project-path');
          if (el) {
            el.textContent = res.path;
            el.title = res.path;
          }
        }
      } catch { /* ignore */ }
    });

    $id('collab-create-form')?.addEventListener('submit', handleCreateSubmit);
    $id('collab-rework-form')?.addEventListener('submit', handleReworkSubmit);

    $id('collab-tab-report')?.addEventListener('click', () => setInspectTab('report'));
    $id('collab-tab-diff')?.addEventListener('click', () => setInspectTab('diff'));

    $id('collab-inspect-rework')?.addEventListener('click', () => {
      const task = activeTask();
      const inspectDialog = $id('collab-inspect-dialog');
      if (inspectDialog?.open) inspectDialog.close();
      if (task && inspectingMemberId) openReworkDialog(task, inspectingMemberId);
    });

    $id('collab-inspect-merge')?.addEventListener('click', async () => {
      const task = activeTask();
      if (!task || !inspectingMemberId) return;
      const res = await handleMergeWorker(task, inspectingMemberId);
      if (res && !res.conflicted) {
        const inspectDialog = $id('collab-inspect-dialog');
        if (inspectDialog?.open) inspectDialog.close('merged');
      }
    });

    // Reset returnValue on close for all collab dialogs (modern-web-guidance dialog rule).
    for (const dlgId of ['collab-create-dialog', 'collab-inspect-dialog', 'collab-rework-dialog']) {
      const dlg = $id(dlgId);
      if (!dlg) continue;
      dlg.querySelectorAll('[data-close]').forEach((btn) => {
        btn.addEventListener('click', () => dlg.close('cancel'));
      });
      dlg.addEventListener('close', () => {
        dlg.returnValue = '';
      });
    }

    const host = $id('collab-terminal-host');
    if (host && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (api.getCurrentView() !== 'collab') return;
        const task = activeTask();
        const session = task ? api.getSession(task.id, selectedMemberId) : null;
        if (session && !session.disposed) api.fitSession(session);
      });
      resizeObserver.observe(host);
    }
  }

  window.collabUI = Object.freeze({
    init(hooks) {
      Object.assign(api, hooks || {});
      bindEvents();
      loadTasks();
    },
    onCatalogUpdated() {
      renderAll();
    },
    onViewChanged(viewName) {
      syncTerminalHost(viewName === 'collab');
      if (viewName === 'collab') {
        loadTasks();
        syncActiveTask(false);
      }
    },
    onSessionStateChanged(session) {
      if (!session?.collab) return;
      const task = activeTask();
      if (task && task.id === session.collab.taskId) {
        renderRoster(task);
        if (api.getCurrentView() === 'collab' && selectedMemberId === session.collab.memberId) {
          syncTerminalHost(false);
        }
      }
    },
    openCreateDialog(presetId) {
      api.setView('collab');
      openCreateDialog(presetId);
    },
    syncTerminalHost,
  });
})();
