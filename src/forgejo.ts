import { execFile } from 'node:child_process';
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { allocateHostPort } from './deployment-ports.js';
import type { Store } from './store.js';
import type { ForgejoRepository, ForgejoSettings, ForgejoStatus, JsonObject } from './types.js';
import { fail, HttpError, text } from './validation.js';

const exec = promisify(execFile);
const composeFile = resolve('deploy/forgejo/compose.yaml');
const startupGraceMs = 45_000;
const internalPort = 3000;
const versionNeedsLogin = (status: number) => status === 401 || status === 403;
const slug = /^[a-z0-9_.-]+$/i;
const isSlug = (value: string) => slug.test(value) && value !== '.' && value !== '..';

async function compose(settings: ForgejoSettings | null, args: string[], timeout = 10_000) {
  const env = {
    ...process.env,
    DAMA_FORGEJO_PORT: String(settings?.port ?? 3000),
    DAMA_FORGEJO_PATH: settings?.dataPath ?? '/',
    DAMA_FORGEJO_UID: String(process.platform === 'darwin' ? 1000 : process.getuid?.() || 1000),
    DAMA_FORGEJO_GID: String(process.platform === 'darwin' ? 1000 : process.getgid?.() || 1000)
  };
  return (await exec('docker', ['compose', '-p', 'dama-forgejo', '-f', composeFile, ...args], { env, timeout, maxBuffer: 512 * 1024 })).stdout.trim();
}

async function checkCompose() {
  try {
    await exec('docker', ['compose', 'version'], { timeout: 10_000 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpError(503, 'Docker 명령을 찾을 수 없습니다. Dama가 실행되는 환경에 Docker를 설치하세요.');
    }
    throw new HttpError(503, 'Docker Compose 플러그인을 실행할 수 없습니다. Dama가 실행되는 환경에서 docker compose version을 확인하세요.');
  }
}

function startError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const stderr = (error as { stderr?: string }).stderr ?? '';
  if (/docker daemon|docker\.sock/i.test(stderr)) {
    return new HttpError(503, 'Docker 엔진에 연결할 수 없습니다. Docker 서비스와 Dama의 접근 권한을 확인하세요.');
  }
  if (/port is already allocated|address already in use/i.test(stderr)) {
    return new HttpError(409, 'Forgejo에 설정된 포트를 다른 서비스가 사용 중입니다.');
  }
  if (/mounts? denied|invalid mount|bind source path/i.test(stderr)) {
    return new HttpError(503, 'Docker가 Forgejo 저장 폴더를 마운트할 수 없습니다. 경로와 접근 권한을 확인하세요.');
  }
  if (/pull access denied|failed to (?:pull|resolve reference)|manifest unknown/i.test(stderr)) {
    return new HttpError(503, 'Forgejo 이미지를 가져오지 못했습니다. Docker에서 codeberg.org에 연결할 수 있는지 확인하세요.');
  }
  if ((error as Error).message === '3000–3999 범위에 사용할 수 있는 호스트 포트가 없습니다.') {
    return new HttpError(409, (error as Error).message);
  }
  return new HttpError(503, 'Docker Compose가 Forgejo를 시작하지 못했습니다. Docker의 Forgejo 컨테이너 상태를 확인하세요.');
}

async function isRunning(settings: ForgejoSettings) {
  const result = await compose(settings, ['ps', '--status', 'running', '--quiet', 'forgejo']);
  if (!result) return false;
  return (await compose(settings, ['port', 'forgejo', '3000'])) === `127.0.0.1:${settings.port}`;
}

async function forgejoContainer(settings: ForgejoSettings) {
  const id = await compose(settings, ['ps', '--all', '--quiet', 'forgejo']);
  if (!id) return null;
  const { stdout } = await exec('docker', ['inspect', '--type', 'container', '--format', '{{json .State}}', id], { timeout: 10_000 });
  const state = JSON.parse(stdout) as { Status: string; StartedAt: string; ExitCode: number };
  return { ...state, id };
}

