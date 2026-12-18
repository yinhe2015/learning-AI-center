import { announceBrowserSessionChange, clearRememberedProjects, watchBrowserSession } from './browser-session.js';

watchBrowserSession();

const byId = id => document.getElementById(id);
const authForm = byId('auth-form');
const projectForm = byId('project-form');
const composer = byId('composer');
const message = byId('message');
const timeline = byId('timeline');
const messages = byId('messages');
const questions = byId('questions');
const accountDialog = byId('account-dialog');
const accountForm = byId('account-form');
const accountPromptForm = byId('account-prompt-form');
const accountPromptInput = accountPromptForm.elements.prompt;
const accountPromptSave = accountPromptForm.querySelector('button[type=submit]');
let accountPromptRequest = 0;
const manageDialog = byId('project-manage-dialog');
const manageForm = byId('project-manage-form');
const projectDialog = byId('project-dialog');
const qrDialog = byId('qr-dialog');
const previewDialog = byId('preview-dialog');
const previewForm = byId('preview-form');
const filePanel = byId('files');
const filesToggle = byId('files-toggle');
const closeFiles = byId('close-files');

const state = {
  user: null, register: false, agents: [], defaultAgent: 'codex', projects: [], project: null,
  stream: null, settingsStream: null, snapshot: null, sending: false, filePath: '', fileRequest: 0,
  messageCount: 0, draft: null, sendingQuestion: new Set(), attachments: [], uploadsInProgress: new Set(),
  preview: null, previewsInProgress: new Set()
};

async function api(path, post, file = false) {
  const options = post === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': file ? 'application/octet-stream' : 'application/json' },
    body: file ? post : JSON.stringify(post)
  };
  const response = await fetch('/api' + path, options);
  const data = await response.json();
  if (!response.ok) {
    if (response.status === 401 && state.user) showAuth();
    throw new Error(data.error || '请求失败，请重试。');
  }
  return data;
}

function element(tag, text, className) {
  const item = document.createElement(tag);
  if (text) item.textContent = text;
  if (className) item.className = className;
  return item;
}

function navItem(text, selected, action) {
  const button = element('button', text, 'nav-item');
  button.type = 'button';
  if (selected) button.setAttribute('aria-current', 'true');
  button.addEventListener('click', action);
  return button;
}

function setAuthMode(register) {
  state.register = register;
  byId('auth-description').textContent = register ? '注册后就可以创建项目。' : '登录后继续你的项目。';
  byId('auth-submit').textContent = register ? '注册' : '登录';
  byId('auth-prompt').textContent = register ? '已有账号？' : '第一次来？';
  byId('auth-toggle').textContent = register ? '返回登录' : '注册账号';
  authForm.elements.password.autocomplete = register ? 'new-password' : 'current-password';
  const confirmation = authForm.elements.confirmPassword;
  confirmation.value = '';
  confirmation.disabled = !register;
  byId('auth-confirm-password').hidden = !register;
  byId('auth-error').textContent = '';
}

function closeStream() {
  state.stream?.close();
  state.stream = null;
}

function showAuth() {
  clearRememberedProjects();
  closeStream();
  state.settingsStream?.close();
  state.settingsStream = null;
  state.user = null;
  state.projects = [];
  state.agents = [];
  state.defaultAgent = 'codex';
  state.project = null;
  state.sending = false;
  resetFiles();
  if (accountDialog.open) accountDialog.close();
  if (manageDialog.open) manageDialog.close();
  if (projectDialog.open) projectDialog.close();
  if (previewDialog.open) previewDialog.close();
  byId('workbench').hidden = true;
  byId('auth').hidden = false;
  authForm.reset();
  setAuthMode(false);
  resetConversation();
}

const query = new URLSearchParams(location.search);
const adminWorkspace = location.pathname === '/workspace';
const projectsPath = adminWorkspace ? '/projects?account=' + encodeURIComponent(query.get('account') || '') : '/projects';

