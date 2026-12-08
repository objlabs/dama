import { posix } from 'node:path';
import { parseDocument } from 'yaml';
import type { ComposeExecution, DeployEnvironment, JsonObject, ProjectDeploymentService, SharedKind } from './types.js';
import { HttpError, serviceInput } from './validation.js';

const resourceVariables: Record<SharedKind, string[]> = {
  postgres: ['DATABASE_URL'],
  minio: ['S3_ENDPOINT', 'S3_REGION', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY', 'S3_ALLOW_HTTP'],
  redis: ['REDIS_URL', 'REDIS_KEY_PREFIX']
};
const kinds = Object.keys(resourceVariables) as SharedKind[];
const managedVariables = new Set(kinds.flatMap(kind => resourceVariables[kind]));

function fail(message: string): never { throw new HttpError(422, `Compose · ${message}`); }
function mapping(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 항목은 이름과 값으로 작성해야 합니다.`);
  return value as JsonObject;
}
function fields(value: JsonObject, supported: string[], label: string) {
  const unsupported = Object.keys(value).filter(key => !supported.includes(key) && !key.startsWith('x-'));
  if (unsupported.length) fail(`${label}의 ${unsupported.join(', ')} 항목은 프로젝트 배포에서 지원하지 않습니다.`);
}
function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 500 || value.includes('$') || value.includes('\0')) fail(`${label} 값을 확인하세요.`);
  return value;
}
function path(value: unknown, label: string) {
  const input = text(value, label);
  if (!/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*\/?$/.test(input) || input.startsWith('-')) fail(`${label}에 저장소 내부 경로를 사용하세요.`);
  return posix.normalize(input).replace(/\/$/, '');
}
function build(value: unknown) {
  const item = typeof value === 'string' ? { context: value } : mapping(value, 'build');
  fields(item, ['context', 'dockerfile', 'args'], 'build');
  const context = path(item.context ?? '.', 'build.context');
  const dockerfile = path(posix.join(context, path(item.dockerfile ?? 'Dockerfile', 'build.dockerfile')), 'Dockerfile');
  if ([context, dockerfile].some(entry => entry === '..' || entry.startsWith('../'))) fail('빌드 경로가 저장소 밖을 가리킵니다.');
  const buildArgs = variables(item.args);
  if (Object.hasOwn(buildArgs, 'DAMA_BASE_PATH')) delete buildArgs.DAMA_BASE_PATH;
  return { context, dockerfile, buildArgs: literals(buildArgs) };
}
function variables(value: unknown): Record<string, unknown> {
  if (value === undefined) return {};
  const rows: [string, unknown][] = Array.isArray(value) ? value.map(item => {
    if (typeof item !== 'string') fail('환경 변수 목록은 문자열로 작성해야 합니다.');
    const equals = item.indexOf('=');
    return equals < 0 ? [item, null] : [item.slice(0, equals), item.slice(equals + 1)];
  }) : Object.entries(mapping(value, '환경 변수'));
  if (rows.length > 64 || rows.some(([key]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) ||
      new Set(rows.map(([key]) => key)).size !== rows.length) fail('환경 변수 이름을 확인하세요.');
  return Object.fromEntries(rows);
}
function literals(values: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return fail(`${key}에 값이 없습니다. 관리형 자원 밖의 변수에는 Compose에 값을 지정해야 합니다.`);
    }
    const literal = String(value);
    if (literal.length > 2000 || literal.includes('$') || literal.includes('\0')) {
      fail(`${key}의 외부 환경 변수 치환은 지원하지 않습니다.`);
    }
    return [key, literal];
  }));
}
function argv(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 24 || value.some(item => typeof item !== 'string' || !item || item.includes('\0') || item.includes('$'))) {
    fail(`${label}은 실행 명령과 인자를 문자열 배열로 선언하세요.`);
  }
  return value as string[];
}
function dependencies(value: unknown): [string, string][] {
  if (value === undefined) return [];
  if (Array.isArray(value)) return value.map(name => [text(name, 'depends_on'), 'service_started']);
  return Object.entries(mapping(value, 'depends_on')).map(([name, value]) => {
    const parameters = mapping(value, 'depends_on');
    fields(parameters, ['condition'], 'depends_on');
    const condition = text(parameters.condition, 'depends_on.condition');
    if (!['service_started', 'service_healthy', 'service_completed_successfully'].includes(condition)) fail('depends_on.condition 값을 확인하세요.');
    return [name, condition];
  });
}
function sharedImage(image: unknown): SharedKind | undefined {
  if (typeof image !== 'string') return;
  const name = image.split('@')[0].split('/').at(-1)?.split(':')[0];
  return kinds.find(kind => kind === name);
}
function port(service: JsonObject): number | undefined {
  if ((service.ports !== undefined && !Array.isArray(service.ports)) ||
      (service.expose !== undefined && !Array.isArray(service.expose))) fail('ports와 expose는 목록으로 작성하세요.');
  const portValues = [...(Array.isArray(service.ports) ? service.ports : []), ...(Array.isArray(service.expose) ? service.expose : [])];
  if (portValues.length > 16) fail('서비스에서 공개할 내부 HTTP 포트는 하나만 지정하세요.');
  const ports = new Set(portValues.map(value => {
    const target = value && typeof value === 'object' ? mapping(value, 'ports') : undefined;
    if (target?.protocol && target.protocol !== 'tcp') fail('HTTP 서비스는 TCP 포트를 사용해야 합니다.');
    const raw = target ? target.target : String(value).split(':').at(-1)?.replace(/\/tcp$/, '');
    if (!/^\d{1,5}$/.test(String(raw)) || Number(raw) < 1 || Number(raw) > 65535) {
      return fail('서비스에서 공개할 내부 HTTP 포트를 확인하세요.');
    }
    return Number(raw);
  }));
  if (ports.size > 1) fail('서비스에서 공개할 내부 HTTP 포트는 하나만 지정하세요.');
  return ports.values().next().value;
}

function healthArgs(value: unknown): string[] | undefined {
  if (value === undefined) return;
  const item = mapping(value, 'healthcheck');
  fields(item, ['test', 'disable', 'interval', 'timeout', 'start_period', 'retries'], 'healthcheck');
  if (item.disable === true || (Array.isArray(item.test) && item.test[0] === 'NONE')) return ['--no-healthcheck'];
  if (item.disable !== undefined && item.disable !== false) fail('healthcheck.disable 값을 확인하세요.');
  const args: string[] = [];
  if (item.test !== undefined) {
    const [type, ...parts] = typeof item.test === 'string' ? ['CMD-SHELL', item.test] : argv(item.test, 'healthcheck.test') ?? [];
    const command = type === 'CMD' ? parts.map(part => "'" + part.replaceAll("'", "'\\''") + "'").join(' ')
      : type === 'CMD-SHELL' && parts.length === 1 ? parts[0] : undefined;
    if (!command) fail('healthcheck.test에 실행할 명령을 지정하세요.');
    args.push('--health-cmd', command);
  }
  for (const key of ['interval', 'timeout', 'start_period'] as const) {
    if (item[key] === undefined) continue;
    const duration = text(item[key], `healthcheck.${key}`);
    if (!/^(?:\d+(?:\.\d+)?(?:ns|us|ms|s|m|h))+$/.test(duration)) fail(`healthcheck.${key} 시간을 확인하세요.`);
    args.push('--health-' + key.replace('_', '-'), duration);
  }
  if (item.retries !== undefined) {
    if (typeof item.retries !== 'number' || !Number.isInteger(item.retries) || item.retries < 1) fail('healthcheck.retries 값은 양의 정수여야 합니다.');
    args.push('--health-retries', String(item.retries));
  }
  return args.length ? args : undefined;
}

export function composeDeployment(source: string, environment: DeployEnvironment): ProjectDeploymentService[] {
  let value: unknown;
  try {
    const yaml = parseDocument(source, { stringKeys: true, logLevel: 'silent' });
    if (yaml.errors.length || yaml.warnings.length) throw new Error();
    value = yaml.toJS({ maxAliasCount: 25 });
  } catch { fail('YAML 파일을 읽을 수 없습니다. 키와 값의 형식을 확인하세요.'); }
  const root = mapping(value, '최상위');
  fields(root, ['name', 'version', 'services', 'volumes'], '최상위');
  const services = new Map(Object.entries(mapping(root.services, 'services')).map(([name, value]) => [name, mapping(value, name)]));
  if (!services.size || services.size > 24) fail('서비스는 최대 24개까지 읽을 수 있습니다.');
  const dependencyMap = new Map([...services].map(([name, service]) => [name, dependencies(service.depends_on)]));
  const jobs = new Set([...dependencyMap.values()].flatMap(deps =>
    deps.filter(([, condition]) => condition === 'service_completed_successfully').map(([name]) => name)));
  const sorted: string[] = [];
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(name: string) {
    if (visiting.has(name)) fail('서비스 실행 순서에 순환 의존성이 있습니다.');
    if (visited.has(name)) return;
    if (!services.has(name)) fail(`${name} 서비스의 실행 설정을 찾지 못했습니다.`);
    visiting.add(name);
    for (const [dependency] of dependencyMap.get(name)!) visit(dependency);
    visiting.delete(name);
    visited.add(name);
    sorted.push(name);
  }
  for (const name of services.keys()) visit(name);
  const apps = sorted.filter(name => !jobs.has(name) && !sharedImage(services.get(name)!.image));
  if (!apps.length || apps.length > 12) fail('Dockerfile로 빌드할 앱을 1~12개 선언해야 합니다.');
  const leafApps = apps.filter(name => !apps.some(app => dependencyMap.get(app)!.some(([dependency]) => dependency === name)));
  const homepage = leafApps.length === 1 ? leafApps[0] : undefined;
  const appDependencies = (name: string) => dependencyMap.get(name)!.map(([dependency]) => dependency).filter(dependency => apps.includes(dependency));
  const isolatedNetwork = apps.some(name => appDependencies(name).length > 0);
  const serviceName = (name: string) => environment === 'release' ? name : `${name}-${environment}`;
  const usedJobs = new Set<string>();
  return apps.map(name => {
    const item = services.get(name)!;
    fields(item, ['build', 'depends_on', 'environment', 'entrypoint', 'command', 'ports', 'expose', 'healthcheck', 'restart'], name);
    const recipe = build(item.build);
    const env = variables(item.environment);
    const usedResources = new Set<SharedKind>(kinds.filter(kind => resourceVariables[kind].some(key => Object.hasOwn(env, key))));
    const related = dependencyMap.get(name)!;
    const setup = related.filter(([, condition]) => condition === 'service_completed_successfully');
    if (setup.length > 1) fail(`${name}에서 실행할 DB 마이그레이션은 한 개만 연결할 수 있습니다.`);
    let migration: string[] | undefined;
    for (const [dependency, condition] of related) {
      const dependencyService = services.get(dependency)!;
      const kind = sharedImage(dependencyService.image);
      if (condition !== 'service_completed_successfully') {
        if (kind) usedResources.add(kind);
        continue;
      }
      if (usedJobs.has(dependency)) fail('같은 DB 마이그레이션을 여러 앱에 연결할 수 없습니다.');
      usedJobs.add(dependency);
      fields(dependencyService, ['build', 'depends_on', 'environment', 'entrypoint', 'command', 'restart'], dependency);
      const jobRecipe = build(dependencyService.build);
      if (JSON.stringify(jobRecipe) !== JSON.stringify(recipe)) fail(`${dependency}는 앱과 같은 Dockerfile과 빌드 설정을 사용해야 합니다.`);
      const jobVars = variables(dependencyService.environment);
      if (!Object.hasOwn(jobVars, 'DATABASE_URL') || Object.keys(jobVars).some(key => key !== 'DATABASE_URL') ||
          dependencyMap.get(dependency)!.some(([target]) => sharedImage(services.get(target)!.image) !== 'postgres')) {
        fail(`${dependency}는 PostgreSQL과 DATABASE_URL만 사용하는 DB 마이그레이션이어야 합니다.`);
      }
      usedResources.add('postgres');
      migration = [...(argv(dependencyService.entrypoint, `${dependency}.entrypoint`) ?? []),
        ...(argv(dependencyService.command, `${dependency}.command`) ?? [])];
      if (!migration.length) fail(`${dependency}의 DB 마이그레이션 명령을 확인하세요.`);
    }
    const routeSegment = name === homepage ? (environment === 'release' ? '' : environment)
      : environment === 'release' ? name : `${name}-${environment}`;
    const runtime = Object.fromEntries(Object.entries(env).filter(([key]) => !managedVariables.has(key) &&
      !['PORT', 'DAMA_BASE_PATH', 'DAMA_ENVIRONMENT', 'DATABASE_RUN_MIGRATIONS'].includes(key)));
    const execution: ComposeExecution = {
      buildArgs: recipe.buildArgs, environment: literals(runtime),
      entrypoint: argv(item.entrypoint, `${name}.entrypoint`), command: argv(item.command, `${name}.command`),
      healthArgs: healthArgs(item.healthcheck),
      ...(isolatedNetwork ? { projectNetwork: { dependencies: appDependencies(name).map(serviceName) } } : {})
    };
    return { resources: [...usedResources], execution, input: serviceInput({
      name: serviceName(name), routeSegment,
      language: 'typescript', sourcePath: recipe.context, buildContext: recipe.context, dockerfile: recipe.dockerfile,
      containerPort: port(item),
      deployment: { environment, portClass: name === homepage ? 'web' : 'api', databaseRef: usedResources.has('postgres') ? 'postgres' : '', migration }
    }) };
  });
}
