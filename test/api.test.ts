import type { TestContext } from 'node:test';
import type { AddressInfo } from 'node:net';
import type { ProjectInput, ProjectView, McpServer, ServiceInput, Service, Snapshot, DeploymentPlan, BuildJob, GitCommit, DeploymentLogs, InstallerAsset, InstallerRelease } from '../src/types.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createStore } from '../src/store.js';
import { createApp } from '../src/server.js';
import { createSharedEnvironment } from '../src/shared-environment.js';
import { allocateHostPort } from '../src/deployment-ports.js';

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dama-test-'));
  const database = join(dir, 'test.sqlite');
  const store = createStore(database);
  const server = createApp(store, createSharedEnvironment(store, join(dir, 'shared')));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); store.close(); await rm(dir, { recursive: true, force: true }); });
  async function api<T = unknown>(path: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> {
    const res = await fetch(base + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() as T };
  }
  return { store, api, base, database, dir };
}
const project: ProjectInput = { name: 'website', kind: 'app', repository: 'https://github.com/example/app', branch: 'main', domain: 'app.example.com' };
const mcp = { name: 'logs', source: 'external', transport: 'streamable-http', endpoint: 'https://mcp.example.com/mcp', credentialRef: 'env:LOG_TOKEN' };

test('installer releases preserve platform binaries and enforce publication, isolation and withdrawal', async t => {
  const { store, api, base, database } = await setup(t);
  const first = store.createProject(project);
  const second = store.createProject({ ...project, name: 'other', domain: '' });
  const root = `/api/projects/${first.id}/installer-releases`;
  const other = `/api/projects/${second.id}/installer-releases`;
  const info = { version: '1.2.3', commitSha: 'a'.repeat(40) };
  assert.equal((await api(root, 'POST', { ...info, version: '01.2.3' })).status, 400);
  assert.equal((await api(root, 'POST', { ...info, commitSha: 'abc' })).status, 400);
  const created = await api<InstallerRelease>(root, 'POST', info);
  assert.equal(created.status, 201);
  assert.equal((await api(root, 'POST', info)).status, 409);
  assert.equal((await api(other, 'POST', info)).status, 201);
  const release = `${root}/${created.body.id}`;
  assert.equal((await api(release + '/publish', 'POST')).status, 409);
  assert.equal((await api(root.replace(first.id, second.id) + '/' + created.body.id + '/publish', 'POST')).status, 404);
  const mac = Buffer.from([0x78, 0x61, 0x72, 0x21, 0, 1, 0xff]);
  const windows = Buffer.from([0x4d, 0x5a, 0, 2, 0xfe]);
  const upload = (os: string, arch: string, filename: string, body: Buffer, target = release) =>
    fetch(`${base}${target}/assets?${new URLSearchParams({ os, arch, filename })}`,
      { method: 'POST', body, headers: { 'Content-Type': 'application/octet-stream' }, signal: AbortSignal.timeout(5000) });
  assert.equal((await upload('macos', 'arm64', 'bad.exe', mac)).status, 400);
  assert.equal((await upload('windows', 'x64', 'Runtime.DMG', mac)).status, 400);
  assert.equal((await upload('macos', 'arm64', 'empty.pkg', Buffer.alloc(0))).status, 400);
  const [macUpload, retry] = await Promise.all([
    upload('macos', 'arm64', '설치-arm64.pkg', mac),
    upload('macos', 'arm64', '설치-arm64.pkg', mac)
  ]);
  assert.deepEqual([macUpload.status, retry.status].sort(), [200, 201]);
  const macAsset = await macUpload.json() as InstallerAsset;
  assert.deepEqual(await retry.json(), macAsset);
  assert.equal(macAsset.sha256, createHash('sha256').update(mac).digest('hex'));
  assert.equal((await upload('macos', 'arm64', 'changed.pkg', windows)).status, 409);
  const winUpload = await upload('windows', 'x64', 'Setup.exe', windows);
  assert.equal(winUpload.status, 201);
  const winAsset = await winUpload.json() as InstallerAsset;
  const macPath = `${release}/assets/${macAsset.id}`;
  const winPath = `${release}/assets/${winAsset.id}`;
  assert.equal((await fetch(base + macPath)).status, 404);
  assert.equal((await api(release + '/publish', 'POST')).status, 200);
  assert.equal((await upload('macos', 'x64', 'intel.pkg', mac)).status, 409);
  assert.equal((await fetch(base + winPath.replace(first.id, second.id))).status, 404);
  assert.equal((await fetch(base + winPath, { headers: { Origin: 'https://other.example' } })).status, 403);
  assert.equal((await api(`/api/projects/${first.id}`, 'DELETE')).status, 409);

  const newer = await api<InstallerRelease>(root, 'POST', { ...info, version: '1.2.4' });
  const newerPath = `${root}/${newer.body.id}`;
  const diskImage = Buffer.from('macOS disk image');
  const dmgUpload = await upload('macos', 'arm64', 'Runtime-aarch64.DMG', diskImage, newerPath);
  assert.equal(dmgUpload.status, 201);
  const dmg = await dmgUpload.json() as InstallerAsset;
  assert.equal(dmg.sha256, createHash('sha256').update(diskImage).digest('hex'));
  assert.equal((await upload('windows', 'x64', 'Setup.exe', mac, newerPath)).status, 201);
  assert.equal((await api(newerPath + '/publish', 'POST')).status, 200);
  const dmgDownload = await fetch(`${base}${newerPath}/assets/${dmg.id}`);
  assert.equal(dmgDownload.status, 200);
  assert.equal(dmgDownload.headers.get('content-disposition'), "attachment; filename*=UTF-8''Runtime-aarch64.DMG");
  assert.deepEqual(Buffer.from(await dmgDownload.arrayBuffer()), diskImage);

  const reopened = createStore(database);
  try {
    const stored = reopened.installers.list(first.id).find(item => item.id === created.body.id);
    assert.deepEqual(stored?.assets.map(asset => ({ ...asset })), [macAsset, winAsset]);
    const { stream } = await reopened.installers.download(first.id, created.body.id, macAsset.id);
    assert.deepEqual(Buffer.concat(await stream.toArray()), mac);
  } finally { reopened.close(); }
  const download = await fetch(base + macPath);
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''%EC%84%A4%EC%B9%98-arm64.pkg");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), mac);
  assert.deepEqual(Buffer.from(await (await fetch(base + winPath)).arrayBuffer()), windows);
  assert.equal((await api(release + '/withdraw', 'POST')).status, 200);
  assert.equal((await fetch(base + macPath)).status, 404);
  assert.equal((await api(release + '/publish', 'POST')).status, 409);
  const history = await api<InstallerRelease[]>(root);
  assert.equal(history.body.find(item => item.id === created.body.id)?.status, 'withdrawn');
});

