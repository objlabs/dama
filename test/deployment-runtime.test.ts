import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Release, ServiceInput } from '../src/types.js';
import { createStore } from '../src/store.js';
import { deployNext, restoreAtStartup, sampleHealth } from '../src/deploy-worker.js';
import { databaseRuntime, listDatabaseConnections, migrationVersion } from '../src/database-connections.js';
import { allocateHostPort } from '../src/deployment-ports.js';
import { nginxLocations } from '../src/routing.js';
import { nginxUpstreamsPath } from '../src/nginx-sites.js';

const commit = 'a'.repeat(40);
const image = 'sha256:' + 'b'.repeat(64);
const service: ServiceInput = {
  name: 'api-test', kind: 'app', language: 'typescript', sourcePath: '.', dockerfile: 'Dockerfile',
  buildContext: '.', containerPort: 8080, routeSegment: 'api-test', healthPath: '/health', watchPaths: [],
  deployment: { environment: 'test', portClass: 'api', databaseRef: '', migration: [], verification: ['node', 'verify.js'], portableImage: true }
};
const project = { name: 'application', kind: 'app' as const, repository: 'https://github.com/example/app', branch: 'main', domain: '' };

test('host port selection starts at each range maximum and retries descending on collisions', async () => {
  for (const [kind, expected] of [['web', 3999], ['api', 4999], ['db', 5999]] as const) {
    assert.equal(await allocateHostPort(kind, async () => true, async () => false), expected);
  }
  const attempts: number[] = [];
  assert.equal(await allocateHostPort('api', async port => {
    attempts.push(port);
    return port !== 4998;
  }, async port => port === 4999), 4997);
  assert.deepEqual(attempts, [4998, 4997]);
  assert.equal(await allocateHostPort('web', async () => true, async port => port > 3000), 3000);
  await assert.rejects(allocateHostPort('web', async () => true, async () => true), /3000–3999/);
});

test('release requires a verified test deployment for the same immutable image and retains migration evidence', () => {
  const store = createStore(':memory:');
  try {
    const p = store.createProject(project);
    const testing = store.createService(p.id, { ...service, deployment: { ...service.deployment!, serveAtRoot: true } });
    const release = store.createService(p.id, { ...service, name: 'api-release', routeSegment: 'api-release',
      deployment: { ...service.deployment!, environment: 'release', serveAtRoot: true } });
    assert.throws(() => store.enqueueBuild(release.id, commit), /검증된 test/);
    const testJob = store.enqueueBuild(testing.id, commit);
    const testPlan = store.claimBuild()?.plan;
    assert.ok(testPlan);
    assert.ok(testPlan.build.argv.includes('DAMA_BASE_PATH='));
    assert.ok(testPlan.run.argv.includes('DAMA_BASE_PATH='));
    assert.equal(testPlan.healthCheck.path, `/${p.id}/api-test/health`);
    store.recordEvidence(testJob.id, { image });
    store.finishBuild(testJob.id, { release: fixtureRelease(p.id, testJob.id, testing.routeSegment) });
    assert.throws(() => store.enqueueBuild(release.id, commit, testJob.id), /검증된 test/);

    const verifiedJob = store.enqueueBuild(testing.id, commit);
    assert.ok(store.claimBuild());
    store.recordEvidence(verifiedJob.id, { image, verifiedAt: '2026-11-25T00:00:00.000Z' });
    store.finishBuild(verifiedJob.id, { release: fixtureRelease(p.id, verifiedJob.id, testing.routeSegment) });
    assert.throws(() => store.enqueueBuild(release.id, 'c'.repeat(40), verifiedJob.id), /검증된 test/);
    const releaseJob = store.enqueueBuild(release.id, commit, verifiedJob.id);
    assert.deepEqual(store.claimBuild()?.plan?.promotion, { jobId: verifiedJob.id, image });
    store.recordEvidence(releaseJob.id, { image, migrationVersion: '0014', migratedAt: '2026-11-25T00:00:00.000Z' });
    store.finishBuild(releaseJob.id, { error: '앱 상태 확인 실패' });
    assert.equal(store.snapshot().buildJobs.at(-1)?.evidence?.migrationVersion, '0014');
  } finally { store.close(); }
});

