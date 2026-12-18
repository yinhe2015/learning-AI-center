import { randomBytes, randomUUID, createHash, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

process.umask(0o077);
export const dataDir = resolve(process.env.WORKBENCH_DATA_DIR || fileURLToPath(new URL('../.workbench-data/', import.meta.url)));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
export const root = realpathSync(dataDir);
export const codexHome = join(root, 'codex');
export const workspace = join(root, 'workspaces');
export const uploadFolder = '.workbench-uploads';
mkdirSync(codexHome, { recursive: true, mode: 0o700 });
mkdirSync(workspace, { recursive: true, mode: 0o700 });

export const db = new DatabaseSync(join(root, 'workbench.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, salt TEXT NOT NULL, password TEXT NOT NULL,
    additional_prompt TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE IF NOT EXISTS workbench_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1), agent TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL,
    UNIQUE(user_id, name)
  );
  CREATE TABLE IF NOT EXISTS project_preview_settings (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    command TEXT NOT NULL, directory TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS project_print_permissions (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))
  );
  CREATE TABLE IF NOT EXISTS print_jobs (
    request_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, project_id TEXT NOT NULL,
    user_name TEXT NOT NULL, project_name TEXT NOT NULL, file_path TEXT NOT NULL,
    printer TEXT NOT NULL, created_at INTEGER NOT NULL, cups_job TEXT
  );
  CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), title TEXT NOT NULL,
    thread_id TEXT, updated INTEGER NOT NULL, additional_prompt_md5 TEXT
  );
  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), role TEXT NOT NULL, text TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
    size INTEGER NOT NULL, image_type TEXT
  );
  CREATE INDEX IF NOT EXISTS attachments_project ON attachments(project_id);
