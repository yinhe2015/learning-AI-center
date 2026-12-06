import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { HttpError, db, enabledProject, printAllowed, projectPath } from './store.js';
import { sandboxCommand } from './codex.js';
import { projectFiles } from './files.js';

export const printer = process.env.WORKBENCH_PRINT_PRINTER?.trim() || null;
if (printer && !/^[a-z0-9_.-]+$/i.test(printer)) throw new Error('WORKBENCH_PRINT_PRINTER 必须是 CUPS 队列名称。');

const findJob = db.prepare('SELECT * FROM print_jobs WHERE request_id = ?');
const addJob = db.prepare(`
  INSERT OR IGNORE INTO print_jobs (request_id, user_id, project_id, user_name, project_name, file_path, printer, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
`);
const finishJob = db.prepare('UPDATE print_jobs SET cups_job = ? WHERE request_id = ?');
const recentJobs = db.prepare(`
  SELECT user_name AS user, project_name AS project, file_path AS file, printer,
    created_at AS createdAt, cups_job AS job FROM print_jobs ORDER BY created_at DESC LIMIT 50
`);
const inFlight = new Set();

export function printHistory() {
  return { printer, jobs: recentJobs.all() };
}

export function requirePrinting(project) {
  if (!printer) throw new HttpError(503, '工作台还没有配置教室打印机。');
  const current = enabledProject(project.id);
  if (!printAllowed(current.id)) throw new HttpError(403, '管理员已关闭这个项目的教室打印。');
  return current;
}

function runWithPdf(executable, args, pdf, options) {
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, { timeout: 10_000, maxBuffer: 256_000, ...options },
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(pdf);
  });
}

export async function submitPrint(user, project, { file, requestId, confirm }, verifySession) {
  requirePrinting(project);
  if (confirm !== true || typeof requestId !== 'string' || !/^[a-f0-9]{32}$/.test(requestId) ||
      typeof file !== 'string' || !/\.pdf$/i.test(file) || /[\x00-\x1f\x7f]/.test(file)) {
    throw new HttpError(400, '请选择项目内的 PDF 文件并确认打印。');
  }
  const previous = findJob.get(requestId);
  if (previous) {
    if (previous.user_id === user.id && previous.project_id === project.id && previous.file_path === file && previous.cups_job) {
      return { job: previous.cups_job };
    }
    throw new HttpError(409, '此请求已提交，请让管理员确认打印记录。');
  }
  if (inFlight.has(user.id) || inFlight.size >= 4) throw new HttpError(429, '当前有打印请求正在处理，请稍后再试。');
  inFlight.add(user.id);
  try {
    const directory = projectPath(project);
    const { pdf } = await projectFiles(directory, file, 'pdf');
    const bytes = Buffer.from(pdf, 'base64');
    if (!bytes.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new HttpError(415, '请选择有效的 PDF 文件。');
    if (!existsSync('/usr/bin/pdfinfo')) throw new HttpError(503, '主机缺少 PDF 检查工具，请联系管理员。');
    const check = sandboxCommand(directory, ['/usr/bin/pdfinfo', '-'], { environment: { LC_ALL: 'C' } });
    try {
      const info = await runWithPdf(check.executable, check.args, bytes, { env: check.env });
      if (!/^Pages:\s+[1-9]\d*$/m.test(info)) throw new Error('Invalid PDF');
    } catch {
      throw new HttpError(422, '无法读取此 PDF，请重新导出后再试。');
    }
    if (!verifySession()) throw new HttpError(401, '请重新登录。');
    const current = requirePrinting(project);
    if (!addJob.run(requestId, user.id, current.id, user.name, current.name, file, printer, Date.now()).changes) {
      throw new HttpError(409, '此请求已提交。');
    }
    try {
      const result = await runWithPdf('lp', ['-d', printer, '-n', '1', '-t', 'AI Center ' + requestId,
        '-o', 'document-format=application/pdf', '-'], bytes, { env: { ...process.env, LC_ALL: 'C' } });
      const job = result.match(/^request id is (\S+)/m)?.[1];
      if (!job) throw new Error('Missing CUPS job ID');
      finishJob.run(job, requestId);
      return { job };
    } catch (error) {
      console.error('CUPS print submission:', error.code || error.message);
      throw new HttpError(503, '打印提交状态未确认，请让管理员查看打印记录。');
    }
  } finally {
    inFlight.delete(user.id);
  }
}
