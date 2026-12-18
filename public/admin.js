import { announceBrowserSessionChange, clearRememberedProjects, watchBrowserSession } from './browser-session.js';

watchBrowserSession();

const byId = id => document.getElementById(id);
const state = { account: null, project: null, preview: null, action: null, printer: null };
const tabs = [...document.querySelectorAll('.admin-tabs [role="tab"]')];
const workspaceForm = byId('workspace-form');
const agentForm = byId('agent-form');
const passwordForm = byId('admin-password-form');
const previewForm = byId('admin-preview-form');
const previewDialog = byId('admin-preview-dialog');
const previewLaunchForm = byId('admin-preview-launch-form');
const previewLaunchOptions = previewLaunchForm.querySelector('fieldset');
const previewLaunchSubmit = previewLaunchForm.querySelector('button[type=submit]');
const previewLaunchError = byId('admin-preview-launch-error');
const previewsPanel = byId('admin-previews-panel');
const stoppedProjects = byId('admin-stopped-projects');
const stopAllPreviewsButton = byId('admin-stop-all-previews');
const previewChanges = new Set();
let previews = null;
let stoppedProjectsLoaded = false;
let stoppingAllPreviews = false;
let previewLaunch;
let previewRequest = 0;
let previewTimer;
const actionDialog = byId('admin-action-dialog');
const actionForm = byId('admin-action-form');
const actionSubmit = byId('admin-action-submit');
const deleteFinal = byId('admin-delete-final');
const resetPasswordDialog = byId('admin-reset-password-dialog');
const resetPasswordForm = byId('admin-reset-password-form');
const resetPasswordSave = resetPasswordForm.querySelector('button[type=submit]');
const resetPasswordError = byId('admin-reset-password-error');
let resetPasswordTarget;
const promptDialog = byId('admin-prompt-dialog');
const promptForm = byId('admin-prompt-form');
const promptInput = promptForm.elements.prompt;
const promptSave = promptForm.querySelector('button[type=submit]');
let promptEditor;

async function api(path, data) {
  const response = await fetch('/api/' + path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data)
  });
  if (response.status === 401) {
    clearRememberedProjects();
    location.replace('/');
  }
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

function report(id, error) {
  notice(id, error.message, true);
}

function notice(id, text = '', error = false) {
  const feedback = byId(id);
  feedback.classList.toggle('error', error);
  feedback.classList.toggle('muted', !error);
  feedback.textContent = text;
}

const accountPath = id => 'admin/accounts/' + id;
const projectPath = id => 'admin/projects/' + id;

function selectTab(selected) {
  if (selected.getAttribute('aria-selected') === 'true') return;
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
  if (selected.id === 'admin-tab-print') void refreshPrintHistory();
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

function item(label, selected, action, feedback) {
  const control = node('button', label, 'nav-item');
  control.type = 'button';
  if (selected) control.setAttribute('aria-current', 'true');
  control.addEventListener('click', () => {
    notice(feedback);
    void action().catch(error => report(feedback, error));
  });
  return control;
}

async function loadWorkspaceProjects() {
  const { account, project } = workspaceForm.elements;
  const id = account.value;
  const button = workspaceForm.querySelector('button');
  button.disabled = true;
  project.replaceChildren();
  notice('workspace-feedback');
  if (!id) return;
  try {
    const { projects } = await api(accountPath(id) + '/projects');
    if (account.value !== id) return;
    for (const item of projects) project.add(new Option(item.name + (item.disabledReason ? ' · 已禁用' : ''), item.id));
    if (!projects.length) project.add(new Option('暂无项目，进入后创建', ''));
    button.disabled = false;
  } catch (error) {
    if (account.value === id) report('workspace-feedback', error);
  }
}
workspaceForm.elements.account.addEventListener('change', loadWorkspaceProjects);

async function loadAccounts(select = state.account?.id) {
  const { accounts } = await api('admin/accounts');
  const selected = workspaceForm.elements.account.value;
  for (const select of [workspaceForm.elements.account, actionForm.elements.account]) {
    select.replaceChildren(...accounts.map(account => new Option(account.name + (account.role === 'admin' ? '（管理员）' : ''), account.id)));
  }
  if (accounts.some(item => item.id === selected)) workspaceForm.elements.account.value = selected;
  void loadWorkspaceProjects();
  byId('admin-accounts').replaceChildren(...accounts.map(account =>
    item(account.name + ' · ' + account.projects + ' 个项目', account.id === select, () => loadAccounts(account.id), 'admin-account-list-feedback')));
  if (!accounts.length) byId('admin-accounts').append(node('p', '暂无普通账号。', 'nav-hint'));
  const account = accounts.find(candidate => candidate.id === select);
  if (state.account?.id !== account?.id) {
    notice('admin-account-feedback');
    notice('admin-project-list-feedback');
  }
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
  byId('rename-account').parentElement.hidden = account.role === 'admin';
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
      }, 'admin-project-list-feedback')));
    if (!projects.length) byId('admin-projects').append(node('p', '这个账号尚未创建项目。', 'nav-hint'));
  }
  const project = projects.find(candidate => candidate.id === selected);
  renderList(project?.id);
  if (project) await selectProject(project);
}

