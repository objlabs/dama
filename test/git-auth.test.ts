import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { checkGitAuth, fetchGitCommit, gitAuthInput } from '../src/git-auth.js';
import { createApp } from '../src/server.js';
import { createSharedEnvironment } from '../src/shared-environment.js';
import type { ProjectDeployment, ProjectDeploymentPreview, Release } from '../src/types.js';
import { HttpError } from '../src/validation.js';
import { createStore } from '../src/store.js';
import { deployNext } from '../src/deploy-worker.js';
import { nginxLocations } from '../src/routing.js';
import { nginxSitesConfig, rootSiteRelease } from '../src/nginx-sites.js';

const exec = promisify(execFile);
const demoToken = 'fixture-pat-only-for-test';
const repoUrl = 'https://gitlab.com/team/project.git';

test('project PAT survives reopening, stays out of public state, can be rotated and removed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dama-pat-store-'));
  const database = join(root, 'store.sqlite');
  const initial = createStore(database);
  const project = initial.createProject(
    { name: 'private', kind: 'app', repository: repoUrl, branch: 'main', domain: '' },
    gitAuthInput({ token: demoToken }, repoUrl)
  );
  initial.close();

  const store = createStore(database);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual(store.snapshot().projects[0].gitAuth, { provider: 'gitlab', username: 'git' });
  assert.equal(store.getGitAuth(project.id, repoUrl)?.token, demoToken);
  assert.equal(store.getGitAuth(project.id, 'https://gitlab.com/team/other.git'), undefined);
  assert.doesNotMatch(JSON.stringify(store.snapshot()), new RegExp(demoToken));
  assert.equal((await readFile(database)).includes(demoToken), false);
  if (process.platform !== 'win32') assert.equal((await stat(database + '.git-key')).mode & 0o777, 0o600);

  const service = store.createService(project.id, {
    name: 'web', kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
    buildContext: '.', containerPort: 8000, routeSegment: '', healthPath: '/health', watchPaths: []
  });
  const job = store.enqueueBuild(service.id, 'a'.repeat(40));
  store.setGitAuth(project.id, { provider: 'gitlab', username: 'git', token: 'new-fixture-token' });
  assert.doesNotMatch(JSON.stringify(job), /fixture-token|fixture-pat/);
  assert.equal(store.getGitAuth(project.id, job.source.repository)?.token, 'new-fixture-token');
  const wal = await readFile(database + '-wal');
  assert.equal(wal.includes(demoToken) || wal.includes('new-fixture-token'), false);
  assert.equal(store.setGitAuth(project.id, null), null);
  assert.equal(store.getGitAuth(project.id, repoUrl), undefined);
});