test('external installer downloads require opt-in, preserve local access, and stop on withdrawal', async t => {
  const { store, api, base, database } = await setup(t);
  const owner = store.createProject(project);
  const other = store.createProject({ ...project, name: 'other', domain: '' });
  const release = store.installers.create(owner.id, '1.0.0', 'b'.repeat(40));
  const root = `/api/projects/${owner.id}/installer-releases/${release.id}`;
  const sharing = root + '/external-sharing';
  const setSharing = (enabled: unknown) => api<InstallerRelease>(sharing, 'PUT', { enabled });
  const bytes = Buffer.from('installer bytes');
  const upload = await fetch(base + root + '/assets?os=macos&arch=arm64&filename=Runtime.dmg', {
    method: 'POST', body: bytes, headers: { 'Content-Type': 'application/octet-stream' }
  });
  assert.equal(upload.status, 201);
  const asset = await upload.json() as InstallerAsset;
  const download = base + '/downloads/' + asset.id;
  const local = base + root + '/assets/' + asset.id;

  assert.equal((await setSharing('true')).status, 400);
  assert.equal((await setSharing(true)).status, 409);
  assert.equal((await api('/api/settings/deployment-domain', 'PUT', { domain: 'downloads.example.test' })).status, 200);
  assert.equal((await setSharing(true)).status, 409);
  assert.equal((await fetch(download)).status, 404);
  assert.equal((await api<InstallerRelease>(root + '/publish', 'POST')).body.externalSharing, false);
  assert.equal((await fetch(download)).status, 404);
  assert.equal((await fetch(local)).status, 200);
  assert.equal((await api(sharing.replace(owner.id, other.id), 'PUT', { enabled: true })).status, 404);
  const crossSite = { Origin: 'https://another.example', 'Sec-Fetch-Site': 'cross-site' };
  assert.equal((await fetch(base + sharing, {
    method: 'PUT', headers: { ...crossSite, 'Content-Type': 'application/json' }, body: '{"enabled":true}'
  })).status, 403);

  assert.equal((await setSharing(true)).body.externalSharing, true);
  assert.equal((await setSharing(true)).status, 200);
  const shared = await fetch(download, { headers: crossSite });
  assert.equal(shared.status, 200);
  assert.equal(shared.headers.get('cache-control'), 'no-store');
  assert.equal(shared.headers.get('content-disposition'), "attachment; filename*=UTF-8''Runtime.dmg");
  assert.deepEqual(Buffer.from(await shared.arrayBuffer()), bytes);
  const head = await fetch(download, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal(await head.text(), '');
  assert.equal((await fetch(download, { method: 'POST' })).status, 404);
  const reopened = createStore(database);
  try { assert.equal(reopened.installers.list(owner.id)[0].externalSharing, true); }
  finally { reopened.close(); }

  assert.equal((await setSharing(false)).body.externalSharing, false);
  assert.equal((await fetch(download)).status, 404);
  assert.equal((await fetch(local)).status, 200);
  assert.equal((await setSharing(true)).status, 200);
  assert.equal((await api<InstallerRelease>(root + '/withdraw', 'POST')).body.externalSharing, false);
  assert.equal((await fetch(download)).status, 404);
  assert.equal((await fetch(local)).status, 404);
  assert.equal((await setSharing(true)).status, 409);
});

test('interrupted installer upload is cleaned up and the same platform can be retried', async t => {
  const { store, base, dir } = await setup(t);
  const owner = store.createProject(project);
  const release = store.installers.create(owner.id, '1.0.0', 'b'.repeat(40));
  const root = `/api/projects/${owner.id}/installer-releases/${release.id}`;
  const url = base + root + '/assets?os=windows&arch=x64&filename=Setup.exe';
  const headers = { 'Content-Type': 'application/octet-stream' };
  const oversized = httpRequest(url, { method: 'POST', headers: { ...headers, 'Content-Length': 2 * 1024 ** 3 + 1 } });
  const oversizedResponse = once(oversized, 'response');
  oversized.end();
  const [response] = await oversizedResponse;
  assert.equal(response.statusCode, 413);
  response.resume();

  const pending = httpRequest(url, { method: 'POST', headers });
  pending.on('error', () => {});
  pending.write(Buffer.alloc(32_768, 42));
  const directory = join(dir, 'installers');
  async function waitForFiles(count: number) {
    const deadline = Date.now() + 3000;
    while (true) {
      const files = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      if (files.length === count) return files;
      if (Date.now() >= deadline) assert.fail(`Expected ${count} installer files, found ${files.join(', ')}`);
      await delay(20);
    }
  }
  assert.match((await waitForFiles(1))[0], /\.upload$/);
  const closed = once(pending, 'close');
  pending.destroy();
  await closed.catch(() => {});
  await waitForFiles(0);
  assert.deepEqual(store.installers.list(owner.id)[0].assets, []);
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'MZ binary' })).status, 201);
});