async function openWorkspace(user) {
  if (user.role === 'admin' && !adminWorkspace) { location.replace('/admin'); return; }
  byId('admin-return').hidden = !adminWorkspace;
  byId('open-account').hidden = adminWorkspace;
  state.user = user;
  byId('username').textContent = user.name;
  byId('avatar').textContent = user.name[0].toUpperCase();
  byId('auth').hidden = true;
  byId('workbench').hidden = false;
  byId('chat-error').textContent = '';
  await loadProjects();
  if (state.user !== user) return;
  state.settingsStream?.close();
  const settingsStream = new EventSource('/api/settings/events');
  state.settingsStream = settingsStream;
  settingsStream.onmessage = ({ data }) => {
    if (state.settingsStream !== settingsStream) return;
    state.defaultAgent = JSON.parse(data).agent;
    renderConversation();
  };
  let last;
  if (adminWorkspace) last = query.get('project');
  else try { last = sessionStorage.getItem('project:' + user.name); } catch {}
  chooseProject(state.projects.find(project => project.id === last) || state.projects[0]);
}

async function loadProjects() {
  const user = state.user;
  const { owner, projects, agents, defaultAgent } = await api(projectsPath);
  if (state.user !== user) return;
  if (adminWorkspace) {
    byId('username').textContent = owner;
    byId('avatar').textContent = owner[0].toUpperCase();
    document.title = owner + ' · 管理员工作台';
  }
  state.projects = projects;
  state.agents = agents;
  state.defaultAgent = defaultAgent;
  renderLists();
}

function renderLists() {
  byId('projects').replaceChildren(...(state.projects.length
    ? state.projects.map(project => navItem(project.name + (project.disabledReason ? ' · 已禁用' : ''), project.id === state.project?.id, () => {
      if (project !== state.project) chooseProject(project);
    }))
    : [element('p', '暂无项目', 'nav-hint')]));
  const accessible = state.project && !state.project.disabledReason;
  byId('project-tools').hidden = !accessible;
  byId('preview-project').hidden = !accessible;
  const printLink = byId('print-project-link');
  printLink.hidden = !accessible || !state.project.printEnabled;
  byId('classroom-print-skill').hidden = printLink.hidden;
  if (!printLink.hidden) printLink.href = '/print?project=' + state.project.id;
  else printLink.removeAttribute('href');
  byId('project-name').textContent = state.project?.name || '工作区';
}

function resetConversation() {
  state.snapshot = null;
  state.messageCount = 0;
  state.draft = null;
  messages.replaceChildren();
  questions.replaceChildren();
  state.sendingQuestion.clear();
  state.attachments = [];
  renderAttachments();
  message.value = '';
  byId('plan').checked = false;
  byId('chat-error').textContent = '';
  renderConversation();
}

function chooseProject(project) {
  if (!state.user) return;
  const user = state.user;
  closeStream();
  state.project = project || null;
  state.sending = false;
  resetFiles();
  state.preview = null;
  previewForm.reset();
  if (previewDialog.open) previewDialog.close();
  if (manageDialog.open) manageDialog.close();
  resetConversation();
  renderLists();
  if (!project) return;
  if (adminWorkspace) {
    query.set('project', project.id);
    history.replaceState(null, '', '/workspace?' + query);
  } else {
    try { sessionStorage.setItem('project:' + user.name, project.id); } catch {}
  }
  if (project.disabledReason) return;
  const stream = new EventSource('/api/projects/' + project.id + '/events');
  state.stream = stream;
  stream.onmessage = event => {
    if (state.stream !== stream) return;
    state.snapshot = JSON.parse(event.data);
    renderConversation();
  };
  stream.addEventListener('project', event => {
    if (state.stream !== stream) return;
    const updated = JSON.parse(event.data);
    if (!updated.deleted && !updated.disabledReason) {
      if (updated.uploadsCleared) {
        state.attachments = [];
        renderAttachments();
        resetFiles();
        renderConversation();
      }
      Object.assign(project, updated);
      renderLists();
      return;
    }
    state.projects = updated.deleted ? state.projects.filter(item => item.id !== project.id)
      : state.projects.map(item => item.id === project.id ? updated : item);
    chooseProject(updated.deleted ? null : updated);
  });
  stream.onerror = async () => {
    if (state.stream !== stream) return;
    renderConversation();
    try {
      const { user } = await api('/me');
      if (state.stream !== stream) return;
      if (!user) showAuth();
      else if (user.name !== state.user?.name || user.role !== state.user?.role) location.replace('/');
      else if (state.project === project) {
        await loadProjects();
        if (state.stream !== stream) return;
        const updated = state.projects.find(item => item.id === project.id);
        if (!updated || updated.disabledReason) chooseProject(updated);
      }
    } catch (error) { if (state.stream === stream) showChatError(error); }
  };
}

