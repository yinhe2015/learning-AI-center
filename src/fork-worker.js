import { cpSync, lstatSync, readlinkSync } from 'node:fs';
import { basename, isAbsolute, resolve, sep } from 'node:path';

const [source, target] = process.argv.slice(2);
const excluded = new Set(['.git', '.aws', '.agents', '.codex']);
cpSync(source, target, {
  recursive: true, verbatimSymlinks: true,
  filter(path) {
    if (excluded.has(basename(path))) return false;
    const info = lstatSync(path);
    if (info.isSymbolicLink()) {
      const link = readlinkSync(path);
      return !isAbsolute(link) && resolve(path, '..', link).startsWith(source + sep);
    }
    return info.isDirectory() || info.isFile();
  }
});