test('deployment logs open only the selected job and support startup, recent and unavailable containers', { skip: process.platform === 'win32' }, async t => {
  const { store, api, base, dir } = await setup(t);
  const p = store.createProject(project);
  const service = store.createService(p.id, {
    name: 'api-test', kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
    buildContext: '.', containerPort: 4000, routeSegment: 'api-test', healthPath: '/health', watchPaths: []
  });
  const job = store.enqueueBuild(service.id, 'a'.repeat(40));
  const unknown = '/api/build-jobs/' + 'a'.repeat(36) + '/logs';
  const path = '/api/build-jobs/' + job.id + '/logs';
  assert.equal((await api(unknown)).status, 404);
  assert.equal((await api(path)).status, 409);
  assert.equal((await api(path + '?view=other')).status, 400);
  store.claimBuild();

  const priorPath = process.env.PATH;
  process.env.PATH = dir + ':' + priorPath;
  t.after(() => { if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath; });
  const docker = join(dir, 'docker');
  const container = 'b'.repeat(64);
  await writeFile(docker, `#!/bin/sh
case "$1 $2" in
  'container ls')
    [ "$8" = 'name=^/dama-release-${job.id}$' ] || exit 5
    shift 9
    [ "$1" = 'label=team.objlabs.dama.deployment=${job.id}' ] || exit 5
    printf '%s\\n' '${container}' ;;
  'container inspect') [ "$5" = '${container}' ] || exit 6
    printf '%s\\n' '2026-12-06T02:00:00.000000000Z' ;;
  'logs --timestamps') case "$3" in
    --since) [ "$4" = '2026-12-06T02:00:00.000000000Z' ] &&
             [ "$6" = '2026-12-06T02:01:00.000Z' ] &&
             [ "$7" = '${container}' ] || exit 7
             printf '%s\\n' 'fixture setup log <script>test</script>' ;;
    --tail) [ "$4" = 200 ] && [ "$5" = '${container}' ] || exit 7
            printf '%s\\n' 'fixture application error' >&2 ;;
  esac ;;
  *) exit 8 ;;
esac
`, { mode: 0o700 });

  const logs = await api<DeploymentLogs>(path);
  assert.equal(logs.status, 200);
  assert.deepEqual(logs.body, { output: 'fixture setup log <script>test</script>\n', truncated: false });
  assert.match((await api<DeploymentLogs>(path + '?view=recent')).body.output, /fixture application error/);
  const crossOrigin = await fetch(base + path, { headers: { Origin: 'https://other.example' } });
  assert.equal(crossOrigin.status, 403);
  await writeFile(docker, '#!/bin/sh\nexit 0\n');
  const gone = await api<{ error: string }>(path);
  assert.equal(gone.status, 404);
  assert.match(gone.body.error, /시작되지 않았거나 이미 정리/);
});

test('register projects and MCPs, bind, audit, reject duplicates, cascade connections', async t => {
  const { api } = await setup(t);
  const p = await api<ProjectView>('/api/projects', 'POST', project); assert.equal(p.status, 201);
  assert.equal(p.body.defaultUrl, '');
  assert.equal((await api<ProjectView>('/api/projects', 'POST', { ...project, name: 'WEBSITE', domain: '' })).status, 409);
  assert.equal((await api<ProjectView>('/api/projects', 'POST', { ...project, name: 'other' })).status, 409);
  const m = await api<McpServer>('/api/mcps', 'POST', mcp); assert.equal(m.status, 201); assert.equal(m.body.status, 'unverified');
  const b = { mcpId: m.body.id, policy: 'read-only' };
  assert.equal((await api(`/api/projects/${p.body.id}/bindings`, 'POST', b)).status, 201);
  assert.equal((await api(`/api/projects/${p.body.id}/bindings`, 'POST', b)).status, 409);
  let snapshot = (await api<Snapshot>('/api/state')).body;
  assert.equal(snapshot.projects[0].basePath, `/${p.body.id}`);
  assert.equal(snapshot.bindings.length, 1); assert.equal(snapshot.events.length, 3);
  assert.equal(snapshot.capabilities.deployment, false);
  assert.equal((await api(`/api/mcps/${m.body.id}`, 'DELETE')).status, 200);
  snapshot = (await api<Snapshot>('/api/state')).body;
  assert.equal(snapshot.bindings.length, 0); assert.equal(snapshot.projects.length, 1);
});

test('managed MCP requires an existing MCP project and protects its parent from deletion', async t => {
  const { api } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  const managed = { ...mcp, source: 'managed', projectId: p.id };
  assert.equal((await api<McpServer>('/api/mcps', 'POST', managed)).status, 400);
  assert.equal((await api<McpServer>('/api/mcps', 'POST', { ...managed, projectId: 'missing' })).status, 404);
  const host = (await api<ProjectView>('/api/projects', 'POST', { ...project, name: 'mcp-host', kind: 'mcp', domain: '' })).body;
  const m = await api<McpServer>('/api/mcps', 'POST', { ...managed, projectId: host.id }); assert.equal(m.status, 201);
  assert.equal((await api(`/api/projects/${host.id}`, 'DELETE')).status, 409);
  await api(`/api/mcps/${m.body.id}`, 'DELETE');
  assert.equal((await api(`/api/projects/${host.id}`, 'DELETE')).status, 200);
});