function chatAgent() {
  const id = state.snapshot?.agent || state.defaultAgent;
  return state.agents.find(agent => agent.id === id) ||
    { label: '已停用的 Agent', available: false, reason: '请在设置中选择可用的 Agent。' };
}

function renderConversation() {
  const snapshot = state.snapshot;
  const entries = snapshot?.messages || [];
  const hasProject = Boolean(state.project);
  const uploading = state.uploadsInProgress.has(state.project?.id);
  const blocked = Boolean(state.project?.disabledReason);
  byId('project-disabled').hidden = !blocked;
  byId('project-disabled-reason').textContent = blocked ? '原因：' + state.project.disabledReason : '';
  const showEmpty = !blocked && !entries.length && !snapshot?.draft;
  byId('empty').hidden = !showEmpty;
  composer.hidden = !hasProject || blocked;
  byId('empty-title').textContent = hasProject ? '开始这个项目' : '创建第一个项目';
  const agent = chatAgent();
  byId('chat-agent').textContent = hasProject ? agent.label : '';
  byId('empty-description').textContent = hasProject ? '告诉 ' + agent.label + ' 你想在这个项目里做什么。'
    : '每个项目都有自己的目录和预览。';
  message.placeholder = '给 ' + agent.label + ' 发消息';
  byId('empty-action').hidden = hasProject;

  const atEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120;
  state.draft?.remove();
  for (const entry of entries.slice(state.messageCount)) messages.append(renderMessage(entry));
  state.messageCount = entries.length;
  state.draft = snapshot?.draft ? renderMessage({ role: 'assistant', text: snapshot.draft, agent: snapshot.agent }) : null;
  if (state.draft) messages.append(state.draft);
  if (atEnd) timeline.scrollTop = timeline.scrollHeight;

  renderQuestions(snapshot?.questions || []);
  const connected = state.stream?.readyState === EventSource.OPEN;
  byId('send').disabled = blocked || !agent.available || !connected || !snapshot || snapshot.active || state.sending || uploading || (!message.value.trim() && !state.attachments.length);
  byId('attach-files').disabled = !agent.available || uploading || state.sending;
  byId('classroom-print-skill').disabled = !agent.available || state.sending;
  message.disabled = !agent.available;
  byId('plan').disabled = !agent.available;
  byId('upload-files').disabled = uploading;
  byId('stop').hidden = !snapshot?.active;
  byId('activity').textContent = !hasProject ? '' : uploading ? '正在上传' : !connected ? '连接中' : (!agent.available ? agent.reason : snapshot?.activity)
    || (snapshot?.active ? (snapshot.questions.length ? '等待回答' : agent.label + ' 正在运行') : '');
}

function renderMessage(entry) {
  const post = element('article', '', 'message ' + entry.role);
  if (entry.role !== 'status') {
    const label = state.agents.find(agent => agent.id === entry.agent)?.label || 'Agent';
    post.append(element('header', entry.role === 'user' ? '你' : label));
  }
  post.append(element('div', entry.text, 'content'));
  return post;
}

function renderQuestions(requests) {
  const current = new Set(requests.map(request => request.id));
  for (const card of [...questions.children]) {
    if (!current.has(card.dataset.id)) card.remove();
  }
  for (const request of requests) {
    let card = [...questions.children].find(form => form.dataset.id === request.id);
    if (!card) {
      card = questionCard(request);
      questions.append(card);
    }
    const submit = card.querySelector('button');
    submit.disabled = request.submitted || state.sendingQuestion.has(request.id);
    submit.textContent = request.submitted ? '已提交' : '提交回答';
  }
}

