import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deploymentPlan } from './deployment-plan.js';
import { installerDownloadsLocation, nginxLocations, serviceAddress } from './routing.js';
import { nginxUpstreamBinding, rootSiteRelease } from './nginx-sites.js';
import type { Store } from './store.js';
import type { ClaimedBuild, DeploymentPlan, Release, BuildEvidence } from './types.js';
import { commitSha } from './validation.js';
import { fetchGitRevision } from './git-auth.js';
import { requireLocalForgejo } from './forgejo.js';
import { allocateHostPort } from './deployment-ports.js';
import { databaseRuntime, migrationVersion } from './database-connections.js';
import { sharedRuntime } from './shared-environment.js';
import { BuildConfigurationError, generatedDockerfile } from './generated-dockerfile.js';

const exec = promisify(execFile);
const includeHeader = '# Managed by Dama deployment worker\n';
export interface WorkerConfig { include: string; upstreams?: string; nginxConfig: string; probeOrigin: string; dashboardPort?: number }
type ActiveRelease = ReturnType<Store['activeReleases']>[number];

async function command(file: string, args: string[], cwd?: string, timeout = 30_000, env?: Record<string, string>): Promise<string> {
  const { stdout } = await exec(file, args, {
    cwd, timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env }
  });
  return stdout.trim();
}

export async function waitForDeploymentDependencies(config: WorkerConfig, stopping: () => boolean): Promise<boolean> {
  let lastWaitingFor = '';
  while (!stopping()) {
    let waitingFor = 'Docker';
    try {
      await command('docker', ['info', '--format', '{{.ServerVersion}}'], undefined, 5000);
      waitingFor = 'Nginx';
      const response = await fetch(config.probeOrigin, {
        method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2000)
      });
      // An empty deployment host can return 404. Any HTTP response confirms it is listening.
      await response.body?.cancel();
      return !stopping();
    } catch {
      if (waitingFor !== lastWaitingFor) {
        console.log(`${waitingFor} 준비를 기다리는 중입니다.`);
        lastWaitingFor = waitingFor;
      }
    }
    if (!stopping()) await delay(2000);
  }
  return false;
}

async function withinCheckout(root: string, path: string, directory: boolean): Promise<void> {
  const target = await realpath(join(root, path));
  const rel = relative(root, target);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new Error('빌드 경로가 체크아웃 디렉터리 밖을 가리킵니다.');
  }
  const info = await stat(target);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new Error('빌드 경로 유형이 올바르지 않습니다.');
}

async function waitForHttp(origin: string, path: string, timeout: number, deploymentId?: string, expectAbsent = false): Promise<void> {
  const end = Date.now() + timeout;
  do {
    try {
      const response = await fetch(origin + path, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, end - Date.now()))),
        redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }
      });
      await response.body?.cancel();
      const marker = response.headers.get('X-Dama-Deployment');
      if (expectAbsent ? marker !== deploymentId : response.ok && (!deploymentId || marker === deploymentId)) return;
    } catch {
      // The application or newly loaded Nginx worker may still be starting.
    }
    if (Date.now() < end) await delay(250);
  } while (Date.now() < end);
  throw new Error(deploymentId ? 'Nginx에서 새 배포의 정상 응답을 확인하지 못했습니다.' : '컨테이너 상태 확인 시간이 초과되었습니다.');
}

class DeploymentRuntimeError extends Error {}

async function ensureProjectNetwork(projectId: string, environment: string): Promise<string> {
  const network = `dama-project-${projectId}-${environment}`;
  const owner = 'team.objlabs.dama.project-network';
  const existing = await command('docker', ['network', 'ls', '--filter', `name=^${network}$`, '--format', '{{.ID}}']);
  if (!existing) await command('docker', ['network', 'create', '--label', `${owner}=${network}`, network]);
  const label = await command('docker', ['network', 'inspect', '--format', `{{index .Labels "${owner}"}}`, network]);
  if (label !== network) throw new DeploymentRuntimeError('Dama가 관리하는 프로젝트 네트워크를 확인할 수 없습니다.');
  return network;
}

async function containerState(container: string): Promise<{ state: string; exitCode: string; health?: string } | undefined> {
  const output = await command('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}{{if .State.Health}} {{.State.Health.Status}}{{end}}', container], undefined, 2000)
    .catch(() => '');
  const match = /^(created|running|paused|restarting|removing|exited|dead) (\d{1,5})(?: (starting|healthy|unhealthy))?$/.exec(output);
  return match ? { state: match[1], exitCode: match[2], health: match[3] } : undefined;
}

