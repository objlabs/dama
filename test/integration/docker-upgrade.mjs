import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createStore } from '../../dist/src/store.js';
import { deployNext, restoreAtStartup } from '../../dist/src/deploy-worker.js';

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
const run = (...args) => docker('run', '--pull=never', ...args);
const port = id => docker('port', id, '80/tcp').split(':').at(-1);

test('Linux dashboard permits reads but blocks mutations until the upgrade hold clears', () => {
  run('--rm', '--network', 'none', '-w', '/app', '--mount', `type=bind,source=${resolve('dist/src')},target=/app/src,readonly`,
    'node:22-bookworm-slim', 'node', '--experimental-sqlite', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { mkdirSync, rmdirSync } from 'node:fs';
      import { createStore } from './src/store.js';
      import { createApp } from './src/server.js';
      const store = createStore('/tmp/dama.sqlite');
      const server = createApp(store);
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
      const api = 'http://127.0.0.1:' + server.address().port + '/api/';
      const hold = '/var/run/dama-upgrade';
      const put = () => fetch(api + 'settings/deployment-domain', {method:'PUT',
        headers:{'content-type':'application/json'},body:JSON.stringify({domain:'apps.example.test'})});
      try {
        mkdirSync(hold);
        assert.throws(() => mkdirSync(hold), {code:'EEXIST'});
        assert.equal((await fetch(api+'state')).status, 200);
        assert.equal((await put()).status, 503);
        assert.equal(store.getDeploymentDomain(), '');
        rmdirSync(hold);
        assert.equal((await put()).status, 200);
        assert.equal(store.getDeploymentDomain(), 'apps.example.test');
      } finally { server.close(); store.close(); }
    `);
});

// Only the proxy lives in a different network namespace from a standard VM installation.
// Adapt addresses in a private copy while retaining Dama's locations, headers and reload sequence.
function proxyCommand() {
  const { execFileSync } = require('node:child_process');
  const fs = require('node:fs');
  const args = process.argv.slice(2);
  const config = args[1];
  const { proxy, include, names, reject, fault } = JSON.parse(fs.readFileSync(config));
  const exec = (argv, input) => execFileSync('docker', argv, { input, encoding: 'utf8' });
  if (args.includes('-t')) {
    let routes = fs.readFileSync(include, 'utf8');
    for (const name of names) {
      if (!routes.includes(name.slice('dama-release-'.length))) continue;
      const [{ NetworkSettings: net }] = JSON.parse(exec(['inspect', name]));
      const published = net.Ports?.['80/tcp']?.[0];
      if (published && net.IPAddress) routes = routes.replaceAll('127.0.0.1:' + published.HostPort, net.IPAddress + ':80');
    }
    if (reject && routes.includes(reject)) {
      if (fault === 'syntax') routes += '\ninvalid_test_directive;\n';
      else routes = routes.replace('X-Dama-Deployment ' + reject + ' always;', 'X-Dama-Deployment ' + reject + ' always; return 503;');
      fs.writeFileSync(config + '.injected', reject);
    }
    if (routes.includes('proxy_pass http://127.0.0.1:')) throw Error('Unmapped route');
    exec(['exec', '-i', proxy, 'sh', '-c', 'cat >/etc/nginx/conf.d/default.conf'],
      'map $http_upgrade $dama_connection_upgrade { default upgrade; }\nserver { listen 80; location / { return 404; }\n' + routes + '\n}');
  }
  exec(['exec', proxy, 'nginx', ...args.slice(2)]);
}

test('real Nginx and Docker isolate an outage, reload, roll back and reconnect', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dama-routing-'));
  const store = createStore(join(root, 'dama.sqlite'));
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; store.close(); rmSync(root, { recursive: true, force: true }); });
  const image = docker('image', 'inspect', '--format', '{{.Id}}', 'nginx:stable');
  const launch = (...args) => {
    const id = run('-d', '-p', '127.0.0.1::80', ...args, image);
    t.after(() => docker('rm', '-f', id));
    return id;
  };
  const proxy = launch();
  const origin = 'http://127.0.0.1:' + port(proxy);
  const include = join(root, 'routes.conf');
  const config = { include, nginxConfig: join(root, 'test.json'), probeOrigin: origin };
  writeFileSync(include, '');
  writeFileSync(join(root, 'nginx'), '#!' + process.execPath + '\n(' + proxyCommand.toString() + ')();\n', { mode: 0o700 });
  process.env.PATH = root + ':' + path;
  const project = store.createProject({ name: 'compat', kind: 'app', branch: 'main', domain: '', repository: 'https://github.com/example/app' });
  const commit = 'a'.repeat(40);
  const names = [];
  const configure = (reject, fault) => writeFileSync(config.nginxConfig, JSON.stringify({ proxy, include, names, reject, fault }));
  function service(name, environment) {
    return store.createService(project.id, { name, kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
      buildContext: '.', containerPort: 80, routeSegment: name, healthPath: '/', watchPaths: [],
      deployment: { environment, portClass: 'web', databaseRef: '', migration: [], portableImage: true, serveAtRoot: true } });
  }
  function seed(name) {
    const app = service(name, 'test');
    const job = store.enqueueBuild(app.id, commit);
    assert.ok(store.claimBuild());
    const container = 'dama-release-' + job.id;
    const id = launch('--name', container, '--label', 'team.objlabs.dama.deployment=' + job.id);
    names.push(container);
    store.recordEvidence(job.id, { image, verifiedAt: new Date().toISOString() });
    const healthPath = app.basePath + '/';
    store.finishBuild(job.id, { release: { deploymentId: job.id, projectId: project.id, container, image, upstreamPort: Number(port(id)),
      routeSegment: name, stripPrefix: true, upstreamHealthPath: '/', healthPath } });
    return { id, job, healthPath };
  }
  async function expectRoute(route, status = 200) {
    let seen;
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      // Old Nginx workers may still be draining requests to a stopped upstream.
      const res = await fetch(origin + route.healthPath, { signal: AbortSignal.timeout(1500), headers: { connection: 'close' } })
        .catch(error => { if (error.name !== 'TimeoutError') throw error; });
      if (!res) continue;
      await res.body?.cancel();
      seen = [res.status, res.headers.get('x-dama-deployment')];
      if (seen[0] === status && seen[1] === (status === 404 ? null : route.job.id)) return;
      await delay(100);
    }
    assert.fail('Unexpected response for ' + route.healthPath + ' ' + JSON.stringify(seen));
  }
  const stable = seed('stable');
  const broken = seed('outage');
  configure();
  await restoreAtStartup(store, config);
  await expectRoute(stable);
  await expectRoute(broken);
  docker('stop', broken.id);
  await restoreAtStartup(store, config);
  await expectRoute(stable);
  await expectRoute(broken, 404);
  const live = service('live', 'release');
  function enqueue() {
    const job = store.enqueueBuild(live.id, commit, stable.job.id);
    t.after(() => {
      const ids = docker('ps', '-aq', '--filter', 'label=team.objlabs.dama.deployment=' + job.id);
      if (ids) docker('rm', '-f', ...ids.split(/\s+/));
    });
    return job;
  }
  const job = enqueue();
  const candidate = 'dama-release-' + job.id;
  names.push(candidate);
  configure();
  assert.equal(await deployNext(store, config), true);
  const deployed = { job, healthPath: live.basePath + '/' };
  await expectRoute(deployed);
  await expectRoute(stable);
  for (const fault of ['syntax', 'response']) {
    const rejected = enqueue();
    names.push('dama-release-' + rejected.id);
    configure(rejected.id, fault);
    // Wait for both probes and the worker to finish before tearing down the fixture.
    const checks = [assert.rejects(deployNext(store, config))];
    if (fault === 'response') checks.push(expectRoute({ job: rejected, healthPath: deployed.healthPath }, 503));
    for (const result of await Promise.allSettled(checks)) {
      if (result.status === 'rejected') throw result.reason;
    }
    assert.equal(readFileSync(config.nginxConfig + '.injected', 'utf8'), rejected.id);
    assert.equal(store.snapshot().buildJobs.find(item => item.id === rejected.id).status, 'failed');
    assert.equal(docker('ps', '-aq', '--filter', 'label=team.objlabs.dama.deployment=' + rejected.id), '');
    await expectRoute(deployed);
    await expectRoute(stable);
    names.pop();
  }
  configure();
  docker('start', broken.id);
  await restoreAtStartup(store, config, 'retry');
  await expectRoute(broken);
  await expectRoute(stable);
  await expectRoute(deployed);
});
