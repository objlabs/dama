import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const version = JSON.parse(readFileSync('package.json')).version;
const installers = resolve('dist/installers');

function extract(root, release) {
  const pkg = `Dama-${release}-mac-${process.arch}.pkg`;
  execFileSync('shasum', ['-a', '256', '-c', pkg + '.sha256'], { cwd: installers });
  const dest = join(root, release);
  execFileSync('pkgutil', ['--expand-full', join(installers, pkg), dest]);
  return join(dest, 'Payload/Applications/Dama.app/Contents/Resources');
}

async function runServer(base, db, check) {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(join(base, 'bin/node'), ['--experimental-sqlite', 'dist/src/server.js'], {
    cwd: base, env: { HOME: base, PATH: '/usr/bin:/bin', DAMA_DB: db, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const exited = once(child, 'exit');
  const request = (path, method = 'GET', data) => fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(5000)
  });
  try {
    await Promise.race([once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
      exited.then(() => { throw Error('Server exited before listening'); })]);
    assert.equal((await request('/api/health')).status, 200);
    const release = JSON.parse(readFileSync(join(base, 'package.json'))).version;
    assert.ok((await (await request('/')).text()).includes('v' + release));
    await check(request);
  } finally {
    child.kill('SIGTERM');
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    const [code] = await exited;
    clearTimeout(timeout);
    assert.equal(code, 0);
  }
}

test('packaged dashboard preserves project, credentials and domain through upgrade and restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dama-mac-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const old = extract(root, '0.1.26');
  const current = extract(root, version);
  const db = join(root, 'upgrade.sqlite');
  const domain = 'apps.example.test';
  const token = 'test-only-dama-token';
  let project;
  await runServer(current, join(root, 'fresh.sqlite'), async api => {
    assert.deepEqual((await (await api('/api/state')).json()).projects, []);
  });
  await runServer(old, db, async api => {
    assert.equal((await api('/api/settings/deployment-domain', 'PUT', { domain })).status, 200);
    const response = await api('/api/projects', 'POST', { name: 'compat', kind: 'app', branch: 'main',
      repository: 'https://github.com/example/demo', domain: '', gitAuth: { username: 'tester', token } });
    assert.equal(response.status, 201);
    project = await response.json();
  });
  for (let i = 0; i < 2; i++) {
    await runServer(current, db, async api => {
      const state = await (await api('/api/state')).json();
      assert.equal(state.deploymentDomain.domain, domain);
      assert.equal(state.projects[0].id, project.id);
      assert.deepEqual(state.projects[0].gitAuth, project.gitAuth);
      assert.ok(!JSON.stringify(state).includes(token));
    });
    const { createStore } = await import(join(current, 'dist/src/store.js'));
    const store = createStore(db);
    try { assert.equal(store.getGitAuth(project.id, project.repository).token, token); }
    finally { store.close(); }
  }
});
