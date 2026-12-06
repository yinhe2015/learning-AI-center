import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { HttpError, uploadFolder } from './store.js';
import { sandboxCommand } from './codex.js';

const run = promisify(execFile);
const pdfLimit = 10 * 1024 * 1024;
const preview = `
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const [root, relative, mode, hiddenRootEntries] = process.argv.slice(1);
const hidden = JSON.parse(hiddenRootEntries);
function readProject() {
  let target = root;
  for (const part of relative ? relative.split('/') : []) {
    target = join(target, part);
    if (lstatSync(target).isSymbolicLink()) return { error: 'missing' };
  }
  if (mode === 'list') {
    const entries = readdirSync(target, { withFileTypes: true })
      .filter(entry => (entry.isDirectory() || entry.isFile()) && !['.codex', '.agents', ${JSON.stringify(uploadFolder)}].includes(entry.name))
      .filter(entry => relative || !hidden.includes(entry.name))
      .map(entry => ({ name: entry.name, directory: entry.isDirectory() }))
      .sort((a, b) => Number(b.directory) - Number(a.directory) || a.name.localeCompare(b.name));
    return { entries: entries.slice(0, 400), limited: entries.length > 400 };
  }
  const fd = openSync(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return { error: 'missing' };
    const limit = mode === 'pdf' ? ${pdfLimit} : 256 * 1024;
    if (info.size > limit) return { error: 'size' };
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length);
      if (!count) break;
      length += count;
    }
    if (length > limit) return { error: 'size' };
    const content = bytes.subarray(0, length);
    if (mode === 'pdf') return { pdf: content.toString('base64') };
    if (content.includes(0)) return { error: 'binary' };
    try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(content) }; }
    catch { return { error: 'binary' }; }
  } finally {
    closeSync(fd);
  }
}
let result;
try { result = readProject(); }
catch { result = { error: 'missing' }; }
// Codex's Linux sandbox can restrict the fd inspection used by Node streams.
writeSync(1, JSON.stringify(result));
`;

export async function projectFiles(directory, relative, mode) {
  const excluded = ['.', '..', '.codex', '.agents'];
  if (mode === 'pdf') excluded.push('.git', '.aws', uploadFolder);
  if (relative.length > 2048 || relative.includes('\0') || (mode !== 'list' && !relative) ||
      (relative && relative.split('/').some(part => !part || excluded.includes(part)))) {
    throw new HttpError(400, '文件路径无效。');
  }
  // Codex's Linux sandbox can mount empty read-only placeholders at these paths.
  const virtualEntries = process.platform === 'linux' ? ['.git', '.aws'].filter(name => {
    const entry = lstatSync(join(directory, name), { throwIfNoEntry: false });
    return !entry?.isDirectory() && !entry?.isFile();
  }) : [];
  if (virtualEntries.includes(relative.split('/')[0])) throw new HttpError(404, '文件或目录不存在，或无法预览。');
  const command = sandboxCommand(directory, [process.execPath, '--input-type=module', '--eval', preview,
    '--', directory, relative, mode, JSON.stringify(virtualEntries)]);
  let result;
  try {
    const maxBuffer = mode === 'pdf' ? Math.ceil(pdfLimit / 3) * 4 + 100 : 2_000_000;
    const { stdout } = await run(command.executable, command.args, { timeout: 5000, maxBuffer, env: command.env });
    result = JSON.parse(stdout);
  } catch (error) {
    if (process.env.WORKBENCH_DEBUG === '1') console.error('File preview:', error.stderr || error.code);
    throw new HttpError(503, '无法读取项目目录，请稍后重试。');
  }
  if (result.error === 'missing') throw new HttpError(404, '文件或目录不存在，或无法预览。');
  if (result.error === 'size') throw new HttpError(413, mode === 'pdf' ? '打印文件不能超过 10 MB。' : '文件超过 256 KB，无法预览。');
  if (result.error === 'binary') throw new HttpError(415, '网页预览支持 UTF-8 文本文件。');
  return result;
}