async function selectProject(project) {
  notice('admin-project-feedback');
  notice('admin-project-preview-feedback');
  state.project = project;
  state.preview = null;
  setPreviewOptions(previewForm);
  renderProject();
  const preview = await api(projectPath(project.id) + '/preview');
  if (state.project === project) {
    state.preview = preview;
    setPreviewOptions(previewForm, preview.settings);
    renderProject();
  }
}

function renderPreviewOptions(form) {
  const { mode, directory, command } = form.elements;
  const isCommand = mode.value === 'command';
  directory.closest('label').hidden = isCommand;
  command.closest('label').hidden = !isCommand;
  command.required = isCommand;
}

function setPreviewOptions(form, { directory = '', command = '' } = {}) {
  form.elements.mode.value = command ? 'command' : 'static';
  form.elements.directory.value = directory;
  form.elements.command.value = command;
  renderPreviewOptions(form);
}

function previewOptions(form) {
  const { mode, directory, command } = form.elements;
  return mode.value === 'command' ? { command: command.value } : { directory: directory.value };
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
  byId('admin-open-project').href = '/workspace?' + new URLSearchParams({ account: state.account.id, project: project.id });
  byId('admin-fork').hidden = disabled;
  byId('admin-print').hidden = disabled || !project.printEnabled;
  byId('admin-print').href = '/print?project=' + project.id;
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

function refreshPrintHistory() {
  notice('admin-print-feedback');
  return loadPrintHistory().catch(error => report('admin-print-feedback', error));
}

byId('admin-refresh-print').addEventListener('click', () => void refreshPrintHistory());
byId('admin-print-permission').addEventListener('click', async event => {
  const project = state.project;
  if (!project) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const updated = await api(projectPath(project.id) + '/printing', { enabled: !project.printEnabled });
    Object.assign(project, updated);
    renderProject();
    notice('admin-project-feedback', updated.printEnabled ? '该项目已开启教室打印。' : '该项目已关闭教室打印。');
  } catch (error) { report('admin-project-feedback', error); }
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
    const button = node('button', inProgress ? '关闭预览' : '设置并启动', inProgress ? 'danger' : 'secondary');
    button.type = 'button';
    button.disabled = busy;
    button.addEventListener('click', () => {
      if (inProgress) void previewAction(preview.id, 'preview/stop', {}, 'admin-current-previews-feedback');
      else void openPreviewLaunch(preview);
    });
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
  void loadPreviews().catch(error => report('admin-current-previews-feedback', error));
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
    notice('admin-current-previews-feedback', stopped ? '已关闭 ' + stopped + ' 个预览。' : '当前没有运行中的预览。');
    await loadPreviews();
  } catch (error) { report('admin-current-previews-feedback', error); }
  finally {
    stoppingAllPreviews = false;
    renderProject();
    renderPreviews();
  }
});

async function openPreviewLaunch(project) {
  const launch = { id: project.id };
  previewLaunch = launch;
  setPreviewOptions(previewLaunchForm);
  previewLaunchOptions.disabled = true;
  previewLaunchSubmit.disabled = true;
  byId('admin-preview-launch-project').textContent = project.account + ' · ' + project.name;
  previewLaunchError.textContent = '';
  previewDialog.showModal();
  try {
    const { settings, status } = await api(projectPath(project.id) + '/preview');
    if (previewLaunch !== launch || !previewDialog.open) return;
    if (status === 'disabled') throw new Error('该项目的预览已禁用。');
    if (status !== 'stopped') {
      previewDialog.close();
      refreshPreviews();
      return;
    }
    setPreviewOptions(previewLaunchForm, settings);
    previewLaunchOptions.disabled = false;
    previewLaunchSubmit.disabled = false;
    previewLaunchForm.elements.mode.focus();
  } catch (error) {
    if (previewLaunch === launch && previewDialog.open) previewLaunchError.textContent = error.message;
  }
}

