const byId = id => document.getElementById(id);
const state = { account: null, project: null, preview: null, action: null, printer: null };
const tabs = [...document.querySelectorAll('.admin-tabs [role="tab"]')];
const agentForm = byId('agent-form');
const passwordForm = byId('admin-password-form');
const previewForm = byId('admin-preview-form');
const previewsPanel = byId('admin-previews-panel');
const stoppedProjects = byId('admin-stopped-projects');
const stopAllPreviewsButton = byId('admin-stop-all-previews');
const previewChanges = new Set();
let previews = null;
let stoppedProjectsLoaded = false;
let stoppingAllPreviews = false;
let previewRequest = 0;
let previewTimer;
const actionDialog = byId('admin-action-dialog');
const actionForm = byId('admin-action-form');

async function api(path, data) {
  const response = await fetch('/api/' + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  if (response.status === 401) location.replace('/');
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '操作失败。');
  return result;
}

function node(tag, text, className) {
  const item = document.createElement(tag);
  item.textContent = text;
  if (className) item.className = className;
  return item;
}

function report(error) {
  byId('admin-notice').textContent = '';
  byId('admin-error').textContent = error.message;
}

function notice(text) {
  byId('admin-error').textContent = '';
  byId('admin-notice').textContent = text;
}

const accountPath = id => 'admin/accounts/' + id;
const projectPath = id => 'admin/projects/' + id;

function selectTab(selected) {
  if (selected.getAttribute('aria-selected') === 'true') return;
  notice('');
  for (const tab of tabs) {
    const active = tab === selected;
    tab.setAttribute('aria-selected', active);
    tab.tabIndex = active ? 0 : -1;
    byId(tab.getAttribute('aria-controls')).hidden = !active;
  }
  clearInterval(previewTimer);
  if (!previewsPanel.hidden) {
    refreshPreviews();
    previewTimer = setInterval(refreshPreviews, 5000);
  }
  if (selected.id === 'admin-tab-print') void loadPrintHistory().catch(report);
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => selectTab(tab));
  tab.addEventListener('keydown', event => {
    let next;
    switch (event.key) {
      case 'ArrowLeft': next = (index + tabs.length - 1) % tabs.length; break;
      case 'ArrowRight': next = (index + 1) % tabs.length; break;
      case 'Home': next = 0; break;
      case 'End': next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    tabs[next].focus();
    selectTab(tabs[next]);
  });
}

function item(label, selected, action) {
  const control = node('button', label, 'nav-item');
  control.type = 'button';
  if (selected) control.setAttribute('aria-current', 'true');
  control.addEventListener('click', () => { void action().catch(report); });
  return control;
}

async function loadAccounts(select = state.account?.id) {
  const { accounts } = await api('admin/accounts');
  byId('admin-accounts').replaceChildren(...accounts.map(account =>
    item(account.name + ' · ' + account.projects + ' 个项目', account.id === select, () => loadAccounts(account.id))));
  if (!accounts.length) byId('admin-accounts').append(node('p', '暂无普通账号。', 'nav-hint'));
  const account = accounts.find(candidate => candidate.id === select);
  if (!account) {
    state.account = null;
    state.project = null;
    byId('account-detail').hidden = true;
    renderProject();
    return;
  }
  const keep = state.account?.id === account.id ? state.project?.id : null;
  state.account = account;
  state.project = null;
  renderProject();
  byId('account-detail').hidden = false;
  byId('account-name').textContent = account.name;
  byId('admin-projects').replaceChildren();
  await loadProjects(account, keep);
}

async function loadProjects(account, selected) {
  const { projects } = await api(accountPath(account.id) + '/projects');
  if (state.account !== account) return;
  function renderList(id) {
    byId('admin-projects').replaceChildren(...projects.map(project =>
      item(project.name + (project.disabledReason !== null ? ' · 已禁用' : ''), project.id === id, async () => {
        renderList(project.id);
        await selectProject(project);
      })));
    if (!projects.length) byId('admin-projects').append(node('p', '这个账号尚未创建项目。', 'nav-hint'));
  }
  const project = projects.find(candidate => candidate.id === selected);
  renderList(project?.id);
  if (project) await selectProject(project);
}