function stoppedContainer(state: Awaited<ReturnType<typeof containerState>>): string | undefined {
  return state && (state.state === 'exited' || state.state === 'dead')
    ? `앱 컨테이너가 종료되었습니다 (종료 코드 ${state.exitCode}). 앱의 시작 명령과 필수 연결 설정을 확인하세요.`
    : undefined;
}

async function discoverImagePort(image: string): Promise<string> {
  const output = await command('docker', ['image', 'inspect', '--format',
    '{{json .Config.ExposedPorts}}{{println}}{{range .Config.Env}}{{if eq (index (split . "=") 0) "PORT"}}{{println .}}{{end}}{{end}}', image])
    .catch(() => { throw new DeploymentRuntimeError('Docker 이미지에서 포트 설정을 읽을 수 없습니다.'); });
  const [exposed, ...variables] = output.split(/\r?\n/);
  const configured = variables.map(line => /^PORT=([1-9][0-9]{0,4})$/.exec(line)?.[1])
    .find(port => port && Number(port) <= 65535);
  if (configured) return `${configured}/tcp`;
  const ports = Object.keys(JSON.parse(exposed) ?? {})
    .filter(port => /^[1-9][0-9]{0,4}\/tcp$/.test(port) && Number(port.split('/')[0]) <= 65535);
  if (ports.length === 1) return ports[0];
  throw new DeploymentRuntimeError(ports.length
    ? '이미지가 TCP 포트를 여러 개 공개합니다. 서비스의 컨테이너 내부 포트를 선택하세요.'
    : '이미지의 PORT 또는 EXPOSE에서 포트를 찾지 못했습니다. 서비스의 컨테이너 내부 포트를 입력하세요.');
}

async function discoverAppRoute(origin: string, plan: DeploymentPlan, container: string): Promise<Pick<Release, 'healthPath' | 'upstreamHealthPath' | 'stripPrefix'>> {
  const end = Date.now() + plan.healthCheck.timeoutSeconds * 1000;
  const paths = plan.healthCheck.detectPath ? ['/health', '/healthz', '/readyz', '/health/ready'] : [plan.healthCheck.path.slice(plan.basePath.length)];
  const responses = new Map<string, number>();
  let nextInspect = 0;
  let state: Awaited<ReturnType<typeof containerState>>;
  const status = async (path: string) => {
    if (Date.now() >= end) return 0;
    try {
      const response = await fetch(origin + path, {
        signal: AbortSignal.timeout(Math.min(2000, Math.max(1, end - Date.now()))),
        redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }
      });
      await response.body?.cancel();
      responses.set(path, response.status);
      return response.status;
    } catch {
      responses.set(path, 0);
      return 0;
    }
  };
  while (Date.now() < end) {
    if (Date.now() >= nextInspect) {
      state = await containerState(container);
      const stopped = stoppedContainer(state);
      if (stopped) throw new DeploymentRuntimeError(stopped);
      nextInspect = Date.now() + 2000;
    }
    for (const path of state?.health && state.health !== 'healthy' ? [] : paths) {
      const healthPath = plan.basePath + path;
      const prefixed = plan.settings?.serveAtRoot ? undefined : await status(healthPath);
      if (prefixed !== undefined && prefixed >= 200 && prefixed < 300) return { healthPath };
      if (prefixed === undefined || prefixed === 404) {
        const plain = await status(path);
        if (plain >= 200 && plain < 300) return { healthPath, stripPrefix: true, upstreamHealthPath: path };
      }
    }
    if (Date.now() < end) await delay(250);
  }
  state = await containerState(container);
  const stopped = stoppedContainer(state);
  if (stopped) throw new DeploymentRuntimeError(stopped);
  const details = [...responses].map(([path, code]) => `${path} ${code ? `HTTP ${code}` : '응답 없음'}`).join(' · ');
  const summary = state?.health && state.health !== 'healthy' ? `Docker 상태 확인을 통과하지 못했습니다 (${state.health}).` : state?.state === 'restarting'
    ? `앱 컨테이너가 재시작을 반복하고 있습니다 (최근 종료 코드 ${state.exitCode}).`
    : [...responses.values()].some(Boolean)
      ? '앱은 응답했지만 상태 확인에서 HTTP 2xx를 받지 못했습니다.'
      : '앱에서 HTTP 응답을 받지 못했습니다. 내부 포트와 0.0.0.0 수신 설정을 확인하세요.';
  throw new DeploymentRuntimeError(`${summary} ${details}`.trim());
}

