import type { IncomingMessage } from 'node:http';
import type { Store } from './store.js';
import type { JsonObject, ResourceType, SharedKind } from './types.js';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfs, readFile } from 'node:fs/promises';
import { chmodSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { createStore } from './store.js';
import { cleanRetired, previewCleanup } from './storage.js';
import { accountRepositories, verifyAccount } from './git-accounts.js';
import { HttpError, text, projectInput, mcpInput, bindingInput, serviceInput, commitSha, deployEnvironment, sharedKind } from './validation.js';
import { deploymentPlan } from './deployment-plan.js';
import { checkGitAuth, gitAuthInput, gitRepository, recentGitCommits } from './git-auth.js';
import { listDatabaseConnections } from './database-connections.js';
import { createSharedEnvironment, dashboardSharedDirectory } from './shared-environment.js';
import { createForgejo, requireLocalForgejo } from './forgejo.js';
import { createNginxAdmin } from './nginx-admin.js';
import { loadProjectDeployment, projectDeploymentEnvironment } from './project-deployment.js';
import { deploymentLogs } from './deployment-logs.js';
import { installerAssetInput, maxInstallerBytes } from './installer-releases.js';
import { installerDownloadPath } from './routing.js';

const publicDir = fileURLToPath(new URL('../public/', import.meta.url));
const assets: Record<string, readonly [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/dama-icon.png': ['dama-icon.png', 'image/png']
};
async function readJson(req: IncomingMessage): Promise<JsonObject> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'application/json 요청이 필요합니다.');
  let body = ''; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16_384) throw new HttpError(413, '요청이 너무 큽니다.');
    body += chunk;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as JsonObject;
  } catch { throw new HttpError(400, '올바른 JSON 객체를 입력하세요.'); }
}
async function projectCommitHistory(store: Store, projectId: string) {
  const { id, repository, branch } = store.getProject(projectId);
  if (!repository) throw new HttpError(400, '프로젝트에 Git 저장소를 먼저 등록하세요.');
  return recentGitCommits(repository, branch, store.getGitAuth(id, repository), await requireLocalForgejo(store, repository));
}
export function createApp(store: Store, shared: ReturnType<typeof createSharedEnvironment> = createSharedEnvironment(store, dashboardSharedDirectory()), forgejo = createForgejo(store)) {
  const proxy = createNginxAdmin(store);
  return createServer(async (req, res) => {
    const json = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    async function sendInstaller({ asset, stream }: Awaited<ReturnType<Store['installers']['download']>>) {
      const filename = encodeURIComponent(asset.filename).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Length': asset.size,
        'Content-Disposition': `attachment; filename*=UTF-8''${filename}`
      });
      if (req.method === 'HEAD') { stream.destroy(); res.end(); }
      else await pipeline(stream, res);
    }
    try {
      // Require a loopback Host for both local management and the restricted Nginx download upstream.
      const local = new URL(`http://${req.headers.host ?? ''}`);
      const port = String(req.socket.localPort);
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname) || (local.port || '80') !== port) throw new HttpError(403, '로컬 주소로 접속하세요.');
      const sharedDownload = (req.method === 'GET' || req.method === 'HEAD') && installerDownloadPath.exec(req.url ?? '');
      if (sharedDownload) return await sendInstaller(await store.installers.downloadShared(sharedDownload[1]));
      if (req.headers.origin && req.headers.origin !== local.origin) throw new HttpError(403, '다른 출처의 요청은 허용하지 않습니다.');
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, '다른 출처의 요청은 허용하지 않습니다.');
      const route = new URL(req.url ?? '/', local);
      const { pathname: path } = route;
      if (req.method !== 'GET' && req.method !== 'HEAD' && existsSync('/var/run/dama-upgrade')) {
        throw new HttpError(503, '업그레이드 확인 중입니다. 잠시 후 다시 시도하세요.');
      }
      if (path === '/api/settings/logs') {
        if (req.method === 'PUT') store.setLogMode((await readJson(req)).mode);
        if (req.method === 'GET' || req.method === 'PUT') return json(200, { mode: store.logMode(), cleanup: store.cleanupEnabled() });
      }
      if (path === '/api/storage/cleanup') {
        if (req.method === 'GET') return json(200, { items: await previewCleanup(store), enabled: store.cleanupEnabled() });
        if (req.method === 'PUT' || req.method === 'POST') {
          const body = await readJson(req);
          if (body.confirmed !== true) throw new HttpError(400, '정리 대상을 확인하세요.');
          if (req.method === 'POST') return json(200, await cleanRetired(store,body.ids));
          if (typeof body.enabled !== 'boolean') throw new HttpError(400, '자동 정리 여부를 선택하세요.');
          store.setCleanup(body.enabled);
          return json(200,{enabled:store.cleanupEnabled()});
        }
      }
      if (req.method === 'GET' && path === '/api/storage') {
        const disk = await statfs(dirname(store.databasePath)).catch(() => null);
        const docker = await promisify(execFile)('docker', ['system', 'df', '--format', '{{.Type}} · {{.Size}} · {{.Reclaimable}}'],
          { timeout: 10000, maxBuffer: 8192 }).then(result => result.stdout.trim()).catch(() => null);
        return json(200, { total: disk && disk.blocks * disk.bsize, available: disk && disk.bavail * disk.bsize, docker });
      }
      if (req.method === 'GET' && path === '/api/state') return json(200, store.snapshot());
      if (req.method === 'PUT' && path === '/api/settings/deployment-domain') {
        return json(200, { domain: store.setDeploymentDomain((await readJson(req)).domain) });
      }
      if (req.method === 'GET' && path === '/api/database-connections') {
        const legacy = await listDatabaseConnections();
        const projectId = route.searchParams.get('projectId');
        const managed = projectId ? store.listSharedResources()
          .filter(resource => resource.projectId === projectId && resource.kind === 'postgres' && resource.ready)
          .map(({ id, environment, name }) => ({ id, environment, name })) : [];
        return json(200, [...legacy, ...managed]);
      }
      if (req.method === 'GET' && path === '/api/shared-resources') return json(200, store.listSharedResources());
      if (req.method === 'GET' && path === '/api/shared-environments') return json(200, await shared.list());
      if (req.method === 'GET' && path === '/api/nginx') return json(200, await proxy.state());
      if (req.method === 'GET' && path === '/api/nginx/ca') {
        const pem = await proxy.ca();
        res.writeHead(200, { 'Content-Type': 'application/x-pem-file', 'Content-Disposition': 'attachment; filename="dama-private-ca.pem"' });
        return res.end(pem);
      }
      if (req.method === 'GET' && path === '/api/nginx/inspect') return json(200, await proxy.inspect(route.searchParams.get('domain') ?? ''));
      if (req.method === 'PUT' && path === '/api/nginx/sites') {
        await proxy.save(await readJson(req));
        return json(200, { ok: true });
      }
      if (req.method === 'DELETE' && path === '/api/nginx/sites') {
        await proxy.remove(route.searchParams.get('domain'));
        return json(200, { ok: true });
      }
      const proxyAction = path.match(/^\/api\/nginx\/(start|stop|restart|reload|validate|apply|rollback|logs|timer|private|issue|renew|bind)$/);
      if (req.method === 'POST' && proxyAction) return json(200, { output: await proxy.action(proxyAction[1], await readJson(req)) });
      if (req.method === 'GET' && path === '/api/forgejo') return json(200, await forgejo.status());
      if (req.method === 'GET' && path === '/api/forgejo/diagnostics') return json(200, { output: await forgejo.diagnostics() });
      if (req.method === 'POST' && path === '/api/forgejo/start') return json(200, await forgejo.start((await readJson(req)).dataPath));
      if (req.method === 'POST' && path === '/api/forgejo/stop') return json(200, await forgejo.stop());
      if (req.method === 'PUT' && path === '/api/forgejo/token') return json(200, await forgejo.saveToken((await readJson(req)).token));
      if (req.method === 'DELETE' && path === '/api/forgejo/token') return json(200, await forgejo.forgetToken());
      if (req.method === 'GET' && path === '/api/forgejo/repositories') return json(200, await forgejo.list());
      if (req.method === 'POST' && path === '/api/forgejo/repositories') return json(201, await forgejo.create(await readJson(req)));
      const sharedAction = path.match(/^\/api\/shared-environments\/([a-z]+)\/(start|stop)$/);
      if (req.method === 'POST' && sharedAction) {
        const environment = deployEnvironment(sharedAction[1]);
        if (sharedAction[2] === 'start') return json(200, await shared.start(environment));
        if ((await readJson(req)).confirmed !== true) throw new HttpError(400, '공용 환경 중지를 확인하세요.');
        return json(200, await shared.stop(environment));
      }
      const sharedResources = path.match(/^\/api\/projects\/([\w-]+)\/shared-resources$/);
      if (req.method === 'POST' && sharedResources) {
        const body = await readJson(req);
        return json(200, await shared.provision(sharedResources[1], deployEnvironment(body.environment), sharedKind(body.kind)));
      }
      if (req.method === 'GET' && path === '/api/health') return json(200, { ok: true, mode: 'local-development' });
      if (path === '/api/git-accounts') {
        if (req.method === 'GET') return json(200, store.listAccounts());
        if (req.method === 'POST') return json(201, await verifyAccount(store, await readJson(req)));
      }
      const account = path.match(/^\/api\/git-accounts\/([a-f0-9-]+)(\/repositories)?$/);
      if (account) {
        if (account[2] && req.method === 'GET') return json(200, await accountRepositories(store, store.accountCredentials(account[1])));
        if (!account[2] && req.method === 'PUT') return json(200, await verifyAccount(store, await readJson(req), account[1]));
        if (!account[2] && req.method === 'DELETE') { store.deleteAccount(account[1]); return json(200, { ok: true }); }
      }
      const variable = path.match(/^\/api\/projects\/([a-f0-9-]+)\/variables\/(dev|test|release)\/([A-Z0-9_]+)$/);
      if (variable && (req.method === 'PUT' || req.method === 'DELETE')) {
        const value = req.method === 'PUT' ? (await readJson(req)).value : null;
        if (req.method === 'PUT' && typeof value !== 'string') throw new HttpError(400,'환경 변수 값을 입력하세요.');
        store.setVariable(variable[1], deployEnvironment(variable[2]), variable[3], value);
        return json(200, {ok:true});
      }
      const repositoryLink = path.match(/^\/api\/projects\/([a-f0-9-]+)\/repository$/);
      if (repositoryLink && req.method === 'PUT') {
        const body = await readJson(req);
        const project = store.getProject(repositoryLink[1]);
        if (typeof body.repository !== 'string') throw new HttpError(400, '변경할 저장소를 지정하세요.');
        const input = projectInput({ ...project, repository: body.repository, branch: body.branch });
        if (input.repository) gitRepository(input.repository, store.forgejoOrigin());
        return json(200, store.changeRepository(project.id, input.repository, input.branch, text(body.accountId, 'Git 계정', 64, true)));
      }
      if (req.method === 'POST' && path === '/api/projects') {
        const body = await readJson(req);
        const project = projectInput(body);
        const auth = body.gitAuth === undefined ? undefined : gitAuthInput(body.gitAuth, project.repository, store.forgejoOrigin());
        if (body.accountId) gitRepository(project.repository, store.forgejoOrigin());
        return json(201, store.createProject(project, auth, text(body.accountId, 'Git 계정', 64, true)));
      }
      if (req.method === 'POST' && path === '/api/git-auth/check') {
        const body = await readJson(req);
        const repository = gitRepository(body.repository, store.forgejoOrigin()).href;
        const auth = gitAuthInput(body.gitAuth, repository, store.forgejoOrigin());
        await checkGitAuth(repository, auth, await requireLocalForgejo(store, repository));
        return json(200, { ok: true });
      }
      const gitAuth = path.match(/^\/api\/projects\/([\w-]+)\/git-auth(?:\/(check))?$/);
      if (gitAuth) {
        const { id, repository } = store.getProject(gitAuth[1]);
        if (!gitAuth[2] && req.method === 'PUT') {
          const auth = gitAuthInput(await readJson(req), repository, store.forgejoOrigin());
          return json(200, { gitAuth: store.setGitAuth(id, auth) });
        }
        if (!gitAuth[2] && req.method === 'DELETE') return json(200, { gitAuth: store.setGitAuth(id, null) });
        if (gitAuth[2] && req.method === 'POST') {
          const body = await readJson(req);
          const auth = body.gitAuth === undefined ? store.getGitAuth(id, repository) : gitAuthInput(body.gitAuth, repository, store.forgejoOrigin());
          if (!auth) throw new HttpError(400, '연결을 확인할 PAT를 입력하세요.');
          await checkGitAuth(repository, auth, await requireLocalForgejo(store, repository));
          return json(200, { ok: true });
        }
      }
      if (req.method === 'POST' && path === '/api/mcps') return json(201, store.createMcp(mcpInput(await readJson(req))));
      const projectCommits = path.match(/^\/api\/projects\/([\w-]+)\/commits$/);
      if (req.method === 'GET' && projectCommits) {
        return json(200, await projectCommitHistory(store, projectCommits[1]));
      }
      const releases = path.match(/^\/api\/projects\/([\w-]+)\/installer-releases$/);
      if (req.method === 'GET' && releases) return json(200, store.installers.list(releases[1]));
      if (req.method === 'POST' && releases) {
        const { version, commitSha } = await readJson(req);
        return json(201, store.installers.create(releases[1], version, commitSha));
      }
      const releaseAction = path.match(/^\/api\/projects\/([\w-]+)\/installer-releases\/([\w-]+)\/(publish|withdraw)$/);
      if (req.method === 'POST' && releaseAction) {
        const action = releaseAction[3] === 'publish' ? 'publish' : 'withdraw';
        return json(200, store.installers.changeStatus(releaseAction[1], releaseAction[2], action));
      }
      const releaseSharing = path.match(/^\/api\/projects\/([\w-]+)\/installer-releases\/([\w-]+)\/external-sharing$/);
      if (req.method === 'PUT' && releaseSharing) {
        const { enabled } = await readJson(req);
        if (typeof enabled !== 'boolean') throw new HttpError(400, '외부 공유 여부를 선택하세요.');
        if (enabled && !store.getDeploymentDomain()) throw new HttpError(409, '기본 배포 도메인을 먼저 설정하세요.');
        return json(200, store.installers.setExternalSharing(releaseSharing[1], releaseSharing[2], enabled));
      }
      const installerAssets = path.match(/^\/api\/projects\/([\w-]+)\/installer-releases\/([\w-]+)\/assets(?:\/([\w-]+))?$/);
      if (req.method === 'POST' && installerAssets && !installerAssets[3]) {
        try {
          if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, '설치 파일을 바이너리로 전송하세요.');
          if (Number(req.headers['content-length']) > maxInstallerBytes) throw new HttpError(413, '설치 파일은 2 GiB까지 등록할 수 있습니다.');
          const input = installerAssetInput(route.searchParams);
          const { asset, created } = await store.installers.upload(installerAssets[1], installerAssets[2], input,
            req.iterator({ destroyOnReturn: false }));
          return json(created ? 201 : 200, asset);
        } catch (error) {
          if (res.destroyed) return;
          if (!req.complete) {
            res.setHeader('Connection', 'close');
            if (!req.destroyed) req.resume();
          }
          throw error;
        }
      }
      if (req.method === 'GET' && installerAssets?.[3]) {
        return await sendInstaller(await store.installers.download(installerAssets[1], installerAssets[2], installerAssets[3]));
      }
      const projectPlan = path.match(/^\/api\/projects\/([\w-]+)\/deployment-plan$/);
      if (projectPlan && req.method === 'GET') {
        const environment = projectDeploymentEnvironment(route.searchParams.get('environment'));
        return json(200, (await loadProjectDeployment(store, projectPlan[1], environment)).preview);
      }
      const projectDeployments = path.match(/^\/api\/projects\/([\w-]+)\/deployments$/);
      if (projectDeployments && req.method === 'GET') return json(200, store.projectDeployments(projectDeployments[1]));
      if (projectDeployments && req.method === 'POST') {
        const projectId = projectDeployments[1];
        const body = await readJson(req);
        const environment = projectDeploymentEnvironment(body.environment);
        const sha = commitSha(body.commitSha);
        const expected = store.getProject(projectId);
        const { services } = await loadProjectDeployment(store, projectId, environment, sha);
        const existing = store.checkProjectDeploymentServices(projectId, services.map(service => service.input));
        const resourceRef = { postgres: 'databaseRef', minio: 'storageRef', redis: 'redisRef' } as const;
        const managed = store.listSharedResources().filter(resource =>
          resource.projectId === projectId && resource.environment === environment);
        const kinds = [...new Set(services.flatMap(({ resources }, index) => resources.filter(kind => {
          const ref = existing[index]?.deployment?.[resourceRef[kind]];
          return !ref || managed.some(resource => resource.kind === kind && resource.id === ref);
        })))];
        const refs: Partial<Record<SharedKind, string>> = {};
        if (kinds.length) {
          const current = (await shared.list()).environments.find(item => item.environment === environment);
          const stopped = kinds.filter(kind => !current?.services.some(service => service.kind === kind && service.status === 'running'));
          if (stopped.length) await shared.start(environment, stopped);
          for (const kind of kinds) refs[kind] = (await shared.provision(projectId, environment, kind)).id;
        }
        return json(201, { id: store.enqueueProjectDeployment(projectId, environment, sha, services, refs, expected) });
      }
      const services = path.match(/^\/api\/projects\/([\w-]+)\/services$/);
      if (req.method === 'POST' && services) return json(201, store.createService(services[1], serviceInput(await readJson(req))));
      const service = path.match(/^\/api\/services\/([\w-]+)$/);
      if (req.method === 'PUT' && service) return json(200, store.updateService(service[1], serviceInput(await readJson(req))));
      const plan = path.match(/^\/api\/services\/([\w-]+)\/deployment-plan$/);
      if (req.method === 'GET' && plan) {
        const item = store.getService(plan[1]);
        return json(200, deploymentPlan(store.getProject(item.projectId), item));
      }
      const serviceCommits = path.match(/^\/api\/services\/([\w-]+)\/commits$/);
      if (req.method === 'GET' && serviceCommits) {
        return json(200, await projectCommitHistory(store, store.getService(serviceCommits[1]).projectId));
      }
      const serviceBuilds = path.match(/^\/api\/services\/([\w-]+)\/build-jobs$/);
      if (req.method === 'POST' && serviceBuilds) {
        const body = await readJson(req);
        if (body.promoteJobId !== undefined && (typeof body.promoteJobId !== 'string' || !/^[a-f0-9-]{36}$/.test(body.promoteJobId))) {
          throw new HttpError(400, '승격할 test 배포를 선택하세요.');
        }
        return json(201, store.enqueueBuild(serviceBuilds[1], commitSha(body.commitSha), body.promoteJobId));
      }
      const rollback = path.match(/^\/api\/build-jobs\/([a-f0-9-]{36})\/rollback$/);
      if (req.method === 'POST' && rollback) {
        const body = await readJson(req);
        if (body.confirmed !== true) throw new HttpError(400, '복구할 버전을 확인하세요.');
        return json(201, store.enqueueRollback(rollback[1], text(body.activeId, '운영 버전', 36)));
      }
      const buildLogs = path.match(/^\/api\/build-jobs\/([a-f0-9-]{36})\/logs$/);
      if (buildLogs && req.method === 'GET') {
        const view = route.searchParams.get('view') ?? 'startup';
        if (view !== 'startup' && view !== 'recent') throw new HttpError(400, '시작 로그 또는 최근 로그를 선택하세요.');
        store.requireBuildForLogs(buildLogs[1]);
        return json(200, await deploymentLogs(buildLogs[1], view));
      }
      const build = path.match(/^\/api\/build-jobs\/([\w-]+)$/);
      if (req.method === 'DELETE' && build) { store.cancelBuild(build[1]); return json(200, { ok: true }); }
      const binding = path.match(/^\/api\/projects\/([\w-]+)\/bindings$/);
      if (req.method === 'POST' && binding) return json(201, store.bind(binding[1], bindingInput(await readJson(req))));
      const deletion = path.match(/^\/api\/(projects|services|mcps|bindings)\/([\w-]+)$/);
      if (req.method === 'DELETE' && deletion) { store.remove(deletion[1] as ResourceType, deletion[2]); return json(200, { ok: true }); }
      if (req.method === 'GET' && assets[path]) {
        const [file, type] = assets[path];
        const data = await readFile(resolve(publicDir, file));
        res.writeHead(200, { 'Content-Type': type }); return res.end(data);
      }
      throw new HttpError(404, '요청한 경로를 찾을 수 없습니다.');
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (!(error instanceof HttpError)) console.error(error);
      json(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? error.message : '서버 오류가 발생했습니다.' });
    }
  });
}
const entry = process.argv[1];
if (entry && existsSync(entry) && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const database = resolve(process.env.DAMA_DB ?? 'data/dama.sqlite');
  mkdirSync(dirname(database), { recursive: true, mode: 0o700 });
  const store = createStore(database);
  chmodSync(database, 0o600);
  const port = Number(process.env.PORT ?? 3100);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT는 1~65535여야 합니다.');
  const server = createApp(store);
  server.listen(port, '127.0.0.1', () => console.log(`Dama → http://127.0.0.1:${port} (local development)`));
  server.on('error', error => { console.error(error.message); store.close(); process.exitCode = 1; });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close(() => { store.close(); process.exit(0); }));
}