`);

// Forks get independent attachment IDs while keeping paths used by project files.
if (!db.prepare('PRAGMA table_info(attachments)').all().some(column => column.name === 'folder_id')) {
  db.exec('ALTER TABLE attachments ADD COLUMN folder_id TEXT');
}

const userColumns = db.prepare('PRAGMA table_info(users)').all().map(column => column.name);
if (!userColumns.includes('role')) {
  db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'student'");
}
if (!userColumns.includes('additional_prompt')) {
  db.exec("ALTER TABLE users ADD COLUMN additional_prompt TEXT NOT NULL DEFAULT ''");
}
if (!db.prepare('PRAGMA table_info(projects)').all().some(column => column.name === 'disabled_reason')) {
  db.exec('ALTER TABLE projects ADD COLUMN disabled_reason TEXT');
}
if (!db.prepare('PRAGMA table_info(project_print_permissions)').all().some(column => column.name === 'enabled')) {
  db.exec('ALTER TABLE project_print_permissions ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1))');
}

const chatColumns = db.prepare('PRAGMA table_info(chats)').all().map(column => column.name);
if (!chatColumns.includes('agent')) {
  db.exec("ALTER TABLE chats ADD COLUMN agent TEXT NOT NULL DEFAULT 'codex'");
}
if (!chatColumns.includes('additional_prompt_md5')) {
  db.exec('ALTER TABLE chats ADD COLUMN additional_prompt_md5 TEXT');
}

if (!db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'agent')) {
  db.exec(`BEGIN;
    ALTER TABLE messages ADD COLUMN agent TEXT;
    UPDATE messages SET agent = (SELECT agent FROM chats WHERE chats.id = messages.chat_id)
      WHERE role = 'assistant';
    COMMIT;
  `);
}

if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'chats_one_per_project'").get()) {
  db.exec(`BEGIN;
    CREATE TEMP TABLE project_chat_merge AS
      SELECT id, FIRST_VALUE(id) OVER (PARTITION BY project_id ORDER BY updated DESC, id) AS keep_id
      FROM chats
      WHERE project_id IN (SELECT project_id FROM chats GROUP BY project_id HAVING count(*) > 1);
    UPDATE messages SET chat_id = (SELECT keep_id FROM project_chat_merge WHERE id = messages.chat_id)
      WHERE chat_id IN (SELECT id FROM project_chat_merge WHERE id <> keep_id);
    UPDATE chats SET thread_id = NULL, additional_prompt_md5 = NULL WHERE id IN (SELECT keep_id FROM project_chat_merge);
    DELETE FROM chats WHERE id IN (SELECT id FROM project_chat_merge WHERE id <> keep_id);
    DROP TABLE project_chat_merge;
    CREATE UNIQUE INDEX chats_one_per_project ON chats(project_id);
    COMMIT;
  `);
}

const derive = promisify(scrypt);
const digest = token => createHash('sha256').update(token).digest('hex');
const dummySalt = randomBytes(16).toString('hex');
const expiry = 7 * 24 * 60 * 60 * 1000;
const passwordCredentials = db.prepare('SELECT salt, password FROM users WHERE id = ? AND role = ?');
const readAdditionalPrompt = db.prepare('SELECT additional_prompt AS prompt FROM users WHERE id = ?');
const writeAdditionalPrompt = db.prepare('UPDATE users SET additional_prompt = ? WHERE id = ?');
const removeSession = db.prepare('DELETE FROM sessions WHERE hash = ?');

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function username(value, reserved = false) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (name === 'admin' && !reserved) throw new HttpError(400, '该用户名为保留用户名。');
  if (!/^[a-z0-9_-]{3,32}$/.test(name)) throw new HttpError(400, '用户名须为 3–32 位字母、数字、下划线或连字符。');
  return name;
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new HttpError(400, '密码须为 8–128 位字符。');
  }
}

async function passwordRecord(password) {
  validatePassword(password);
  const salt = randomBytes(16).toString('hex');
  return { salt, key: (await derive(password, salt, 64)).toString('hex') };
}

async function createAccount(name, password, role) {
  const { salt, key } = await passwordRecord(password);
  const id = randomUUID();
  db.exec('BEGIN');
  try {
    const inserted = db.prepare('INSERT OR IGNORE INTO users (id, name, salt, password, role) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, salt, key, role);
    if (!inserted.changes) throw new HttpError(409, '用户名已被使用。');
    mkdirSync(join(workspace, id), { mode: 0o700 });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { id, name, role };
}

export function bootstrapAdmin(password) {
  return createAccount('admin', password, 'admin');
}

export async function authenticate(name, password, register) {
  name = username(name, !register);
  if (register) return createAccount(name, password, 'student');
  validatePassword(password);
  const current = db.prepare('SELECT * FROM users WHERE name = ?').get(name);
  const candidate = await derive(password, current?.salt ?? dummySalt, 64);
  if (!current || !timingSafeEqual(candidate, Buffer.from(current.password, 'hex'))) {
    throw new HttpError(401, '用户名或密码不正确。');
  }
  const latest = db.prepare('SELECT * FROM users WHERE id = ?').get(current.id);
  if (latest?.name !== current.name || latest?.salt !== current.salt || latest?.password !== current.password) {
    throw new HttpError(401, '用户名或密码不正确。');
  }
  return { id: latest.id, name: latest.name, role: latest.role };
}

export async function verifyPassword(id, password, role = 'student') {
  validatePassword(password);
  const user = passwordCredentials.get(id, role);
  const candidate = await derive(password, user?.salt ?? dummySalt, 64);
  if (!user || !timingSafeEqual(candidate, Buffer.from(user.password, 'hex'))) {
    throw new HttpError(403, '当前密码不正确。');
  }
  const current = passwordCredentials.get(id, role);
  if (current?.salt !== user.salt || current?.password !== user.password) throw new HttpError(409, '账号已变更，请重新登录。');
  return user;
}

export function workspaceAccount(id) {
  const account = typeof id === 'string' && db.prepare('SELECT id, name FROM users WHERE id = ?').get(id);
  if (!account) throw new HttpError(404, '账号不存在。');
  return account;
}

export function studentAccount(id) {
  const user = db.prepare("SELECT id, name FROM users WHERE id = ? AND role = 'student'").get(id);
  if (!user) throw new HttpError(404, '账号不存在。');
  return user;
}

export function accountPrompt(id) {
  const account = readAdditionalPrompt.get(id);
  if (!account) throw new HttpError(404, '账号不存在。');
  return account.prompt;
}

export function setAccountPrompt(id, value) {
  if (typeof value !== 'string' || value.length > 8000) {
    throw new HttpError(400, '附加提示词最多 8,000 个字符。');
  }
  const prompt = value.trim() ? value.replace(/\r\n?/g, '\n') : '';
  if (!writeAdditionalPrompt.run(prompt, id).changes) throw new HttpError(404, '账号不存在。');
  return prompt;
}

export function renameAccount(id, value) {
  studentAccount(id);
  const name = username(value);
  if (db.prepare('SELECT 1 FROM users WHERE name = ? AND id <> ?').get(name, id)) {
    throw new HttpError(409, '用户名已被使用。');
  }
  db.prepare("UPDATE users SET name = ? WHERE id = ? AND role = 'student'").run(name, id);
  return { id, name };
}

function replacePassword(id, role, { salt, key }, { previous, verifySession } = {}) {
  db.exec('BEGIN');
  try {
    if (verifySession && !verifySession()) throw new HttpError(401, '请重新登录。');
    const current = passwordCredentials.get(id, role);
    if (!current) throw new HttpError(404, '账号不存在。');
    if (previous && (current.salt !== previous.salt || current.password !== previous.password)) {
      throw new HttpError(409, '账号已变更，请重新登录。');
    }
    const revoked = db.prepare('SELECT hash FROM sessions WHERE user_id = ?').all(id);
    db.prepare('UPDATE users SET salt = ?, password = ? WHERE id = ? AND role = ?').run(salt, key, id, role);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    db.exec('COMMIT');
    return revoked;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export async function changePassword(id, password) {
  return replacePassword(id, 'student', await passwordRecord(password));
}

export async function changeAdminPassword(id, currentPassword, password, verifySession) {
  const previous = await verifyPassword(id, currentPassword, 'admin');
  return replacePassword(id, 'admin', await passwordRecord(password), { previous, verifySession });
}

function sessionCookie(token, maxAge, path = '/') {
  return `workbench=${token}; HttpOnly; SameSite=Strict; Path=${path}; Max-Age=${maxAge}`;
}

export function replaceSessionCookies(rootCookie = sessionCookie('', 0)) {
  return [rootCookie, ...['/admin', '/admin/', '/api', '/api/'].map(path => sessionCookie('', 0, path))];
}

export function login(user) {
  const token = randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now());
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(digest(token), user.id, Date.now() + expiry);
  return sessionCookie(token, expiry / 1000);
}

function sessionCookies(req) {
  return (req.headers.cookie || '').split(/;\s*/).filter(cookie => cookie.startsWith('workbench='))
    .map(cookie => cookie.slice('workbench='.length));
}

export function revokeBrowserSessions(req) {
  return [...new Set(sessionCookies(req).filter(token => /^[a-f0-9]{64}$/.test(token)))].map(token => {
    const hash = digest(token);
    removeSession.run(hash);
    return { hash };
  });
}

export function session(req) {
  const tokens = sessionCookies(req);
  if (tokens.length !== 1 || !/^[a-f0-9]{64}$/.test(tokens[0])) return null;
  const hash = digest(tokens[0]);
  const user = db.prepare('SELECT users.id, users.name, users.role, sessions.expires FROM sessions JOIN users ON users.id = user_id WHERE hash = ? AND expires > ?').get(hash, Date.now());
  return user ? { ...user, hash } : null;
}

export function projectPath(project) {
  const path = join(workspace, project.user_id, project.id);
  let resolved;
  try { resolved = realpathSync(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (resolved !== path) throw new HttpError(409, '项目目录已移动，请在宿主机上检查工作目录。');
  return path;
}

export function createProject(userId, name) {
  name = projectName(name);
  const id = randomUUID();
  db.exec('BEGIN');
  try {
    const inserted = db.prepare('INSERT OR IGNORE INTO projects (id, user_id, name) VALUES (?, ?, ?)').run(id, userId, name);
    if (!inserted.changes) throw new HttpError(409, '你已有同名项目。');
    mkdirSync(join(workspace, userId, id), { mode: 0o700 });
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return projectInfo({ id, name });
}

export function projectName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 60 || /[\x00-\x1f\x7f]/.test(value)) {
    throw new HttpError(400, '请输入 1–60 个字符的项目名称。');
  }
  return value.trim();
}

export function renameProject(project, value) {
  const name = projectName(value);
  if (db.prepare('SELECT 1 FROM projects WHERE user_id = ? AND name = ? AND id <> ?').get(project.user_id, name, project.id)) {
    throw new HttpError(409, '该账号已有同名项目。');
  }
  db.prepare('UPDATE projects SET name = ? WHERE id = ?').run(name, project.id);
  return { ...project, name };
}

const getPrintPermission = db.prepare('SELECT enabled FROM project_print_permissions WHERE project_id = ?');
const setPrintPermission = db.prepare(`
  INSERT INTO project_print_permissions (project_id, enabled) VALUES (?, ?)
  ON CONFLICT(project_id) DO UPDATE SET enabled = excluded.enabled
