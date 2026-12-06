import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deploymentPlan } from './deployment-plan.js';
import { nginxLocations } from './routing.js';
import type { Store } from './store.js';
import type { ClaimedBuild, DeploymentPlan, Release, BuildEvidence } from './types.js';
import { commitSha } from './validation.js';
import { fetchGitCommit } from './git-auth.js';
import { requireLocalForgejo } from './forgejo.js';
import { allocateHostPort } from './deployment-ports.js';
import { databaseRuntime, migrationVersion } from './database-connections.js';
import { sharedRuntime } from './shared-environment.js';
import { BuildConfigurationError, generatedDockerfile } from './generated-dockerfile.js';

const exec = promisify(execFile);
const includeHeader = '# Managed by Dama deployment worker\n';
export interface WorkerConfig { include: string; nginxConfig: string; probeOrigin: string }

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

async function containerState(container: string): Promise<{ state: string; exitCode: string } | undefined> {
  const output = await command('docker', ['inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', container], undefined, 2000)
    .catch(() => '');
  const match = /^(created|running|paused|restarting|removing|exited|dead) (\d{1,5})$/.exec(output);
  return match ? { state: match[1], exitCode: match[2] } : undefined;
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
    for (const path of paths) {
      const healthPath = plan.basePath + path;
      const prefixed = await status(healthPath);
      if (prefixed >= 200 && prefixed < 300) return { healthPath };
      if (prefixed === 404) {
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
  const summary = state?.state === 'restarting'
    ? `앱 컨테이너가 재시작을 반복하고 있습니다 (최근 종료 코드 ${state.exitCode}).`
    : [...responses.values()].some(Boolean)
      ? '앱은 응답했지만 상태 확인에서 HTTP 2xx를 받지 못했습니다.'
      : '앱에서 HTTP 응답을 받지 못했습니다. 내부 포트와 0.0.0.0 수신 설정을 확인하세요.';
  throw new DeploymentRuntimeError(`${summary} ${details}`.trim());
}

function includeText(releases: Release[]): string {
  return includeHeader + nginxLocations(releases) + (releases.length ? '\n' : '');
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

export async function deployNext(store: Store, config: WorkerConfig): Promise<boolean> {
  const job = store.claimBuild();
  if (!job) return false;

  const log = (message: string) => console.log(`[${job.id}] ${message}`);
  let checkout: string | undefined;
  let before: string | undefined;
  let installed = false;
  let attemptedRun = false;
  let candidate: Release | undefined;
  let phase = '배포 설정';
  try {
    const plan = savedPlan(store, job);
    const routes = store.activeReleases();
    before = await readInclude(config.include);
    if (before !== includeText(routes) && !(routes.length === 0 && before === '')) {
      throw new Error('Dama include가 데이터베이스의 활성 배포와 일치하지 않습니다.');
    }
    // Validate the existing server before building. This also checks certificate access.
    await nginx(config, false);
    const sha = commitSha(job.commitSha);
    const repo = new URL(job.source.repository);
    if (!['http:', 'https:'].includes(repo.protocol) || repo.username || repo.password) throw new Error('HTTP(S) Git 저장소가 필요합니다.');
    const existing = routes.filter(route => route.serviceId !== job.serviceId);
    nginxLocations([...existing, { ...plan.nginxRoute, upstreamPort: 1024 }]);

    let image: string;
    if (plan.promotion) {
      phase = 'test 이미지 확인';
      image = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', plan.promotion.image]);
      if (image !== plan.promotion.image) throw new Error('test에서 검증한 이미지가 없습니다.');
    } else {
      phase = 'Git 체크아웃';
      log(phase);
      checkout = await realpath(await mkdtemp(join(tmpdir(), 'dama-build-')));
      await command('git', ['init', '--quiet'], checkout);
      const auth = store.getGitAuth(plan.projectId, repo.href);
      if (auth) await fetchGitCommit(repo.href, sha, auth, checkout, await requireLocalForgejo(store, repo.href));
      else await command('git', ['-c', 'protocol.file.allow=never', 'fetch', '--no-tags', '--depth=1', '--', repo.href, sha], checkout, 120_000);
      if (await command('git', ['rev-parse', 'FETCH_HEAD'], checkout) !== sha) throw new Error('요청한 커밋과 가져온 커밋이 다릅니다.');
      await command('git', ['-c', 'core.hooksPath=/dev/null', 'checkout', '--quiet', '--detach', sha], checkout);
      await rm(join(checkout, '.git'), { recursive: true });
      const buildArgs = plan.build.argv.slice(1);
      phase = '빌드 설정 확인';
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

      phase = 'Docker 빌드';
      log(phase);
      await command('docker', buildArgs, checkout, 900_000);
      const tag = buildArgs[buildArgs.indexOf('--tag') + 1];
      image = await command('docker', ['image', 'inspect', '--format', '{{.Id}}', tag]);
    }
    if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw new Error('빌드한 이미지 ID를 확인할 수 없습니다.');
    const evidence: BuildEvidence = { image };
    store.recordEvidence(job.id, evidence);

    const settings = plan.settings;
    phase = 'PostgreSQL 연결 확인';
    const dbRef = settings?.databaseRef;
    const managed = dbRef && settings
      ? sharedRuntime(store, dbRef, plan.projectId, settings.environment, 'postgres') : undefined;
    const database = managed?.database ?? (dbRef && settings
      ? await databaseRuntime(dbRef, settings.environment, settings.migration.length > 0) : undefined);
    const runtimeEnv: Record<string, string> = database ? { DATABASE_URL: database.runtimeUrl } : {};
    if (settings) {
      for (const [ref, kind] of [[settings.storageRef, 'minio'], [settings.redisRef, 'redis']] as const) {
        if (!ref) continue;
        phase = kind === 'minio' ? 'MinIO 연결 확인' : 'Redis 연결 확인';
        const binding = sharedRuntime(store, ref, plan.projectId, settings.environment, kind);
        if (!binding?.variables) throw new Error('선택한 공용 자원 연결을 찾지 못했습니다.');
        Object.assign(runtimeEnv, binding.variables);
      }
    }
    const network = database?.network ?? (Object.keys(runtimeEnv).length && settings ? `dama-db-${settings.environment}` : undefined);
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
      phase = 'DB 마이그레이션';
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
      phase = 'test 검증';
      attemptedRun = true;
      try { await oneOff('verification', settings.verification, runtimeEnv); }
      catch { throw new Error('test 이미지 검증이 실패했습니다.'); }
      evidence.verifiedAt = new Date().toISOString();
      store.recordEvidence(job.id, evidence);
    }

    phase = '컨테이너 시작';
    log(phase);
    const container = `dama-release-${job.id}`;
    const args = plan.run.argv.slice(1, -1);
    args[args.indexOf('--name') + 1] = container;
    const publishIndex = args.indexOf('--publish') + 1;
    const portHint = plan.discoverPort.argv.at(-1)!;
    const containerPort = portHint === '<image-port>/tcp' ? await discoverImagePort(image) : portHint;
    const portEnv = args.indexOf('PORT=<image-port>');
    if (portEnv !== -1) args[portEnv] = `PORT=${containerPort.split('/')[0]}`;
    if (settings) args.push('--env', `DAMA_ENVIRONMENT=${settings.environment}`);
    if (network) args.push('--network', network, ...environmentArgs(runtimeEnv));
    if (database) args.push('--env', 'DATABASE_RUN_MIGRATIONS=false');
    attemptedRun = true;
    const expectedPort = await allocateHostPort(settings?.portClass ?? 'web', async port => {
      args[publishIndex] = `127.0.0.1:${port}:${containerPort}`;
      try {
        await command('docker', [...args, '--label', label, image], undefined, 30_000,
          runtimeEnv);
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
    phase = '컨테이너 상태 확인';
    log(phase);
    const appRoute = await discoverAppRoute(`http://127.0.0.1:${upstreamPort}`, plan, container);

    phase = 'Nginx 전환';
    log(phase);
    const release: Release = { ...plan.nginxRoute, upstreamPort, container, ...appRoute, deploymentId: job.id, image };
    candidate = release;
    const next = [...existing, { ...release, serviceId: job.serviceId }].sort((a, b) => a.serviceId.localeCompare(b.serviceId));
    if (await readInclude(config.include) !== before) throw new Error('빌드 도중 Nginx include가 변경되었습니다.');
    store.recordCandidate(job.id, release);
    await writeInclude(config.include, includeText(next));
    installed = true;
    await nginx(config, true);
    await Promise.all(next.map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
    store.finishBuild(job.id, { release });
    log('배포 완료');
    const previous = routes.find(route => route.serviceId === job.serviceId);
    if (previous) {
      await command('docker', ['stop', '--time', '30', previous.container], undefined, 40_000)
        .catch(() => log('이전 컨테이너의 실행 상태와 호스트 포트를 확인하세요.'));
    }
    return true;
  } catch (error) {
    // Restore before cleaning up the candidate so a failed restore cannot leave a dead upstream.
    if (installed && before !== undefined) {
      try {
        await writeInclude(config.include, before);
        await nginx(config, true);
        const previous = store.activeReleases().find(route => route.serviceId === job.serviceId);
        if (previous) await waitForHttp(config.probeOrigin, previous.healthPath, 10_000, previous.deploymentId);
        if (candidate && previous?.healthPath !== candidate.healthPath) {
          await waitForHttp(config.probeOrigin, candidate.healthPath, 10_000, job.id, true);
        }
      } catch (cause) {
        throw new Error('Nginx 복원을 확인하지 못했습니다. 워커를 중지한 상태에서 --recover로 복구하세요.', { cause });
      }
    }
    if (attemptedRun) await removeCandidate(job.id).catch(() => log('실패한 컨테이너 정리를 확인하세요.'));
    store.finishBuild(job.id, { error: error instanceof DeploymentRuntimeError || error instanceof BuildConfigurationError ? error.message : `${phase} 실패` });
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
  const current = await readInclude(config.include);
  if (current !== '' && !current.startsWith(includeHeader)) throw new Error('Dama가 관리하는 include 파일이 아닙니다.');
  await writeInclude(config.include, includeText(previous));
  await nginx(config, true);
  await Promise.all(previous.map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
  if (candidate && !previous.some(route => route.healthPath === candidate.healthPath)) {
    await waitForHttp(config.probeOrigin, candidate.healthPath, 10_000, id, true);
  }
  // Keep the candidate for inspection and for requests draining after the reload.
  store.finishBuild(id, { error: '중단된 배포 복구' });
}

async function inspectActiveRelease(release: Release): Promise<Release> {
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
  await waitForHttp(`http://127.0.0.1:${port}`, release.upstreamHealthPath ?? release.healthPath, 30_000);
  return { ...release, upstreamPort: port };
}

// Called at startup by the single worker service, after Docker and Nginx are reachable.
export async function restoreAtStartup(store: Store, config: WorkerConfig): Promise<void> {
  const interrupted = store.runningBuildId();
  const active = store.activeReleases();
  const current = await readInclude(config.include);
  if (current !== '' && !current.startsWith(includeHeader)) throw new Error('Dama가 관리하는 include 파일이 아닙니다.');
  const refreshed = await Promise.all(active.map(inspectActiveRelease));
  const restored = includeText(refreshed);
  if (!refreshed.length && !interrupted && (current === '' || current === restored)) return;
  if (current !== restored) await writeInclude(config.include, restored);
  // A prior process may have updated the file without completing the reload.
  await nginx(config, true);
  await Promise.all(refreshed.map(route => waitForHttp(config.probeOrigin, route.healthPath, 10_000, route.deploymentId)));
  if (interrupted) {
    const candidate = store.runningCandidate(interrupted);
    if (candidate && !refreshed.some(route => route.healthPath === candidate.healthPath)) {
      await waitForHttp(config.probeOrigin, candidate.healthPath, 10_000, interrupted, true);
    }
  }
  store.refreshReleasePorts(refreshed);
  if (interrupted) store.finishBuild(interrupted, { error: '재시작 중 중단된 배포 복구' });
}