test('reject bad input, credential-bearing URLs, raw secrets and invalid policies', async t => {
  const { api, base } = await setup(t);
  for (const endpoint of ['file:///etc/passwd', 'https://user:password@example.com/mcp', 'https://example.com/mcp?token=secret']) {
    assert.equal((await api<McpServer>('/api/mcps', 'POST', { ...mcp, endpoint })).status, 400);
  }
  assert.equal((await api<McpServer>('/api/mcps', 'POST', { ...mcp, credentialRef: 'sk-secret' })).status, 400);
  assert.equal((await api<McpServer>('/api/mcps', 'POST', { ...mcp, transport: 'stdio' })).status, 400);
  assert.equal((await api<ProjectView>('/api/projects', 'POST', { ...project, domain: 'https://example.com' })).status, 400);
  assert.equal((await api<ProjectView>('/api/projects', 'POST', { ...project, name: '' })).status, 400);
  assert.equal((await api<ProjectView>('/api/projects', 'POST', null)).status, 415);
  const malformed = await fetch(base + '/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{' });
  assert.equal(malformed.status, 400);
  const oversized = await api<ProjectView>('/api/projects', 'POST', { ...project, name: 'a'.repeat(17_000) }); assert.equal(oversized.status, 413);
  assert.equal((await api('/api/projects/missing/bindings', 'POST', { mcpId: 'missing', policy: 'admin' })).status, 400);
  assert.equal((await api('/api/projects/missing/bindings', 'POST', { mcpId: 'missing', policy: 'read-only' })).status, 404);
});