function includeText(releases: Release[], dashboardPort?: number): string {
  const downloads = dashboardPort === undefined ? '' : installerDownloadsLocation(dashboardPort) + '\n';
  return includeHeader + downloads + nginxLocations(releases) + (releases.length ? '\n' : '');
}

function upstreamsText(releases: ActiveRelease[]): string {
  return includeHeader + releases.filter(release => release.stripPrefix).map(({ serviceId, upstreamPort }) => {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(serviceId)) throw new Error('서비스 ID가 올바르지 않습니다.');
    return nginxUpstreamBinding(`service:${serviceId}`, upstreamPort) + '\n';
  }).join('') + releases.filter(release => release.projectIngress && release.stripPrefix).map(({ projectId, upstreamPort }) =>
    nginxUpstreamBinding(`project:${projectId}`, upstreamPort) + '\n').join('');
}

async function readInclude(path: string): Promise<string> {
  if (!(await lstat(path)).isFile()) throw new Error('Dama include는 일반 파일이어야 합니다.');
  return readFile(path, 'utf8');
}

async function writeInclude(path: string, content: string): Promise<void> {
  const staging = join(dirname(path), `.dama-${randomUUID()}.tmp`);
  try {
    await writeFile(staging, content, { flag: 'wx', mode: 0o644 });
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}

function routeFiles(config: WorkerConfig, releases: ActiveRelease[]) {
  releases = releases.filter(route => !route.offline);
  const files = [{ path: config.include, content: includeText(releases, config.dashboardPort) }];
  if (config.upstreams) files.push({ path: config.upstreams, content: upstreamsText(releases) });
  return files;
}

async function nginx(config: WorkerConfig, reload: boolean): Promise<void> {
  await command('nginx', ['-c', config.nginxConfig, '-t']);
  if (reload) await command('nginx', ['-c', config.nginxConfig, '-s', 'reload']);
}

function savedPlan(store: Store, job: ClaimedBuild): DeploymentPlan {
  if (job.plan) return job.plan;
  const service = store.getService(job.serviceId);
  const plan = deploymentPlan(store.getProject(service.projectId), service);
  // v3 stored build settings but no runtime settings. Refuse a stale build configuration.
  const withoutTag = (args: string[]) => args.filter((_, index) => index !== args.indexOf('--tag') + 1);
  if (JSON.stringify(withoutTag(plan.build.argv)) !== JSON.stringify(withoutTag(job.build.argv))) {
    throw new Error('서비스 빌드 설정이 변경되었습니다. 현재 설정으로 작업을 다시 등록하세요.');
  }
  return plan;
}

async function removeCandidate(id: string): Promise<void> {
  const owned = await command('docker', ['ps', '-aq', '--filter', `label=team.objlabs.dama.deployment=${id}`]);
  if (!owned) return;
  await command('docker', ['rm', '-f', ...owned.split(/\s+/)]);
}

async function probeHealth(release: ActiveRelease, origin: string) {
  if (release.offline) return 'failed';
  try {
    const response = await fetch(origin + release.healthPath, {
      signal: AbortSignal.timeout(3000), redirect: 'manual', headers: { 'Cache-Control': 'no-cache' }
    });
    await response.body?.cancel();
    if (response.headers.get('X-Dama-Deployment') === release.deploymentId) return response.ok ? 'ok' : 'failed';
  } catch { /* A network failure cannot establish application health. */ }
  return 'unknown';
}

export async function sampleHealth(store: Store, origin: string) {
  const releases = store.activeReleases();
  const healthy = new Set<string>();
  for (let i = 0; i < releases.length; i += 5) {
    await Promise.all(releases.slice(i, i + 5).map(async release => {
      const status = await probeHealth(release, origin);
      store.recordHealth(release.deploymentId, status);
      if (status === 'ok') healthy.add(release.deploymentId);
    }));
  }
  return healthy;
}

export async function deployNext(store: Store, config: WorkerConfig): Promise<boolean> {
  const job = store.claimBuild();
  if (!job) return false;
  const groupId = job.projectDeploymentId;
  const staged = groupId ? store.stagedProjectReleases(groupId) : [];

  const log = (message: string) => console.log(`[${job.id}] ${message}`);
  let checkout: string | undefined;
  let before: { path: string; content: string }[] = [];
  let installed = false;
  let attemptedRun = false;
  let healthy = new Set<string>();
  let candidates: ActiveRelease[] = staged;
  let phase = '배포 설정';
  const enter = (step: string) => {
    phase = step;
    store.recordPhase(job.id, step);
  };
  try {
    const plan = savedPlan(store, job);
    const routes = store.activeReleases();
    before = await Promise.all(routeFiles(config, routes).map(async ({ path, content }) => {
      const current = await readInclude(path);
      const legacy = config.dashboardPort !== undefined && path === config.include ? includeText(routes.filter(route => !route.offline)) : content;
      if (current !== content && current !== legacy && !(legacy === includeHeader && current === '')) {
        throw new Error('Dama include가 데이터베이스의 활성 배포와 일치하지 않습니다.');
      }
      return { path, content: current };
    }));
    // Validate the existing server before building. This also checks certificate access.
    await nginx(config, false);
    const sha = commitSha(job.commitSha);
    const repo = new URL(job.source.repository);
    if (!['http:', 'https:'].includes(repo.protocol) || repo.username || repo.password) throw new Error('HTTP(S) Git 저장소가 필요합니다.');
    const replacing = new Set([...staged.map(route => route.serviceId), job.serviceId]);
    const existing = routes.filter(route => !replacing.has(route.serviceId));
    nginxLocations([...existing, ...staged, { ...plan.nginxRoute, upstreamPort: 1024 }]);

    let image: string;
    if (plan.rollback) {
      enter('복구 이미지 확인');
      if (!routes.some(r => r.serviceId === job.serviceId && r.deploymentId === plan.rollback!.replaces))
        throw new DeploymentRuntimeError('현재 운영 버전이 변경되었습니다. 복구할 버전을 다시 선택하세요.');
      image = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', plan.rollback.image]).catch(() => '');
      if (image !== plan.rollback.image) throw new DeploymentRuntimeError('기존 이미지가 없어 복구할 수 없습니다.');
    } else if (plan.promotion) {
      enter('test 이미지 확인');
      image = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', plan.promotion.image]);
      if (image !== plan.promotion.image) throw new Error('test에서 검증한 이미지가 없습니다.');
    } else {
      enter('Git 체크아웃');
      log(phase);
      checkout = await realpath(await mkdtemp(join(tmpdir(), 'dama-build-')));
      await command('git', ['init', '--quiet', '--template='], checkout);
      const auth = store.getGitAuth(plan.projectId, repo.href);
      await fetchGitRevision(repo.href, sha, job.source.branch, checkout, auth, await requireLocalForgejo(store, repo.href));
      await command('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', sha], checkout);
      await rm(join(checkout, '.git'), { recursive: true });
      const buildArgs = plan.build.argv.slice(1);
      enter('빌드 설정 확인');
      const fileArg = buildArgs.indexOf('--file') + 1;
      try {
        await withinCheckout(checkout, buildArgs[fileArg], false);
      } catch (error) {
        if (buildArgs[fileArg] !== 'Dockerfile' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        await withinCheckout(checkout, plan.source.sourcePath, true);
        const source = join(checkout, plan.source.sourcePath);
        const localDockerfile = join(plan.source.sourcePath, 'Dockerfile');
        try {
          await withinCheckout(checkout, localDockerfile, false);
          buildArgs[fileArg] = localDockerfile;
        } catch (missing) {
          if ((missing as NodeJS.ErrnoException).code !== 'ENOENT') throw missing;
          const { recipe, ignore } = await generatedDockerfile(source);
          const staging = await mkdtemp(join(checkout, '.dama-build-recipe-'));
          buildArgs[fileArg] = join(staging, 'Dockerfile');
          buildArgs[buildArgs.length - 1] = source;
          await writeFile(buildArgs[fileArg], recipe, { flag: 'wx' });
          await writeFile(buildArgs[fileArg] + '.dockerignore', ignore, { flag: 'wx' });
          log('소스 설정으로 임시 Dockerfile 생성');
        }
      }
      const context = buildArgs.at(-1)!;
      if (!isAbsolute(context)) await withinCheckout(checkout, context, true);
      if (plan.execution) {
        const configured = Object.entries(plan.execution.buildArgs).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]);
        buildArgs.splice(buildArgs.length - 1, 0, ...configured);
      }

      enter('Docker 빌드');
      log(phase);
      await command('docker', buildArgs, checkout, 900_000);
      const tag = buildArgs[buildArgs.indexOf('--tag') + 1];
      image = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]);
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('빌드한 이미지 ID를 확인할 수 없습니다.');
    const evidence: BuildEvidence = { image };
    store.recordEvidence(job.id, evidence);

    const settings = plan.settings;
    enter('PostgreSQL 연결 확인');
    const dbRef = settings?.databaseRef;
    const managed = dbRef && settings
      ? sharedRuntime(store, dbRef, plan.projectId, settings.environment, 'postgres') : undefined;
    const database = managed?.database ?? (dbRef && settings
      ? await databaseRuntime(dbRef, settings.environment, settings.migration.length > 0) : undefined);
    enter('앱 환경 변수 확인');
    const runtimeEnv: Record<string, string> = { ...plan.execution?.environment,
      ...store.runtimeVariables(plan.projectId, settings?.environment ?? 'dev'), ...(database ? { DATABASE_URL: database.runtimeUrl } : {}) };
    if (settings) {
      for (const [ref, kind] of [[settings.storageRef, 'minio'], [settings.redisRef, 'redis']] as const) {
        if (!ref) continue;
        enter(kind === 'minio' ? 'MinIO 연결 확인' : 'Redis 연결 확인');
        const binding = sharedRuntime(store, ref, plan.projectId, settings.environment, kind);
        if (!binding?.variables) throw new Error('선택한 공용 자원 연결을 찾지 못했습니다.');
        Object.assign(runtimeEnv, binding.variables);
      }
    }
    const network = database?.network ?? (settings && (settings.storageRef || settings.redisRef) ? `dama-db-${settings.environment}` : undefined);
    const projectLinks = groupId ? plan.execution?.projectNetwork : undefined;
    let projectNetwork: string | undefined;
    if (projectLinks && settings) {
      enter('프로젝트 내부 연결');
      projectNetwork = await ensureProjectNetwork(plan.projectId, settings.environment);
      const dependencies = projectLinks.dependencies.map(name => {
        const dependency = staged.find(release => release.name === name);
        if (!dependency?.containerPort) throw new DeploymentRuntimeError(`${name} 서비스의 내부 주소를 확인할 수 없습니다.`);
        return dependency;
      });
      if (dependencies.length === 1 && !Object.hasOwn(runtimeEnv, 'API_INTERNAL_URL')) {
        const dependency = dependencies[0];
        const path = dependency.stripPrefix ? '' : serviceAddress(dependency.projectId, dependency.routeSegment).basePath;
        runtimeEnv.API_INTERNAL_URL = `http://${dependency.container}:${dependency.containerPort}${path}`;
      }
    }
    const environmentArgs = (values: Record<string, string>) => Object.keys(values).flatMap(key => ['--env', key]);
    const label = `team.objlabs.dama.deployment=${job.id}`;
    const oneOff = async (name: string, args: string[], values: Record<string, string>): Promise<string> => {
      const [entrypoint, ...parameters] = args;
      return command('docker', ['run', '--rm', '--name', `dama-${name}-${job.id}`, '--label', label,
        ...(network ? ['--network', network] : []), ...environmentArgs(values),
        '--env', `DAMA_ENVIRONMENT=${settings?.environment ?? 'dev'}`, '--env', 'DATABASE_RUN_MIGRATIONS=false',
        '--entrypoint', entrypoint, image, ...parameters], undefined, 900_000, values);
    };
    if (settings?.migration.length && database?.migrationUrl) {
      enter('DB 마이그레이션');
      log(phase);
      attemptedRun = true;
      let output: string;
      try { output = await oneOff('migration', settings.migration, { DATABASE_URL: database.migrationUrl }); }
      catch { throw new Error('마이그레이션이 실패했습니다. 기존 앱 경로를 유지했습니다.'); }
      evidence.migrationVersion = migrationVersion(output);
      evidence.migratedAt = new Date().toISOString();
      store.recordEvidence(job.id, evidence);
    }
    if (settings?.environment === 'test' && settings.verification?.length) {
      enter('test 검증');
      attemptedRun = true;
      try { await oneOff('verification', settings.verification, runtimeEnv); }
      catch { throw new Error('test 이미지 검증이 실패했습니다.'); }
      evidence.verifiedAt = new Date().toISOString();
      store.recordEvidence(job.id, evidence);
    }

    enter('컨테이너 시작');
    log(phase);
    const container = `dama-release-${job.id}`;
    const args = plan.run.argv.slice(1, -1);
    const mode = store.logMode();
    args.push('--log-driver', 'json-file', '--log-opt', 'max-size=' + (mode === 'standard' ? '20m' : mode === 'debug' ? '50m' : '10m'),
      '--log-opt', 'max-file=3');
    args[args.indexOf('--name') + 1] = container;
    const publishIndex = args.indexOf('--publish') + 1;
    const portHint = plan.discoverPort.argv.at(-1)!;
    const containerPort = portHint === '<image-port>/tcp' ? await discoverImagePort(image) : portHint;
    const portEnv = args.indexOf('PORT=<image-port>');
    if (portEnv !== -1) args[portEnv] = `PORT=${containerPort.split('/')[0]}`;
    if (settings) args.push('--env', `DAMA_ENVIRONMENT=${settings.environment}`);
    const primaryNetwork = projectNetwork ?? network;
    if (primaryNetwork) args.push('--network', primaryNetwork);
    args.push(...environmentArgs(runtimeEnv));
    if (database) args.push('--env', 'DATABASE_RUN_MIGRATIONS=false');
    const entrypoint = plan.execution?.entrypoint;
    const processArgs = [...(entrypoint?.slice(1) ?? []), ...(plan.execution?.command ?? [])];
    if (entrypoint) args.push('--entrypoint', entrypoint[0] ?? '');
    args.push(...(plan.execution?.healthArgs ?? []));
    attemptedRun = true;
    const expectedPort = await allocateHostPort(settings?.portClass ?? 'web', async port => {
      args[publishIndex] = `127.0.0.1:${port}:${containerPort}`;
      try {
        if (projectNetwork && network && network !== projectNetwork) {
          const createArgs = args.slice(1).filter(arg => arg !== '--detach');
          await command('docker', ['create', ...createArgs, '--label', label, image, ...processArgs], undefined, 30_000, runtimeEnv);
          await command('docker', ['network', 'connect', network, container]);
          await command('docker', ['start', container]);
        } else {
          await command('docker', [...args, '--label', label, image, ...processArgs], undefined, 30_000, runtimeEnv);
        }
        return true;
      } catch (error) {
        const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr) : '';
        if (!/address already in use|port is already allocated|ports are not available/i.test(stderr)) {
          const stopped = stoppedContainer(await containerState(container));
          throw new DeploymentRuntimeError(stopped ?? 'Docker가 앱 컨테이너를 시작하지 못했습니다. Docker와 선택한 공용 환경의 실행 상태를 확인하세요.');
        }
        await removeCandidate(job.id);
        return false;
      }
    });
    const port = await command('docker', ['port', container, containerPort]).catch(() => '');
    if (port !== `127.0.0.1:${expectedPort}`) {
      const stopped = stoppedContainer(await containerState(container));
      throw new DeploymentRuntimeError(stopped ?? `호스트 포트 ${expectedPort}와 컨테이너 포트 ${containerPort} 연결을 확인할 수 없습니다.`);
    }
    const upstreamPort = expectedPort;
    enter('컨테이너 상태 확인');
    log(phase);
    const appRoute = await discoverAppRoute(`http://127.0.0.1:${upstreamPort}`, plan, container);

    const release: Release = { ...plan.nginxRoute, upstreamPort, container, ...appRoute, deploymentId: job.id, image,
      ...(projectLinks ? { containerPort: Number(containerPort.split('/')[0]) } : {}),
      ...(plan.execution?.projectIngress ? { projectIngress: true } : {}) };
    candidates = [...staged, { ...release, serviceId: job.serviceId }];
    store.recordCandidate(job.id, release);
    if (groupId && store.hasQueuedProjectSteps(groupId)) {
      enter('프로젝트 전환 대기');
      store.finishBuild(job.id, { release });
      log('서비스 준비 완료 · 프로젝트 전환 대기');
      return true;
    }
    enter('Nginx 전환');
    log(phase);
    const next = [...existing, ...candidates].sort((a, b) => a.serviceId.localeCompare(b.serviceId));
    for (const site of store.nginxState().applied.filter(item => item.root)) {
      const linked = rootSiteRelease(next, site.target);
      if (!config.upstreams || !linked) {
        throw new DeploymentRuntimeError(`${site.domain}에 연결된 서비스에는 루트 경로 응답이 필요합니다.`);
      }
      if (groupId && linked.projectIngress && linked.projectId === plan.projectId && settings?.environment === 'release'
        && !candidates.some(candidate => candidate.deploymentId === linked.deploymentId)) {
        throw new DeploymentRuntimeError(`${site.domain}의 웹이 이번 운영 배포에 포함되지 않았습니다. 기존 배포를 유지합니다.`);
      }
    }
    healthy = await sampleHealth(store, config.probeOrigin);
    for (const { path, content } of before) {
      if (await readInclude(path) !== content) throw new Error('빌드 도중 Nginx include가 변경되었습니다.');
    }
    const files = routeFiles(config, next);
    installed = true;
    for (const { path, content } of files) await writeInclude(path, content);
    await nginx(config, true);
    await Promise.all(next.filter(route => candidates.includes(route) || healthy.has(route.deploymentId)).map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
    store.finishBuild(job.id, { release });
    log('배포 완료');
    for (const previous of routes.filter(route => replacing.has(route.serviceId))) {
      await command('docker', ['stop', '--time', '30', previous.container], undefined, 40_000)
        .catch(() => log('이전 컨테이너의 실행 상태와 호스트 포트를 확인하세요.'));
    }
    return true;
  } catch (error) {
    // Restore before cleaning up the candidate so a failed restore cannot leave a dead upstream.
    if (installed) {
      try {
        for (const { path, content } of before) await writeInclude(path, content);
        await nginx(config, true);
        const previous = store.activeReleases();
        await Promise.all(previous.filter(route => healthy.has(route.deploymentId)).map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
        await Promise.all(candidates
          .map(candidate => waitForHttp(config.probeOrigin, candidate.healthPath, 10_000, candidate.deploymentId, true)));
      } catch (cause) {
        store.recordPhase(job.id, '복원 미확인 · 워커 중지 후 --recover 필요');
        throw new Error('Nginx 복원을 확인하지 못했습니다. 워커를 중지한 상태에서 --recover로 복구하세요.', { cause });
      }
    }
    const diagnostic = attemptedRun ? stoppedContainer(await containerState('dama-release-' + job.id)) : undefined;
    const cleanup = [...staged.map(route => route.deploymentId), ...(attemptedRun ? [job.id] : [])];
    for (const id of cleanup) await removeCandidate(id).catch(() => log('실패한 컨테이너 정리를 확인하세요.'));
    const message = error instanceof DeploymentRuntimeError || error instanceof BuildConfigurationError ? error.message : `${phase} 실패`;
    store.finishBuild(job.id, { error: diagnostic && !message.includes(diagnostic) ? message + ' · ' + diagnostic : message });
    log(`${phase} 실패`);
    throw error;
  } finally {
    if (checkout) await rm(checkout, { recursive: true, force: true }).catch(() => log('임시 체크아웃 정리를 확인하세요.'));
  }
}

