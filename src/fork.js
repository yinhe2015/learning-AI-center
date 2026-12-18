import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { sandboxCommand } from './codex.js';
import { db, enabledProject, HttpError, printAllowed, projectInfo, projectName, projectPath, root, setPrintAllowed, workspace, workspaceAccount } from './store.js';

const worker = fileURLToPath(new URL('./fork-worker.js', import.meta.url));
const run = promisify(execFile);
const copying = new Set();
const uploads = db.prepare('SELECT * FROM attachments WHERE project_id = ? ORDER BY rowid');
const insertUpload = db.prepare('INSERT INTO attachments (id, project_id, name, size, image_type, folder_id) VALUES (?, ?, ?, ?, ?, ?)');

export async function forkProject(source, target, value, verifySession) {
  const name = projectName(value);
  const id = randomUUID();
  function check() {
    if (!verifySession()) throw new HttpError(401, '请重新登录。');
    enabledProject(source.id);
    workspaceAccount(target);
    if (db.prepare('SELECT 1 FROM projects WHERE user_id = ? AND name = ?').get(target, name)) {
      throw new HttpError(409, '目标账号已有同名项目，请换一个名称。');
    }
  }
  check();
  if (copying.has(source.id)) throw new HttpError(409, '正在复制此项目，请稍后再试。');
  const directory = projectPath(source);
  const items = uploads.all(source.id);
  const stage = mkdtempSync(join(root, '.fork-'));
  copying.add(source.id);
  try {
    const command = sandboxCommand(directory, [process.execPath, worker, directory, stage], {
      readable: [worker], writable: [stage]
    });
    await run(command.executable, command.args, { cwd: directory, env: command.env, timeout: 120000 });
    check();
    if (JSON.stringify(items) !== JSON.stringify(uploads.all(source.id))) {
      throw new HttpError(409, '上传资料已变更，请重新复制。');
    }
    const destination = join(workspace, target, id);
    db.exec('BEGIN');
    let moved = false;
    try {
      db.prepare('INSERT INTO projects (id, user_id, name) VALUES (?, ?, ?)').run(id, target, name);
      for (const item of items) {
        insertUpload.run(randomUUID(), id, item.name, item.size, item.image_type, item.folder_id || item.id);
      }
      db.prepare('INSERT INTO project_preview_settings (project_id, command, directory) SELECT ?, command, directory FROM project_preview_settings WHERE project_id = ?').run(id, source.id);
      setPrintAllowed(id, printAllowed(source.id));
      renameSync(stage, destination);
      moved = true;
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      if (moved) renameSync(destination, stage);
      throw error;
    }
    return projectInfo({ id, name });
  } finally {
    copying.delete(source.id);
    await rm(stage, { recursive: true, force: true });
  }
}