`);
export const printAllowed = projectId => getPrintPermission.get(projectId)?.enabled !== 0;
export const setPrintAllowed = (projectId, enabled) => setPrintPermission.run(projectId, enabled ? 1 : 0);

export function projectInfo(project) {
  return { id: project.id, name: project.name, disabledReason: project.disabled_reason ?? null,
    printEnabled: Boolean(process.env.WORKBENCH_PRINT_PRINTER?.trim() && printAllowed(project.id)) };
}

export function enabledProject(id) {
  const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!project) throw new HttpError(404, '项目不存在。');
  if (project.disabled_reason !== null) {
    throw new HttpError(403, '已被管理员禁用\n请联系管理员\n原因：' + project.disabled_reason);
  }
  return project;
}

const remove = path => { void rm(path, { recursive: true, force: true }).catch(error => console.error('删除项目数据：', error.code)); };

function removeWithFiles(directory, agentStates, update) {
  const trash = mkdtempSync(join(root, '.removed-'));
  const staged = [];
  db.exec('BEGIN');
  try {
    for (const [index, path] of [directory, ...agentStates].entries()) {
      if (!lstatSync(path, { throwIfNoEntry: false })) continue;
      const target = join(trash, String(index));
      renameSync(path, target);
      staged.push([target, path]);
    }
    update();
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    for (const [target, path] of staged.reverse()) renameSync(target, path);
    throw error;
  }
  remove(trash);
}

function deleteProjectRows(id) {
  db.prepare('DELETE FROM messages WHERE chat_id IN (SELECT id FROM chats WHERE project_id = ?)').run(id);
  db.prepare('DELETE FROM chats WHERE project_id = ?').run(id);
  db.prepare('DELETE FROM attachments WHERE project_id = ?').run(id);
  db.prepare('DELETE FROM projects WHERE id = ?').run(id);
}

const agentStates = projects => projects.flatMap(project =>
  db.prepare('SELECT id FROM chats WHERE project_id = ?').all(project.id)
    .map(chat => join(root, 'agent-chats', chat.id)));

export function deleteProject(project) {
  removeWithFiles(join(workspace, project.user_id, project.id), agentStates([project]), () => deleteProjectRows(project.id));
}

export function deleteAccount(id, { allowDisabled = false } = {}) {
  studentAccount(id);
  const projects = db.prepare('SELECT id, disabled_reason FROM projects WHERE user_id = ?').all(id);
  if (!allowDisabled && projects.some(project => project.disabled_reason !== null)) {
    throw new HttpError(403, '账号下有已禁用的项目，注销请联系管理员。');
  }
  removeWithFiles(join(workspace, id), agentStates(projects), () => {
    for (const project of projects) deleteProjectRows(project.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'user_settings'").get()) {
      db.prepare('DELETE FROM user_settings WHERE user_id = ?').run(id);
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  });
}

export function clearUploads(project) {
  removeWithFiles(join(projectPath(project), uploadFolder), [], () => {
    db.prepare('DELETE FROM attachments WHERE project_id = ?').run(project.id);
  });
}