function fixtureRelease(projectId: string, deploymentId: string, routeSegment: string): Release {
  return { projectId, deploymentId, routeSegment, upstreamPort: 4091, container: 'previous', healthPath: '/health', image };
}

test('startup restores project ingress when reinstall retained the older environment file', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dama-upstream-reinstall-'));
  const store = createStore(':memory:');
  const originalPath = process.env.PATH;
  t.after(async () => {
    process.env.PATH = originalPath;
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const p = store.createProject(project);
  const app = store.createService(p.id, service);
  const job = store.enqueueBuild(app.id, commit);
  assert.ok(store.claimBuild());
  const release = { ...fixtureRelease(p.id, job.id, app.routeSegment), stripPrefix: true, projectIngress: true } as const;
  store.finishBuild(job.id, { release });
  const include = join(root, 'routes.conf');
  const upstreams = join(root, 'service-upstreams.conf');
  assert.equal(nginxUpstreamsPath(include), undefined);
  await writeFile(include, '# Managed by Dama deployment worker\n' + nginxLocations([release]) + '\n');
  await writeFile(upstreams, '');
  assert.equal(nginxUpstreamsPath(include), upstreams);
  const container = { Image: image, Config: { Labels: { 'team.objlabs.dama.deployment': job.id } },
    State: { Running: true }, NetworkSettings: { Ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '4091' }] } } };
  await writeFile(join(root, 'docker'), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(container)}'\n`, { mode: 0o700 });
  await writeFile(join(root, 'nginx'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  process.env.PATH = root + ':' + originalPath;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers: { 'X-Dama-Deployment': job.id } }));
  await restoreAtStartup(store, { include, upstreams: nginxUpstreamsPath(include), nginxConfig: join(root, 'nginx.conf'), probeOrigin: 'https://apps.example.test', dashboardPort: 3100 });
  assert.match(await readFile(upstreams, 'utf8'), new RegExp(`project:${p.id} 127\\.0\\.0\\.1:4091;`));
  const updatedRoutes = await readFile(include, 'utf8');
  assert.ok(updatedRoutes.includes('proxy_pass http://127.0.0.1:3100/downloads/$1;'));
  assert.ok(updatedRoutes.includes(nginxLocations([release])));
  assert.equal(store.activeReleases()[0].deploymentId, job.id);
  const config = { include, upstreams, nginxConfig: join(root, 'nginx.conf'), probeOrigin: 'https://apps.example.test', dashboardPort: 3100 };
  const docker = join(root, 'docker');
  const original = await readFile(docker, 'utf8');
  await writeFile(docker, '#!/bin/sh\nexit 1\n');
  await assert.rejects(restoreAtStartup(store, config));
  assert.equal(await readFile(include, 'utf8'), updatedRoutes);
  await writeFile(docker, original.replace('"Running":true', '"Running":false'));
  await restoreAtStartup(store, config);
  assert.equal(store.activeReleases()[0].offline, true);
  assert.ok(!(await readFile(include, 'utf8')).includes('127.0.0.1:4091'));
  assert.ok(!(await readFile(upstreams, 'utf8')).includes('127.0.0.1:4091'));
  assert.equal(store.snapshot().buildJobs[0].hostPort, null);
  assert.equal(store.snapshot().buildJobs[0].health, 'failed');
  const nginx = join(root, 'nginx');
  await writeFile(nginx, '#!/bin/sh\nexit 1\n');
  await restoreAtStartup(store, config, 'retry');
  await writeFile(nginx, '#!/bin/sh\nexit 0\n');
  await writeFile(docker, original);
  await restoreAtStartup(store, config, 'retry');
  assert.equal(store.snapshot().buildJobs[0].hostPort, 4091);
  assert.equal(store.activeReleases()[0].offline, false);
  assert.equal(await readFile(include, 'utf8'), updatedRoutes);
});