async function selectProject(project) {
  state.project = project;
  state.preview = null;
  previewForm.reset();
  renderProject();
  const preview = await api(projectPath(project.id) + '/preview');
  if (state.project === project) {
    state.preview = preview;
    renderProject();
  }
}

function renderProject() {
  const project = state.project;
  byId('project-detail').hidden = !project;
  if (!project) return;
  const disabled = project.disabledReason !== null;
  byId('admin-project-name').textContent = project.name;
  byId('admin-project-disabled').hidden = !disabled;
  byId('admin-project-disabled').textContent = disabled ? '已禁用　原因：' + project.disabledReason : '';
  byId('admin-zip').href = '/api/' + projectPath(project.id) + '/zip';
  byId('admin-disable').hidden = disabled;
  byId('admin-enable').hidden = !disabled;
  const printPermission = byId('admin-print-permission');
  printPermission.hidden = !state.printer || disabled;
  printPermission.textContent = project.printEnabled ? '关闭教室打印' : '开启教室打印';
  const running = state.preview?.status === 'running';
  const starting = state.preview?.status === 'starting';
  const busy = stoppingAllPreviews || previewChanges.has(project.id);
  previewForm.hidden = disabled || running || starting;
  previewForm.querySelector('button').disabled = busy || !state.preview;
  const isCommand = previewForm.elements.mode.value === 'command';
  byId('admin-preview-command').hidden = !isCommand;
  previewForm.elements.command.required = isCommand;
  byId('admin-preview-directory').hidden = isCommand;
  const link = byId('admin-preview-link');
  link.hidden = !running;
  if (running) link.href = state.preview.url;
  else link.removeAttribute('href');
  const stop = byId('admin-stop-preview');
  stop.hidden = !running && !starting;
  stop.disabled = busy;
  byId('admin-preview-status').textContent = disabled ? '预览已禁用。' : busy ? '正在处理…' :
    running ? '预览正在运行。' : starting ? '预览正在启动。' : '预览未启动。';
}

async function loadPrintHistory() {
  const { printer, jobs } = await api('admin/print-jobs');
  state.printer = printer;
  byId('admin-printer').textContent = printer ? '当前队列 ' + printer : '主机未配置教室打印机。';
  const list = byId('admin-print-jobs');
  byId('admin-no-print-jobs').hidden = jobs.length > 0;
  list.hidden = jobs.length === 0;
  list.replaceChildren(...jobs.map(job => node('li', [
    new Date(job.createdAt).toLocaleString(), job.user, job.project, job.file,
    job.job ? '已提交 ' + job.job : '提交状态未确认'
  ].join(' · '))));
  renderProject();
}

byId('admin-refresh-print').addEventListener('click', () => void loadPrintHistory().catch(report));
byId('admin-print-permission').addEventListener('click', async event => {
  const project = state.project;
  if (!project) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const updated = await api(projectPath(project.id) + '/printing', { enabled: !project.printEnabled });
    Object.assign(project, updated);
    renderProject();
    notice(updated.printEnabled ? '该项目已开启教室打印。' : '该项目已关闭教室打印。');
  } catch (error) { report(error); }
  finally { button.disabled = false; }
});

function renderPreviews() {
  if (!previews) return;
  const active = [];
  const stopped = [];
  for (const preview of previews) {
    const running = preview.status === 'running';
    const starting = preview.status === 'starting';
    const inProgress = running || starting;
    const busy = stoppingAllPreviews || previewChanges.has(preview.id);
    const status = busy ? '正在处理…' : running ? '运行中 · 端口 ' + preview.port : starting ? '启动中' : '未启动';
    const row = node('div', '', 'admin-preview-row');
    const details = node('div', '');
    details.append(node('strong', preview.name), node('p', preview.account + ' · ' + status, 'muted'));
    const actions = node('div', '', 'admin-actions');
    if (running) {
      const link = node('a', '打开预览', 'secondary');
      link.href = preview.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      actions.append(link);
    }
    const button = node('button', inProgress ? '关闭预览' : '启动预览', inProgress ? 'danger' : 'secondary');
    button.type = 'button';
    button.disabled = busy;
    button.addEventListener('click', () => void previewAction(preview.id, inProgress ? 'preview/stop' : 'preview', {}));
    actions.append(button);
    row.append(details, actions);
    (inProgress ? active : stopped).push(row);
  }
  stopAllPreviewsButton.disabled = stoppingAllPreviews || active.length === 0;
  byId('admin-active-previews').replaceChildren(...(active.length ? active : [node('p', '当前没有运行中的预览。', 'muted')]));
  if (stoppedProjects.open && stoppedProjectsLoaded) {
    byId('admin-stopped-previews').replaceChildren(...(stopped.length ? stopped : [node('p', '暂无可启动的项目。', 'muted')]));
  }
}