function questionCard(request) {
  const card = element('form', '', 'question-card');
  card.dataset.id = request.id;
  card.append(element('h2', 'Codex 需要你回答'));
  const selectors = request.questions.map((question, index) => {
    const group = element('fieldset');
    const options = question.options || [];
    group.append(element('legend', question.question || question.header));
    const inputs = options.map(option => {
      const label = element('label', '', 'option');
      const input = element('input');
      input.type = 'radio';
      input.name = 'choice-' + index;
      input.value = option.label;
      const copy = element('span', option.label);
      if (option.description) copy.append(element('small', option.description));
      label.append(input, copy);
      group.append(label);
      return input;
    });
    let free;
    if (!options.length || question.isOther) {
      const label = element('label', options.length ? '或填写自己的答案' : '你的答案');
      free = element('input');
      free.type = question.isSecret ? 'password' : 'text';
      free.maxLength = 4000;
      free.autocomplete = 'off';
      label.append(free);
      group.append(label);
      free.addEventListener('input', () => {
        for (const input of inputs) input.checked = false;
      });
      for (const input of inputs) input.addEventListener('change', () => { free.value = ''; });
    }
    card.append(group);
    return { id: question.id, read: () => free?.value.trim() || inputs.find(input => input.checked)?.value || '' };
  });
  const submit = element('button', '提交回答', 'primary');
  submit.type = 'submit';
  card.append(submit);
  card.addEventListener('submit', async event => {
    event.preventDefault();
    const project = state.project;
    if (!project || state.sendingQuestion.has(request.id)) return;
    const answers = Object.fromEntries(selectors.map(field => [field.id, field.read()]));
    if (Object.values(answers).some(value => !value)) return showChatError(new Error('请回答卡片上的每个问题。'));
    byId('chat-error').textContent = '';
    state.sendingQuestion.add(request.id);
    renderQuestions(state.snapshot?.questions || []);
    try {
      await api('/projects/' + project.id + '/answers/' + request.id, { answers });
    } catch (error) {
      if (state.project === project) showChatError(error);
    } finally {
      state.sendingQuestion.delete(request.id);
      if (state.project === project) renderQuestions(state.snapshot?.questions || []);
    }
  });
  return card;
}

function showChatError(error) {
  byId('chat-error').textContent = error.message;
}

byId('copy-project').addEventListener('click', () => {
  if (!state.project) return;
  manageDialog.close();
  newProject(state.project);
});

function newProject(source = null) {
  const copy = Boolean(source);
  projectForm.dataset.source = copy ? source.id : '';
  byId('project-dialog-title').textContent = copy ? '复制项目' : '创建项目';
  byId('copy-description').hidden = !copy;
  projectForm.querySelector('button[type=submit]').textContent = copy ? '复制' : '创建';
  byId('project-error').textContent = '';
  projectForm.reset();
  if (copy) projectForm.elements.name.value = source.name.slice(0, 55) + ' 副本';
  projectDialog.showModal();
}

function renderPreview() {
  const busy = state.previewsInProgress.has(state.project?.id);
  const running = state.preview?.status === 'running';
  const started = running || state.preview?.status === 'starting';
  const { mode, directory, command } = previewForm.elements;
  const useCommand = mode.value === 'command';
  byId('preview-options').hidden = started;
  mode.disabled = busy;
  directory.disabled = busy || useCommand;
  command.disabled = busy || !useCommand;
  byId('preview-directory').hidden = useCommand;
  byId('preview-command').hidden = !useCommand;
  command.required = useCommand && !started;
  byId('start-preview').hidden = started;
  byId('start-preview').disabled = busy;
  byId('stop-preview').hidden = !started;
  byId('stop-preview').disabled = busy;
  const open = byId('open-preview');
  open.hidden = !running;
  if (running) open.href = state.preview.url;
  else open.removeAttribute('href');
  byId('preview-share').hidden = !running || !state.preview.shareable;
  byId('preview-address').value = running && state.preview.shareable ? state.preview.url : '';
  byId('preview-status').textContent = busy ? '正在处理…' : running
    ? `预览正在运行，端口 ${state.preview.port}。` : started ? '预览正在启动。' : '';
}

async function updatePreview(project, action = '', options) {
  state.previewsInProgress.add(project.id);
  byId('preview-error').textContent = '';
  renderPreview();
  try {
    const status = await api('/projects/' + project.id + '/preview' + action, options);
    if (state.project?.id === project.id) {
      state.preview = status;
      if (options === undefined && status.settings) {
        const { mode, command, directory } = previewForm.elements;
        mode.value = status.settings.command ? 'command' : 'static';
        command.value = status.settings.command;
        directory.value = status.settings.directory;
      }
      if (status.status === 'starting') {
        setTimeout(() => {
          if (previewDialog.open && state.project === project && !state.previewsInProgress.has(project.id)) {
            void updatePreview(project);
          }
        }, 700);
      }
    }
  } catch (error) {
    if (state.project?.id === project.id) byId('preview-error').textContent = error.message;
  } finally {
    state.previewsInProgress.delete(project.id);
    if (state.project?.id === project.id) renderPreview();
  }
}

