import { createServer as createHttpServer } from 'node:http';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { constants, createReadStream, openSync, readFileSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import {
  db, authenticate, replaceSessionCookies, revokeBrowserSessions, login, session, verifyPassword, studentAccount, workspaceAccount,
  renameAccount, changePassword, changeAdminPassword, accountPrompt, setAccountPrompt, deleteAccount, createProject,
  renameProject, deleteProject, clearUploads, projectInfo, enabledProject, projectPath, setPrintAllowed, HttpError
} from './store.js';
import { agentList, requireAgent } from './agents.js';
import { snapshot, subscribe, startTurn, stopTurn, answerQuestion, cancelProjectTurn, shutdownTurns } from './codex.js';
import { forkProject } from './fork.js';
import { projectFiles } from './files.js';
import { cancelProjectDownloads, sendProjectZip } from './project-download.js';
import { prepareLan } from './lan.js';
import { createUpload, getUpload, listUploads, turnUploads } from './uploads.js';
import { activePreviewIds, previewSettings, previewStatus, shutdownPreviews, startPreview, stopPreview } from './preview.js';
import { printer, printHistory, requirePrinting, submitPrint } from './printing.js';

if (!['darwin', 'linux'].includes(process.platform)) throw new Error('本服务支持 Linux 和 macOS。');
const port = Number(process.env.PORT || 8765);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT 无效。');
const lan = process.argv.includes('--local') ? null : prepareLan();
function httpOrigins(hosts) {
  const origins = new Map();
  for (const host of hosts) {
    const authority = `${host}:${port}`;
    const url = new URL('http://' + authority);
    origins.set(authority, url.origin);
    origins.set(url.host, url.origin);
  }
  return origins;
}

const localOrigins = httpOrigins(['127.0.0.1', 'localhost']);
const remoteOrigins = httpOrigins(lan ? [lan.address, lan.hostname].filter(Boolean) : []);
const lanUrl = lan ? new URL(`http://${lan.address}:${port}`).href : null;
const loginQr = lanUrl ? await QRCode.toBuffer(lanUrl, { width: 360, margin: 4 }) : null;
const styles = "default-src 'self'; style-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/workspace', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/browser-session.js', ['browser-session.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']],
  ['/preview', ['preview.html', 'text/html']],
  ['/preview-launch.js', ['preview-launch.js', 'text/javascript']],
  ['/print', ['print.html', 'text/html']],
  ['/print.js', ['print.js', 'text/javascript']],
  ['/admin', ['admin.html', 'text/html']],
  ['/admin.js', ['admin.js', 'text/javascript']]
].map(([route, [file, type]]) => [route, { type, data: readFileSync(new URL(`../public/${file}`, import.meta.url)) }]));

const streams = new Map();
const settingsListeners = new Set();
const projectStreams = new Map();
const getAnyProject = db.prepare('SELECT * FROM projects WHERE id = ?');
const listProjects = db.prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY name COLLATE NOCASE');
const previewProjects = `
  SELECT projects.id, projects.name, users.name AS account
  FROM projects JOIN users ON users.id = projects.user_id
  WHERE projects.disabled_reason IS NULL
`;
const previewOrder = 'ORDER BY users.name COLLATE NOCASE, projects.name COLLATE NOCASE';
const listPreviewProjects = db.prepare(`${previewProjects} ${previewOrder}`);
const listActivePreviewProjects = db.prepare(`
  ${previewProjects}
  AND projects.id IN (SELECT value FROM json_each(?))
  ${previewOrder}
`);
const getProject = db.prepare('SELECT * FROM projects WHERE id = ? AND user_id = ?');
const getProjectChat = db.prepare('SELECT * FROM chats WHERE project_id = ?');
const createProjectChat = db.prepare(`
  INSERT INTO chats (id, project_id, title, updated, agent) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT(project_id) DO NOTHING
`);
const readAgent = db.prepare('SELECT agent FROM workbench_settings WHERE id = 1');
const setAgent = db.prepare('INSERT INTO workbench_settings (id, agent) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET agent = excluded.agent');
const currentAgent = () => readAgent.get()?.agent || 'codex';
let pendingAuth = 0;