test('HTTPS connection check and exact commit fetch prove PAT authentication and refuse redirects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dama-pat-https-'));
  const source = join(root, 'source');
  const checkout = join(root, 'checkout');
  const cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  const openssl = join(root, 'openssl.cfg');
  await mkdir(join(root, 'team'));
  await mkdir(source);
  await mkdir(checkout);
  await writeFile(openssl, '[req]\ndistinguished_name = dn\nprompt = no\nx509_extensions = ext\n[dn]\nCN = 127.0.0.1\n[ext]\nsubjectAltName = IP:127.0.0.1\n');
  await exec('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', openssl, '-keyout', key, '-out', cert]);
  const runGit = (cwd: string, ...args: string[]) => exec('git', args, { cwd });
  await runGit(source, 'init', '--quiet');
  await writeFile(join(source, 'readme'), 'private fixture');
  await mkdir(join(source, 'apps', 'web'), { recursive: true });
  await writeFile(join(source, 'apps', 'web', 'Dockerfile'), 'FROM scratch\n');
  await writeFile(join(source, 'docker-compose.yml'), `
services:
  web:
    build: { context: ".", dockerfile: apps/web/Dockerfile }
    expose: [3000]
    depends_on: [api]
    environment: { PUBLIC_MODE: workspace }
  api:
    build: &api-build { context: ".", dockerfile: apps/api/Dockerfile }
    environment: { DATABASE_URL: null }
    depends_on:
      migrate: { condition: service_completed_successfully }
  migrate:
    build: *api-build
    environment: { DATABASE_URL: null }
    depends_on: [db]
    entrypoint: [node, apps/api/migrate.mjs]
  db:
    image: postgres:17-alpine
`);
  await runGit(source, 'add', 'readme', 'docker-compose.yml', 'apps/web/Dockerfile');
  await runGit(source, '-c', 'user.name=Dama Test', '-c', 'user.email=dama@example.test', 'commit', '--quiet', '-m', 'fixture');
  const sha = (await runGit(source, 'rev-parse', 'HEAD')).stdout.trim();
  await runGit(root, 'clone', '--quiet', '--bare', source, join(root, 'team', 'project.git'));
  await runGit(checkout, 'init', '--quiet');

  let authenticated = 0;
  let redirectDestinationHits = 0;
  const expected = 'Basic ' + Buffer.from('git:' + demoToken).toString('base64');
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
    const url = new URL(req.url ?? '/', 'https://127.0.0.1');
    if (url.pathname.startsWith('/team/redirect.git')) {
      res.writeHead(302, { Location: '/team/unexpected.git/info/refs' });
      res.end();
      return;
    }
    if (url.pathname.startsWith('/team/unexpected.git')) redirectDestinationHits++;
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
      res.end();
      return;
    }
    authenticated++;
    const backend = spawn('git', ['http-backend'], { env: {
      ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname,
      REQUEST_METHOD: req.method ?? 'GET', QUERY_STRING: url.search.slice(1),
      REMOTE_USER: 'git', CONTENT_TYPE: req.headers['content-type'] ?? '', CONTENT_LENGTH: req.headers['content-length'] ?? ''
    } });
    const buffers: Buffer[] = [];
    backend.stdout.on('data', data => buffers.push(data));
    backend.stderr.resume();
    backend.on('error', () => { res.writeHead(500); res.end(); });
    backend.on('close', code => {
      if (res.writableEnded) return;
      const output = Buffer.concat(buffers);
      const split = output.indexOf('\r\n\r\n');
      if (code || split < 0) { res.writeHead(500); res.end(); return; }
      let status = 200;
      for (const line of output.toString('utf8', 0, split).split('\r\n')) {
        const colon = line.indexOf(':');
        const name = line.slice(0, colon);
        const value = line.slice(colon + 1).trim();
        if (name.toLowerCase() === 'status') status = Number(value.split(' ')[0]);
        else res.setHeader(name, value);
      }
      res.statusCode = status;
      res.end(output.subarray(split + 4));
    });
    backend.stdin.on('error', () => undefined);
    req.pipe(backend.stdin);
  });

  const previousCa = process.env.GIT_SSL_CAINFO;
  process.env.GIT_SSL_CAINFO = cert;
  t.after(async () => {
    if (previousCa === undefined) delete process.env.GIT_SSL_CAINFO;
    else process.env.GIT_SSL_CAINFO = previousCa;
    await new Promise<void>(done => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = origin + '/team/project.git';
  const auth = gitAuthInput({ provider: 'gitlab', token: demoToken }, url);
  await checkGitAuth(url, auth);
  await fetchGitCommit(url, sha, auth, checkout);
  assert.equal((await runGit(checkout, 'rev-parse', 'FETCH_HEAD')).stdout.trim(), sha);
  assert.ok(authenticated >= 2);
  await assert.rejects(checkGitAuth(url, { ...auth, token: 'bad-credential' }), /PAT의 저장소 읽기 권한/);
  await assert.rejects(checkGitAuth(origin + '/team/redirect.git', auth), /PAT의 저장소 읽기 권한/);
  assert.equal(redirectDestinationHits, 0);
  assert.doesNotMatch(await readFile(join(checkout, '.git', 'config'), 'utf8'), new RegExp(demoToken));

  await t.test('project deployment reads the commit, prepares PostgreSQL, and gates subsequent steps', async t => {
    const database = join(root, 'project-deploy.sqlite');
    const store = createStore(database);
    const shared = createSharedEnvironment(store, join(root, 'shared'));
    const running = new Set<string>();
    const started: string[] = [];
    let failProvision = true;
    const app = createApp(store, {
      ...shared,
      async list() {
        return {
          environments: (['dev', 'test', 'release'] as const).map(environment => ({
            environment, available: true, services: [{ kind: 'postgres' as const, status: running.has(environment) ? 'running' : 'absent' }]
          })), resources: store.listSharedResources()
        };
      },
      async start(environment, kinds) {
        assert.deepEqual(kinds, ['postgres']);
        running.add(environment);
        started.push(environment);
        return (await this.list()).environments.find(item => item.environment === environment)!;
      },
      async provision(projectId, environment, kind) {
        assert.equal(kind, 'postgres');
        assert.ok(running.has(environment));
        const { resource } = store.ensureSharedResource(projectId, environment, kind);
        if (failProvision) {
          failProvision = false;
          throw new HttpError(503, 'fixture PostgreSQL unavailable');
        }
        return store.finishSharedResource(resource.id);
      }
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(async () => { await new Promise<void>(done => app.close(() => done())); store.close(); });
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const branch = (await runGit(source, 'branch', '--show-current')).stdout.trim();
    const project = store.createProject({ name: 'DepotRelay', kind: 'app', repository: url, branch, domain: '' }, auth);
    const path = `${base}/api/projects/${project.id}`;
    const preview = (environment: string) => fetch(path + '/deployment-plan?environment=' + environment);
    const queue = (environment: string, commitSha = sha) => fetch(path + '/deployments', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ environment, commitSha })
    });
    const history = async () => await fetch(path + '/deployments').then(response => response.json()) as ProjectDeployment[];

    assert.equal((await preview('release')).status, 409);
    assert.equal((await queue('release')).status, 409);
    const dev = await (await preview('dev')).json() as ProjectDeploymentPreview;
    assert.deepEqual(dev.steps.map(step => step.name), ['api-dev', 'web-dev']);
    assert.deepEqual(dev.resources, ['postgres']);
    const draftResponse = await preview('test');
    assert.equal(draftResponse.status, 200);
    const draft = await draftResponse.json() as ProjectDeploymentPreview;
    assert.equal(draft.commit.sha, sha);
    assert.deepEqual(draft.steps.map(step => step.name), ['api-test', 'web-test']);
    assert.equal(draft.steps[1].address, `/${project.id}/test/`);
    assert.deepEqual(started, []);
    assert.equal((await queue('test')).status, 503);
    const pendingResource = store.listSharedResources()[0];
    assert.ok(pendingResource && !pendingResource.ready);
    assert.equal(store.snapshot().services.length, 0);

    const concurrent = await Promise.all([queue('test'), queue('test')]);
    assert.deepEqual(concurrent.map(response => response.status).sort(), [201, 409]);
    const webJob = store.snapshot().buildJobs.find(job => store.getService(job.serviceId).name === 'web-test')!;
    assert.throws(() => store.remove('services', webJob.serviceId), /활성 서비스 경로/);
    const apiJob = store.claimBuild()!;
    assert.equal(apiJob.plan!.settings!.databaseRef, pendingResource.id);
    assert.deepEqual(apiJob.plan!.settings!.migration, ['node', 'apps/api/migrate.mjs']);
    assert.equal(store.getService(apiJob.serviceId).name, 'api-test');
    assert.equal((await history())[0].status, 'running');
    assert.throws(() => store.cancelBuild(webJob.id), /배포 단계가 실행 중/);
    store.finishBuild(apiJob.id, { error: 'fixture migration failed' });
    assert.equal(store.claimBuild(), undefined);
    assert.deepEqual((await history())[0].steps.map(step => step.status), ['failed', 'failed']);
    assert.match((await history())[0].steps[1].error!, /api-test 배포가 실패/);
    assert.equal((await preview('release')).status, 409);

    const services = store.snapshot().services.map(service => service.id);
    assert.equal((await queue('test')).status, 201);
    store.cancelBuild(store.snapshot().buildJobs.find(job => job.status === 'queued')!.id);
    assert.equal(store.claimBuild(), undefined);
    assert.match((await history())[0].steps[1].error!, /취소되어 실행하지 않았습니다/);
    assert.equal((await queue('test')).status, 201);
    const restartedWorker = createStore(database);
    try {
      const expected = ['api-test', 'web-test'];
      for (const name of expected) {
        const job = restartedWorker.claimBuild()!;
        assert.equal(job.commitSha, sha);
        assert.equal(restartedWorker.getService(job.serviceId).name, name);
        if (name === 'web-test') {
          assert.equal(job.plan?.execution?.environment.PUBLIC_MODE, 'workspace');
          assert.deepEqual(job.plan?.execution?.projectNetwork?.dependencies, ['api-test']);
        }
        const release: Release = { projectId: project.id, routeSegment: job.plan!.nginxRoute.routeSegment,
          upstreamPort: name === 'api-test' ? 4999 : 3999, deploymentId: job.id, container: name,
          healthPath: job.plan!.healthCheck.path, image: 'sha256:' + 'a'.repeat(64) };
        restartedWorker.finishBuild(job.id, { release });
        if (name === 'api-test') assert.equal(restartedWorker.activeReleases().length, 0);
      }
    } finally { restartedWorker.close(); }
    assert.deepEqual(store.snapshot().services.map(service => service.id), services);
    assert.equal(store.listSharedResources().length, 1);
    assert.equal((await history())[0].status, 'deployed');
    assert.throws(() => store.enqueueBuild(webJob.serviceId, sha), /프로젝트 배포를 사용/);
    const previous = store.activeReleases();
    assert.equal((await queue('test')).status, 201);
    const readyApi = store.claimBuild()!;
    store.finishBuild(readyApi.id, { release: { ...previous.find(item => item.routeSegment === 'api-test')!, deploymentId: readyApi.id } });
    assert.deepEqual(store.activeReleases(), previous);
    store.finishBuild(store.claimBuild()!.id, { error: '웹 상태 확인 실패' });
    assert.deepEqual(store.activeReleases(), previous);
    const domain = { domain: 'domain.example.test', target: `project:${project.id}`, port: 0, tls: 'existing', root: true } as const;
    store.saveNginxSites([domain]);
    assert.equal((await queue('release', 'f'.repeat(40))).status, 409);
    const releaseDraft = await preview('release');
    assert.equal(releaseDraft.status, 200);
    const releasePreview = await releaseDraft.json() as ProjectDeploymentPreview;
    assert.equal(releasePreview.commit.sha, sha);
    assert.deepEqual(releasePreview.steps.map(step => step.address), [
      `/${project.id}/api/`, `/${project.id}/`, 'https://domain.example.test/'
    ]);
    assert.equal((await queue('release')).status, 201);
    assert.deepEqual(started, ['test', 'release']);
    const production = (await history())[0];
    assert.deepEqual(production.steps.map(step => step.name), ['api', 'web', 'dama-domain-web']);
    assert.equal(production.steps[2].address, 'https://domain.example.test/');
    const productionJob = store.claimBuild()!;
    assert.equal(productionJob.commitSha, sha);
    assert.equal(productionJob.plan!.settings!.environment, 'release');
    assert.equal(productionJob.plan!.settings!.databaseRef, store.listSharedResources().find(item => item.environment === 'release')!.id);
    const releaseStep = (job: typeof productionJob, port: number): Release => ({
      ...job.plan!.nginxRoute, healthPath: job.plan!.healthCheck.path, upstreamPort: port,
      deploymentId: job.id, container: job.id, image: 'sha256:' + 'a'.repeat(64)
    });
    store.finishBuild(productionJob.id, { release: { ...releaseStep(productionJob, 4998), containerPort: 3001 } });
    assert.equal(store.stagedProjectReleases(production.id)[0].name, 'api');
    const webRelease = store.claimBuild()!;
    assert.equal(webRelease.plan?.settings?.serveAtRoot, false);
    store.finishBuild(webRelease.id, { release: releaseStep(webRelease, 3998) });
    const domainRelease = store.claimBuild()!;
    assert.deepEqual(domainRelease.plan?.execution?.projectNetwork?.dependencies, ['api']);
    assert.equal(domainRelease.plan?.settings?.serveAtRoot, true);
    assert.ok(domainRelease.plan?.build.argv.includes('DAMA_BASE_PATH='));
    assert.deepEqual(store.activeReleases(), previous);
    store.finishBuild(domainRelease.id, { error: 'fixture production cleanup' });
    assert.deepEqual(store.activeReleases(), previous);
    assert.equal((await queue('dev')).status, 201);
    const devJob = store.claimBuild()!;
    assert.equal(devJob.plan?.settings?.environment, 'dev');
    assert.equal(devJob.plan?.settings?.databaseRef, store.listSharedResources().find(item => item.environment === 'dev')?.id);
    store.finishBuild(devJob.id, { error: 'fixture dev cleanup' });

    await t.test('domain web connects to the staged API before switching the project', async t => {
      assert.equal((await queue('release')).status, 201);
      const { id } = (await history())[0];
      const api = store.claimBuild()!;
      const apiContainer = `dama-release-${api.id}`;
      store.finishBuild(api.id, { release: { ...releaseStep(api, 4998), container: apiContainer, containerPort: 3001, stripPrefix: true } });
      const web = store.claimBuild()!;
      store.finishBuild(web.id, { release: releaseStep(web, 3998) });
      const domainJob = store.snapshot().buildJobs.find(job => job.status === 'queued')!;
      const include = join(root, 'routes.conf');
      const upstreams = join(root, 'service-upstreams.conf');
      const dockerTrace = join(root, 'docker-run.json');
      const bin = join(root, 'docker-bin');
      await mkdir(bin);
      await writeFile(include, '# Managed by Dama deployment worker\n' + nginxLocations(previous) + '\n');
      await writeFile(upstreams, '');
      await writeFile(join(bin, 'nginx'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
      await writeFile(join(bin, 'docker'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const trace = ${JSON.stringify(dockerTrace)};
switch (args[0]) {
  case 'network':
    if (args[1] === 'inspect') console.log(args.at(-1));
    break;
  case 'build': break;
  case 'image': console.log('sha256:' + 'a'.repeat(64)); break;
  case 'run':
    fs.writeFileSync(trace, JSON.stringify({ args, api: process.env.API_INTERNAL_URL }));
    break;
  case 'port':
    const run = JSON.parse(fs.readFileSync(trace, 'utf8')).args;
    console.log(run[run.indexOf('--publish') + 1].replace(/:3000\\/tcp$/, ''));
    break;
  case 'inspect': console.log('running 0'); break;
  default: process.exitCode = 1;
}
`, { mode: 0o700 });
      const originalPath = process.env.PATH;
      process.env.PATH = bin + ':' + originalPath;
      t.after(() => { process.env.PATH = originalPath; });
      t.mock.method(globalThis, 'fetch', async (input: string) => {
        const request = new URL(input);
        if (request.port !== '18810') return new Response(null, { status: request.pathname === '/health' ? 200 : 404 });
        const candidate = store.runningCandidate(domainJob.id);
        const routes = [...previous, ...store.stagedProjectReleases(id), ...(candidate ? [candidate] : [])];
        const route = routes.find(item => item.healthPath === request.pathname);
        return new Response(null, route ? { status: 200, headers: { 'X-Dama-Deployment': route.deploymentId } } : { status: 404 });
      });
      assert.equal(await deployNext(store, { include, upstreams, nginxConfig: join(root, 'nginx.conf'), probeOrigin: 'http://127.0.0.1:18810' }), true);
      const run = JSON.parse(await readFile(dockerTrace, 'utf8'));
      assert.equal(run.api, `http://${apiContainer}:3001`);
      assert.ok(run.args.includes(`dama-project-${project.id}-release`));
      assert.ok(run.args.includes('API_INTERNAL_URL'));
      const live = rootSiteRelease(store.activeReleases(), domain.target);
      assert.equal(live?.deploymentId, domainJob.id);
      assert.ok((await readFile(upstreams, 'utf8')).includes(`project:${project.id} 127.0.0.1:${live?.upstreamPort};`));
      assert.ok(nginxSitesConfig([domain], store, false).includes(`domain.example.test project:${project.id};`));
    });
    const ingress = rootSiteRelease(store.activeReleases(), domain.target);
    assert.ok(ingress);
    const olderBinding = { ...domain, target: `service:${ingress.serviceId}` };
    store.saveNginxSites([olderBinding]);
    store.applyNginxSites([olderBinding], false);
    const nextPreview = await (await preview('release')).json() as ProjectDeploymentPreview;
    assert.equal(nextPreview.steps.find(step => step.name === 'dama-domain-web')?.address, `https://${domain.domain}/`);
  });

  await t.test('Dockerfile project deployment preserves the saved database migration', async t => {
    const branch = 'dockerfile-only';
    await runGit(source, 'checkout', '--quiet', '-b', branch);
    await runGit(source, 'rm', '--quiet', 'docker-compose.yml');
    await writeFile(join(source, 'Dockerfile'), 'FROM scratch\n');
    await runGit(source, 'add', 'Dockerfile');
    const commit = async (subject: string) => {
      await runGit(source, '-c', 'user.name=Dama Test', '-c', 'user.email=dama@example.test', 'commit', '--quiet', '-m', subject);
      await runGit(source, 'push', '--quiet', join(root, 'team', 'project.git'), branch);
      return (await runGit(source, 'rev-parse', 'HEAD')).stdout.trim();
    };
    const fallbackSha = await commit('Dockerfile deployment');

    const store = createStore(join(root, 'dockerfile-deploy.sqlite'));
    const app = createApp(store);
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(async () => { await new Promise<void>(done => app.close(() => done())); store.close(); });
    const project = store.createProject({ name: 'Objet fixture', kind: 'app', repository: url, branch, domain: '' }, auth);
    const api = `http://127.0.0.1:${(app.address() as AddressInfo).port}/api/projects/${project.id}/deployments`;
    const queue = (commitSha: string) => fetch(api, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment: 'test', commitSha })
    });
    const migration = ['node', '--experimental-strip-types', 'scripts/migrate.mjs'];
    const service = store.createService(project.id, {
      name: 'web-test', kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
      buildContext: '.', containerPort: 8080, routeSegment: 'test', healthPath: '/health', watchPaths: [],
      deployment: { environment: 'test', portClass: 'web', databaseRef: 'objet-test', migration, portableImage: false }
    });

    assert.equal((await queue(fallbackSha)).status, 201);
    const fallback = store.claimBuild()!;
    assert.equal(fallback.serviceId, service.id);
    assert.equal(fallback.plan?.settings?.databaseRef, 'objet-test');
    assert.deepEqual(fallback.plan?.settings?.migration, migration);
    assert.deepEqual(store.getService(service.id).deployment?.migration, migration);
    store.finishBuild(fallback.id, { error: 'fixture ends before runtime' });

    await writeFile(join(source, 'dama.json'), JSON.stringify({ version: 1, services: [{
      name: 'web', language: 'typescript', portClass: 'web', routes: { test: 'test', release: '' }
    }] }));
    await runGit(source, 'add', 'dama.json');
    assert.equal((await queue(await commit('Explicit project configuration'))).status, 201);
    const explicit = store.claimBuild()!;
    assert.equal(explicit.plan?.settings?.databaseRef, 'objet-test');
    assert.deepEqual(explicit.plan?.settings?.migration, []);
    assert.deepEqual(store.getService(service.id).deployment?.migration, []);
  });
});