function resetFiles() {
  state.filePath = '';
  setFilesOpen(false);
  for (const name of ['file-list', 'file-path', 'file-preview', 'upload-preview', 'upload-status']) {
    byId(name).replaceChildren();
  }
  for (const name of ['parent-dir', 'file-preview', 'upload-preview', 'upload-status']) byId(name).hidden = true;
}

function setFilesOpen(open) {
  filePanel.hidden = !open;
  filesToggle.setAttribute('aria-expanded', open);
  if (!open) {
    state.fileRequest++;
    return;
  }
  filePanel.querySelector('.files-content').scrollTop = 0;
  closeFiles.focus({ preventScroll: true });
  void listFiles('');
}

async function listFiles(path) {
  if (!state.project) return;
  const id = ++state.fileRequest;
  const list = byId('file-list');
  const preview = byId('file-preview');
  state.filePath = path;
  byId('file-path').textContent = path || '项目根目录';
  byId('parent-dir').hidden = !path;
  preview.hidden = true;
  byId('upload-preview').hidden = true;
  list.replaceChildren(element('p', '正在读取…', 'nav-hint'));
  try {
    const base = '/projects/' + state.project.id;
    const [result, uploaded] = await Promise.all([
      api(base + '/files?' + new URLSearchParams({ path })), path ? null : api(base + '/uploads')
    ]);
    if (id !== state.fileRequest) return;
    const entries = result.entries.map(entry => {
      const entryPath = [path, entry.name].filter(Boolean).join('/');
      return navItem(entry.directory ? entry.name + '/' : entry.name, false,
        () => entry.directory ? listFiles(entryPath) : viewFile(entryPath));
    });
    if (!entries.length) entries.push(element('p', '此目录暂无文件', 'nav-hint'));
    if (result.limited) entries.push(element('p', '目前显示前 400 项', 'nav-hint'));
    if (uploaded?.uploads.length) {
      entries.push(element('h3', '上传的资料', 'file-group-title'));
      for (const item of uploaded.uploads) entries.push(navItem(item.name, false, () => viewUpload(item)));
    }
    list.replaceChildren(...entries);
  } catch (error) {
    if (id === state.fileRequest) list.replaceChildren(element('p', error.message, 'nav-hint'));
  }
}

async function viewFile(path) {
  const id = ++state.fileRequest;
  const preview = byId('file-preview');
  byId('upload-preview').hidden = true;
  preview.hidden = false;
  preview.textContent = '正在读取…';
  try {
    const { text } = await api('/projects/' + state.project.id + '/file?' + new URLSearchParams({ path }));
    if (id === state.fileRequest) preview.textContent = text || '空文件';
  } catch (error) {
    if (id === state.fileRequest) preview.textContent = error.message;
  }
}

function renderAttachments() {
  const tray = byId('attached-files');
  tray.hidden = !state.attachments.length;
  tray.replaceChildren(...state.attachments.map(item => {
    const chip = element('span', '', 'attachment-chip');
    const name = element('span', item.name);
    name.title = item.name;
    const remove = element('button', '×', 'text-button');
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除附件 ' + item.name);
    remove.addEventListener('click', () => {
      state.attachments = state.attachments.filter(attachment => attachment.id !== item.id);
      renderAttachments();
      renderConversation();
    });
    chip.append(name, remove);
    return chip;
  }));
}

function viewUpload(item) {
  state.fileRequest++;
  byId('file-preview').hidden = true;
  const preview = byId('upload-preview');
  const url = '/api/projects/' + state.project.id + '/uploads/' + item.id;
  const link = element('a', '下载资料', 'text-button');
  link.href = url + '?download=1';
  preview.replaceChildren(element('h3', item.name, 'file-group-title'), link);
  if (state.project) {
    const attach = element('button', '附到消息', 'text-button');
    attach.type = 'button';
    attach.addEventListener('click', () => {
      if (state.attachments.some(attachment => attachment.id === item.id)) return;
      if (state.attachments.length >= 6) return showChatError(new Error('每条消息最多附上 6 个资料。'));
      state.attachments.push(item);
      renderAttachments();
      renderConversation();
    });
    preview.append(attach);
  }
  if (item.image_type) {
    const image = element('img');
    image.alt = item.name;
    image.src = url;
    preview.append(image);
  }
  preview.hidden = false;
}