function projectChat(project) {
  const chat = getProjectChat.get(project.id);
  if (chat) return chat;
  createProjectChat.run(randomUUID(), project.id, project.name, Date.now(), currentAgent());
  return getProjectChat.get(project.id);
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError(415, '需要 JSON 请求。');
  if (Number(req.headers['content-length']) > 96_000) throw new HttpError(413, '请求内容过长。');
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 96_000) throw new HttpError(413, '请求内容过长。');
    parts.push(chunk);
  }
  let result;
  try { result = JSON.parse(Buffer.concat(parts)); } catch { throw new HttpError(400, '请求内容无效。'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new HttpError(400, '请求内容无效。');
  return result;
}

async function sendUpload(res, item, download) {
  const fd = openSync(item.path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const name = encodeURIComponent(item.name).replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16));
  const inline = Boolean(item.image_type && !download);
  res.setHeader('Content-Type', inline ? item.image_type : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`);
  await pipeline(createReadStream(item.path, { fd }), res);
}

function eventStream(req, res, user, chatId, projectId) {
  const group = streams.get(user.hash) || new Set();
  if (group.size >= 10) throw new HttpError(429, '打开的项目页面过多。');
  streams.set(user.hash, group);
  group.add(res);
  const projectGroup = projectId ? projectStreams.get(projectId) || new Set() : null;
  if (projectGroup) {
    projectStreams.set(projectId, projectGroup);
    projectGroup.add(res);
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  const send = state => {
    if (res.writableEnded) return;
    if (res.writableLength > 1_000_000) return res.destroy();
    res.write(`data: ${JSON.stringify(state)}\n\n`);
  };
  const settings = agent => send({ agent });
  const unsubscribe = chatId ? subscribe(chatId, send) : () => settingsListeners.delete(settings);
  if (!chatId) settingsListeners.add(settings);
  const heartbeat = setInterval(() => {
    if (!session(req)) res.end();
    else res.write(': heartbeat\n\n');
  }, 15_000);
  res.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
    group.delete(res);
    if (projectGroup) {
      projectGroup.delete(res);
      if (!projectGroup.size) projectStreams.delete(projectId);
    }
    if (!group.size) streams.delete(user.hash);
  });
  if (chatId) send(snapshot(chatId));
  else settings(currentAgent());
}

function notifyProject(project, deleted = false, uploadsCleared = false) {
  for (const res of projectStreams.get(project.id) || []) {
    if (res.writableEnded) continue;
    res.write(`event: project\ndata: ${JSON.stringify({ ...projectInfo(project), deleted, uploadsCleared })}\n\n`);
    if (deleted || project.disabled_reason !== null) res.end();
  }
}

function renameProjectAndNotify(project, name) {
  const renamed = renameProject(project, name);
  notifyProject(renamed);
  return projectInfo(renamed);
}

function haltProject(id) {
  stopPreview(id);
  cancelProjectDownloads(id);
  cancelProjectTurn(id);
}

function endSessions(hashes) {
  for (const { hash } of hashes) {
    for (const stream of streams.get(hash) || []) stream.end();
  }
}

const sessionHashes = id => db.prepare('SELECT hash FROM sessions WHERE user_id = ?').all(id);
const publicUser = user => user ? { name: user.name, role: user.role } : null;

function removeUser(id, allowDisabled) {
  const projects = listProjects.all(id);
  if (!allowDisabled && projects.some(project => project.disabled_reason !== null)) {
    throw new HttpError(403, '账号下有已禁用的项目，注销请联系管理员。');
  }
  const hashes = sessionHashes(id);
  for (const project of projects) haltProject(project.id);
  deleteAccount(id, { allowDisabled });
  for (const project of projects) notifyProject(project, true);
  endSessions(hashes);
}

function removeProject(project) {
  haltProject(project.id);
  deleteProject(project);
  notifyProject(project, true);
}

const confirmDeletion = data => {
  if (data.confirm !== true || data.confirmAgain !== true) throw new HttpError(400, '请完成两次删除确认。');
};

function confirmedPassword({ password, confirmPassword }) {
  if (typeof confirmPassword !== 'string' || password !== confirmPassword) {
    throw new HttpError(400, '两次输入的密码不一致。');
  }
  return password;
}

async function serveAccountPrompt(req, res, method, id, user) {
  if (method === 'GET') return json(res, 200, { prompt: accountPrompt(id) });
  if (method !== 'POST') throw new HttpError(405, '请求方式无效。');
  const { prompt } = await body(req);
  if (session(req)?.hash !== user.hash) throw new HttpError(401, '请重新登录。');
  return json(res, 200, { prompt: setAccountPrompt(id, prompt) });
}

function previewRequest(project, action, method, res, data, origin, rememberSettings = false) {
  const hostname = new URL(origin).hostname;
  if (action === 'preview' && method === 'GET') {
    return json(res, 200, project.disabled_reason === null
      ? { ...previewStatus(project.id, hostname), settings: previewSettings(project.id) }
      : { status: 'disabled' });
  }
  if (method !== 'POST') throw new HttpError(405, '请求方式无效。');
  if (action === 'preview/stop') return json(res, 200, stopPreview(project.id));
  return startPreview(enabledProject(project.id), data, lan, origin, rememberSettings)
    .then(status => json(res, 200, status));
}

async function serveAdmin(req, res, pathname, method, origin, user) {
  if (pathname === '/api/admin/password' && method === 'POST') {
    const data = await body(req);
    const password = confirmedPassword(data);
    if (pendingAuth >= 8) throw new HttpError(429, '验证请求较多，请稍后重试。');
    pendingAuth++;
    try {
      const revoked = await changeAdminPassword(user.id, data.currentPassword, password, () => session(req)?.id === user.id);
      endSessions(revoked);
      res.setHeader('Set-Cookie', replaceSessionCookies(login(user)));
      return json(res, 200, {});
    } finally { pendingAuth--; }
  }
  if (method === 'GET' && ['/api/admin/previews', '/api/admin/previews/active'].includes(pathname)) {
    const hostname = new URL(origin).hostname;
    const projects = pathname.endsWith('/active')
      ? listActivePreviewProjects.all(JSON.stringify(activePreviewIds()))
      : listPreviewProjects.all();
    return json(res, 200, { previews: projects.map(project => ({
      ...project, ...previewStatus(project.id, hostname)
    })) });
  }
  if (pathname === '/api/admin/previews/stop' && method === 'POST') {
    await body(req);
    return json(res, 200, { stopped: shutdownPreviews() });
  }
  if (pathname === '/api/admin/print-jobs' && method === 'GET') return json(res, 200, printHistory());
  if (pathname === '/api/admin/settings' && method === 'GET') {
    return json(res, 200, { agents: agentList(), defaultAgent: currentAgent() });
  }
  if (pathname === '/api/admin/settings' && method === 'POST') {
    const { agent } = await body(req);
    requireAgent(agent);
    setAgent.run(agent);
    for (const listener of settingsListeners) listener(agent);
    return json(res, 200, { defaultAgent: agent });
  }
  if (pathname === '/api/admin/accounts') {
    if (method === 'GET') {
      return json(res, 200, { accounts: db.prepare(`
        SELECT users.id, users.name, users.role, count(projects.id) AS projects FROM users
        LEFT JOIN projects ON projects.user_id = users.id
        GROUP BY users.id ORDER BY users.role, users.name COLLATE NOCASE
      `).all() });
    }
    const { name, password } = await body(req);
    const account = await authenticate(name, password, true);
    return json(res, 201, { id: account.id, name: account.name });
  }
  const accountMatch = pathname.match(/^\/api\/admin\/accounts\/([a-f0-9-]+)\/(projects|rename|password|delete|prompt)$/);
  if (accountMatch) {
    const [, id, action] = accountMatch;
    if (method === 'GET' && action === 'projects') {
      workspaceAccount(id);
      return json(res, 200, { projects: listProjects.all(id).map(projectInfo) });
    }
    studentAccount(id);
    if (action === 'prompt') return serveAccountPrompt(req, res, method, id, user);
    if (method !== 'POST' || action === 'projects') throw new HttpError(405, '请求方式无效。');
    const data = await body(req);
    if (action === 'rename') return json(res, 200, renameAccount(id, data.name));
    if (action === 'password') {
      endSessions(await changePassword(id, confirmedPassword(data)));
      return json(res, 200, {});
    }
    confirmDeletion(data);
    removeUser(id, true);
    return json(res, 200, {});
  }
  const match = pathname.match(/^\/api\/admin\/projects\/([a-f0-9-]+)\/(messages|zip|fork|clear-uploads|rename|delete|disable|enable|printing|preview(?:\/stop)?)$/);
  if (match) {
    const [, id, action] = match;
    const data = method === 'POST' ? await body(req) : null;
    const project = getAnyProject.get(id);
    if (!project) throw new HttpError(404, '项目不存在。');
    if (method === 'POST' && action === 'fork') {
      return json(res, 201, await forkProject(project, data.accountId, data.name, () => session(req)?.hash === user.hash));
    }
    if (method === 'POST' && action === 'clear-uploads') {
      confirmDeletion(data);
      if (session(req)?.hash !== user.hash) throw new HttpError(401, '请重新登录。');
      const chat = getProjectChat.get(id);
      if (chat && snapshot(chat.id).active) throw new HttpError(409, '请先等待项目任务结束。');
      stopPreview(id);
      clearUploads(project);
      notifyProject(project, false, true);
      return json(res, 200, {});
    }
    if (action.startsWith('preview')) return previewRequest(project, action, method, res, data, origin);
    if (method === 'POST' && action === 'printing') {
      if (typeof data.enabled !== 'boolean') throw new HttpError(400, '请选择是否开启打印。');
      if (data.enabled) {
        if (!printer) throw new HttpError(503, '工作台还没有配置教室打印机。');
        enabledProject(id);
      }
      setPrintAllowed(id, data.enabled);
      notifyProject(project);
      return json(res, 200, projectInfo(project));
    }
    if (method === 'GET' && action === 'messages') {
      const chat = getProjectChat.get(id);
      return json(res, 200, { messages: chat ? snapshot(chat.id).messages : [] });
    }
    if (method === 'GET' && action === 'zip') return sendProjectZip(res, project);
    if (method === 'POST' && action === 'rename') return json(res, 200, renameProjectAndNotify(project, data.name));
    if (method === 'POST' && action === 'delete') {
      confirmDeletion(data);
      removeProject(project);
      return json(res, 200, {});
    }
    if (method === 'POST' && ['disable', 'enable'].includes(action)) {
      if (action === 'disable' && data.reason !== undefined && (typeof data.reason !== 'string' || data.reason.length > 500)) {
        throw new HttpError(400, '禁用原因最多 500 个字符。');
      }
      const reason = action === 'disable' ? data.reason?.trim() || '未知原因' : null;
      db.prepare('UPDATE projects SET disabled_reason = ? WHERE id = ?').run(reason, id);
      if (reason !== null) haltProject(id);
      const updated = getAnyProject.get(id);
      notifyProject(updated);
      return json(res, 200, projectInfo(updated));
    }
  }
  throw new HttpError(404, '找不到该页面。');
}

function workspaceOwner(user, params) {
  const account = params.get('account');
  if (account === null || account === user.id || account === user.name) return user;
  if (user.role !== 'admin') throw new HttpError(403, '只能进入自己的项目工作台。');
  const owner = db.prepare('SELECT id, name FROM users WHERE id = ? OR name = ?').get(account, account);
  if (!owner) throw new HttpError(404, '账号不存在。');
  return owner;
}

async function serve(req, res, origins) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', styles);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

  try {
    const origin = origins.get(req.headers.host);
    if (!origin) {
      throw new HttpError(403, '请使用工作台启动时显示的地址。');
    }
    const { pathname, searchParams } = new URL(req.url, origin);
    const method = req.method;
    if ((req.headers.origin && req.headers.origin !== origin) ||
        (method !== 'GET' && (method !== 'POST' || req.headers.origin !== origin))) {
      throw new HttpError(403, '请求来源无效。');
    }
    const user = session(req);
    if (method === 'GET' && assets.has(pathname)) {
      const redirect = Location => res.writeHead(303, { Location }).end();
      if (pathname === '/' && user) return redirect(user.role === 'admin' ? '/admin' : '/workspace');
      if (pathname === '/admin' && user?.role !== 'admin') return redirect('/');
      if (pathname === '/workspace') {
        if (!user) return redirect('/');
        try { workspaceOwner(user, searchParams); }
        catch (error) {
          if (!(error instanceof HttpError)) throw error;
          res.writeHead(error.status, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>无法进入工作台</title>' +
            '<p>' + error.message + '</p><a href="/workspace">返回自己的工作台</a></html>');
        }
        if (searchParams.has('project')) {
          searchParams.delete('project');
          return redirect('/workspace' + (searchParams.size ? '?' + searchParams : ''));
        }
      }
      if (pathname === '/admin.js' && user?.role !== 'admin') {
        throw new HttpError(404, '找不到该页面。');
      }
      const asset = assets.get(pathname);
      res.writeHead(200, { 'Content-Type': `${asset.type}; charset=utf-8` });
      return res.end(asset.data);
    }
    if (method === 'GET' && pathname === '/login-qr.png' && loginQr) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(loginQr);
    }
    if (method === 'GET' && pathname === '/api/me') {
      return json(res, 200, { user: publicUser(user), lanUrl });
    }
    if (method === 'POST' && ['/api/register', '/api/login'].includes(pathname)) {
      const data = await body(req);
      const register = pathname === '/api/register';
      const password = register ? confirmedPassword(data) : data.password;
      if (pendingAuth >= 8) throw new HttpError(429, '登录请求较多，请稍后重试。');
      pendingAuth++;
      try {
        const account = await authenticate(data.name, password, register);
        endSessions(revokeBrowserSessions(req));
        res.setHeader('Set-Cookie', replaceSessionCookies(login(account)));
        return json(res, 200, { user: publicUser(account) });
      } finally { pendingAuth--; }
    }
    if (method === 'POST' && pathname === '/api/logout') {
      endSessions(revokeBrowserSessions(req));
      res.setHeader('Set-Cookie', replaceSessionCookies());
      return json(res, 200, {});
    }
    if (!user) throw new HttpError(401, '请先登录。');
    if (pathname === '/api/account/prompt') return await serveAccountPrompt(req, res, method, user.id, user);
    if (pathname.startsWith('/api/admin/')) {
      if (user.role !== 'admin') throw new HttpError(403, '需要管理员权限。');
      return await serveAdmin(req, res, pathname, method, origin, user);
    }
    if (method === 'POST' && pathname === '/api/account/delete') {
      if (user.role !== 'student') throw new HttpError(403, '管理员不能注销账号。');
      const data = await body(req);
      confirmDeletion(data);
      if (pendingAuth >= 8) throw new HttpError(429, '验证请求较多，请稍后重试。');
      pendingAuth++;
      try { await verifyPassword(user.id, data.password); } finally { pendingAuth--; }
      if (session(req)?.id !== user.id) throw new HttpError(401, '请重新登录。');
      removeUser(user.id, false);
      res.setHeader('Set-Cookie', replaceSessionCookies());
      return json(res, 200, {});
    }
    if (method === 'GET' && pathname === '/api/settings/events') return eventStream(req, res, user, null);
    if (method === 'POST' && pathname === '/api/settings') throw new HttpError(403, '需要管理员权限。');
    if (pathname === '/api/projects') {
      const owner = workspaceOwner(user, searchParams);
      if (method === 'GET') {
        const projects = listProjects.all(owner.id).map(projectInfo);
        return json(res, 200, { owner: owner.name, projects, agents: agentList(), defaultAgent: currentAgent() });
      }
      const { name } = await body(req);
      if (session(req)?.hash !== user.hash) throw new HttpError(401, '请重新登录。');
      return json(res, 201, createProject(workspaceAccount(owner.id).id, name));
    }
    const projectMatch = pathname.match(/^\/api\/projects\/([a-f0-9-]+)\/(events|turn|stop|fork|rename|delete|zip|print|answers(?:\/([a-f0-9-]+))|files|file|preview(?:\/stop)?|uploads(?:\/([a-f0-9-]+))?)$/);
    if (projectMatch) {
      const [, id, action, questionId, uploadId] = projectMatch;
      const project = user.role === 'admin' ? getAnyProject.get(id) : getProject.get(id, user.id);
      if (!project) throw new HttpError(404, '项目不存在。');
      enabledProject(id);
      if (method === 'POST' && action === 'fork') {
        const data = await body(req);
        if (data.accountId !== undefined && data.accountId !== project.user_id) throw new HttpError(403, '只能复制到原账号。');
        return json(res, 201, await forkProject(project, project.user_id, data.name, () => session(req)?.hash === user.hash));
      }
      if (action === 'print') {
        if (method === 'GET') {
          return json(res, 200, { name: requirePrinting(project).name, owner: user.role === 'admin' ? workspaceAccount(project.user_id).name : null, printer });
        }
        if (method !== 'POST') throw new HttpError(405, '请求方式无效。');
        const data = await body(req);
        const verifySession = () => session(req)?.id === user.id;
        if (!verifySession()) throw new HttpError(401, '请重新登录。');
        return json(res, 200, await submitPrint(user, project, data, verifySession));
      }
      if (method === 'GET' && action === 'zip') return await sendProjectZip(res, project);
      if (method === 'POST' && ['rename', 'delete'].includes(action)) {
        const data = await body(req);
        const current = enabledProject(id);
        if (action === 'rename') {
          return json(res, 200, renameProjectAndNotify(current, data.name));
        }
        confirmDeletion(data);
        removeProject(current);
        return json(res, 200, {});
      }
      if (action.startsWith('preview')) {
        const data = method === 'POST' ? await body(req) : null;
        return await previewRequest(enabledProject(id), action, method, res, data, origin, true);
      }
      if (uploadId) {
        if (method !== 'GET') throw new HttpError(405, '此地址用于读取项目资料。');
        return await sendUpload(res, getUpload(project, uploadId), searchParams.has('download'));
      }
      if (action === 'uploads') {
        if (method === 'GET') return json(res, 200, { uploads: listUploads(project) });
        return json(res, 201, await createUpload(req, project, searchParams.get('name')));
      }
      if (method === 'GET' && action === 'events') {
        return eventStream(req, res, user, projectChat(project).id, id);
      }
      if (method === 'POST' && action === 'turn') {
        const { text, plan, attachments } = await body(req);
        const current = enabledProject(id);
        startTurn(projectChat(current), current, currentAgent(), text, plan === true, turnUploads(current, attachments));
        return json(res, 202, {});
      }
      if (method === 'POST' && action === 'stop') {
        const chat = getProjectChat.get(id);
        if (chat) await stopTurn(chat.id);
        return json(res, 200, {});
      }
      if (method === 'POST' && questionId) {
        const { answers } = await body(req);
        answerQuestion(projectChat(enabledProject(id)).id, questionId, answers);
        return json(res, 200, {});
      }
      if (method === 'GET' && ['files', 'file'].includes(action)) {
        const directory = projectPath(project);
        return json(res, 200, await projectFiles(directory, searchParams.get('path') || '', action === 'files' ? 'list' : 'read'));
      }
    }
    throw new HttpError(404, '找不到该页面。');
  } catch (error) {
    if (res.headersSent || res.destroyed) return res.end();
    if (req.method === 'POST' && !req.complete) res.setHeader('Connection', 'close');
    if (!(error instanceof HttpError)) console.error('HTTP:', error.message);
    json(res, error.status || 500, { error: error.status ? error.message : '本机服务发生错误。' });
  }
}

const server = createHttpServer((req, res) => {
  const origins = req.socket.localAddress === '127.0.0.1' ? localOrigins : remoteOrigins;
  return serve(req, res, origins);
});
let closing = false;

function shutdown() {
  if (closing) return;
  closing = true;
  shutdownPreviews();
  shutdownTurns();
  for (const group of streams.values()) for (const res of group) res.end();
  server.close();
}

server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`Codex 工作台正在运行 http://127.0.0.1:${port}`);
  if (!lan) return;
  for (const origin of new Set(remoteOrigins.values())) console.log(`局域网入口 ${origin}`);
  console.log(`登录二维码 ${new URL('login-qr.png', lanUrl)}`);
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