test('block cross-origin writes and rebinding; expose only allowlisted static files', async t => {
  const { base, api } = await setup(t);
  const cross = await fetch(base + '/api/projects', { method: 'POST', headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: JSON.stringify(project) });
  assert.equal(cross.status, 403);
  // fetch may replace Host; use a raw HTTP request to exercise the actual header.
  const rebound = await new Promise((resolve, reject) => {
    const req = httpRequest(base + '/api/state', { headers: { Host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject); req.end();
  });
  assert.equal(rebound, 403);
  assert.equal((await api('/src/server.js')).status, 404);
  const home = await fetch(base); assert.equal(home.status, 200); assert.match(home.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const html = await home.text();
  assert.match(html, /Dama/);
  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.ok(html.includes(`Control plane · v${version}</span>`));
  assert.match(html, /type="module" src="\/app.js"/);
  const bundle = await fetch(base + '/app.js');
  assert.equal(bundle.status, 200);
  assert.match(bundle.headers.get('content-type') ?? '', /javascript/);
  const browserCode = await bundle.text();
  assert.match(browserCode, /function openEditor/);
  assert.doesNotMatch(browserCode, /import type|interface Snapshot/);
  assert.equal((await fetch(base + '/style.css')).status, 200);
  assert.equal((await api<Snapshot>('/api/state')).body.projects.length, 0);
});

test('registrations and audit survive database reopen', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dama-persist-'));
  const path = join(dir, 'test.sqlite');
  let store;
  try {
    store = createStore(path); const p = store.createProject(project); store.close();
    store = createStore(path);
    assert.equal(store.snapshot().projects[0].id, p.id);
    assert.equal(store.snapshot().events[0].action, 'project.created');
  } finally { store?.close(); await rm(dir, { recursive: true, force: true }); }
});

const service: ServiceInput = {
  name: 'api', kind: 'app', language: 'python', sourcePath: 'apps/api',
  dockerfile: 'apps/api/Dockerfile', buildContext: '.', containerPort: 8000,
  routeSegment: 'api', healthPath: '/health', watchPaths: ['apps/api/**', 'packages/shared/**']
};

test('queue fixed commits, reject duplicates, persist FIFO order, and cancel waiting jobs', async t => {
  const { api, database } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  const s = (await api<Service>(`/api/projects/${p.id}/services`, 'POST', service)).body;
  const path = `/api/services/${s.id}/build-jobs`;
  assert.equal((await api(path, 'POST', { commitSha: 'main' })).status, 400);
  const firstSha = 'a'.repeat(40);
  const attempts = await Promise.all([
    api<BuildJob>(path, 'POST', { commitSha: firstSha }),
    api<BuildJob>(path, 'POST', { commitSha: firstSha.toUpperCase() })
  ]);
  assert.deepEqual(attempts.map(attempt => attempt.status).sort(), [201, 409]);
  const first = attempts.find(attempt => attempt.status === 201)!.body;
  const second = await api<BuildJob>(path, 'POST', { commitSha: 'b'.repeat(40) });
  assert.equal(second.status, 201);
  assert.equal(first.commitSha, firstSha);
  assert.equal(first.source.repository, project.repository);
  assert.ok(first.build.argv.includes(service.dockerfile));
  const reopened = createStore(database);
  try { assert.deepEqual(reopened.snapshot().buildJobs.map(job => job.id), [first.id, second.body.id]); }
  finally { reopened.close(); }
  assert.equal((await api(`/api/build-jobs/${first.id}`, 'DELETE')).status, 200);
  assert.equal((await api(`/api/build-jobs/${first.id}`, 'DELETE')).status, 404);
  assert.equal((await api(path, 'POST', { commitSha: firstSha })).status, 201);
  assert.equal((await api(`/api/services/${s.id}`, 'DELETE')).status, 200);
  assert.deepEqual((await api<Snapshot>('/api/state')).body.buildJobs, []);
});

test('load commits from the configured Git branch and enqueue the chosen commit', { skip: process.platform === 'win32' }, async t => {
  const { api, dir } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', { ...project, branch: 'release/stable' })).body;
  const s = (await api<Service>(`/api/projects/${p.id}/services`, 'POST', service)).body;
  const previousPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const latest = 'a'.repeat(40);
  const older = 'b'.repeat(40);
  await writeFile(join(dir, 'git'), `#!/bin/sh
case "$*" in
  'check-ref-format refs/heads/release/stable'|'init --quiet --template=') exit 0 ;;
  *' fetch --no-tags --no-recurse-submodules --depth=15 --filter=tree:0 -- https://github.com/example/app refs/heads/release/stable') exit 0 ;;
  'log -z --topo-order -15 --format=%H%x00%s FETCH_HEAD --')
    printf '%s\\000%s\\000%s\\000%s\\000' '${latest}' 'Latest change' '${older}' 'Earlier change' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const commits = await api<GitCommit[]>(`/api/services/${s.id}/commits`);
  assert.equal(commits.status, 200);
  assert.deepEqual(commits.body, [{ sha: latest, subject: 'Latest change' }, { sha: older, subject: 'Earlier change' }]);
  assert.deepEqual(await api<GitCommit[]>(`/api/projects/${p.id}/commits`), commits);
  const job = await api<BuildJob>(`/api/services/${s.id}/build-jobs`, 'POST', { commitSha: commits.body[1].sha });
  assert.equal(job.status, 201);
  assert.equal(job.body.commitSha, older);
});

test('monorepo services share a repository and container ports but own their route and build config', async t => {
  const { api } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  const python = await api<Service>(`/api/projects/${p.id}/services`, 'POST', service);
  assert.equal(python.status, 201);
  assert.equal(python.body.defaultUrl, '');
  const rust = await api<Service>(`/api/projects/${p.id}/services`, 'POST', { ...service, name: 'rust', language: 'rust', routeSegment: 'tools' });
  assert.equal(rust.status, 201); assert.equal(rust.body.containerPort, 8000);
  const ts = await api<Service>(`/api/projects/${p.id}/services`, 'POST', { ...service, name: 'web', language: 'typescript', routeSegment: '' });
  assert.equal(ts.status, 201); assert.equal(ts.body.defaultUrl, p.defaultUrl);
  assert.equal((await api<Service>(`/api/projects/${p.id}/services`, 'POST', { ...service, name: 'other' })).status, 409);
  const plan = await api<DeploymentPlan>(`/api/services/${python.body.id}/deployment-plan`);
  assert.equal(plan.status, 200); assert.equal(plan.body.mode, 'preview'); assert.equal(plan.body.executableByApi, false);
  assert.equal(plan.body.source.repository, project.repository);
  assert.equal(plan.body.healthCheck.path, `/${p.id}/api/health`);
  assert.ok(plan.body.build.argv.includes('apps/api/Dockerfile'));
  assert.equal(plan.body.build.argv.at(-1), '.');
  assert.ok(plan.body.run.argv.includes('127.0.0.1:<available-port>:8000'));
  assert.equal(plan.body.nginxRoute.upstreamPort, null);
  const updated = await api<Service>(`/api/services/${python.body.id}`, 'PUT', { ...service, containerPort: 9000, watchPaths: ['apps/api/**'] });
  assert.equal(updated.status, 200); assert.equal(updated.body.containerPort, 9000);
  assert.deepEqual(updated.body.watchPaths, ['apps/api/**']);
  assert.equal((await api<Snapshot>('/api/state')).body.services.length, 3);
  await api(`/api/projects/${p.id}`, 'DELETE');
  assert.equal((await api<Snapshot>('/api/state')).body.services.length, 0);
});

test('service paths, languages, health checks and route names are validated before saving', async t => {
  const { api } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  for (const patch of [
    { language: 'javascript' }, { sourcePath: '../secret' }, { dockerfile: '/etc/passwd' },
    { buildContext: 'apps/../../secret' }, { dockerfile: 'apps\\api\\Dockerfile' },
    { containerPort: 0 }, { containerPort: '3000' }, { containerPort: 1.5 },
    { routeSegment: '../admin' }, { name: '--privileged' }, { healthPath: '//evil.test' },
    { healthPath: '/health?token=secret' }, { watchPaths: ['../secrets/**'] }
  ]) assert.equal((await api<Service>(`/api/projects/${p.id}/services`, 'POST', { ...service, ...patch })).status, 400, JSON.stringify(patch));
  assert.equal((await api('/api/projects/missing/services', 'POST', service)).status, 404);
  assert.equal((await api('/api/services/missing/deployment-plan')).status, 404);
  assert.equal((await api<Snapshot>('/api/state')).body.services.length, 0);
});

test('service port and health path can be discovered at deployment time', async t => {
  const { api } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  const { containerPort, healthPath, ...input } = service;
  const created = await api<Service>(`/api/projects/${p.id}/services`, 'POST', input);
  assert.equal(created.status, 201);
  assert.equal(created.body.containerPort, 0);
  const plan = await api<DeploymentPlan>(`/api/services/${created.body.id}/deployment-plan`);
  assert.equal(plan.body.healthCheck.detectPath, true);
  assert.equal(plan.body.discoverPort.argv.at(-1), '<image-port>/tcp');
  const updated = await api<Service>(`/api/services/${created.body.id}`, 'PUT', { ...input, containerPort, healthPath });
  assert.equal(updated.body.containerPort, containerPort);
  const explicit = await api<DeploymentPlan>(`/api/services/${created.body.id}/deployment-plan`);
  assert.equal(explicit.body.healthCheck.detectPath, undefined);
});

test('managed MCP can be provided by a service in an ordinary monorepo project', async t => {
  const { api } = await setup(t);
  const p = (await api<ProjectView>('/api/projects', 'POST', project)).body;
  const s = (await api<Service>(`/api/projects/${p.id}/services`, 'POST', { ...service, kind: 'mcp' })).body;
  const managed = { ...mcp, source: 'managed', projectId: p.id, serviceId: s.id };
  const m = await api<McpServer>('/api/mcps', 'POST', managed); assert.equal(m.status, 201);
  assert.equal((await api(`/api/services/${s.id}`, 'DELETE')).status, 409);
  assert.equal((await api(`/api/services/${s.id}`, 'PUT', service)).status, 409);
  const other = (await api<ProjectView>('/api/projects', 'POST', { ...project, name: 'second', domain: '' })).body;
  assert.equal((await api<McpServer>('/api/mcps', 'POST', { ...managed, name: 'wrong-owner', projectId: other.id })).status, 400);
  await api(`/api/mcps/${m.body.id}`, 'DELETE');
  assert.equal((await api(`/api/services/${s.id}`, 'DELETE')).status, 200);
});

test('project Git PAT API creates, rotates and removes credentials without returning the secret', async t => {
  const { api, store } = await setup(t);
  const gitAuth = { token: 'test-github-pat', username: 'tool-operator' };
  const created = await api<ProjectView>('/api/projects', 'POST', { ...project, gitAuth });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.gitAuth, { provider: 'github', username: gitAuth.username });
  assert.doesNotMatch(JSON.stringify(created.body), /test-github-pat/);
  assert.equal((await api('/api/projects', 'POST', { ...project, repository: 'http://example.test/team/repo.git', gitAuth })).status, 400);

  const endpoint = `/api/projects/${created.body.id}/git-auth`;
  const rotated = await api(endpoint, 'PUT', { ...gitAuth, token: 'rotated-token' });
  assert.equal(rotated.status, 200);
  assert.doesNotMatch(JSON.stringify(rotated.body), /rotated-token/);
  assert.equal(store.getGitAuth(created.body.id, created.body.repository)?.token, 'rotated-token');
  const removed = await api(endpoint, 'DELETE');
  assert.deepEqual(removed, { status: 200, body: { gitAuth: null } });
  assert.equal((await api(endpoint + '/check', 'POST', {})).status, 400);
});

test('shared startup retries Redis readiness and reports specific failures without exposing Docker output', { skip: process.platform === 'win32' }, async t => {
  const { api, dir } = await setup(t);
  const previousPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  await writeFile(join(dir, 'docker'), `#!/bin/sh
case "$*" in
  *' up -d '*)
    if [ "$DAMA_ENVIRONMENT" = test ]; then
      printf '%s\\n' 'failed to resolve reference; token=fixture-secret' >&2
      exit 1
    fi ;;
  *' ps --all --format json')
    if [ "$DAMA_ENVIRONMENT" = test ]; then
      printf '%s\\n' '{"Service":"minio","State":"exited"}'
    else
      printf '%s\\n' '[{"Service":"postgres","State":"running","Health":"healthy"},{"Service":"minio","State":"running"},{"Service":"redis","State":"running"}]'
    fi ;;
  *' exec -T redis '*)
    if [ "$DAMA_ENVIRONMENT" = release ]; then
      printf '%s\\n' 'AUTH failed: WRONGPASS fixture-secret' >&2
      exit 1
    fi
    if [ ! -f "$DAMA_REDIS_ACL_FILE.probed" ]; then
      : > "$DAMA_REDIS_ACL_FILE.probed"
      printf '%s\\n' 'Connection refused' >&2
      exit 1
    fi
    printf '%s\\n' PONG ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });

  assert.equal((await api('/api/shared-environments/dev/start', 'POST')).status, 200);
  const image = await api<{ error: string }>('/api/shared-environments/test/start', 'POST');
  assert.equal(image.status, 503);
  assert.match(image.body.error, /이미지를 가져오지 못했습니다.*MinIO 종료됨/);
  assert.doesNotMatch(image.body.error, /fixture-secret/);
  const auth = await api<{ error: string }>('/api/shared-environments/release/start', 'POST');
  assert.equal(auth.status, 503);
  assert.match(auth.body.error, /Redis가 관리자 인증을 거부했습니다/);
  assert.doesNotMatch(auth.body.error, /fixture-secret/);
});