async function previewAction(id, action, data, feedback, onError = error => report(feedback, error)) {
  if (!id || stoppingAllPreviews || previewChanges.has(id)) return;
  notice(feedback);
  previewChanges.add(id);
  renderProject();
  renderPreviews();
  try {
    const preview = await api(projectPath(id) + '/' + action, data);
    if (state.project?.id === id) state.preview = preview;
    if (previews) {
      previews = previews.map(item => item.id === id ? { id, name: item.name, account: item.account, ...preview } : item);
    }
    notice(feedback, preview.status === 'running' ? '预览已启动。' : '预览已关闭。');
    return preview;
  } catch (error) { onError(error); }
  finally {
    previewChanges.delete(id);
    renderProject();
    renderPreviews();
    if (!previewsPanel.hidden) refreshPreviews();
  }
}

function openAction({ title, context, label, fork = false, value = '', maxLength = 500, required = false, destructive = false, feedback, success, submit }) {
  state.action = { title, destructive, feedback, success, submit };
  notice(feedback);
  actionForm.reset();
  byId('fork-target').hidden = !fork;
  if (fork) actionForm.elements.account.value = state.account.id;
  actionSubmit.hidden = false;
  actionSubmit.disabled = false;
  actionSubmit.textContent = destructive ? '继续' : '确认';
  deleteFinal.hidden = true;
  deleteFinal.disabled = false;
  byId('admin-action-title').textContent = title;
  byId('admin-action-context').textContent = context;
  byId('admin-action-label').textContent = label || '';
  byId('admin-action-field').hidden = !label;
  byId('admin-action-error').textContent = '';
  const input = actionForm.elements.value;
  input.value = value;
  input.maxLength = maxLength;
  input.required = required;
  actionDialog.showModal();
  if (label) input.focus();
}

function accountAction(action) {
  const account = state.account;
  if (!account) return;
  const context = '账号：' + account.name;
  if (action === 'rename') return openAction({
    title: '重命名账号', context, label: '新用户名', value: account.name, required: true,
    feedback: 'admin-account-feedback', success: '账号已重命名。',
    submit: name => api(accountPath(account.id) + '/rename', { name })
  });
  openAction({
    title: '删除账号', context: context + '。确认后将删除该账号的项目和消息。',
    destructive: true, feedback: 'admin-account-list-feedback', success: '已删除账号「' + account.name + '」。',
    submit: () => api(accountPath(account.id) + '/delete', { confirm: true, confirmAgain: true })
  });
}

byId('reset-password').addEventListener('click', () => {
  if (!state.account) return;
  resetPasswordTarget = { id: state.account.id };
  resetPasswordForm.reset();
  resetPasswordSave.disabled = false;
  resetPasswordError.textContent = '';
  byId('admin-reset-password-account').textContent = state.account.name;
  resetPasswordDialog.showModal();
  resetPasswordForm.elements.password.focus();
});
byId('admin-reset-password-close').addEventListener('click', () => resetPasswordDialog.close());
resetPasswordDialog.addEventListener('close', () => resetPasswordForm.reset());
resetPasswordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const target = resetPasswordTarget;
  if (!target || resetPasswordSave.disabled) return;
  const { password, confirmPassword } = resetPasswordForm.elements;
  if (password.value !== confirmPassword.value) {
    resetPasswordError.textContent = '两次输入的新密码不一致。';
    confirmPassword.focus();
    return;
  }
  resetPasswordSave.disabled = true;
  resetPasswordError.textContent = '';
  try {
    await api(accountPath(target.id) + '/password', { password: password.value, confirmPassword: confirmPassword.value });
    if (resetPasswordTarget === target && resetPasswordDialog.open) resetPasswordDialog.close();
    notice('admin-account-feedback', '用户密码已修改。');
  } catch (error) {
    if (resetPasswordTarget === target && resetPasswordDialog.open) resetPasswordError.textContent = error.message;
    else report('admin-account-feedback', error);
  } finally {
    if (resetPasswordTarget === target) resetPasswordSave.disabled = false;
  }
});

async function openPromptEditor(name, path, feedback) {
  const editor = { path, feedback };
  notice(feedback);
  promptEditor = editor;
  promptForm.reset();
  promptInput.disabled = true;
  promptSave.disabled = true;
  byId('admin-prompt-account').textContent = name;
  byId('admin-prompt-error').textContent = '';
  promptDialog.showModal();
  try {
    const { prompt } = await api(path);
    if (promptEditor !== editor || !promptDialog.open) return;
    promptInput.value = prompt;
    promptInput.disabled = false;
    promptSave.disabled = false;
    promptInput.focus();
  } catch (error) {
    if (promptEditor === editor && promptDialog.open) byId('admin-prompt-error').textContent = error.message;
  }
}