async function diagnoseForgejo(settings: ForgejoSettings, url: string) {
  const container = await forgejoContainer(settings);
  if (!container) return 'Forgejo 컨테이너가 없습니다. 저장소 화면에서 시작을 눌러 설치하세요.';
  const [mapping, outside, version, inside, containerLogs] = await Promise.allSettled([
    compose(settings, ['port', 'forgejo', String(internalPort)]),
    fetch(`${url}/api/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(3000) }),
    forgejoRequest(url, '/version'),
    container.Status === 'running'
      ? exec('docker', ['exec', container.id, 'wget', '-T', '3', '-q', '-O', '/dev/null', `http://127.0.0.1:${internalPort}/api/healthz`], { timeout: 5000 })
      : Promise.resolve(),
    exec('docker', ['logs', '--tail', '25', '--timestamps', container.id], { timeout: 8000, maxBuffer: 256 * 1024 })
  ]);
  const outsideOk = outside.status === 'fulfilled' && outside.value.ok;
  const insideOk = container.Status === 'running' && inside.status === 'fulfilled';
  const findings = [`Docker 상태: ${container.Status} (종료 코드 ${container.ExitCode})`,
    `Docker 포트 연결: ${mapping.status === 'fulfilled' ? mapping.value : '확인 실패'} → ${internalPort}`,
    `컨테이너 내부 HTTP: ${insideOk ? '응답 정상' : container.Status === 'running' ? '응답 확인 실패' : '컨테이너 중지'}`,
    `Dama에서 HTTP: ${outside.status === 'fulfilled' ? `HTTP ${outside.value.status}` : '연결 실패'}`,
    `버전 API: ${version.status === 'fulfilled' ? `HTTP ${version.value.status}` : '연결 실패'}`];
  if (insideOk && !outsideOk) {
    findings.push('Forgejo는 컨테이너 안에서 응답합니다. Docker 포트 연결 또는 호스트 포트의 문제가 의심됩니다.');
  } else if (outsideOk) {
    findings.push(version.status === 'fulfilled' && versionNeedsLogin(version.value.status)
      ? 'Forgejo가 정상 실행 중입니다. 버전 API에는 로그인이 필요합니다.'
      : 'Forgejo 웹 서버에 접속됩니다.');
  } else if (container.Status === 'running') {
    findings.push('컨테이너는 실행 중이지만 Forgejo의 내부 HTTP 응답을 확인하지 못했습니다.');
  }
  const logs = containerLogs.status === 'fulfilled'
    ? (containerLogs.value.stdout + '\n' + containerLogs.value.stderr)
      .replace(/(authorization\s*[:=]\s*)(?:Bearer|Basic|token)\s+[^\s,;]+/gi, '$1[숨김]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[숨김]@')
      .replace(/((?:password|passwd|token|secret)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[숨김]')
      .trim().slice(-8000)
    : '';
  if (logs) findings.push('', '최근 Forgejo 로그', logs);
  return findings.join('\n');
}

async function forgejoStartupMessage(settings: ForgejoSettings) {
  const logs = await compose(settings, ['logs', '--no-color', '--tail', '30', 'forgejo']).catch(() => '');
  if (/permission denied|operation not permitted|read-only file system/i.test(logs)) {
    return 'Forgejo가 저장 폴더에 쓸 수 없습니다. 선택한 저장 경로와 권한을 확인하세요.';
  }
  const listeners = [...logs.matchAll(/Listen: https?:\/\/\S*:(\d+)\s*$/gm)];
  const port = listeners.at(-1)?.[1];
  if (port && port !== '3000') return 'Forgejo 내부 포트 설정이 바뀌었습니다. 다시 시작을 눌러 Docker 포트 설정을 적용하세요.';
  if (/database.*(?:failed|error)|unable to open database|database is locked/i.test(logs)) {
    return 'Forgejo가 데이터베이스를 열지 못했습니다. 저장 경로와 초기 설정의 데이터베이스 항목을 확인하세요.';
  }
  return 'Forgejo 웹 서버가 응답하지 않습니다. 다시 시작한 뒤 상태를 확인하세요.';
}

export async function requireLocalForgejo(store: Store, repository: string): Promise<string | undefined> {
  const origin = store.forgejoOrigin();
  if (!origin || new URL(repository).origin !== origin) return;
  try { if (await isRunning(store.forgejoSettings()!)) return origin; } catch { /* Report the same connection error. */ }
  throw new HttpError(503, '공용 환경에서 Forgejo를 시작한 다음 다시 시도하세요.');
}

async function forgejoRequest(origin: string, path: string, token?: string, body?: JsonObject) {
  try {
    return await fetch(`${origin}/api/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Accept: 'application/json', ...(token ? { Authorization: `token ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined, redirect: 'manual', signal: AbortSignal.timeout(5000)
    });
  } catch { throw new HttpError(503, 'Forgejo에 연결하지 못했습니다. 설치 상태를 확인하세요.'); }
}

function apiError(status: number): never {
  if (status === 401 || status === 403) throw new HttpError(422, 'Forgejo 관리 토큰과 저장소 권한을 확인하세요.');
  if (status === 409 || status === 422) throw new HttpError(409, '저장소 이름이 이미 사용 중이거나 Forgejo에서 허용되지 않습니다.');
  throw new HttpError(502, 'Forgejo에서 저장소 요청을 처리하지 못했습니다.');
}

function repositoryView(value: unknown, origin: string): ForgejoRepository {
  const row = value as { name?: string; full_name?: string; default_branch?: string; private?: boolean; empty?: boolean } | null;
  if (typeof row?.name !== 'string' || !isSlug(row.name) || typeof row.full_name !== 'string' ||
      row.full_name.split('/').length !== 2 || !row.full_name.split('/').every(isSlug)) apiError(502);
  return {
    name: row.name, fullName: row.full_name, cloneUrl: `${origin}/${row.full_name}.git`,
    branch: row.default_branch || 'main', private: row.private === true, empty: row.empty === true
  };
}

export function createForgejo(store: Store, defaultPath = resolve(dirname(resolve(process.env.DAMA_DB ?? 'data/dama.sqlite')), 'forgejo')) {
  let changing: 'start' | 'stop' | undefined;
  const status = async (): Promise<ForgejoStatus> => {
    const settings = store.forgejoSettings();
    const url = store.forgejoOrigin() ?? null;
    const current = { settings, defaultPath, url };
    if (changing === 'start') return { ...current, state: 'starting' };
    if (!settings || !url) return { ...current, state: 'unconfigured' };
    let container: Awaited<ReturnType<typeof forgejoContainer>>;
    try { container = await forgejoContainer(settings); }
    catch (error) { return { ...current, state: 'unavailable', message: startError(error).message }; }

    if (!container || container.Status === 'created' ||
        (container.Status === 'exited' && [0, 143].includes(container.ExitCode))) return { ...current, state: 'stopped' };
    if (container.Status === 'running') {
      const mapped = await compose(settings, ['port', 'forgejo', '3000']).catch(() => '');
      if (mapped !== `127.0.0.1:${settings.port}`) {
        return { ...current, state: 'unavailable', message: 'Forgejo의 Docker 포트 연결을 확인할 수 없습니다. 다시 시작을 눌러 연결을 적용하세요.' };
      }
      try {
        const response = await forgejoRequest(url, '/version');
        if (response.ok) {
          const version = await response.json() as { version?: unknown } | null;
          if (typeof version?.version === 'string') return { ...current, state: 'ready' };
        } else if (response.status === 404 || versionNeedsLogin(response.status)) {
          const health = await fetch(`${url}/api/healthz`, { redirect: 'manual', signal: AbortSignal.timeout(2000) });
          if (health.ok) return { ...current, state: response.status === 404 ? 'setup' : 'ready' };
        }
      } catch { /* A container may start before its HTTP listener is ready. */ }
      if (Date.now() - Date.parse(container.StartedAt) < startupGraceMs) return { ...current, state: 'starting' };
    }
    return { ...current, state: 'unavailable', message: await forgejoStartupMessage(settings) };
  };
  const change = async (operation: 'start' | 'stop', fn: () => Promise<void>) => {
    if (changing) throw new HttpError(409, 'Forgejo 작업이 진행 중입니다.');
    changing = operation;
    try { await fn(); }
    finally { changing = undefined; }
    return status();
  };
  async function readyOrigin() {
    const current = await status();
    if (current.state !== 'ready' || !current.url) throw new HttpError(503, 'Forgejo를 시작하고 초기 설정을 완료하세요.');
    return current.url;
  }
  return {
    status,
    async diagnostics() {
      const settings = store.forgejoSettings();
      const url = store.forgejoOrigin();
      if (!settings || !url) throw new HttpError(404, '먼저 Forgejo 설치를 시작하세요.');
      try { return await diagnoseForgejo(settings, url); }
      catch (error) { throw startError(error); }
    },
    start: (value: unknown) => change('start', async () => {
      let settings = store.forgejoSettings();
      if (settings) {
        if (value !== undefined && value !== settings.dataPath) fail('이미 설정된 저장 경로로 Forgejo를 시작하세요.');
        await checkCompose();
        try {
          if (await realpath(settings.dataPath) !== settings.dataPath) throw new Error('Forgejo data path changed');
        } catch {
          throw new HttpError(400, '설정된 Forgejo 저장 폴더를 열 수 없습니다. 저장 경로와 접근 권한을 확인하세요.');
        }
        try { await compose(settings, ['up', '-d', '--force-recreate', 'forgejo'], 240_000); }
        catch (error) { throw startError(error); }
        return;
      }
      const path = value === undefined ? defaultPath : text(value, 'Forgejo 저장 경로', 1024);
      if (!isAbsolute(path) || /[\x00-\x1f$]/.test(path)) fail('호스트의 절대 저장 경로를 입력하세요.');
      await checkCompose();
      let dataPath: string;
      try {
        await mkdir(path, { recursive: true, mode: 0o700 });
        dataPath = await realpath(path);
        // The image manages the ownership and permissions of this directory.
        if ((await readdir(dataPath)).length > 0) fail('Forgejo에 사용할 비어 있는 전용 폴더를 지정하세요.');
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(400, 'Forgejo 저장 폴더를 만들거나 읽을 수 없습니다.');
      }
      try {
        if (await compose(null, ['ps', '--all', '--quiet', 'forgejo'])) {
          throw new HttpError(409, '이미 존재하는 Dama Forgejo 컨테이너를 확인하세요.');
        }
        await allocateHostPort('web', async port => {
          settings = settings ? store.setForgejoPort(settings.port, port) : store.configureForgejo(dataPath, port);
          if (settings.dataPath !== dataPath || settings.port !== port) throw new HttpError(409, 'Forgejo 설정이 동시에 변경되었습니다.');
          try { await compose(settings, ['up', '-d'], 240_000); return true; }
          catch (error) {
            const stderr = (error as { stderr?: string }).stderr ?? '';
            if (/port is already allocated|address already in use/i.test(stderr)) return false;
            throw error;
          }
        });
      } catch (error) {
        throw startError(error);
      }
    }),
    stop: () => change('stop', async () => {
      const settings = store.forgejoSettings();
      if (!settings) return;
      try { await compose(settings, ['stop', 'forgejo'], 30_000); }
      catch { throw new HttpError(503, 'Forgejo를 중지하지 못했습니다. Docker 상태를 확인하세요.'); }
    }),
    async saveToken(value: unknown) {
      const token = text(value, 'Forgejo 관리 토큰', 2048);
      if (!/^[a-z0-9_-]+$/i.test(token)) fail('Forgejo 관리 토큰 형식을 확인하세요.');
      const origin = await readyOrigin();
      const response = await forgejoRequest(origin, '/user', token);
      if (!response.ok) apiError(response.status);
      const account = await response.json() as { login?: string };
      if (typeof account.login !== 'string' || !isSlug(account.login)) apiError(502);
      const repos = await forgejoRequest(origin, '/user/repos?limit=1', token);
      if (!repos.ok) apiError(repos.status);
      store.setForgejoToken(account.login, token);
      return status();
    },
    forgetToken() { store.setForgejoToken(null); return status(); },
    async list(): Promise<ForgejoRepository[]> {
      const credential = store.getForgejoToken();
      if (!credential) return [];
      const origin = await readyOrigin();
      const repositories: ForgejoRepository[] = [];
      let page = 1;
      for (;;) {
        const response = await forgejoRequest(origin, `/user/repos?limit=50&page=${page}`, credential.token);
        if (!response.ok) apiError(response.status);
        const rows: unknown = await response.json();
        if (!Array.isArray(rows)) apiError(502);
        repositories.push(...rows.map(row => repositoryView(row, origin)));
        if (!response.headers.get('link')?.includes('rel="next"')) return repositories;
        page++;
      }
    },
    async create(body: JsonObject) {
      const name = text(body.name, '저장소 이름', 100);
      if (!isSlug(name) || /\.git$/i.test(name) || name.endsWith('.')) fail('저장소 이름에 영문, 숫자, 밑줄, 하이픈, 마침표를 사용하세요.');
      const credential = store.getForgejoToken();
      if (!credential) throw new HttpError(400, 'Forgejo 관리 토큰을 먼저 등록하세요.');
      const origin = await readyOrigin();
      const response = await forgejoRequest(origin, '/user/repos', credential.token, {
        name, private: body.private !== false, auto_init: body.initialize === true
      });
      if (!response.ok) apiError(response.status);
      return repositoryView(await response.json(), origin);
    }
  };
}
