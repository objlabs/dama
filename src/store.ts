import type { SupportedValueType } from 'node:sqlite';
import type { ComposeExecution, ForgejoSettings, NginxSite, ProjectDeploymentService } from './types.js';
import type { GitAccount, Project, ProjectInput, ProjectView, GitAuth, GitAuthSummary, Service, ServiceInput, ServiceRow, McpInput, McpServer, Binding, BindingInput, Activity, Snapshot, ResourceType, BuildJob, BuildJobSummary, ClaimedBuild, Release, BuildEvidence, DeploymentPlan, SharedResource, SharedKind, DeployEnvironment, ProjectDeployment, ProjectDeployEnvironment } from './types.js';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID } from 'node:crypto';
import { deploymentDomain, HttpError } from './validation.js';
import { configuredDeploymentDomain, projectAddress, serviceAddress } from './routing.js';
import { migrateDatabase, schemaVersion } from './migrations.js';
import { deploymentPlan } from './deployment-plan.js';
import { gitSecrets } from './git-secrets.js';
import { dirname, resolve } from 'node:path';
import { installerReleases } from './installer-releases.js';

export function createStore(path: string) {
  const installedDomain = configuredDeploymentDomain();
  const domainEditable = !installedDomain && !process.env.DAMA_NGINX_CONFIG;
  const db = new DatabaseSync(path);
  const secrets = gitSecrets(path);
  if ((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version > schemaVersion) { db.close(); throw new Error('현재 앱보다 새로운 데이터베이스 버전입니다.'); }
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      kind TEXT NOT NULL CHECK(kind IN ('app','mcp')),
      repository TEXT NOT NULL, branch TEXT NOT NULL, domain TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS projects_domain ON projects(domain) WHERE domain != '';
    CREATE TABLE IF NOT EXISTS mcps (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      source TEXT NOT NULL CHECK(source IN ('external','managed')),
      transport TEXT NOT NULL CHECK(transport = 'streamable-http'), endpoint TEXT NOT NULL,
      projectId TEXT REFERENCES projects(id) ON DELETE RESTRICT,
      credentialRef TEXT NOT NULL, createdAt TEXT NOT NULL,
      CHECK((source = 'managed' AND projectId IS NOT NULL) OR (source = 'external' AND projectId IS NULL))
    );
    CREATE TABLE IF NOT EXISTS bindings (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      mcpId TEXT NOT NULL REFERENCES mcps(id) ON DELETE CASCADE,
      policy TEXT NOT NULL CHECK(policy IN ('read-only','approval-required')),
      createdAt TEXT NOT NULL, UNIQUE(projectId,mcpId)
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, action TEXT NOT NULL,
      resourceId TEXT NOT NULL, name TEXT NOT NULL, createdAt TEXT NOT NULL
    );
  `);
  try { migrateDatabase(db); }
  catch (error) { db.close(); throw error; }
  function transaction<T>(fn: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) {
      db.exec('ROLLBACK');
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && error.code.startsWith('ERR_SQLITE') && /UNIQUE constraint/.test(error.message)) throw new HttpError(409, '같은 이름·도메인 또는 MCP 연결이 이미 존재합니다.');
      throw error;
    }
  }
  // SQLite returns untyped column maps. Keep schema assertions at this boundary.
  const queryOne = <T>(sql: string, ...params: SupportedValueType[]): T | undefined => db.prepare(sql).get(...params) as unknown as T | undefined;
  const queryAll = <T>(sql: string): T[] => db.prepare(sql).all() as unknown as T[];
  const getDeploymentDomain = () => installedDomain || queryOne<{ domain: string }>('SELECT domain FROM deployment_settings WHERE id=1')!.domain;
  const getProject = (id: string) => queryOne<Project>('SELECT * FROM projects WHERE id = ?', id);
  const getMcp = (id: string) => queryOne<Omit<McpServer, 'status'>>('SELECT * FROM mcps WHERE id = ?', id);
  const getService = (id: string) => queryOne<ServiceRow>('SELECT * FROM services WHERE id = ?', id);
  const formatService = (service: ServiceRow): Service => {
    const { deployment, automaticPort, ...rest } = service;
    const settings = JSON.parse(deployment) as Service['deployment'];
    return { ...rest, containerPort: automaticPort ? 0 : rest.containerPort, ...(settings?.environment ? { deployment: settings } : {}),
      watchPaths: JSON.parse(service.watchPaths) as string[], ...serviceAddress(service.projectId, service.routeSegment, getDeploymentDomain()) };
  };
  const withEvidence = <T extends { evidence: string | null }>(row: T) => ({
    ...row, evidence: row.evidence ? JSON.parse(row.evidence) as BuildEvidence : null
  });
  function requireRecord<T>(value: T | undefined): T { if (!value) throw new HttpError(404, '항목을 찾을 수 없습니다.'); return value; }
  function event(action: string, record: { id: string; name: string }): void {
    db.prepare('INSERT INTO events(action,resourceId,name,createdAt) VALUES (?,?,?,?)').run(action, record.id, record.name, new Date().toISOString());
  }
  function authSummary(id: string): GitAuthSummary | null {
    const row = queryOne<GitAuthSummary>('SELECT provider, username FROM project_git_auth WHERE projectId=?', id);
    return row ? { provider: row.provider, username: row.username } : null;
  }
  function projectView(record: Project): ProjectView {
    const variables = db.prepare('SELECT environment,name FROM project_variables WHERE projectId=? ORDER BY environment,name')
      .all(record.id) as unknown as ProjectView['variables'];
    const info = variables?.length ? { ...record, variables } : record;
    const linked = linkedAccount(record.id);
    if (linked) return { ...info, ...projectAddress(record.id, getDeploymentDomain()), accountId: linked.id,
      gitAuth: { provider: linked.provider, username: linked.username } };
    return { ...info, ...projectAddress(record.id, getDeploymentDomain()), gitAuth: authSummary(record.id) };
  }
  const hasSecrets = () => Boolean(queryOne('SELECT projectId FROM project_variables UNION ALL SELECT id FROM git_accounts UNION ALL SELECT id FROM shared_resources UNION ALL SELECT projectId FROM project_git_auth UNION ALL SELECT id FROM forgejo_settings WHERE ciphertext IS NOT NULL LIMIT 1'));
  const forgejoSettings = () => queryOne<ForgejoSettings>('SELECT dataPath, port, owner FROM forgejo_settings WHERE id=1') ?? null;
  const forgejoOrigin = () => {
    const settings = forgejoSettings();
    return settings ? `http://127.0.0.1:${settings.port}` : undefined;
  };
  type ResourceRow = Omit<SharedResource, 'ready'> & { ready: number; ciphertext: string };
  const resourceColumns = 'id, projectId, environment, kind, name, ready';
  function resourceView(row: Omit<ResourceRow, 'ciphertext'>): SharedResource {
    return { ...row, ready: row.ready === 1 };
  }
  function resourceSecret(row: ResourceRow): [string, string] {
    return JSON.parse(secrets.decrypt(row.ciphertext, JSON.stringify(['shared-resource', row.id]))) as [string, string];
  }
  function linkedAccount(projectId: string) {
    return queryOne<GitAccount>(`SELECT a.id, a.provider, a.origin, a.username FROM git_accounts a
      JOIN project_accounts l ON l.accountId=a.id WHERE l.projectId=?`, projectId);
  }
  function checkSourceIdle(id: string) {
    if (queryOne(`SELECT 1 FROM build_jobs j JOIN services s ON s.id=j.serviceId
      WHERE s.projectId=? AND (j.status IN ('queued','running') OR j.staged=1)`, id))
      throw new HttpError(409, '대기 또는 실행 중인 배포가 있습니다.');
  }
  function variableScope(projectId: string, environment: DeployEnvironment, name: string) {
    return JSON.stringify(['project-env', projectId, environment, name]);
  }
  function accountScope(a: GitAccount) { return JSON.stringify(['account', a.id, a.provider, a.origin, a.username]); }
  function accountCredentials(id: string) {
    const row = requireRecord(queryOne<GitAccount & { ciphertext: string }>('SELECT * FROM git_accounts WHERE id=?', id));
    try {
      return { origin: row.origin, provider: row.provider, username: row.username, token: secrets.decrypt(row.ciphertext, accountScope(row)) };
    } catch { throw new HttpError(503, 'Git 계정 인증 키를 확인하세요.'); }
  }
  function linkAccount(project: Project, id: string) {
    const account = accountCredentials(id);
    if (!project.repository || new URL(project.repository).origin !== account.origin) throw new HttpError(400, 'Git 계정과 저장소 서버가 다릅니다.');
    db.prepare('INSERT INTO project_accounts VALUES (?,?)').run(project.id, id);
  }
  function authScope(project: Pick<Project, 'id' | 'repository'>, auth: GitAuthSummary): string {
    return JSON.stringify([project.id, project.repository, auth.provider, auth.username]);
  }
  function saveAuth(project: Project, auth: GitAuth): void {
    const allowKeyCreation = !hasSecrets();
    const ciphertext = secrets.encrypt(auth.token, authScope(project, auth), allowKeyCreation);
    db.prepare(`
      INSERT INTO project_git_auth(projectId, provider, username, ciphertext) VALUES (?, ?, ?, ?)
      ON CONFLICT(projectId) DO UPDATE SET provider=excluded.provider, username=excluded.username, ciphertext=excluded.ciphertext
    `).run(project.id, auth.provider, auth.username, ciphertext);
  }
  function validateManaged(input: McpInput): void {
    if (input.source !== 'managed') return;
    const project = requireRecord(getProject(input.projectId ?? ''));
    if (input.serviceId) {
      const service = requireRecord(getService(input.serviceId));
      if (service.projectId !== project.id || service.kind !== 'mcp') throw new HttpError(400, '해당 프로젝트의 MCP 유형 서비스를 선택하세요.');
    } else if (project.kind !== 'mcp') throw new HttpError(400, 'MCP 유형 프로젝트 또는 MCP 서비스를 선택하세요.');
  }
  function pendingProjectDeployment(projectId: string) {
    return queryOne(`
      SELECT 1 FROM project_deployments JOIN build_jobs ON build_jobs.projectDeploymentId=project_deployments.id
      WHERE project_deployments.projectId=? AND build_jobs.status IN ('queued','running') LIMIT 1
    `, projectId);
  }
  function testedProjectCommit(projectId: string, sha?: string): string | undefined {
    return queryOne<{ commitSha: string }>(`
      SELECT p.commitSha FROM project_deployments p
      WHERE p.projectId=? AND p.environment='test' AND (? IS NULL OR p.commitSha=?)
        AND p.stepCount=(SELECT count(*) FROM build_jobs WHERE projectDeploymentId=p.id AND status='deployed' AND staged=0
          AND json_extract(source,'$.repository')=(SELECT repository FROM projects WHERE id=p.projectId))
      ORDER BY p.rowid DESC LIMIT 1
    `, projectId, sha ?? null, sha ?? null)?.commitSha;
  }
  function projectDeploymentServices(projectId: string, inputs: ServiceInput[]): (Service | undefined)[] {
    requireRecord(getProject(projectId));
    if (pendingProjectDeployment(projectId)) throw new HttpError(409, '이 프로젝트의 배포가 진행 중입니다.');
    return inputs.map(input => {
      const byName = queryOne<ServiceRow>('SELECT * FROM services WHERE projectId=? AND name=?', projectId, input.name);
      const byRoute = queryOne<{ name: string }>('SELECT name FROM services WHERE projectId=? AND routeSegment=?', projectId, input.routeSegment);
      const prior = byName && formatService(byName);
      if ((byRoute && byRoute.name !== input.name) || (prior &&
        (prior.routeSegment !== input.routeSegment || prior.kind !== input.kind || prior.deployment?.environment !== input.deployment?.environment))) {
        throw new HttpError(409, `기존 ${input.name} 서비스의 이름·주소·환경이 배포 설정과 겹칩니다. 서비스 설정을 확인하세요.`);
      }
      if (prior && queryOne("SELECT 1 FROM build_jobs WHERE serviceId=? AND status IN ('queued','running')", prior.id)) {
        throw new HttpError(409, `${prior.name} 서비스에 대기 또는 실행 중인 배포가 있습니다.`);
      }
      return prior;
    });
  }
  function cancelProjectDeploymentSteps(projectDeploymentId: string, error: string) {
    db.prepare("UPDATE build_jobs SET status='failed',staged=0,error=? WHERE projectDeploymentId=? AND (status='queued' OR staged=1)").run(error, projectDeploymentId);
  }
  function insertService(projectId: string, input: ServiceInput) {
    requireRecord(getProject(projectId));
    const record = { id: randomUUID(), projectId, ...input, createdAt: new Date().toISOString() };
    db.prepare('INSERT INTO services(id,projectId,name,kind,language,sourcePath,dockerfile,buildContext,containerPort,routeSegment,healthPath,watchPaths,createdAt,updatedAt,deployment,automaticPort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(record.id, projectId, input.name, input.kind, input.language, input.sourcePath, input.dockerfile, input.buildContext, input.containerPort || 8000, input.routeSegment, input.healthPath, JSON.stringify(input.watchPaths), record.createdAt, record.createdAt, JSON.stringify(input.deployment ?? {}), input.containerPort ? 0 : 1);
    event('service.created', record); return formatService(requireRecord(getService(record.id)));
  }
  function replaceService(id: string, input: ServiceInput) {
    const previous = requireRecord(getService(id));
    if (input.kind !== 'mcp' && db.prepare('SELECT id FROM mcps WHERE serviceId = ?').get(id)) throw new HttpError(409, 'MCP 등록에 사용 중인 서비스는 앱 유형으로 바꿀 수 없습니다.');
    db.prepare('UPDATE services SET name=?,kind=?,language=?,sourcePath=?,dockerfile=?,buildContext=?,containerPort=?,routeSegment=?,healthPath=?,watchPaths=?,updatedAt=?,deployment=?,automaticPort=? WHERE id=?').run(input.name, input.kind, input.language, input.sourcePath, input.dockerfile, input.buildContext, input.containerPort || previous.containerPort, input.routeSegment, input.healthPath, JSON.stringify(input.watchPaths), new Date().toISOString(), JSON.stringify(input.deployment ?? JSON.parse(previous.deployment)), input.containerPort ? 0 : 1, previous.id);
    event('service.updated', { id, name: input.name }); return formatService(requireRecord(getService(id)));
  }
  function insertBuild(serviceId: string, commitSha: string, promoteJobId?: string, projectDeploymentId: string | null = null,
    execution?: ComposeExecution): BuildJob {
    const service = formatService(requireRecord(getService(serviceId)));
    const project = requireRecord(getProject(service.projectId));
    if (!project.repository) throw new HttpError(400, '빌드하려면 프로젝트에 Git 저장소를 등록하세요.');
    const plan = deploymentPlan(project, service);
    if (execution) plan.execution = execution;
    if (plan.settings?.environment === 'release' && plan.settings.portableImage && !promoteJobId) {
      throw new HttpError(400, 'release 배포에는 검증된 test 이미지를 선택하세요.');
    }
    if (promoteJobId) {
      const previous = queryOne<{ commitSha: string; plan: string; evidence: string }>(
        "SELECT commitSha, plan, evidence FROM build_jobs WHERE id=? AND status='deployed'", promoteJobId);
      const testPlan = previous?.plan ? JSON.parse(previous.plan) as DeploymentPlan : null;
      const evidence = previous?.evidence ? JSON.parse(previous.evidence) as BuildEvidence : null;
      const buildArgs = (item: DeploymentPlan) => item.build.argv.filter((_, i) => i !== item.build.argv.indexOf('--tag') + 1);
      if (!testPlan || !evidence?.verifiedAt || !/^sha256:[a-f0-9]{64}$/.test(evidence.image) ||
          previous?.commitSha !== commitSha || testPlan.projectId !== project.id ||
          testPlan.source.repository !== plan.source.repository || testPlan.source.sourcePath !== plan.source.sourcePath ||
          plan.settings?.environment !== 'release' || testPlan.settings?.environment !== 'test' ||
          !plan.settings.portableImage || !testPlan.settings.portableImage ||
          JSON.stringify(buildArgs(testPlan)) !== JSON.stringify(buildArgs(plan))) {
        throw new HttpError(400, '동일 프로젝트·커밋·빌드 설정의 검증된 test 이미지를 선택하세요.');
      }
      plan.promotion = { jobId: promoteJobId, image: evidence.image };
    }
    const source = { repository: plan.source.repository, branch: plan.source.branch, sourcePath: plan.source.sourcePath };
    const job: BuildJob = { id: randomUUID(), serviceId, commitSha, source, build: plan.build, createdAt: new Date().toISOString(), status: 'queued', active: 0, error: null };
    const inserted = db.prepare(`
      INSERT INTO build_jobs(id, serviceId, commitSha, source, build, createdAt, plan, projectDeploymentId) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(serviceId, commitSha) WHERE status IN ('queued','running') DO NOTHING
    `).run(job.id, serviceId, commitSha, JSON.stringify(job.source), JSON.stringify(job.build), job.createdAt, JSON.stringify(plan), projectDeploymentId);
    if (!inserted.changes) throw new HttpError(409, '같은 서비스와 커밋이 이미 대기열에 있습니다.');
    event('build.queued', { id: job.id, name: service.name });
    return job;
  }
  return {
    installers: installerReleases(db, path === ':memory:' ? undefined : resolve(dirname(path), 'installers'),
      id => requireRecord(getProject(id))),
    getDeploymentDomain,
    setDeploymentDomain(value: unknown) {
      if (!domainEditable) throw new HttpError(409, '운영 서버의 기본 도메인은 설치 설정에서 관리합니다.');
      const domain = deploymentDomain(value, true);
      db.prepare('UPDATE deployment_settings SET domain=? WHERE id=1').run(domain);
      return domain;
    },
    nginxBindAddress() {
      return queryOne<{ bindAddress: string }>('SELECT bindAddress FROM nginx_state WHERE id=1')!.bindAddress;
    },
    setNginxBindAddress(address: string) {
      db.prepare('UPDATE nginx_state SET bindAddress=? WHERE id=1').run(address);
    },
    nginxState() {
      const row = queryOne<{ draft: string; applied: string; previous: string | null }>('SELECT draft,applied,previous FROM nginx_state WHERE id=1')!;
      return {
        sites: JSON.parse(row.draft) as NginxSite[], applied: JSON.parse(row.applied) as NginxSite[],
        previous: row.previous === null ? null : JSON.parse(row.previous) as NginxSite[]
      };
    },
    saveNginxSites(sites: NginxSite[]) {
      db.prepare('UPDATE nginx_state SET draft=? WHERE id=1').run(JSON.stringify(sites));
    },
    applyNginxSites(sites: NginxSite[], rollback: boolean) {
      const value = JSON.stringify(sites);
      db.prepare(`UPDATE nginx_state SET previous=applied, applied=?${rollback ? ', draft=?' : ''} WHERE id=1`)
        .run(value, ...(rollback ? [value] : []));
    },
    forgejoSettings,
    forgejoOrigin,
    configureForgejo(dataPath: string, port: number) {
      return transaction(() => {
        db.prepare('INSERT OR IGNORE INTO forgejo_settings(id,dataPath,port) VALUES(1,?,?)').run(dataPath, port);
        return forgejoSettings()!;
      });
    },
    setForgejoPort(previous: number, port: number) {
      db.prepare('UPDATE forgejo_settings SET port=? WHERE id=1 AND port=? AND owner IS NULL').run(port, previous);
      return forgejoSettings()!;
    },
    setForgejoToken(owner: string | null, token?: string) {
      transaction(() => {
        const ciphertext = owner && token ? secrets.encrypt(token, JSON.stringify(['forgejo', owner]), !hasSecrets()) : null;
        db.prepare('UPDATE forgejo_settings SET owner=?, ciphertext=? WHERE id=1').run(owner, ciphertext);
      });
    },
    getForgejoToken() {
      const row = queryOne<{ owner: string; ciphertext: string }>('SELECT owner,ciphertext FROM forgejo_settings WHERE id=1 AND ciphertext IS NOT NULL');
      if (!row) return;
      try { return { owner: row.owner, token: secrets.decrypt(row.ciphertext, JSON.stringify(['forgejo', row.owner])) }; }
      catch { throw new HttpError(503, 'Forgejo 관리 토큰을 읽지 못했습니다. 서버의 Git 키 파일을 확인하세요.'); }
    },
    snapshot(): Snapshot {
      return {
        deploymentDomain: { domain: getDeploymentDomain(), editable: domainEditable },
        projects: queryAll<Project>('SELECT * FROM projects ORDER BY createdAt DESC, rowid DESC').map(projectView),
        services: queryAll<ServiceRow>('SELECT * FROM services ORDER BY createdAt, rowid').map(formatService),
        mcps: queryAll<Omit<McpServer, 'status'>>('SELECT * FROM mcps ORDER BY createdAt DESC, rowid DESC').map(mcp => ({ ...mcp, status: 'unverified' })),
        bindings: queryAll<Binding>('SELECT * FROM bindings ORDER BY createdAt DESC'),
        events: queryAll<Activity>('SELECT * FROM events ORDER BY id DESC LIMIT 30'),
        buildJobs: queryAll<Omit<BuildJobSummary, 'evidence'> & { evidence: string | null }>(`
          SELECT j.id, j.serviceId, j.commitSha, j.createdAt, progress.phase, health.status AS health, health.checkedAt,
                 CASE WHEN j.staged=1 THEN 'running' ELSE j.status END AS status, j.active, j.error, j.evidence,
                 j.projectDeploymentId, CASE WHEN j.active=1 AND COALESCE(json_extract(j.release, '$.offline'),0)=0 THEN json_extract(j.release, '$.upstreamPort') END AS hostPort
          FROM build_jobs j LEFT JOIN deployment_progress progress ON progress.jobId=j.id
          LEFT JOIN runtime_health health ON health.jobId=j.id ORDER BY j.rowid`).map(withEvidence),
        capabilities: { deployment: false, mcpExecution: false, authentication: false }
      };
    },
    enqueueRollback(previousId: string, activeId: string) {
      return transaction(() => {
        type Row = { id: string; serviceId: string; commitSha: string; plan: string; release: string; projectDeploymentId: string | null };
        const failed = () => new HttpError(409, '동일한 설정의 독립 서비스만 복구할 수 있습니다. 진행 중인 작업, 데이터 연결과 배포 설정을 확인하세요.');
        const active = requireRecord(queryOne<Row>('SELECT * FROM build_jobs WHERE active=1 AND id=?', activeId));
        const old = requireRecord(queryOne<Row>(`SELECT * FROM build_jobs WHERE serviceId=? AND id=? AND
          active=0 AND staged=0 AND status='deployed' AND rowid < (SELECT rowid FROM build_jobs WHERE id=?)`,
          active.serviceId, previousId, activeId));
        const service = formatService(requireRecord(getService(active.serviceId)));
        const project = requireRecord(getProject(service.projectId));
        if (queryOne(`SELECT 1 FROM build_jobs j JOIN services s ON s.id=j.serviceId
          WHERE s.projectId=? AND (j.status IN ('queued','running') OR j.staged=1)`, project.id)) throw failed();
        const plan = deploymentPlan(project, service);
        const compatible = (record: Row) => {
          const saved = JSON.parse(record.plan) as DeploymentPlan | null;
          if (!saved || record.projectDeploymentId || saved.execution || !saved.settings || saved.settings.databaseRef ||
              saved.settings.storageRef || saved.settings.redisRef || saved.settings.migration.length) return false;
          const contract = (value: DeploymentPlan) => [value.source, value.settings, value.nginxRoute, value.healthCheck,
            value.run.argv.slice(value.run.argv.indexOf('--restart'), -1), value.language];
          return isDeepStrictEqual(contract(saved), contract(plan));
        };
        if (!compatible(old) || !compatible(active) || queryOne(
          'SELECT 1 FROM project_variables WHERE projectId=? AND environment=?', project.id, plan.settings!.environment)) throw failed();
        const { image } = JSON.parse(old.release) as Release;
        if (!/^sha256:[a-f0-9]{64}$/.test(image)) throw failed();
        plan.rollback = { image, jobId: previousId, replaces: activeId };
        const id = randomUUID();
        db.prepare(`INSERT INTO build_jobs(id,serviceId,commitSha,source,build,createdAt,plan)
          SELECT ?,serviceId,commitSha,source,build,?,? FROM build_jobs WHERE id=?`)
          .run(id, new Date().toISOString(), JSON.stringify(plan), previousId);
        event('rollback.queued', { id, name: service.name });
        return { id };
      });
    },
    setVariable(projectId: string, environment: DeployEnvironment, name: string, value: unknown) {
      return transaction(() => {
        const project = requireRecord(getProject(projectId));
        checkSourceIdle(projectId);
        if (!/^APP_[A-Z0-9_]{1,60}$/.test(name)) throw new HttpError(400, 'APP_로 시작하는 대문자, 숫자, 밑줄을 사용하세요.');
        if (value === null) {
          db.prepare('DELETE FROM project_variables WHERE projectId=? AND environment=? AND name=?').run(projectId,environment,name);
        } else {
          if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0')) throw new HttpError(400, '변수 값을 1~4096자로 입력하세요.');
          const sealed = secrets.encrypt(value,variableScope(projectId,environment,name),!hasSecrets());
          db.prepare('INSERT OR REPLACE INTO project_variables VALUES (?,?,?,?)').run(projectId,environment,name,sealed);
        }
        event('project.variables_changed',{id:projectId,name:project.name+' · '+environment+' · '+name});
      });
    },
    runtimeVariables(projectId: string, environment: DeployEnvironment): Record<string,string> {
      const rows = db.prepare('SELECT name,ciphertext FROM project_variables WHERE projectId=? AND environment=?')
        .all(projectId,environment) as {name:string; ciphertext:string}[];
      return Object.fromEntries(rows.map(row=>[row.name,secrets.decrypt(row.ciphertext,variableScope(projectId,environment,row.name))]));
    },
    accountCredentials,
    listAccounts: () => queryAll<GitAccount>('SELECT id,provider,origin,username FROM git_accounts ORDER BY rowid'),
    saveAccount(origin: string, auth: GitAuth, existing?: string) {
      return transaction(() => {
        const account = { id: existing ?? randomUUID(), provider: auth.provider, username: auth.username, origin };
        if (existing) {
          const old = requireRecord(queryOne<GitAccount>('SELECT * FROM git_accounts WHERE id=?', existing));
          if (accountScope(old) !== accountScope(account)) throw new HttpError(409, '같은 계정의 새 PAT를 입력하세요.');
        }
        if (!existing && queryOne('SELECT id FROM git_accounts WHERE origin=? AND username=?', origin, auth.username))
          throw new HttpError(409, '등록된 계정입니다. PAT 교체를 이용하세요.');
        const sealed = secrets.encrypt(auth.token, accountScope(account), !hasSecrets());
        db.prepare('INSERT INTO git_accounts VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ciphertext=excluded.ciphertext')
          .run(account.id, account.provider, origin, account.username, sealed);
        event('git.account_saved', { id: account.id, name: account.username });
        return account;
      });
    },
    deleteAccount(id: string) {
      return transaction(() => {
        if (queryOne('SELECT 1 FROM project_accounts WHERE accountId=?', id)) throw new HttpError(409, '먼저 프로젝트 설정에서 계정 연결을 해제하세요.');
        const old = requireRecord(queryOne<GitAccount>('SELECT username FROM git_accounts WHERE id=?', id));
        db.prepare('DELETE FROM git_accounts WHERE id=?').run(id);
        event('git.account_deleted', { id, name: old.username });
      });
    },
    changeRepository(id: string, repository: string, branch: string, accountId?: string) {
      return transaction(() => {
        const old = requireRecord(getProject(id));
        checkSourceIdle(id);
        if (old.repository && repository !== old.repository && queryOne('SELECT 1 FROM project_variables WHERE projectId=?',id))
          throw new HttpError(409, '저장소 변경 전 기존 앱 환경 변수를 제거하세요.');
        db.prepare('DELETE FROM project_accounts WHERE projectId=?').run(id);
        db.prepare('DELETE FROM project_git_auth WHERE projectId=?').run(id);
        db.prepare('UPDATE projects SET repository=?,branch=? WHERE id=?').run(repository, branch, id);
        const project = { ...old, repository, branch };
        if (accountId) linkAccount(project, accountId);
        event('project.repository_changed', project);
        return projectView(project);
      });
    },
    createProject(input: ProjectInput, auth?: GitAuth, accountId?: string) { return transaction(() => {
      const record = { id: randomUUID(), ...input, createdAt: new Date().toISOString() };
      db.prepare('INSERT INTO projects VALUES (?,?,?,?,?,?,?)').run(record.id, record.name, record.kind, record.repository, record.branch, record.domain, record.createdAt);
      if (auth && accountId) throw new HttpError(400, 'Git 인증 방식은 하나만 선택하세요.');
      if (accountId) linkAccount(record, accountId);
      if (auth) saveAuth(record, auth);
      event('project.created', record);
      return projectView(record);
    }); },
    setGitAuth(projectId: string, auth: GitAuth | null): GitAuthSummary | null {
      return transaction(() => {
        const project = requireRecord(getProject(projectId));
        if (linkedAccount(projectId)) throw new HttpError(409, '설정에서 계정 PAT를 교체하거나 프로젝트 설정에서 연결을 해제하세요.');
        if (auth) {
          saveAuth(project, auth);
          event('project.git_auth_saved', project);
        } else if (db.prepare('DELETE FROM project_git_auth WHERE projectId=?').run(projectId).changes) {
          event('project.git_auth_deleted', project);
        }
        return authSummary(projectId);
      });
    },
    getGitAuth(projectId: string, repository: string): GitAuth | undefined {
      const linked = linkedAccount(projectId);
      if (linked) {
        if (getProject(projectId)?.repository !== repository || linked.origin !== new URL(repository).origin) return;
        const { provider, username, token } = accountCredentials(linked.id);
        return { provider, username, token };
      }
      const row = queryOne<GitAuthSummary & { ciphertext: string; repository: string }>(`
        SELECT a.provider, a.username, a.ciphertext, p.repository FROM project_git_auth a JOIN projects p
        ON p.id=a.projectId WHERE a.projectId=?`, projectId);
      if (!row || row.repository !== repository) return;
      const scope = authScope({ id: projectId, repository }, row);
      try { return { provider: row.provider, username: row.username, token: secrets.decrypt(row.ciphertext, scope) }; }
      catch { throw new HttpError(503, '저장된 Git 인증을 읽지 못했습니다. 서버의 Git 키 파일을 확인하세요.'); }
    },
    listSharedResources(): SharedResource[] {
      return queryAll<Omit<ResourceRow, 'ciphertext'>>(`SELECT ${resourceColumns} FROM shared_resources ORDER BY environment, name, kind`).map(resourceView);
    },
    ensureSharedResource(projectId: string, environment: DeployEnvironment, kind: SharedKind) {
      return transaction(() => {
        const project = requireRecord(getProject(projectId));
        const previous = queryOne<ResourceRow>('SELECT * FROM shared_resources WHERE projectId=? AND environment=? AND kind=?', projectId, environment, kind);
        if (previous) {
          const { ciphertext, ...metadata } = previous;
          return { resource: resourceView(metadata), secret: resourceSecret({ ...metadata, ciphertext }) };
        }
        const name = `dama_${project.id.replaceAll('-', '')}`;
        const id = `${kind}-${environment}-${project.id}`;
        const secret: [string, string] = [randomBytes(24).toString('hex'), randomBytes(24).toString('hex')];
        const ciphertext = secrets.encrypt(JSON.stringify(secret), JSON.stringify(['shared-resource', id]), !hasSecrets());
        db.prepare('INSERT INTO shared_resources(id, projectId, environment, kind, name, ciphertext) VALUES(?,?,?,?,?,?)')
          .run(id, projectId, environment, kind, name, ciphertext);
        return { resource: { id, projectId, environment, kind, name, ready: false }, secret };
      });
    },
    finishSharedResource(id: string): SharedResource {
      return transaction(() => {
        const row = requireRecord(queryOne<Omit<ResourceRow, 'ciphertext'>>(`SELECT ${resourceColumns} FROM shared_resources WHERE id=?`, id));
        if (!row.ready) {
          db.prepare('UPDATE shared_resources SET ready=1 WHERE id=?').run(id);
          event('shared_resource.created', { id, name: row.name });
        }
        return resourceView({ ...row, ready: 1 });
      });
    },
    sharedResourceBinding(id: string, projectId: string, environment: DeployEnvironment, kind: SharedKind) {
      const row = queryOne<ResourceRow>('SELECT * FROM shared_resources WHERE id=?', id);
      if (!row) return undefined;
      if (row.projectId !== projectId || row.environment !== environment || row.kind !== kind || !row.ready) {
        throw new HttpError(400, '준비된 현재 프로젝트·환경의 공용 자원을 선택하세요.');
      }
      const { ciphertext, ...metadata } = row;
      return { resource: resourceView(metadata), secret: resourceSecret({ ...metadata, ciphertext }) };
    },
    createMcp(input: McpInput) { return transaction(() => {
      validateManaged(input);
      const record = { id: randomUUID(), ...input, createdAt: new Date().toISOString() };
      db.prepare('INSERT INTO mcps(id,name,source,transport,endpoint,projectId,credentialRef,createdAt,serviceId) VALUES (?,?,?,?,?,?,?,?,?)').run(record.id, record.name, record.source, record.transport, record.endpoint, record.projectId, record.credentialRef, record.createdAt, record.serviceId ?? null);
      event('mcp.created', record); return { ...record, status: 'unverified' as const };
    }); },
    getService(id: string) { return formatService(requireRecord(getService(id))); },
    getProject(id: string) { return requireRecord(getProject(id)); },
    enqueueBuild(serviceId: string, commitSha: string, promoteJobId?: string): BuildJob {
      return transaction(() => {
        const service = requireRecord(getService(serviceId));
        if (pendingProjectDeployment(service.projectId)) throw new HttpError(409, '이 프로젝트의 배포가 진행 중입니다.');
        if (queryOne(`SELECT 1 FROM build_jobs WHERE serviceId=? AND active=1
          AND (json_type(plan, '$.execution.projectNetwork')='object' OR json_type(plan, '$.execution.projectIngress')='object')`, serviceId)) {
          throw new HttpError(409, '이 서비스는 내부 연결을 사용하는 프로젝트 배포에 속합니다. 프로젝트 배포를 사용하세요.');
        }
        return insertBuild(serviceId, commitSha, promoteJobId);
      });
    },
    checkProjectDeploymentServices(projectId: string, inputs: ServiceInput[]) {
      return projectDeploymentServices(projectId, inputs);
    },
    testedProjectCommit,
    projectDeployments(projectId: string): ProjectDeployment[] {
      requireRecord(getProject(projectId));
      const groups = db.prepare('SELECT id, environment, commitSha, createdAt, stepCount FROM project_deployments WHERE projectId=? ORDER BY rowid DESC LIMIT 30')
        .all(projectId) as unknown as (Omit<ProjectDeployment, 'steps' | 'status'> & { stepCount: number })[];
      return groups.map(({ stepCount, ...group }) => {
        const rows = db.prepare(`
          SELECT build_jobs.id AS jobId, services.name, (SELECT phase FROM deployment_progress WHERE jobId=build_jobs.id) AS phase, CASE WHEN build_jobs.staged=1 THEN 'running' ELSE build_jobs.status END AS status, build_jobs.error,
                 json_extract(build_jobs.plan, '$.basePath') AS basePath,
                 json_extract(build_jobs.plan, '$.execution.projectIngress.address') AS publicAddress
          FROM build_jobs JOIN services ON services.id=build_jobs.serviceId
          WHERE build_jobs.projectDeploymentId=? ORDER BY build_jobs.rowid
        `).all(group.id) as unknown as (Omit<ProjectDeployment['steps'][number], 'address'> & { basePath: string; publicAddress: string | null })[];
        const domain = getDeploymentDomain();
        const steps = rows.map(({ basePath, publicAddress, ...step }) => ({ ...step, address: publicAddress ?? ((domain ? 'https://' + domain : '') + basePath + '/') }));
        const status = steps.length !== stepCount || steps.some(step => step.status === 'failed') ? 'failed'
          : steps.every(step => step.status === 'deployed') ? 'deployed'
          : steps.some(step => step.status === 'running' || step.status === 'deployed') ? 'running' : 'queued';
        return { ...group, steps, status };
      });
    },
    enqueueProjectDeployment(projectId: string, environment: ProjectDeployEnvironment, sha: string,
      services: ProjectDeploymentService[], managed: Partial<Record<SharedKind, string>>, expected?: Pick<Project,'repository'|'branch'>): string {
      return transaction(() => {
        const current = requireRecord(getProject(projectId));
        if (expected && (current.repository !== expected.repository || current.branch !== expected.branch))
          throw new HttpError(409, '저장소 또는 브랜치가 변경되었습니다. 배포 계획을 다시 확인하세요.');
        if (environment === 'release' && !testedProjectCommit(projectId, sha)) {
          throw new HttpError(409, '먼저 같은 코드 버전의 프로젝트 테스트 배포를 완료하세요.');
        }
        const matches = projectDeploymentServices(projectId, services.map(service => service.input));
        const id = randomUUID();
        db.prepare('INSERT INTO project_deployments(id,projectId,environment,commitSha,createdAt,stepCount) VALUES(?,?,?,?,?,?)')
          .run(id, projectId, environment, sha, new Date().toISOString(), services.length);
        services.forEach(({ input, resources, useSavedMigration, execution }, index) => {
          const prior = matches[index];
          const existing = prior?.deployment;
          if (prior && execution?.projectIngress && !queryOne(
            "SELECT 1 FROM build_jobs WHERE serviceId=? AND json_type(plan, '$.execution.projectIngress')='object' LIMIT 1", prior.id
          )) throw new HttpError(409, `${prior.name} 이름이 기존 서비스에 사용되고 있습니다.`);
          if (input.deployment?.environment !== environment) throw new HttpError(400, '서비스의 배포 환경이 프로젝트 배포 환경과 다릅니다.');
          const refs = { postgres: existing?.databaseRef, minio: existing?.storageRef, redis: existing?.redisRef };
          for (const kind of resources) {
            refs[kind] ||= managed[kind];
            if (!refs[kind]) throw new HttpError(409, '데이터 연결이 바뀌었습니다. 프로젝트 배포를 다시 시도하세요.');
          }
          const serveAtRoot = input.deployment.serveAtRoot ?? existing?.serveAtRoot;
          const configured = { ...input, deployment: { ...input.deployment, ...(serveAtRoot ? { serveAtRoot } : {}),
            databaseRef: refs.postgres ?? '',
            migration: useSavedMigration && existing ? existing.migration : input.deployment.migration,
            storageRef: refs.minio, redisRef: refs.redis } };
          const service = prior ? replaceService(prior.id, configured) : insertService(projectId, configured);
          insertBuild(service.id, sha, undefined, id, execution);
        });
        return id;
      });
    },
    cancelBuild(id: string): void {
      transaction(() => {
        const job = requireRecord(queryOne<{ name: string; status: string; projectDeploymentId: string | null }>('SELECT services.name, build_jobs.status, build_jobs.projectDeploymentId FROM build_jobs JOIN services ON services.id = build_jobs.serviceId WHERE build_jobs.id = ?', id));
        if (job.status !== 'queued') throw new HttpError(409, '대기 중인 작업만 취소할 수 있습니다.');
        if (job.projectDeploymentId) {
          if (queryOne("SELECT 1 FROM build_jobs WHERE projectDeploymentId=? AND (status='running' OR staged=1)", job.projectDeploymentId)) {
            throw new HttpError(409, '이 프로젝트의 배포 단계가 실행 중입니다.');
          }
          cancelProjectDeploymentSteps(job.projectDeploymentId, '프로젝트 배포가 취소되어 실행하지 않았습니다.');
        } else db.prepare('DELETE FROM build_jobs WHERE id = ?').run(id);
        event('build.cancelled', { id, name: job.name });
      });
    },
    claimBuild(): ClaimedBuild | undefined {
      return transaction(() => {
        if (queryOne("SELECT id FROM build_jobs WHERE status='running'")) throw new HttpError(409, '실행 중인 작업이 있습니다.');
        const row = queryOne<Omit<BuildJobSummary, 'evidence'> & { evidence: string | null; source: string; build: string; plan: string | null }>(
          "SELECT * FROM build_jobs WHERE status='queued' ORDER BY rowid LIMIT 1"
        );
        if (!row) return;
        db.prepare("UPDATE build_jobs SET status='running' WHERE id=?").run(row.id);
        return {
          ...withEvidence(row), status: 'running',
          source: JSON.parse(row.source) as BuildJob['source'],
          build: JSON.parse(row.build) as BuildJob['build'],
          plan: row.plan ? JSON.parse(row.plan) as ClaimedBuild['plan'] : null
        };
      });
    },
    runningBuildId(): string | undefined {
      return queryOne<{ id: string }>("SELECT id FROM build_jobs WHERE status='running'")?.id;
    },
    databasePath: path,
    retiredContainer(id: string) {
      return queryOne<{name:string; serviceId:string; container:string; image:string}>(`
        SELECT s.name, j.serviceId, json_extract(j.release,'$.container') AS container, json_extract(j.release,'$.image') AS image
        FROM build_jobs j JOIN services s ON j.serviceId=s.id WHERE j.id=? AND j.status='deployed' AND j.active=0 AND j.staged=0
          AND j.projectDeploymentId IS NULL AND j.plan IS NOT NULL
          AND json_extract(j.evidence,'$.verifiedAt') IS NULL
          AND NOT EXISTS (SELECT 1 FROM build_jobs b WHERE b.status IN ('queued','running') OR b.staged=1)
          AND NOT EXISTS (SELECT 1 FROM build_jobs b WHERE json_extract(b.plan,'$.promotion.jobId')=j.id OR json_extract(b.plan,'$.rollback.jobId')=j.id)
          AND (SELECT count(*) FROM build_jobs b WHERE b.serviceId=j.serviceId AND b.status='deployed' AND b.rowid>j.rowid)>=2`,id);
    },
    cleanupEnabled: () => Boolean(queryOne('SELECT 1 FROM cleanup_policy WHERE enabled=1')),
    setCleanup(enabled: boolean) {
      db.prepare('INSERT INTO cleanup_policy(id,enabled) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled').run(Number(enabled));
    },
    claimCleanup() {
      return Boolean(db.prepare('UPDATE cleanup_policy SET lastRun=? WHERE enabled=1 AND lastRun<?').run(Date.now(),Date.now()-86400000).changes);
    },
    recordCleanup(result: {removed:number;failed:number;skipped:number}) {
      event('storage.cleanup',{id:'storage',name:`정리 ${result.removed} · 제외 ${result.skipped} · 실패 ${result.failed}`});
    },
    recordHealth(id: string, status: 'ok' | 'failed' | 'unknown') {
      transaction(() => {
        const item = queryOne<{ name: string; prior: string | null }>(`SELECT s.name, h.status AS prior FROM build_jobs j
          JOIN services s ON s.id=j.serviceId LEFT JOIN runtime_health h ON h.jobId=j.id WHERE j.id=? AND j.active=1`, id);
        if (!item) return;
        db.prepare('INSERT OR REPLACE INTO runtime_health VALUES (?,?,?)').run(id, status, new Date().toISOString());
        if (item.prior !== status) event('health.' + status, { id, name: item.name });
      });
    },
    recordPhase(id: string, phase: string) {
      db.prepare('INSERT OR REPLACE INTO deployment_progress VALUES (?,?,?)').run(id, phase, new Date().toISOString());
    },
    logMode() {
      const policy = queryOne<{ mode: string; untilTime: number | null }>('SELECT mode,untilTime FROM log_policy');
      return policy && (!policy.untilTime || policy.untilTime > Date.now()) ? policy.mode : 'economy';
    },
    setLogMode(mode: unknown) {
      if (mode !== 'economy' && mode !== 'standard' && mode !== 'debug') throw new HttpError(400, '로그 정책을 선택하세요.');
      db.prepare('INSERT OR REPLACE INTO log_policy VALUES (1,?,?)').run(mode, mode === 'debug' ? Date.now()+3600000 : null);
    },
    recordEvidence(id: string, evidence: BuildEvidence): void {
      if (!db.prepare("UPDATE build_jobs SET evidence=? WHERE id=? AND status='running'").run(JSON.stringify(evidence), id).changes) {
        throw new Error('실행 중인 배포를 찾을 수 없습니다.');
      }
    },
    recordCandidate(id: string, release: Release): void {
      const result = db.prepare("UPDATE build_jobs SET release=? WHERE id=? AND status='running'")
        .run(JSON.stringify(release), id);
      if (!result.changes) throw new Error('실행 중인 배포를 찾을 수 없습니다.');
    },
    runningCandidate(id: string): Release | undefined {
      const row = queryOne<{ release: string | null }>("SELECT release FROM build_jobs WHERE id=? AND status='running'", id);
      return row?.release ? JSON.parse(row.release) as Release : undefined;
    },
    requireBuildForLogs(id: string): void {
      const job = requireRecord(queryOne<{ status: BuildJobSummary['status'] }>('SELECT status FROM build_jobs WHERE id=?', id));
      if (job.status === 'queued') throw new HttpError(409, '대기 중인 배포에는 아직 앱 로그가 없습니다.');
    },
    projectDeploymentForBuild(id: string): string | null | undefined {
      return queryOne<{ projectDeploymentId: string | null }>('SELECT projectDeploymentId FROM build_jobs WHERE id=?', id)?.projectDeploymentId;
    },
    hasQueuedProjectSteps(id: string): boolean {
      return Boolean(queryOne("SELECT 1 FROM build_jobs WHERE projectDeploymentId=? AND status='queued'", id));
    },
    stagedProjectReleases(id: string): (Release & { serviceId: string; name: string })[] {
      return (db.prepare(`
        SELECT build_jobs.release, build_jobs.serviceId, services.name
        FROM build_jobs JOIN services ON services.id=build_jobs.serviceId
        WHERE projectDeploymentId=? AND staged=1 ORDER BY build_jobs.rowid`).all(id) as { release: string; serviceId: string; name: string }[])
        .map(row => ({ ...JSON.parse(row.release) as Release, serviceId: row.serviceId, name: row.name }));
    },
    activeReleases(): (Release & { serviceId: string })[] {
      return queryAll<{ release: string; serviceId: string }>('SELECT release,serviceId FROM build_jobs WHERE active=1 ORDER BY serviceId')
        .map(row => ({ ...JSON.parse(row.release) as Release, serviceId: row.serviceId }));
    },
    refreshReleasePorts(releases: Release[]): void {
      transaction(() => {
        const update = db.prepare("UPDATE build_jobs SET release=json_set(release, '$.upstreamPort', ?, '$.offline', json(?)) WHERE id=? AND active=1");
        for (const release of releases) {
          if (!update.run(release.upstreamPort, JSON.stringify(!!release.offline), release.deploymentId).changes) {
            throw new Error('복구 중 활성 배포가 변경되었습니다.');
          }
        }
      });
    },
    finishBuild(id: string, result: { release: Release } | { error: string }): void {
      transaction(() => {
        const job = requireRecord(queryOne<{ serviceId: string; name: string; projectDeploymentId: string | null }>(`
          SELECT build_jobs.serviceId, services.name, build_jobs.projectDeploymentId FROM build_jobs JOIN services
          ON services.id=build_jobs.serviceId WHERE build_jobs.id=? AND build_jobs.status='running'
        `, id));
        if ('release' in result) {
          if (job.projectDeploymentId && queryOne("SELECT 1 FROM build_jobs WHERE projectDeploymentId=? AND status='queued'", job.projectDeploymentId)) {
            db.prepare("UPDATE build_jobs SET status='deployed',release=?,staged=1 WHERE id=?").run(JSON.stringify(result.release), id);
            return;
          }
          if (job.projectDeploymentId) {
            const staged = db.prepare('SELECT id, serviceId FROM build_jobs WHERE projectDeploymentId=? AND staged=1')
              .all(job.projectDeploymentId) as { id: string; serviceId: string }[];
            const group = requireRecord(queryOne<{ stepCount: number }>('SELECT stepCount FROM project_deployments WHERE id=?', job.projectDeploymentId));
            if (staged.length + 1 !== group.stepCount) throw new Error('프로젝트의 배포 단계가 모두 준비되지 않았습니다.');
            for (const step of staged) {
              db.prepare('UPDATE build_jobs SET active=0 WHERE serviceId=? AND active=1').run(step.serviceId);
              db.prepare('UPDATE build_jobs SET staged=0,active=1 WHERE id=?').run(step.id);
            }
          }
          db.prepare('UPDATE build_jobs SET active=0 WHERE serviceId=? AND active=1').run(job.serviceId);
          db.prepare("UPDATE build_jobs SET status='deployed',release=?,active=1 WHERE id=?").run(JSON.stringify(result.release), id);
          event('build.deployed', { id, name: job.name });
        } else {
          db.prepare("UPDATE build_jobs SET status='failed',error=? WHERE id=?").run(result.error, id);
          if (job.projectDeploymentId) cancelProjectDeploymentSteps(job.projectDeploymentId, `${job.name} 배포가 실패해 실행하지 않았습니다.`);
          event('build.failed', { id, name: job.name });
        }
      });
    },
    createService(projectId: string, input: ServiceInput) { return transaction(() => insertService(projectId, input)); },
    updateService(id: string, input: ServiceInput) {
      return transaction(() => {
        const current = requireRecord(getService(id));
        if (pendingProjectDeployment(current.projectId)) throw new HttpError(409, '이 프로젝트의 배포가 진행 중입니다.');
        return replaceService(id, input);
      });
    },
    bind(projectId: string, input: BindingInput) { return transaction(() => {
      const project = requireRecord(getProject(projectId));
      const mcp = requireRecord(getMcp(input.mcpId));
      const record = { id: randomUUID(), projectId, ...input, createdAt: new Date().toISOString() };
      db.prepare('INSERT INTO bindings VALUES (?,?,?,?,?)').run(record.id, projectId, record.mcpId, record.policy, record.createdAt);
      event('binding.created', { id: record.id, name: `${project.name} → ${mcp.name}` }); return record;
    }); },
    remove(type: ResourceType, id: string) { return transaction(() => {
      const table = { projects: 'projects', services: 'services', mcps: 'mcps', bindings: 'bindings' }[type];
      if (!table) throw new HttpError(404, '항목을 찾을 수 없습니다.');
      const record = requireRecord(queryOne<{ id: string; name?: string }>(`SELECT * FROM ${table} WHERE id = ?`, id));
      if (type === 'projects' && queryOne('SELECT id FROM shared_resources WHERE projectId=?', id)) throw new HttpError(409, '이 프로젝트의 공용 자원과 데이터를 먼저 정리하세요.');
      if (type === 'projects' && queryOne('SELECT id FROM installer_releases WHERE projectId=?', id)) throw new HttpError(409, '설치형 버전 기록이 있는 프로젝트는 삭제할 수 없습니다.');
      if (type === 'projects' && db.prepare('SELECT id FROM mcps WHERE projectId = ?').get(id)) throw new HttpError(409, '이 프로젝트가 제공하는 MCP를 먼저 삭제하세요.');
      if (type === 'services' && db.prepare('SELECT id FROM mcps WHERE serviceId = ?').get(id)) throw new HttpError(409, '이 서비스를 제공자로 등록한 MCP를 먼저 삭제하세요.');
      if (type === 'services' || type === 'projects') {
        const scope = type === 'services' ? 'services.id' : 'services.projectId';
        const live = queryOne(`SELECT build_jobs.id FROM build_jobs JOIN services ON services.id=build_jobs.serviceId
          WHERE ${scope}=? AND (build_jobs.active=1 OR build_jobs.status='running'
            OR build_jobs.staged=1 OR (build_jobs.projectDeploymentId IS NOT NULL AND build_jobs.status='queued'))`, id);
        if (live) throw new HttpError(409, '실행 중인 배포 또는 활성 서비스 경로가 있습니다.');
      }
      db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
      event(`${type}.deleted`, { id, name: record.name ?? 'MCP 연결' });
    }); },
    close() { db.close(); }
  };
}

export type Store = ReturnType<typeof createStore>;