test('Forgejo reports unavailable Compose before saving settings and reports Docker connection failures on restart', { skip: process.platform === 'win32' }, async t => {
  const { api, store, dir } = await setup(t);
  const docker = join(dir, 'docker');
  const dataPath = join(dir, 'forgejo');
  const previousPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  await writeFile(docker, "#!/bin/sh\nprintf '%s\\n' 'docker: compose is not a docker command' >&2\nexit 1\n", { mode: 0o700 });
  const missing = await api<{ error: string }>('/api/forgejo/start', 'POST', { dataPath });
  assert.equal(missing.status, 503);
  assert.match(missing.body.error, /Docker Compose 플러그인/);
  assert.equal(store.forgejoSettings(), null);

  await mkdir(dataPath);
  store.configureForgejo(await realpath(dataPath), 3999);
  await writeFile(docker, `#!/bin/sh
if [ "$2" = version ]; then exit 0; fi
printf '%s\\n' 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock' >&2
exit 1
`);
  const unavailable = await api<{ error: string }>('/api/forgejo/start', 'POST', {});
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.body.error, /Docker 엔진에 연결할 수 없습니다/);
  assert.equal(store.forgejoSettings()?.port, 3999);
});

test('Forgejo distinguishes onboarding, temporary startup and a stuck HTTP listener', { skip: process.platform === 'win32' }, async t => {
  const { api, store, dir } = await setup(t);
  let response: 'setup' | 'ready' | 'private' | 'private-unhealthy' | 'offline' = 'setup';
  const forgejo = createServer((req, res) => {
    if (response === 'offline') { res.destroy(); return; }
    if (response === 'private-unhealthy' && req.url === '/api/healthz') {
      res.writeHead(503).end();
      return;
    }
    if ((response === 'private' || response === 'private-unhealthy') && req.url !== '/api/healthz') {
      res.writeHead(403).end();
      return;
    }
    if (req.url === '/api/healthz' || response === 'ready') {
      res.end(JSON.stringify(req.url === '/api/healthz' ? { status: 'pass' } : { version: '17.0.2' }));
    } else { res.writeHead(404).end(); }
  });
  const port = await allocateHostPort('web', async port => {
    forgejo.listen(port, '127.0.0.1');
    await once(forgejo, 'listening');
    return true;
  });
  t.after(() => new Promise<void>(resolve => forgejo.close(() => resolve())));
  const dataPath = await realpath(dir);
  store.configureForgejo(dataPath, port);

  const previousPath = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });
  const docker = join(dir, 'docker');
  function fakeDocker(startedAt: string) {
    return writeFile(docker, `#!/bin/sh
case "$*" in
  'compose version') exit 0 ;;
  *' ps --all --quiet forgejo') printf '%s\\n' 'f012345678ab' ;;
  'inspect '*) printf '%s\\n' '${JSON.stringify({ Status: 'running', StartedAt: startedAt, ExitCode: 0 })}' ;;
  *' port forgejo 3000') printf '%s\\n' "127.0.0.1:$DAMA_FORGEJO_PORT" ;;
  *' logs --no-color --tail 30 forgejo') printf '%s\\n' 'Listen: http://0.0.0.0:3000' 'Listen: http://0.0.0.0:3999' ;;
  'exec f012345678ab wget '*) exit 0 ;;
  'logs --tail 25 --timestamps f012345678ab') printf '%s\\n' 'permission denied opening database' 'token=private-credential' >&2 ;;
  *' up -d --force-recreate forgejo') exit 0 ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  }
  await fakeDocker(new Date().toISOString());
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'setup');
  response = 'ready';
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'ready');
  response = 'offline';
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'starting');
  await fakeDocker(new Date(Date.now() - 60_000).toISOString());
  response = 'private';
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'ready');
  const privateDiagnostic = await api<{ output: string }>('/api/forgejo/diagnostics');
  assert.match(privateDiagnostic.body.output, /버전 API: HTTP 403/);
  assert.match(privateDiagnostic.body.output, /로그인이 필요합니다/);
  response = 'private-unhealthy';
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'unavailable');
  response = 'offline';
  const stuck = await api<{ state: string; message: string }>('/api/forgejo');
  assert.equal(stuck.body.state, 'unavailable');
  assert.match(stuck.body.message, /내부 포트/);
  const diagnostic = await api<{ output: string }>('/api/forgejo/diagnostics');
  assert.equal(diagnostic.status, 200);
  assert.match(diagnostic.body.output, /컨테이너 내부 HTTP: 응답 정상/);
  assert.match(diagnostic.body.output, /Dama에서 HTTP: 연결 실패/);
  assert.match(diagnostic.body.output, /permission denied opening database/);
  assert.doesNotMatch(diagnostic.body.output, /private-credential/);

  response = 'ready';
  assert.equal((await api<{ state: string }>('/api/forgejo/start', 'POST', {})).body.state, 'ready');
  assert.equal(store.forgejoSettings()?.dataPath, dataPath);
});

test('Forgejo project credentials are restricted to the configured local origin', async t => {
  const { api, store } = await setup(t);
  assert.equal((await api<{ state: string }>('/api/forgejo')).body.state, 'unconfigured');
  assert.deepEqual((await api('/api/forgejo/repositories')).body, []);
  store.configureForgejo('/test/forgejo-data', 3301);
  assert.equal(store.configureForgejo('/other/forgejo-data', 3302).port, 3301);
  store.setForgejoToken('local-user', 'private-management-token');
  assert.equal(store.getForgejoToken()?.token, 'private-management-token');

  const repository = 'http://127.0.0.1:3301/local-user/project.git';
  const gitAuth = { username: 'local-user', token: 'private-deployment-token' };
  const data = { ...project, repository, gitAuth };
  const created = await api<ProjectView>('/api/projects', 'POST', data);
  assert.equal(created.status, 201);
  assert.equal(created.body.repository, repository);
  assert.deepEqual(created.body.gitAuth, { provider: 'forgejo', username: 'local-user' });
  assert.equal(store.getGitAuth(created.body.id, repository)?.token, gitAuth.token);
  assert.doesNotMatch(JSON.stringify((await api('/api/state')).body), /private-(management|deployment)-token/);
  for (const badOrigin of ['http://127.0.0.1:3302', 'http://localhost:3301', 'http://example.test']) {
    assert.equal((await api('/api/projects', 'POST', { ...data, repository: repository.replace('http://127.0.0.1:3301', badOrigin) })).status, 400);
  }
  assert.equal((await api('/api/projects', 'POST', { ...data, gitAuth: { ...gitAuth, provider: 'github' } })).status, 400);
});

test('Nginx site drafts reject directive injection and remain separate from applied settings', async t => {
  const { api, store } = await setup(t);
  const site = { domain: 'Localhost', target: 'port', port: 8080, tls: 'private' };
  assert.equal((await api('/api/nginx/sites', 'PUT', { ...site, domain: 'local.test; include /etc/nginx/a.conf' })).status, 400);
  assert.equal((await api('/api/nginx/sites', 'PUT', { ...site, port: '8080; return 200' })).status, 400);
  assert.equal((await api('/api/nginx/sites', 'PUT', site)).status, 200);
  assert.deepEqual(store.nginxState().sites, [{ ...site, domain: 'localhost' }]);
  assert.deepEqual(store.nginxState().applied, []);
  assert.equal((await api('/api/nginx/stop', 'POST', {})).status, 400);
  assert.equal(store.nginxBindAddress(), '127.0.0.1');
  for (const address of ['0.0.0.0', '1.1.1.1', '127.0.0.1:3999']) {
    assert.equal((await api('/api/nginx/bind', 'POST', { address, confirmed: true })).status, 400);
  }
  assert.equal(store.nginxBindAddress(), '127.0.0.1');
  assert.equal((await api('/api/nginx/sites?domain=localhost', 'DELETE')).status, 200);
  assert.deepEqual(store.nginxState().sites, []);
});

test('the local deployment domain is optional, persists, and updates existing project and service addresses', async t => {
  const { api, database, store } = await setup(t);
  const p = store.createProject(project);
  const service = store.createService(p.id, {
    name: 'api', kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
    buildContext: '.', containerPort: 3000, routeSegment: 'api', healthPath: '/health', watchPaths: []
  });
  const endpoint = '/api/settings/deployment-domain';
  assert.deepEqual(store.snapshot().deploymentDomain, { domain: '', editable: true });
  for (const domain of ['https://apps.example.test', 'apps.example.test:443', 'a.test; include ', '127.0.0.1']) {
    assert.equal((await api(endpoint, 'PUT', { domain })).status, 400);
  }
  assert.deepEqual((await api(endpoint, 'PUT', { domain: 'Apps.Example.Test' })).body, { domain: 'apps.example.test' });
  assert.equal(store.snapshot().projects[0].defaultUrl, `https://apps.example.test/${p.id}/`);
  assert.equal((await api<DeploymentPlan>(`/api/services/${service.id}/deployment-plan`)).body.defaultUrl, `https://apps.example.test/${p.id}/api/`);
  const reopened = createStore(database);
  try { assert.equal(reopened.getDeploymentDomain(), 'apps.example.test'); }
  finally { reopened.close(); }
  assert.equal((await api(endpoint, 'PUT', { domain: '' })).status, 200);
  assert.equal(store.getService(service.id).defaultUrl, '');
  assert.equal(store.getService(service.id).basePath, `/${p.id}/api`);
});