test('migration uses a separate role and a failure keeps the live route and skips app startup', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dama-runtime-'));
  const store = createStore(':memory:');
  const priorPath = process.env.PATH;
  const priorConnections = process.env.DAMA_DB_CONNECTIONS;
  t.after(async () => {
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    if (priorConnections === undefined) delete process.env.DAMA_DB_CONNECTIONS; else process.env.DAMA_DB_CONNECTIONS = priorConnections;
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  const bin = join(root, 'bin');
  await mkdir(bin);
  const include = join(root, 'routes.conf');
  const trace = join(root, 'migration-ran');
  await writeFile(join(bin, 'nginx'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(bin, 'docker'), `#!/bin/sh
case "$1" in
  image) printf '%s\\n' '${image}';;
  run)
    case "$DATABASE_URL" in
      postgresql://migrator:*) printf '%s\\n' migration > '${trace}';;
      *) exit 90;;
    esac
    printf '%s\\n' 'private-migration-error' >&2
    exit 1;;
  ps) ;;
  *) exit 91;;
esac
`, { mode: 0o700 });
  process.env.PATH = bin + ':' + priorPath;
  const connections = join(root, 'connections.json');
  process.env.DAMA_DB_CONNECTIONS = connections;
  await writeFile(connections, JSON.stringify([{ id: 'app-release', environment: 'release', runtimeEnv: 'runtime.env', migrationEnv: 'migration.env' }]));
  await writeFile(join(root, 'runtime.env'), 'DATABASE_URL=postgresql://app:fake-runtime@postgres/app\n', { mode: 0o600 });
  await writeFile(join(root, 'migration.env'), 'DATABASE_URL=postgresql://migrator:fake-migrate@postgres/app\n', { mode: 0o600 });
  assert.deepEqual(await listDatabaseConnections(), [{ id: 'app-release', environment: 'release' }]);
  await assert.rejects(databaseRuntime('app-release', 'test', true), /배포 환경/);
  assert.equal(migrationVersion('done\nDAMA_MIGRATION_VERSION=0014\n'), '0014');
  assert.throws(() => migrationVersion('DAMA_MIGRATION_VERSION=one\nDAMA_MIGRATION_VERSION=two'));

  const p = store.createProject(project);
  const testing = store.createService(p.id, service);
  const release = store.createService(p.id, { ...service, name: 'api-release', routeSegment: 'api-release',
    deployment: { ...service.deployment!, environment: 'release', databaseRef: 'app-release', migration: ['/app/migrate'] } });
  const testJob = store.enqueueBuild(testing.id, commit);
  store.claimBuild();
  store.recordEvidence(testJob.id, { image, verifiedAt: '2026-11-25T00:00:00.000Z' });
  const testRoute = fixtureRelease(p.id, testJob.id, testing.routeSegment);
  store.finishBuild(testJob.id, { release: testRoute });
  const liveJob = store.enqueueBuild(release.id, commit, testJob.id);
  store.claimBuild();
  store.finishBuild(liveJob.id, { release: fixtureRelease(p.id, liveJob.id, release.routeSegment) });
  const content = '# Managed by Dama deployment worker\n' + nginxLocations(store.activeReleases()) + '\n';
  await writeFile(include, content);
  const job = store.enqueueBuild(release.id, commit, testJob.id);
  await assert.rejects(deployNext(store, { include, nginxConfig: join(root, 'nginx.conf'), probeOrigin: 'http://127.0.0.1' }),
    error => error instanceof Error && /마이그레이션이 실패/.test(error.message) && !error.message.includes('private-migration-error'));
  assert.equal(await readFile(trace, 'utf8'), 'migration\n');
  assert.equal(await readFile(include, 'utf8'), content);
  const failed = store.snapshot().buildJobs.find(item => item.id === job.id);
  assert.equal(failed?.status, 'failed');
  assert.equal(failed?.evidence?.image, image);
  assert.ok(store.activeReleases().some(item => item.deploymentId === liveJob.id));
  assert.equal(store.snapshot().buildJobs.find(item => item.id === liveJob.id)?.hostPort, 4091);

  await t.test('root-mounted images deploy with an inferred port and persisted upstream path', async t => {
    const published = join(root, 'published-port');
    const reportedState = join(root, 'container-state');
    const upstreams = join(root, 'service-upstreams.conf');
    const failReload = join(root, 'fail-reload');
    await writeFile(upstreams, '');
    await writeFile(reportedState, 'running 0');
    await writeFile(join(bin, 'docker'), `#!/bin/sh
case "$1" in
  image)
    case "$4" in
      *ExposedPorts*) printf '%s\\n' '{"3003/tcp":{}}' 'PORT=3003';;
      *) printf '%s\\n' '${image}';;
    esac;;
  run)
    for arg do
      case "$arg" in 127.0.0.1:*:3003/tcp) printf '%s\\n' "${'${arg%:3003/tcp}'}" > '${published}';; esac
    done
    test -s '${published}';;
  port) cat '${published}';;
  inspect) cat '${reportedState}';;
  stop) ;;
  ps) ;;
  *) exit 91;;
esac
`, { mode: 0o700 });
    store.updateService(release.id, { ...release, containerPort: 0, healthPath: '',
      deployment: { ...release.deployment!, migration: [] } });
    const next = store.enqueueBuild(release.id, commit, testJob.id);
    const expectedPath = `/${p.id}/${release.routeSegment}/healthz`;
    const seen: string[] = [];
    const now = Date.now;
    let httpFailure = false;
    let clockOffset = 0;
    t.mock.method(Date, 'now', () => now() + clockOffset);
    t.mock.method(globalThis, 'fetch', async (input: string) => {
      const request = new URL(input);
      seen.push(request.pathname);
      if (httpFailure) {
        clockOffset = 31_000;
        return new Response('private application response', { status: 503 });
      }
      if (request.port === '8810') {
        const deploymentId = request.pathname === expectedPath ? next.id : testJob.id;
        return new Response(null, { status: 200, headers: { 'X-Dama-Deployment': deploymentId } });
      }
      return new Response(null, { status: request.pathname === '/healthz' ? 200 : 404 });
    });
    const config = { include, upstreams, nginxConfig: join(root, 'nginx.conf'), probeOrigin: 'http://127.0.0.1:8810' };
    assert.equal(await deployNext(store, config), true);
    const active = store.activeReleases().find(item => item.serviceId === release.id)!;
    assert.equal(active.healthPath, expectedPath);
    assert.equal(active.upstreamHealthPath, '/healthz');
    assert.equal(active.stripPrefix, true);
    assert.ok(seen.includes('/healthz'));
    assert.match(await readFile(include, 'utf8'), new RegExp(`proxy_pass http://127\\.0\\.0\\.1:${active.upstreamPort}/;`));
    const deployedRoutes = await readFile(include, 'utf8');
    const deployedUpstreams = await readFile(upstreams, 'utf8');
    assert.equal(deployedUpstreams, `# Managed by Dama deployment worker\n    ${release.id} 127.0.0.1:${active.upstreamPort};\n`);
    const site = { domain: 'app.example.test', target: `service:${release.id}`, tls: 'http', port: 0, root: true } as const;
    store.applyNginxSites([site], false);

    await writeFile(join(bin, 'nginx'), `#!/bin/sh
if [ "$3" = "-s" ] && [ -f '${failReload}' ]; then
  rm '${failReload}'
  exit 1
fi
`, { mode: 0o700 });
    await writeFile(failReload, '');
    const failedReload = store.enqueueBuild(release.id, commit, testJob.id);
    await assert.rejects(deployNext(store, config));
    assert.equal(await readFile(include, 'utf8'), deployedRoutes);
    assert.equal(await readFile(upstreams, 'utf8'), deployedUpstreams);
    assert.equal(store.snapshot().buildJobs.find(job => job.id === failedReload.id)?.status, 'failed');

    await writeFile(reportedState, 'exited 78');
    const stopped = store.enqueueBuild(release.id, commit, testJob.id);
    await assert.rejects(deployNext(store, config), /종료 코드 78/);
    assert.match(store.snapshot().buildJobs.find(item => item.id === stopped.id)?.error ?? '', /종료 코드 78/);

    await writeFile(reportedState, 'running 0');
    httpFailure = true;
    const unready = store.enqueueBuild(release.id, commit, testJob.id);
    await assert.rejects(deployNext(store, config), /HTTP 503/);
    const diagnostic = store.snapshot().buildJobs.find(item => item.id === unready.id)?.error ?? '';
    assert.match(diagnostic, /앱은 응답했지만.*\/health HTTP 503/);
    assert.doesNotMatch(diagnostic, /private application response/);
    assert.equal(await readFile(include, 'utf8'), deployedRoutes);
    assert.equal(await readFile(upstreams, 'utf8'), deployedUpstreams);
    assert.ok(store.activeReleases().some(item => item.deploymentId === next.id));
  });
});

test('shared resources reuse durable credentials and reject another project or environment', () => {
  const store = createStore(':memory:');
  try {
    const p = store.createProject(project);
    const other = store.createProject({ ...project, name: 'another-project' });
    const early = store.ensureSharedResource(p.id, 'test', 'postgres');
    assert.equal(early.resource.ready, false);
    assert.throws(() => store.sharedResourceBinding(early.resource.id, p.id, 'test', 'postgres'), /준비된/);
    assert.equal(store.finishSharedResource(early.resource.id).ready, true);
    const again = store.ensureSharedResource(p.id, 'test', 'postgres');
    assert.equal(early.resource.id, again.resource.id);
    assert.deepEqual(early.secret, again.secret);
    assert.equal(store.listSharedResources().length, 1);
    assert.doesNotMatch(JSON.stringify(store.listSharedResources()), new RegExp(early.secret[0]));
    assert.throws(() => store.sharedResourceBinding(early.resource.id, other.id, 'test', 'postgres'), /현재 프로젝트/);
    assert.throws(() => store.sharedResourceBinding(early.resource.id, p.id, 'release', 'postgres'), /현재 프로젝트/);
    assert.throws(() => store.remove('projects', p.id), /공용 자원/);
  } finally { store.close(); }
});

test('live health is separate from deployment history and only transitions append events', async t => {
  const store = createStore(':memory:');
  t.after(()=>store.close());
  const p = store.createProject(project);
  const app = store.createService(p.id, service);
  const job = store.enqueueBuild(app.id,commit);
  assert.throws(()=>store.changeRepository(p.id,'','main'), /배포/);
  store.claimBuild();
  store.finishBuild(job.id,{release:fixtureRelease(p.id,job.id,app.routeSegment)});
  let status=200;
  let marker=job.id;
  t.mock.method(globalThis,'fetch',async()=>new Response(null,{status,headers:{'X-Dama-Deployment':marker}}));
  const poll=()=>sampleHealth(store,'https://example.com');
  await poll();
  const count=store.snapshot().events.length;
  await poll();
  assert.equal(store.snapshot().events.length,count);
  status=503;
  await poll();
  assert.equal(store.snapshot().buildJobs[0].health,'failed');
  assert.equal(store.snapshot().buildJobs[0].active,1);
  marker='another-release';
  await poll();
  assert.equal(store.snapshot().buildJobs[0].health,'unknown');
  marker=job.id;
  status=200;
  await poll();
  assert.equal(store.snapshot().buildJobs[0].health,'ok');
  assert.equal(store.snapshot().events.length,count+3);
});

test('rollback queues a pinned image for the same independent service and rejects stateful or stale requests', t => {
  const store=createStore(':memory:');
  t.after(()=>store.close());
  const p=store.createProject(project);
  const app=store.createService(p.id,{...service,deployment:{portClass:'api',environment:'dev',databaseRef:'',migration:[],portableImage:false}});
  const deploy=(sha:string)=>{
    const job=store.enqueueBuild(app.id,sha);
    store.claimBuild();
    store.finishBuild(job.id,{release:fixtureRelease(p.id,job.id,app.routeSegment)});
    return job.id;
  };
  const old=deploy(commit), active=deploy('b'.repeat(40));
  assert.throws(()=>store.enqueueRollback(active,old));
  store.updateService(app.id,{...service,deployment:{...service.deployment!,databaseRef:'db'}});
  assert.throws(()=>store.enqueueRollback(old,active));
  store.updateService(app.id,{...service,deployment:{environment:'dev',portClass:'api',databaseRef:'',migration:[],portableImage:false}});
  store.enqueueRollback(old,active);
  assert.throws(()=>store.enqueueRollback(old,active));
  assert.equal(store.claimBuild()?.plan?.rollback?.image,image);
  assert.equal(store.activeReleases()[0].deploymentId,active);
});

test('retired container cleanup rechecks ownership, age, mounts and deployment status before removal', async t => {
  const {previewCleanup,cleanRetired} = await import('../src/storage.js');
  const store=createStore(':memory:');
  const dir=await mkdtemp(join(tmpdir(),'dama-cleanup-'));
  const original=process.env.PATH;
  t.after(async()=>{ process.env.PATH=original; store.close(); await rm(dir,{recursive:true,force:true}); });
  const p=store.createProject(project);
  const app=store.createService(p.id,service);
  const deploy=(sha:string)=>{
    const job=store.enqueueBuild(app.id,sha);
    store.claimBuild();
    store.finishBuild(job.id,{release:{...fixtureRelease(p.id,job.id,app.routeSegment),container:'dama-release-'+job.id}});
    return job.id;
  };
  const old=deploy(commit), prior=deploy('b'.repeat(40)), active=deploy('c'.repeat(40));
  assert.equal(store.retiredContainer(active),undefined);
  assert.equal(store.retiredContainer(prior),undefined);
  assert.equal(store.retiredContainer(old)?.serviceId,app.id);
  assert.equal(store.claimCleanup(),false);
  store.setCleanup(true);
  assert.equal(store.claimCleanup(),true);
  assert.equal(store.claimCleanup(),false);
  const id='d'.repeat(64);
  const fake=async(mounts=0,finished='2020-01-01T00:00:00Z',owner=app.id)=>writeFile(join(dir,'docker'),`#!/bin/sh
case "$2" in
 ls) echo '${id}';;
 inspect) echo '/dama-release-${old}|exited|${finished}|${image}|${mounts}|512|${old}|${owner}';;
 rm) echo "$@" >> '${dir}/calls';;
 *) exit 1;;
esac
`,{mode:0o700});
  await fake();
  process.env.PATH=dir;
  assert.equal((await previewCleanup(store))[0].bytes,512);
  await fake(1);
  assert.equal((await cleanRetired(store,[id])).skipped,1);
  await fake(0,new Date().toISOString());
  assert.equal((await previewCleanup(store)).length,0);
  await fake(0,undefined,'other');
  assert.equal((await previewCleanup(store)).length,0);
  await fake();
  const pending=store.enqueueBuild(app.id,'d'.repeat(40));
  assert.equal((await cleanRetired(store,[id])).skipped,1);
  store.cancelBuild(pending.id);
  assert.equal((await cleanRetired(store,[id])).removed,1);
  assert.equal((await readFile(join(dir,'calls'),'utf8')).trim(),'container rm '+id);
});