async function loadPreviews() {
  const includeStopped = stoppedProjects.open;
  const request = ++previewRequest;
  const { previews: updated } = await api(includeStopped ? 'admin/previews' : 'admin/previews/active');
  if (request !== previewRequest || includeStopped !== stoppedProjects.open) return;
  if (includeStopped === stoppedProjectsLoaded && JSON.stringify(updated) === JSON.stringify(previews)) return;
  previews = updated;
  stoppedProjectsLoaded = includeStopped;
  renderPreviews();
}

function refreshPreviews() {
  void loadPreviews().catch(report);
}

byId('admin-refresh-previews').addEventListener('click', refreshPreviews);
stoppedProjects.addEventListener('toggle', () => {
  stoppedProjectsLoaded = false;
  if (stoppedProjects.open) {
    byId('admin-stopped-previews').replaceChildren(node('p', '正在读取项目…', 'muted'));
    if (!previewsPanel.hidden) refreshPreviews();
  }
});
stopAllPreviewsButton.addEventListener('click', async () => {
  if (stoppingAllPreviews) return;
  stoppingAllPreviews = true;
  renderProject();
  renderPreviews();
  try {
    const { stopped } = await api('admin/previews/stop', {});
    if (state.preview?.status === 'running' || state.preview?.status === 'starting') {
      state.preview = { status: 'stopped' };
    }
    notice(stopped ? '已关闭 ' + stopped + ' 个预览。' : '当前没有运行中的预览。');
    await loadPreviews();
  } catch (error) { report(error); }
  finally {
    stoppingAllPreviews = false;
    renderProject();
    renderPreviews();
  }
});

async function previewAction(id, action, data) {
  if (!id || stoppingAllPreviews || previewChanges.has(id)) return;
  previewChanges.add(id);
  renderProject();
  renderPreviews();
  try {
    const preview = await api(projectPath(id) + '/' + action, data);
    if (state.project?.id === id) state.preview = preview;
    if (previews) {
      previews = previews.map(item => item.id === id ? { id, name: item.name, account: item.account, ...preview } : item);
    }
    notice(preview.status === 'running' ? '预览已启动。' : '预览已关闭。');
  } catch (error) { report(error); }
  finally {
    previewChanges.delete(id);
    renderProject();
    renderPreviews();
    if (!previewsPanel.hidden) refreshPreviews();
  }
}

function openAction({ title, context, label, type = 'text', value = '', required = false, submit }) {
  state.action = submit;
  actionForm.reset();
  byId('admin-action-title').textContent = title;
  byId('admin-action-context').textContent = context;
  byId('admin-action-label').textContent = label || '';
  byId('admin-action-field').hidden = !label;
  byId('admin-action-error').textContent = '';
  const input = actionForm.elements.value;
  input.type = type;
  input.value = value;
  input.required = required;
  input.autocomplete = type === 'password' ? 'new-password' : 'off';
  actionDialog.showModal();
  if (label) input.focus();
}

function accountAction(action) {
  const account = state.account;
  if (!account) return;
  const context = '账号：' + account.name;
  if (action === 'rename') return openAction({
    title: '重命名账号', context, label: '新用户名', value: account.name, required: true,
    submit: name => api(accountPath(account.id) + '/rename', { name })
  });
  if (action === 'password') return openAction({
    title: '修改密码', context, label: '新密码', type: 'password', required: true,
    submit: password => api(accountPath(account.id) + '/password', { password })
  });
  openAction({
    title: '删除账号', context: context + '。确认后将删除该账号的项目和消息。',
    submit: () => api(accountPath(account.id) + '/delete', { confirm: true })
  });
}

