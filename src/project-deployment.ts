import type { GitCommit, JsonObject, ProjectDeployEnvironment, ProjectDeploymentPreview, ProjectDeploymentService } from './types.js';
import type { Store } from './store.js';
import { requireLocalForgejo } from './forgejo.js';
import { gitRepository, readDeploymentSource, recentGitCommits } from './git-auth.js';
import { serviceAddress } from './routing.js';
import { HttpError, serviceInput } from './validation.js';
import { composeDeployment } from './compose-deployment.js';

const domainWeb = 'dama-domain-web';

function object(value: unknown, fields: string[], label: string): JsonObject {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !fields.includes(key))) {
    throw new HttpError(422, `dama.json의 ${label} 설정을 확인하세요.`);
  }
  return value as JsonObject;
}

export function projectDeploymentEnvironment(value: unknown): ProjectDeployEnvironment {
  if (value === 'dev' || value === 'test' || value === 'release') return value;
  throw new HttpError(400, '개발, 테스트 또는 운영 환경을 선택하세요.');
}

export function parseProjectDeployment(source: string): Record<ProjectDeployEnvironment, ProjectDeploymentService[]> {
  let value: unknown;
  try { value = JSON.parse(source); }
  catch { throw new HttpError(422, 'dama.json이 올바른 JSON 파일이 아닙니다.'); }
  const { version, services } = object(value, ['version', 'services'], '최상위');
  if (version !== 1 || !Array.isArray(services) || services.length < 1 || services.length > 12) {
    throw new HttpError(422, 'dama.json에는 버전 1과 서비스 1~12개가 필요합니다.');
  }
  const result: Record<ProjectDeployEnvironment, ProjectDeploymentService[]> = { dev: [], test: [], release: [] };
  const names = new Set<string>();
  const routes = new Set<string>();
  for (const entry of services) {
    const { name, routes: routeValues, postgres = false, portClass, migration, verification, maxRequestMegabytes, ...build } = object(entry,
      ['name', 'routes', 'postgres', 'portClass', 'migration', 'verification', 'maxRequestMegabytes', 'language', 'sourcePath', 'dockerfile', 'buildContext', 'containerPort', 'healthPath'], '서비스');
    if (typeof name !== 'string' || typeof postgres !== 'boolean') throw new HttpError(422, 'dama.json의 서비스 이름과 PostgreSQL 설정을 확인하세요.');
    const destinations = object(routeValues, ['test', 'release'], '서비스 주소');
    for (const environment of ['test', 'release'] as const) {
      const routeSegment = destinations[environment];
      if (typeof routeSegment !== 'string') throw new HttpError(422, 'dama.json에 테스트와 운영의 주소를 모두 지정하세요.');
      const input = serviceInput({
        ...build, name: environment === 'test' ? name + '-test' : name, routeSegment,
        deployment: { portClass, environment, databaseRef: postgres ? 'postgres' : '', migration, maxRequestMegabytes,
          verification: environment === 'test' ? verification : undefined, portableImage: false }
      });
      if (names.has(input.name) || routes.has(input.routeSegment)) throw new HttpError(422, 'dama.json에서 환경별 서비스 이름과 주소가 겹칩니다.');
      names.add(input.name);
      routes.add(input.routeSegment);
      result[environment].push({ input, resources: postgres ? ['postgres'] : [] });
    }
  }
  return result;
}

export async function loadProjectDeployment(store: Store, projectId: string, environment: ProjectDeployEnvironment, sha?: string) {
  const project = store.getProject(projectId);
  if (!project.repository) throw new HttpError(400, '프로젝트에 Git 저장소를 먼저 등록하세요.');
  const repository = gitRepository(project.repository, store.forgejoOrigin()).href;
  const forgejoOrigin = await requireLocalForgejo(store, repository);
  const auth = store.getGitAuth(projectId, project.repository);
  let commit: GitCommit | undefined;
  if (environment === 'release') {
    const tested = store.testedProjectCommit(projectId, sha);
    if (!tested) throw new HttpError(409, '먼저 프로젝트 테스트 배포를 완료하세요.');
    commit = { sha: tested, subject: '' };
  } else {
    commit = sha ? { sha, subject: '' } : (await recentGitCommits(repository, project.branch, auth, forgejoOrigin))[0];
    if (!commit) throw new HttpError(422, '프로젝트 배포에 사용할 코드 버전이 없습니다.');
  }
  const source = await readDeploymentSource(repository, commit.sha, project.branch, auth, forgejoOrigin);
  let services: ProjectDeploymentService[];
  if ('compose' in source && source.compose !== undefined) services = composeDeployment(source.compose, environment);
  else if ('manifest' in source && source.manifest !== undefined) services = parseProjectDeployment(source.manifest)[environment];
  else services = [{ resources: [], useSavedMigration: true, input: serviceInput({
    name: environment === 'release' ? 'web' : `web-${environment}`,
    routeSegment: environment === 'release' ? '' : environment, language: source.language,
    deployment: { environment, portClass: 'web', databaseRef: '' }
  }) }];
  if (!services.length) throw new HttpError(422, '이 저장소에 선택한 환경의 실행 설정이 없습니다.');
  if (environment === 'release' && project.kind === 'app') {
    const home = services.find(({ input }) => input.routeSegment === '');
    const { sites, applied } = store.nginxState();
    const targets = new Set([`project:${projectId}`]);
    for (const service of store.snapshot().services) {
      if (service.projectId === projectId && (service.routeSegment === '' || service.routeSegment === domainWeb)) {
        targets.add(`service:${service.id}`);
      }
    }
    const site = [...sites, ...applied].find(item => targets.has(item.target));
    if (site && !home) {
      throw new HttpError(422, '프로젝트 도메인에 연결할 웹 서비스를 배포 설정에서 지정하세요.');
    }
    if (home && (site || project.domain)) {
      if (services.some(({ input }) => input.name === domainWeb || input.routeSegment === domainWeb)) {
        throw new HttpError(422, `${domainWeb}은 커스텀 도메인 배포에 예약되어 있습니다.`);
      }
      const address = `${site?.tls === 'http' ? 'http' : 'https'}://${site?.domain ?? project.domain}/`;
      const settings = home.input.deployment!;
      home.input.deployment = { ...settings, serveAtRoot: false };
      services.push({
        ...home,
        input: { ...home.input, name: domainWeb, routeSegment: domainWeb,
          deployment: { ...settings, serveAtRoot: true } },
        execution: { buildArgs: {}, environment: {}, ...home.execution, projectIngress: { address } }
      });
    }
  }
  store.checkProjectDeploymentServices(projectId, services.map(service => service.input));
  const domain = store.getDeploymentDomain();
  const preview: ProjectDeploymentPreview = {
    environment, commit, resources: [...new Set(services.flatMap(service => service.resources))],
    steps: services.map(({ input, execution }) => {
      const { basePath, defaultUrl } = serviceAddress(projectId, input.routeSegment, domain);
      return { name: input.name, address: execution?.projectIngress?.address ?? (defaultUrl || basePath + '/') };
    })
  };
  return { preview, services };
}