export async function recoverDeployment(store: Store, config: WorkerConfig): Promise<void> {
  const id = store.runningBuildId();
  if (!id) throw new Error('복구할 실행 중 작업이 없습니다.');
  const previous = store.activeReleases();
  const candidate = store.runningCandidate(id);
  const group = store.projectDeploymentForBuild(id);
  const staged = group ? store.stagedProjectReleases(group) : [];
  const healthy = await sampleHealth(store, config.probeOrigin);
  if (!await restoreRouteFiles(config, previous)) await nginx(config, true);
  await Promise.all(previous.filter(route => healthy.has(route.deploymentId)).map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
  await Promise.all([...staged, ...(candidate ? [candidate] : [])]
    .map(item => waitForHttp(config.probeOrigin, item.healthPath, 10_000, item.deploymentId, true)));
  // Keep the candidate for inspection and for requests draining after the reload.
  store.finishBuild(id, { error: '중단된 배포 복구' });
}

async function inspectActiveRelease(release: ActiveRelease): Promise<ActiveRelease> {
  const result = await command('docker', ['container', 'inspect', '--format', '{{json .}}', release.container], undefined, 5000);
  const container = JSON.parse(result) as {
    Image: string;
    State: { Running: boolean };
    Config: { Labels: Record<string, string> | null };
    NetworkSettings: { Ports: Record<string, { HostIp: string; HostPort: string }[] | null> };
  };
  if (container.Config.Labels?.['team.objlabs.dama.deployment'] !== release.deploymentId || container.Image !== release.image) {
    throw new Error(`컨테이너 또는 이미지가 활성 배포 기록과 다릅니다: ${release.container}`);
  }
  const bindings = Object.values(container.NetworkSettings.Ports ?? {}).flatMap(ports => ports ?? []);
  const port = Number(bindings.find(binding => binding.HostIp === '127.0.0.1')?.HostPort);
  if (!container.State.Running || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new Error(`실행 중인 컨테이너와 루프백 포트를 확인할 수 없습니다: ${release.container}`);
  }
  return { ...release, offline: false, upstreamPort: port };
}

async function restoreRouteFiles(config: WorkerConfig, releases: ActiveRelease[]): Promise<boolean> {
  const changes = [];
  for (const { path, content } of routeFiles(config, releases)) {
    const current = await readInclude(path);
    if (current !== '' && !current.startsWith(includeHeader)) throw new Error('Dama가 관리하는 include 파일이 아닙니다.');
    if (current !== content && (current !== '' || content !== includeHeader)) changes.push({ path, content, current });
  }
  if (!changes.length) return false;
  try {
    for (const { path, content } of changes) await writeInclude(path, content);
    await nginx(config, true);
  } catch (error) {
    try {
      for (const { path, current } of changes) await writeInclude(path, current);
      await nginx(config, true);
    } catch (cause) {
      throw new Error('Nginx 복원을 확인하지 못했습니다.', { cause: new AggregateError([error, cause]) });
    }
    throw error;
  }
  return true;
}

// Only the single deployment worker may reconcile routes, between jobs.
export async function restoreAtStartup(store: Store, config: WorkerConfig, mode: 'startup' | 'retry' = 'startup'): Promise<void> {
  const interrupted = store.runningBuildId();
  const active = store.activeReleases();
  if (mode === 'retry' && (interrupted || !active.some(route => route.offline))) return;
  const results = await Promise.allSettled(active.map(inspectActiveRelease));
  if (results.some(result => result.status === 'rejected')) {
    await command('docker', ['info', '--format', '{{.ServerVersion}}'], undefined, 5000);
  }
  const refreshed = results.map((result, i) => {
    if (result.status === 'fulfilled') return result.value;
    if (!active[i].offline) console.error('배포 경로 제외 · 컨테이너 검증 실패', active[i].deploymentId);
    return { ...active[i], offline: true };
  });
  if (mode === 'retry') {
    if (refreshed.every((route, i) => route.offline === active[i].offline && route.upstreamPort === active[i].upstreamPort)) return;
    for (const { path, content } of routeFiles(config, active)) {
      const current = await readInclude(path);
      if (current !== content && !(current === '' && content === includeHeader)) {
        throw new Error('자동 복구 중 Nginx include가 변경되었습니다.');
      }
    }
  }
  const healthy = await sampleHealth(store, config.probeOrigin);
  const changed = await restoreRouteFiles(config, refreshed);
  if (!refreshed.length && !interrupted && !changed) return;
  // A prior process may have updated the file without completing the reload.
  if (!changed) await nginx(config, true);
  await Promise.all(refreshed.filter(route => !route.offline && healthy.has(route.deploymentId)).map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
  if (interrupted) {
    const candidate = store.runningCandidate(interrupted);
    const group = store.projectDeploymentForBuild(interrupted);
    const staged = group ? store.stagedProjectReleases(group) : [];
    for (const item of [...staged, ...(candidate ? [candidate] : [])]) {
      await waitForHttp(config.probeOrigin, item.healthPath, 10_000, item.deploymentId, true);
    }
  }
  store.refreshReleasePorts(refreshed);
  await sampleHealth(store, config.probeOrigin);
  if (interrupted) store.finishBuild(interrupted, { error: '재시작 중 중단된 배포 복구' });
}
