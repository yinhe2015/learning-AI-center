import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:net';

test('管理员工作台、打印权限、独立副本和上传目录清理', async t => {
  const root = mkdtempSync(join(process.cwd(), '.test-workbench-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  socket.close();
  const origin = 'http://127.0.0.1:' + port;
  const password = 'test-password';
  const env = { ...process.env, WORKBENCH_DATA_DIR: root, PORT: String(port),
    WORKBENCH_PRINT_PRINTER: 'test', PATH: root + ':' + process.env.PATH };
  writeFileSync(join(root, 'lp'), '#!/bin/sh\ncat >/dev/null\necho "request id is test-1"\n', { mode: 0o700 });
  execFileSync(process.execPath, ['src/setup-admin.js'], { input: password, env });
  const server = spawn(process.execPath, ['src/server.js', '--local'], { env, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (server.exitCode === null) {
      server.kill();
      await once(server, 'exit');
    }
  });
  await once(server.stdout, 'data');
  function client() {
    let cookie = '';
    const api = async (path, data, status = 200) => {
      const file = Buffer.isBuffer(data);
      const response = await fetch(origin + '/api/' + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { cookie, origin, 'content-type': file ? 'application/octet-stream' : 'application/json' },
        body: file ? data : JSON.stringify(data)
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      const text = await response.text();
      assert.equal(response.status, status, path + ' ' + text);
      return response.headers.get('content-type').includes('json') ? JSON.parse(text) : text;
    };
    api.page = path => fetch(origin + path, { headers: { cookie }, redirect: 'manual' });
    return api;
  }
  const admin = client(), student = client();
  await admin('login', { name: 'admin', password });
  await student('register', { name: 'alice', password, confirmPassword: password });
  const { accounts } = await admin('admin/accounts');
  const owner = accounts.find(account => account.name === 'alice').id;
  const target = accounts.find(account => account.role === 'admin').id;
  assert.equal((await client().page('/workspace')).headers.get('location'), '/');
  assert.equal((await student.page('/')).headers.get('location'), '/workspace');
  assert.equal((await admin.page('/')).headers.get('location'), '/admin');
  for (const account of ['', '?account=alice', '?account=' + owner]) {
    assert.equal((await student.page('/workspace' + account)).status, 200);
    assert.equal((await student('projects' + account)).owner, 'alice');
  }
  assert.equal((await admin('projects')).owner, 'admin');
  assert.equal((await admin('projects?account=alice')).owner, 'alice');
  assert.equal((await admin.page('/workspace?account=missing')).status, 404);
  assert.equal((await admin.page('/workspace?account=alice&project=old')).headers.get('location'), '/workspace?account=alice');
  for (const account of ['admin', target, 'missing']) {
    assert.equal((await student.page('/workspace?account=' + account)).status, 403);
    await student('projects?account=' + account, undefined, 403);
    await student('projects?account=' + account, { name: '越权' }, 403);
  }
  const { id } = await admin('projects?account=' + owner, { name: '原项目' }, 201);
  const base = 'projects/' + id;
  const directory = join(root, 'workspaces', owner, id);
  writeFileSync(join(directory, 'index.html'), 'hello');
  symlinkSync(join(root, 'workbench.sqlite'), join(directory, 'outside'));
  await student(base + '/uploads?name=a.txt', Buffer.from('example'), 201);
  assert.equal((await admin(base + '/print')).owner, 'alice');
  const pdf = '/usr/share/cups/data/default-testpage.pdf';
  if (existsSync(pdf) && existsSync('/usr/bin/pdfinfo')) {
    copyFileSync(pdf, join(directory, 'test.pdf'));
    const job = await admin(base + '/print', { file: 'test.pdf', requestId: 'a'.repeat(32), confirm: true });
    assert.equal(job.job, 'test-1');
    assert.equal((await admin('admin/print-jobs')).jobs[0].user, 'admin');
  }
  await admin('admin/' + base + '/printing', { enabled: false });
  await admin(base + '/print', undefined, 403);
  await student(base + '/fork', { name: '副本', accountId: target }, 403);
  await student('admin/' + base + '/clear-uploads', {}, 403);
  const self = await student(base + '/fork', { name: '副本' }, 201);
  assert.equal(self.printEnabled, false);
  await student(base + '/fork', { name: '副本' }, 409);
  const copy = await admin('admin/' + base + '/fork', { name: '副本', accountId: target }, 201);
  const copied = 'projects/' + copy.id;
  await student(copied + '/uploads', undefined, 404);
  assert.equal(existsSync(join(root, 'workspaces', target, copy.id, 'outside')), false);
  await admin('admin/' + base + '/clear-uploads', { confirm: true }, 400);
  await admin('admin/' + base + '/clear-uploads', { confirm: true, confirmAgain: true });
  assert.deepEqual((await student(base + '/uploads')).uploads, []);
  assert.equal(existsSync(join(directory, '.workbench-uploads')), false);
  assert.ok(existsSync(join(directory, 'index.html')));
  const [item] = (await admin(copied + '/uploads')).uploads;
  assert.equal(await admin(copied + '/uploads/' + item.id), 'example');
  await admin('admin/' + base + '/disable', {});
  await student(base + '/fork', { name: '禁用' }, 403);
});