test('optional repository, shared Git credentials, failed rotation and explicit unlink preserve project data', async t => {
  const { api, store, database } = await setup(t);
  const plain = await api<ProjectView>('/api/projects','POST',{name:'Plain'});
  assert.equal(plain.status,201);
  assert.equal(plain.body.repository,'');
  const real = globalThis.fetch;
  let login = 'dama-user';
  t.mock.method(globalThis,'fetch', async (input: string, options: RequestInit) => {
    if (!input.startsWith('https://api.github.com/')) return real(input,options);
    assert.equal(options.redirect,'error');
    if (new Headers(options.headers).get('Authorization') === 'Bearer expired') return new Response(null,{status:401});
    return Response.json(input.endsWith('/user') ? {login} : [{full_name:'org/demo', default_branch:'trunk',private:true}]);
  });
  const token = 'unique-test-pat';
  const created = await api<{id:string}>('/api/git-accounts','POST',{provider:'github',token});
  assert.equal(created.status,201);
  assert.ok(!JSON.stringify(created).includes(token));
  const accountId = created.body.id;
  const path = '/api/git-accounts/'+accountId;
  const repo = 'https://github.com/org/demo.git';
  const repos = await api<{cloneUrl:string;branch:string}[]>(path+'/repositories');
  assert.equal(repos.body[0].cloneUrl,repo);
  assert.equal(repos.body[0].branch,'trunk');
  const link = '/api/projects/'+plain.body.id+'/repository';
  const connected = {accountId,repository:repo,branch:'trunk'};
  assert.equal((await api(link,'PUT',connected)).status,200);
  const second = await api<ProjectView>('/api/projects','POST',{name:'Second',...connected});
  assert.equal(second.body.accountId,accountId);
  assert.equal((await api(path,'DELETE')).status,409);
  assert.equal((await api(link,'PUT',{accountId,repository:'https://github.com.example.org/org/demo'})).status,400);
  assert.equal((await api(path,'PUT',{provider:'github',token:'expired'})).status,422);
  login='wrong';
  assert.equal((await api(path,'PUT',{provider:'github',token:'different'})).status,409);
  assert.equal(store.getGitAuth(plain.body.id,repo)?.token,token);
  login='dama-user';
  assert.equal((await api(path,'PUT',{provider:'github',token:'next-token'})).status,200);
  const reopened = createStore(database);
  try {
    for (const id of [plain.body.id,second.body.id]) assert.equal(reopened.getGitAuth(id,repo)?.token,'next-token');
    assert.equal(reopened.getGitAuth(second.body.id,repo+'x'),undefined);
    assert.ok(!JSON.stringify(reopened.snapshot()).includes('next-token'));
  } finally { reopened.close(); }
  for (const id of [plain.body.id,second.body.id])
    assert.equal((await api('/api/projects/'+id+'/repository','PUT',{repository:''})).status,200);
  assert.equal((await api(path,'DELETE')).status,200);
  assert.equal(store.getGitAuth(plain.body.id,repo),undefined);
});