async function uploadFiles(input, attach) {
  const selected = [...input.files];
  input.value = '';
  const { project, user } = state;
  if (!selected.length || !project || state.uploadsInProgress.has(project.id)) return;
  if (attach && state.attachments.length + selected.length > 6) {
    return showChatError(new Error('每条消息最多附上 6 个资料。'));
  }
  const feedback = byId('upload-status');
  state.uploadsInProgress.add(project.id);
  feedback.textContent = '正在上传…';
  feedback.hidden = false;
  byId('chat-error').textContent = '';
  renderConversation();
  let uploaded = 0;
  const errors = [];
  for (const file of selected) {
    if (state.user !== user) break;
    try {
      const query = new URLSearchParams({ name: file.name });
      const item = await api('/projects/' + project.id + '/uploads?' + query, file, true);
      uploaded++;
      if (attach && state.project === project && state.attachments.length < 6) {
        state.attachments.push(item);
        renderAttachments();
      }
    } catch (error) {
      errors.push(file.name + ' · ' + error.message);
    }
  }
  state.uploadsInProgress.delete(project.id);
  if (state.project === project) {
    feedback.textContent = [`已上传 ${uploaded} 个资料`, ...errors].join('。');
    if (attach && errors.length) showChatError(new Error(errors.join('。')));
    if (!filePanel.hidden && !state.filePath) await listFiles('');
  }
  renderConversation();
}