byId('admin-own-prompt').addEventListener('click', () => void openPromptEditor('admin', 'account/prompt', 'admin-own-prompt-feedback'));
byId('admin-edit-prompt').addEventListener('click', () => {
  const account = state.account;
  if (account) void openPromptEditor(account.name, accountPath(account.id) + '/prompt', 'admin-account-feedback');
});
byId('admin-prompt-close').addEventListener('click', () => promptDialog.close());
promptForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (promptSave.disabled) return;
  const editor = promptEditor;
  promptInput.disabled = true;
  promptSave.disabled = true;
  byId('admin-prompt-error').textContent = '';
  try {
    await api(editor.path, { prompt: promptInput.value });
    if (promptEditor === editor && promptDialog.open) {
      promptDialog.close();
      notice(editor.feedback, '附加提示词已保存。');
    }
  } catch (error) {
    if (promptEditor === editor && promptDialog.open) {
      byId('admin-prompt-error').textContent = error.message;
      promptInput.disabled = false;
      promptSave.disabled = false;
    }
  }
});

function projectAction(action) {
  const project = state.project;
  if (!project) return;
  const context = '项目：' + project.name;
  if (action === 'fork') return openAction({
    title: 'Fork 复制项目', context: context + '。复制文件、上传资料和预览设置，不含聊天记录。', fork: true,
    label: '新项目名称', value: project.name.slice(0, 55) + ' 副本', maxLength: 60, required: true,
    feedback: 'admin-project-feedback', success: '已复制到目标账号。',
    submit: name => api(projectPath(project.id) + '/fork', { name, accountId: actionForm.elements.account.value })
  });
  if (action === 'clear-uploads') return openAction({
    title: '删除上传的文件', context: context + '。将停止预览并永久删除整个上传目录及全部附件，保留其他项目文件和聊天记录。',
    destructive: true, feedback: 'admin-project-feedback', success: '已删除上传目录和附件。',
    submit: () => api(projectPath(project.id) + '/clear-uploads', { confirm: true, confirmAgain: true })
  });
  if (action === 'rename') return openAction({
    title: '重命名项目', context, label: '新项目名称', value: project.name, maxLength: 60, required: true,
    feedback: 'admin-project-feedback', success: '项目已重命名。',
    submit: name => api(projectPath(project.id) + '/rename', { name })
  });
  if (action === 'disable') return openAction({
    title: '禁用项目', context, label: '禁用原因（留空显示「未知原因」）',
    feedback: 'admin-project-feedback', success: '项目已禁用。',
    submit: reason => api(projectPath(project.id) + '/disable', { reason })
  });
  if (action === 'enable') return openAction({
    title: '解除禁用', context, feedback: 'admin-project-feedback', success: '项目已解除禁用。',
    submit: () => api(projectPath(project.id) + '/enable', {})
  });
  openAction({
    title: '删除项目', context: context + '。确认后将删除项目文件和消息。',
    destructive: true, feedback: 'admin-project-list-feedback', success: '已删除项目「' + project.name + '」。',
    submit: () => api(projectPath(project.id) + '/delete', { confirm: true, confirmAgain: true })
  });
}

for (const [id, action] of [['rename-account', 'rename'], ['delete-account', 'delete']]) {
  byId(id).addEventListener('click', () => accountAction(action));
}
for (const [id, action] of [['admin-fork', 'fork'], ['admin-clear-uploads', 'clear-uploads'], ['admin-rename-project', 'rename'], ['admin-disable', 'disable'], ['admin-enable', 'enable'], ['admin-delete-project', 'delete']]) {
  byId(id).addEventListener('click', () => projectAction(action));
}