test('bounded log policy persists and debug expires without modifying existing jobs', async t => {
  const { api, store, database } = await setup(t);
  assert.equal(store.logMode(),'economy');
  assert.equal((await api('/api/settings/logs','PUT',{mode:'unlimited'})).status,400);
  assert.equal((await api('/api/settings/logs','PUT',{mode:'standard'})).status,200);
  const reopened = createStore(database);
  try { assert.equal(reopened.logMode(),'standard'); } finally { reopened.close(); }
  store.setLogMode('debug');
  assert.equal(store.logMode(),'debug');
  const later=Date.now()+3601000;
  t.mock.method(Date,'now',()=>later);
  assert.equal(store.logMode(),'economy');
});

test('project variables are scoped to the selected runtime, redact values and prevent accidental repository transfers', async t => {
  const { api, store } = await setup(t);
  const item = store.createProject(project);
  const base = '/api/projects/'+item.id;
  const path = base+'/variables/test/';
  const value = 'private-runtime-value';
  assert.equal((await api(path+'PATH','PUT',{value})).status,400);
  assert.equal((await api(path+'APP_SECRET','PUT',{value})).status,200);
  assert.deepEqual(store.runtimeVariables(item.id,'test'),{APP_SECRET:value});
  assert.deepEqual(store.runtimeVariables(item.id,'release'),{});
  assert.ok(!JSON.stringify((await api('/api/state')).body).includes(value));
  assert.equal((await api(base+'/repository','PUT',{repository:'https://github.com/other/app'})).status,409);
  assert.equal((await api(path+'APP_SECRET','DELETE')).status,200);
  assert.deepEqual(store.runtimeVariables(item.id,'test'),{});
});