function projectAction(action) {
  const project = state.project;
  if (!project) return;
  const context = '项目：' + project.name;
  if (action === 'disable') return openAction({
    title: '禁用项目', context, label: '禁用原因（留空显示「未知原因」）',
    submit: reason => api(projectPath(project.id) + '/disable', { reason })
  });
  if (action === 'enable') return openAction({
    title: '解除禁用', context, submit: () => api(projectPath(project.id) + '/enable', {})
  });
  openAction({
    title: '删除项目', context: context + '。确认后将删除项目文件和消息。',
    submit: () => api(projectPath(project.id) + '/delete', { confirm: true })
  });
}

for (const [id, action] of [['rename-account', 'rename'], ['reset-password', 'password'], ['delete-account', 'delete']]) {
  byId(id).addEventListener('click', () => accountAction(action));
}
for (const [id, action] of [['admin-disable', 'disable'], ['admin-enable', 'enable'], ['admin-delete-project', 'delete']]) {
  byId(id).addEventListener('click', () => projectAction(action));
}

byId('admin-action-close').addEventListener('click', () => actionDialog.close());
actionForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = byId('admin-action-submit');
  button.disabled = true;
  byId('admin-action-error').textContent = '';
  try {
    await state.action(actionForm.elements.value.value);
    actionDialog.close();
    notice('操作已完成。');
    await loadAccounts();
  } catch (error) {
    if (actionDialog.open) byId('admin-action-error').textContent = error.message;
    else report(error);
  } finally { button.disabled = false; }
});
byId('admin-chat').addEventListener('click', async () => {
  const project = state.project;
  if (!project) return;
  try {
    const { messages } = await api(projectPath(project.id) + '/messages');
    if (state.project !== project) return;
    byId('admin-chat-title').textContent = project.name + ' · 聊天';
    const labels = { user: '用户', assistant: 'Agent', status: '状态' };
    byId('admin-messages').replaceChildren(...messages.map(entry => {
      const article = node('article', '', 'admin-chat-entry');
      article.append(node('strong', labels[entry.role] || '消息'), node('p', entry.text));
      return article;
    }));
    if (!messages.length) byId('admin-messages').append(node('p', '暂无聊天记录。', 'muted'));
    byId('admin-chat-dialog').showModal();
  } catch (error) { report(error); }
});
byId('admin-chat-close').addEventListener('click', () => byId('admin-chat-dialog').close());
previewForm.elements.mode.addEventListener('change', renderProject);
previewForm.addEventListener('submit', event => {
  event.preventDefault();
  const isCommand = previewForm.elements.mode.value === 'command';
  void previewAction(state.project?.id, 'preview', isCommand ? { command: previewForm.elements.command.value }
    : { directory: previewForm.elements.directory.value });
});
byId('admin-stop-preview').addEventListener('click', () => void previewAction(state.project?.id, 'preview/stop', {}));

passwordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const { currentPassword, password, confirmPassword } = passwordForm.elements;
  if (password.value !== confirmPassword.value) {
    report(new Error('两次输入的新密码不一致。'));
    confirmPassword.focus();
    return;
  }
  const button = passwordForm.querySelector('button');
  button.disabled = true;
  try {
    await api('admin/password', { currentPassword: currentPassword.value, password: password.value, confirmPassword: confirmPassword.value });
    passwordForm.reset();
    notice('管理员密码已修改。');
  } catch (error) { report(error); }
  finally { button.disabled = false; }
});

agentForm.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api('admin/settings', { agent: agentForm.elements.agent.value });
    notice('全局 Agent 已更新。');
  } catch (error) { report(error); }
});
byId('create-account').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const account = await api('admin/accounts', Object.fromEntries(new FormData(form)));
    form.reset();
    notice('账号已创建。');
    await loadAccounts(account.id);
  } catch (error) { report(error); }
  finally { button.disabled = false; }
});
byId('admin-logout').addEventListener('click', async () => {
  try { await api('logout', {}); location.replace('/'); }
  catch (error) { report(error); }
});

try {
  const { agents, defaultAgent } = await api('admin/settings');
  agentForm.elements.agent.replaceChildren(...agents.map(agent => {
    const option = node('option', agent.label + (agent.available ? '' : '（' + agent.reason + '）'));
    option.value = agent.id;
    option.disabled = !agent.available;
    return option;
  }));
  agentForm.elements.agent.value = defaultAgent;
  await Promise.all([loadAccounts(), loadPrintHistory()]);
} catch (error) { report(error); }