byId('auth-toggle').addEventListener('click', () => setAuthMode(!state.register));
authForm.addEventListener('submit', async event => {
  event.preventDefault();
  const { password, confirmPassword } = authForm.elements;
  if (state.register && password.value !== confirmPassword.value) {
    byId('auth-error').textContent = '两次输入的密码不一致。';
    confirmPassword.focus();
    return;
  }
  const button = byId('auth-submit');
  button.disabled = true;
  byId('auth-error').textContent = '';
  try {
    await api(state.register ? '/register' : '/login', Object.fromEntries(new FormData(authForm)));
    authForm.reset();
    announceBrowserSessionChange();
    location.replace('/');
  } catch (error) {
    (state.user ? byId('chat-error') : byId('auth-error')).textContent = error.message;
  } finally { button.disabled = false; }
});
byId('logout').addEventListener('click', async () => {
  try {
    await api('/logout', {});
    announceBrowserSessionChange();
    location.replace('/');
  }
  catch (error) { showChatError(error); }
});
byId('new-project').addEventListener('click', () => newProject());
function showPreviewSettings() {
  const project = state.project;
  if (!project || project.disabledReason || previewDialog.open) return;
  if (state.previewsInProgress.has(project.id)) {
    previewDialog.showModal();
    renderPreview();
    return;
  }
  state.preview = null;
  previewForm.reset();
  byId('preview-copy-status').textContent = '';
  previewDialog.showModal();
  void updatePreview(project);
}
byId('preview-project').addEventListener('click', showPreviewSettings);
byId('preview-settings').addEventListener('click', showPreviewSettings);
byId('close-preview').addEventListener('click', () => previewDialog.close());
byId('stop-preview').addEventListener('click', () => {
  if (state.project && !state.previewsInProgress.has(state.project.id)) void updatePreview(state.project, '/stop', {});
});
previewForm.elements.mode.addEventListener('change', renderPreview);
previewForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!state.project || state.previewsInProgress.has(state.project.id)) return;
  const { mode, command, directory } = previewForm.elements;
  const settings = mode.value === 'command' ? { command: command.value } : { directory: directory.value };
  void updatePreview(state.project, '', settings);
});
byId('copy-preview').addEventListener('click', async () => {
  const input = byId('preview-address');
  input.focus();
  input.select();
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(input.value);
      copied = true;
    } else {
      copied = document.execCommand('copy');
    }
  } catch {}
  byId('preview-copy-status').textContent = copied ? '链接已复制。' : '已选中链接，可手动复制。';
});
for (const id of ['login-qr-auth', 'login-qr-workbench']) {
  byId(id).addEventListener('click', () => {
    byId('login-qr-image').src = '/login-qr.png';
    qrDialog.showModal();
  });
}
byId('close-qr').addEventListener('click', () => qrDialog.close());
byId('open-account').addEventListener('click', async () => {
  const request = ++accountPromptRequest;
  accountForm.reset();
  byId('account-delete-options').open = false;
  byId('account-error').textContent = '';
  accountPromptForm.reset();
  accountPromptInput.disabled = true;
  accountPromptSave.disabled = true;
  byId('account-prompt-status').textContent = '正在读取…';
  byId('account-prompt-error').textContent = '';
  accountDialog.showModal();
  try {
    const { prompt } = await api('/account/prompt');
    if (request !== accountPromptRequest || !accountDialog.open) return;
    accountPromptInput.value = prompt;
    accountPromptInput.disabled = false;
    accountPromptSave.disabled = false;
    byId('account-prompt-status').textContent = '';
  } catch (error) {
    if (request !== accountPromptRequest || !accountDialog.open) return;
    byId('account-prompt-status').textContent = '';
    byId('account-prompt-error').textContent = error.message;
  }
});
byId('close-account').addEventListener('click', () => accountDialog.close());
accountPromptForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (accountPromptSave.disabled) return;
  const request = accountPromptRequest;
  accountPromptInput.disabled = true;
  accountPromptSave.disabled = true;
  byId('account-prompt-status').textContent = '';
  byId('account-prompt-error').textContent = '';
  try {
    const { prompt } = await api('/account/prompt', { prompt: accountPromptInput.value });
    if (request !== accountPromptRequest || !accountDialog.open) return;
    accountPromptInput.value = prompt;
    byId('account-prompt-status').textContent = '附加提示词已保存。';
  } catch (error) {
    if (request === accountPromptRequest && accountDialog.open) byId('account-prompt-error').textContent = error.message;
  } finally {
    if (request === accountPromptRequest && accountDialog.open) {
      accountPromptInput.disabled = false;
      accountPromptSave.disabled = false;
    }
  }
});
accountForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = accountForm.querySelector('button[type=submit]');
  if (button.disabled || !accountForm.elements.confirm.checked ||
      !window.confirm('再次确认注销账号？账号、项目文件和消息将被永久删除。')) return;
  button.disabled = true;
  byId('account-error').textContent = '';
  try {
    await api('/account/delete', { password: accountForm.elements.password.value, confirm: true, confirmAgain: true });
    accountForm.reset();
    announceBrowserSessionChange();
    showAuth();
    byId('auth-error').textContent = '账号已注销。';
  } catch (error) {
    byId('account-error').textContent = error.message;
  } finally { button.disabled = false; }
});
byId('manage-project').addEventListener('click', () => {
  const project = state.project;
  if (!project || project.disabledReason) return;
  manageForm.elements.name.value = project.name;
  byId('download-project').href = '/api/projects/' + project.id + '/zip';
  byId('project-manage-error').textContent = '';
  manageDialog.showModal();
});
byId('close-project-manage').addEventListener('click', () => manageDialog.close());
manageForm.addEventListener('submit', async event => {
  event.preventDefault();
  const project = state.project;
  if (!project) return;
  const button = manageForm.querySelector('button[type=submit]');
  button.disabled = true;
  try {
    const updated = await api('/projects/' + project.id + '/rename', { name: manageForm.elements.name.value });
    if (state.project === project) {
      Object.assign(project, updated);
      renderLists();
      manageDialog.close();
    }
  } catch (error) {
    byId('project-manage-error').textContent = error.message;
  } finally { button.disabled = false; }
});
byId('delete-project').addEventListener('click', async event => {
  const button = event.currentTarget;
  const project = state.project;
  if (button.disabled || !project || !window.confirm('删除「' + project.name + '」的全部项目文件和消息？') ||
      !window.confirm('再次确认删除「' + project.name + '」？此操作无法撤销。')) return;
  button.disabled = true;
  byId('project-manage-error').textContent = '';
  try {
    await api('/projects/' + project.id + '/delete', { confirm: true, confirmAgain: true });
    state.projects = state.projects.filter(item => item.id !== project.id);
    if (state.project === project || !state.project) chooseProject(state.projects[0]);
    else renderLists();
  } catch (error) { byId('project-manage-error').textContent = error.message; }
  finally { button.disabled = false; }
});
byId('refresh-project-status').addEventListener('click', async () => {
  const project = state.project;
  try {
    await loadProjects();
    if (state.project === project) chooseProject(state.projects.find(item => item.id === project.id));
  } catch (error) { showChatError(error); }
});
byId('empty-action').addEventListener('click', () => newProject());
byId('cancel-project').addEventListener('click', () => projectDialog.close());
projectForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = projectForm.querySelector('button[type=submit]');
  button.disabled = true;
  byId('project-error').textContent = '';
  try {
    const source = projectForm.dataset.source;
    const project = await api(source ? '/projects/' + source + '/fork' : projectsPath, { name: projectForm.elements.name.value });
    projectDialog.close();
    await loadProjects();
    chooseProject(state.projects.find(candidate => candidate.id === project.id) || project);
  } catch (error) {
    if (projectDialog.open) byId('project-error').textContent = error.message;
    else showChatError(error);
  } finally { button.disabled = false; }
});
message.addEventListener('input', renderConversation);
byId('classroom-print-skill').addEventListener('click', () => {
  const prefix = '用教室打印技能';
  if (!message.value.trim()) {
    message.value = prefix + '，把本项目的打印按钮接到教室打印机，打印当前页面显示的内容。';
  } else if (!message.value.startsWith(prefix) && prefix.length + 2 + message.value.length <= message.maxLength) {
    message.value = prefix + '。\n' + message.value;
  }
  message.focus();
  message.setSelectionRange(message.value.length, message.value.length);
  renderConversation();
});
message.addEventListener('keydown', event => {
  if (event.key !== 'Enter' || event.isComposing || !(event.metaKey || event.ctrlKey) || byId('send').disabled) return;
  event.preventDefault();
  composer.requestSubmit();
});
composer.addEventListener('submit', async event => {
  event.preventDefault();
  const project = state.project;
  if (!project || byId('send').disabled) return;
  state.sending = true;
  renderConversation();
  byId('chat-error').textContent = '';
  const text = message.value.trim();
  const attachments = state.attachments;
  try {
    await api('/projects/' + project.id + '/turn', { text, plan: byId('plan').checked, attachments: attachments.map(item => item.id) });
    if (state.project !== project) return;
    message.value = '';
    state.attachments = [];
    renderAttachments();
  } catch (error) {
    if (state.project === project) showChatError(error);
  } finally {
    if (state.project === project) {
      state.sending = false;
      renderConversation();
    }
  }
});
byId('stop').addEventListener('click', async () => {
  const project = state.project;
  if (!project) return;
  const button = byId('stop');
  button.disabled = true;
  try { await api('/projects/' + project.id + '/stop', {}); }
  catch (error) { if (state.project === project) showChatError(error); }
  finally { button.disabled = false; }
});
filesToggle.addEventListener('click', () => setFilesOpen(filePanel.hidden));
closeFiles.addEventListener('click', () => {
  setFilesOpen(false);
  filesToggle.focus({ preventScroll: true });
});
byId('refresh-files').addEventListener('click', () => listFiles(state.filePath));
byId('parent-dir').addEventListener('click', () => listFiles(state.filePath.split('/').slice(0, -1).join('/')));
byId('attach-files').addEventListener('click', () => byId('chat-file-input').click());
byId('upload-files').addEventListener('click', () => byId('project-file-input').click());
byId('chat-file-input').addEventListener('change', event => uploadFiles(event.target, true));
byId('project-file-input').addEventListener('change', event => uploadFiles(event.target, false));

try {
  const { user, lanUrl } = await api('/me');
  for (const id of ['login-qr-auth', 'login-qr-workbench']) byId(id).hidden = !lanUrl;
  if (lanUrl) {
    const address = byId('login-qr-address');
    address.href = lanUrl;
    address.textContent = lanUrl;
  }
  if (user) await openWorkspace(user);
  else clearRememberedProjects();
} catch (error) {
  (state.user ? byId('chat-error') : byId('auth-error')).textContent = error.message;
}