byId('admin-action-close').addEventListener('click', () => actionDialog.close());
actionForm.addEventListener('submit', async event => {
  event.preventDefault();
  const action = state.action;
  if (!action) return;
  if (action.destructive && deleteFinal.hidden) {
    actionSubmit.hidden = true;
    deleteFinal.hidden = false;
    byId('admin-action-title').textContent = '再次确认' + action.title;
    byId('admin-action-close').focus();
    return;
  }
  const button = action.destructive ? deleteFinal : actionSubmit;
  if (button.disabled || (action.destructive && event.submitter !== deleteFinal)) return;
  button.disabled = true;
  byId('admin-action-error').textContent = '';
  try {
    await action.submit(actionForm.elements.value.value);
    if (state.action === action && actionDialog.open) actionDialog.close();
    await loadAccounts();
    notice(action.feedback, action.success);
  } catch (error) {
    if (state.action === action && actionDialog.open) byId('admin-action-error').textContent = error.message;
    else report(action.feedback, error);
  } finally {
    if (state.action === action) button.disabled = false;
  }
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
  } catch (error) { report('admin-project-feedback', error); }
});
byId('admin-chat-close').addEventListener('click', () => byId('admin-chat-dialog').close());
previewForm.elements.mode.addEventListener('change', () => renderPreviewOptions(previewForm));
previewForm.addEventListener('submit', event => {
  event.preventDefault();
  void previewAction(state.project?.id, 'preview', previewOptions(previewForm), 'admin-project-preview-feedback');
});
byId('admin-stop-preview').addEventListener('click', () => void previewAction(state.project?.id, 'preview/stop', {}, 'admin-project-preview-feedback'));
previewLaunchForm.elements.mode.addEventListener('change', () => renderPreviewOptions(previewLaunchForm));
byId('admin-preview-launch-close').addEventListener('click', () => previewDialog.close());
previewLaunchForm.addEventListener('submit', async event => {
  event.preventDefault();
  const project = previewLaunch;
  if (!project || previewLaunchSubmit.disabled) return;
  previewLaunchOptions.disabled = true;
  previewLaunchSubmit.disabled = true;
  previewLaunchError.textContent = '';
  const preview = await previewAction(project.id, 'preview', previewOptions(previewLaunchForm), 'admin-launch-feedback', error => {
    if (previewLaunch === project && previewDialog.open) previewLaunchError.textContent = error.message;
  });
  if (previewLaunch !== project || !previewDialog.open) return;
  if (preview?.status === 'running') previewDialog.close();
  else {
    previewLaunchOptions.disabled = false;
    previewLaunchSubmit.disabled = false;
  }
});

passwordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const { currentPassword, password, confirmPassword } = passwordForm.elements;
  if (password.value !== confirmPassword.value) {
    notice('admin-password-feedback', '两次输入的新密码不一致。', true);
    confirmPassword.focus();
    return;
  }
  const button = passwordForm.querySelector('button');
  button.disabled = true;
  notice('admin-password-feedback');
  try {
    await api('admin/password', { currentPassword: currentPassword.value, password: password.value, confirmPassword: confirmPassword.value });
    passwordForm.reset();
    notice('admin-password-feedback', '管理员密码已修改。');
  } catch (error) { report('admin-password-feedback', error); }
  finally { button.disabled = false; }
});

agentForm.addEventListener('submit', async event => {
  event.preventDefault();
  try {
    await api('admin/settings', { agent: agentForm.elements.agent.value });
    notice('admin-agent-feedback', '全局 Agent 已更新。');
  } catch (error) { report('admin-agent-feedback', error); }
});
byId('create-account').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const account = await api('admin/accounts', Object.fromEntries(new FormData(form)));
    form.reset();
    notice('admin-create-feedback', '账号已创建。');
    await loadAccounts(account.id);
  } catch (error) { report('admin-create-feedback', error); }
  finally { button.disabled = false; }
});
byId('admin-logout').addEventListener('click', async () => {
  try {
    await api('logout', {});
    announceBrowserSessionChange();
    location.replace('/');
  }
  catch (error) { report('admin-logout-feedback', error); }
});

const loginQrButton = byId('admin-login-qr');
loginQrButton.addEventListener('click', () => {
  byId('admin-qr-image').src = '/login-qr.png';
  byId('admin-qr-dialog').showModal();
});

async function loadLoginQr() {
  const { lanUrl } = await api('me');
  if (!lanUrl) return;
  const address = byId('admin-qr-address');
  address.href = lanUrl;
  address.textContent = lanUrl;
  loginQrButton.hidden = false;
}

async function loadAgentSettings() {
  const { agents, defaultAgent } = await api('admin/settings');
  agentForm.elements.agent.replaceChildren(...agents.map(agent => {
    const option = node('option', agent.label + (agent.available ? '' : '（' + agent.reason + '）'));
    option.value = agent.id;
    option.disabled = !agent.available;
    return option;
  }));
  agentForm.elements.agent.value = defaultAgent;
}

await Promise.all([
  loadAgentSettings().catch(error => report('admin-agent-feedback', error)),
  loadAccounts().catch(error => { report('admin-account-list-feedback', error); report('workspace-feedback', error); }),
  refreshPrintHistory(),
  loadLoginQr().catch(error => report('admin-qr-feedback', error))
]);
