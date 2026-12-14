import type { GitAccount, Snapshot, DeploymentPlan, Language, GitAuthSummary, GitCommit, DeployEnvironment, SharedKind, SharedResource, ForgejoStatus, ForgejoRepository, NginxState, ProjectDeployEnvironment, ProjectDeployment, ProjectDeploymentPreview, ProjectView, DeploymentLogs, DeploymentLogView, InstallerAsset, InstallerRelease } from '../src/types.js';
type EditorType = 'project' | 'service' | 'mcp' | 'binding' | 'git-auth';
type View = 'overview' | 'projects' | 'services' | 'mcps' | 'connections' | 'activity' | 'shared' | 'settings';
let refreshVersion = 0;
let state: Snapshot = { deploymentDomain: { domain: '', editable: true }, projects: [], services: [], mcps: [], bindings: [], events: [], buildJobs: [], capabilities: { deployment: false, mcpExecution: false, authentication: false } };
let view: View = 'overview';
let editorType: EditorType = 'project';
let editingServiceId = '';
let editingGitProjectId = '';
type SharedStatus = { environment: DeployEnvironment; available: boolean; services: { kind: SharedKind; status: string }[] };
let shared: { environments: SharedStatus[]; resources: SharedResource[] } | null = null;
let sharedMessage = '';
let sharedBusy = false;
let forgejo: ForgejoStatus | null = null;
let repositories: ForgejoRepository[] = [];
let forgejoMessage = '';
let forgejoBusy = false;
let forgejoPoll: ReturnType<typeof setTimeout> | undefined;
let forgejoDiagnostic = '';
let forgejoDiagnosticBusy = false;
let nginx: NginxState | null = null;
let nginxEdit = '';
let nginxMessage = '';
let nginxBusy = false;
const sharedLabels: Record<SharedKind, string> = { postgres: 'PostgreSQL', minio: 'MinIO', redis: 'Redis' };
let lastPlan: DeploymentPlan | null = null;
function $<T extends HTMLElement = HTMLElement>(selector: string): T {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`화면 요소를 찾을 수 없습니다: ${selector}`);
  return element;
}
function control(name: string): HTMLInputElement | HTMLSelectElement {
  const element = $<HTMLFormElement>('#editor-form').elements.namedItem(name);
  if (!(element instanceof HTMLInputElement || element instanceof HTMLSelectElement)) throw new Error(`입력 항목을 찾을 수 없습니다: ${name}`);
  return element;
}
function errorMessage(error: unknown): string { return error instanceof Error ? error.message : '요청에 실패했습니다.'; }
function isView(value: string): value is View { return Object.hasOwn(titles, value); }
function isEditorType(value: string): value is EditorType { return ['project', 'service', 'mcp', 'binding', 'git-auth'].includes(value); }
const escape = (value: unknown): string => String(value ?? '').replace(/[&<>"']/g, char => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } as Record<string, string>)[char]));
const serviceDisplayName = (name?: string): string => name === 'dama-domain-web' ? '커스텀 도메인 웹 · 자동 배포' : name ?? '';
const titles = {
  overview: ['대시보드', '운영 현황', '프로젝트별 최근 배포와 서비스 상태를 확인하세요.'],
  settings: ['설정', '워크스페이스 설정', 'Git 계정과 저장 공간을 관리하세요.'],
  projects: ['프로젝트', '프로젝트', '웹 앱, API, MCP 서버를 하나의 목록에서 관리하세요.'],
  shared: ['인프라', '인프라', '환경별 공용 인스턴스를 켜고 프로젝트에 필요한 자원을 준비하세요.'],
  services: ['서비스', '언어는 달라도, 운영은 한곳에서.', '모노레포의 Python · Rust · TypeScript 서비스를 독립적으로 설정하세요.'],
  mcps: ['MCP 레지스트리', '도구를 한곳에 모으세요.', '직접 배포한 MCP와 외부 MCP의 연결 정보를 관리하세요.'],
  connections: ['연결 관리', '필요한 도구를, 필요한 곳에.', '프로젝트가 사용할 MCP와 향후 실행 정책을 지정하세요.'],
  activity: ['활동 기록', '변경의 흐름을 확인하세요.', '프로젝트와 MCP의 등록·삭제·연결 이력입니다.']
};
const actionNames: Record<string, string> = { 'project.variables_changed': '환경 변수 변경', 'storage.cleanup': '저장 공간 정리', 'rollback.queued': '이미지 복구 요청', 'health.ok': '서비스 정상', 'health.failed': '서비스 응답 오류', 'health.unknown': '서비스 확인 불가', 'git.account_saved': 'Git 계정 저장', 'git.account_deleted': 'Git 계정 삭제', 'project.repository_changed': '저장소 변경', 'project.created': '프로젝트 등록', 'project.git_auth_saved': 'Git 인증 저장', 'project.git_auth_deleted': 'Git 인증 해제', 'shared_resource.created': '공용 자원 생성', 'service.created': '서비스 등록', 'service.updated': '서비스 수정', 'services.deleted': '서비스 삭제', 'build.queued': '빌드 작업 등록', 'build.cancelled': '빌드 작업 취소', 'build.deployed': '배포 완료', 'build.failed': '배포 실패', 'mcp.created': 'MCP 등록', 'binding.created': 'MCP 연결', 'projects.deleted': '프로젝트 삭제', 'mcps.deleted': 'MCP 삭제', 'bindings.deleted': '연결 해제' };
async function request<T = unknown>(path: string, method = 'GET', data?: unknown): Promise<T> {
  const binary = data instanceof Blob;
  const contentType = binary ? 'application/octet-stream' : 'application/json';
  const res = await fetch(path, { method, headers: data ? { 'Content-Type': contentType } : {},
    body: binary ? data : data ? JSON.stringify(data) : undefined });
  const body: unknown = await res.json();
  if (!res.ok) throw new Error(typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string' ? body.error : '요청에 실패했습니다.');
  return body as T;
}
function showError(error: unknown) { $('#error').textContent = errorMessage(error); $('#error').hidden = false; }
async function refresh() {
  const version = ++refreshVersion;
  const next = await request<Snapshot>('/api/state');
  if (version !== refreshVersion) return;
  state = next;
  $('#error').hidden = true;
  render();
}
function empty(icon: string, title: string, copy: string, type: EditorType | '', label: string): string {
  return `<div class="empty"><span class="empty-icon">${icon}</span><h3>${title}</h3><p>${copy}</p>${type ? `<button class="button secondary" data-open="${type}">${label}</button>` : ''}</div>`;
}
let detailId = '';
let tab = '개요';
function projectJobs(id: string) {
  const ids = new Set(state.services.filter(item => item.projectId === id).map(item => item.id));
  return state.buildJobs.filter(job => ids.has(job.serviceId)).reverse();
}
function healthState(job: Snapshot['buildJobs'][number]) {
  if (!job.checkedAt || Date.now() - Date.parse(job.checkedAt) >= 150000) return 'unknown';
  return job.health ?? 'unknown';
}
function runtimeStatus(jobs: Snapshot['buildJobs']) {
  const live = jobs.filter(job => job.active);
  if (!live.length) return '<span class="badge neutral">미배포</span>';
  if (live.some(job => healthState(job) === 'failed')) return '<span class="badge failed">응답 오류</span>';
  if (live.some(job => healthState(job) !== 'ok')) return '<span class="badge waiting">활성 · 상태 미확인</span>';
  return '<span class="badge healthy">정상 응답</span>';
}
function projectSummaries() {
  const byService = new Map(state.services.map(service=>[service.id, service.projectId]));
  const byProject = new Map(state.projects.map(p=>[p.id, {p, jobs: [] as Snapshot['buildJobs'], failed:false, attention:false}]));
  const seen = new Set<string>();
  for (let i = state.buildJobs.length-1; i >= 0; i--) {
    const job = state.buildJobs[i];
    const entry = byProject.get(byService.get(job.serviceId) ?? '');
    if (!entry) continue;
    entry.jobs.push(job);
    if (!seen.has(job.serviceId) && job.status === 'failed') entry.failed = true;
    seen.add(job.serviceId);
    if (entry.failed || (job.active && healthState(job) !== 'ok')) entry.attention = true;
  }
  return [...byProject.values()];
}
function projectCards(projects: ReturnType<typeof projectSummaries>) {
  if (!state.projects.length) return empty('▦', '첫 프로젝트를 만들어 보세요', '이름만 입력해도 시작할 수 있습니다.', 'project', '프로젝트 추가');
  if (view === 'overview') projects.sort((a,b)=>Number(b.attention)-Number(a.attention));
  return `<div class="card-grid">${projects.map(({p,jobs,failed}) => {
    return `<article class="project-card"><div class="card-top"><span class="app-icon">${p.kind === 'mcp' ? '⌘' : '▦'}</span>${runtimeStatus(jobs)}</div>
      <h3>${escape(p.name)}</h3><p class="domain">${escape(p.repository || 'Git 미연결')}</p>
      <div class="project-meta"><span>서비스 ${state.services.filter(item => item.projectId === p.id).length}개</span>
      ${failed ? '<span class="badge failed">최근 작업 실패</span>' : jobs.some(j => ['running','queued'].includes(j.status)) ? '<span class="badge waiting">배포 진행 중</span>' : ''}</div>
      <div class="card-bottom"><span>${escape(p.domain || p.defaultUrl)}</span><button class="button secondary small" data-detail="${p.id}">상세 보기 →</button></div></article>`;
  }).join('')}</div>`;
}
function projectDetail(p: ProjectView) {
  const services = state.services.filter(item => item.projectId === p.id);
  const jobs = projectJobs(p.id);
  const add = `<button class="button secondary" data-open="service" data-project="${p.id}">＋ 서비스 추가</button>`;
  const version = `<button class="button secondary" data-project-installers="${p.id}">설치형 버전 관리</button>`;
  const deploy = p.repository ? `<button class="button primary" data-project-deploy="${p.id}">프로젝트 배포</button>` : '';
  const link = `<button class="button secondary" data-repository="${p.id}">${p.repository ? '저장소 변경' : 'Git 연결'}</button>`;
  const tabs = ['개요', ...(services.length ? ['서비스'] : []), '배포', ...(jobs.length ? ['로그'] : []), '설정'];
  if (!tabs.includes(tab)) tab = '개요';
  const nav = `<div class="project-tabs">${tabs.map(t => `<button class="button ${t === tab ? 'primary' : 'secondary'}" data-tab="${t}" aria-pressed="${t === tab}">${t}</button>`).join('')}<button class="text-button" data-refresh>새로고침</button></div>`;
  const actions = `<div class="inline-actions">${add}${version}${deploy || link}</div>`;
  if (tab === '서비스') {
    const connected = services.map(item => {
      const refs = [item.deployment?.databaseRef,item.deployment?.storageRef,item.deployment?.redisRef];
      const kinds = ['PostgreSQL','MinIO','Redis'].filter((_,i)=>refs[i]);
      return kinds.length ? `<p class="field-note">${escape(serviceDisplayName(item.name))} · ${kinds.join(' · ')}</p>` : '';
    }).join('');
    return nav + section('서비스', serviceTable(services), add) + section('공용 자원',
      connected || '<p class="quiet">연결된 자원이 없습니다.</p>', '<button class="button secondary" data-view="shared">인프라에서 연결 관리</button>');
  }
  if (tab === '배포') return nav + section('버전 및 배포', `<div class="inline-actions">${deploy || link}${version}</div>`) + section('작업 이력', buildQueue(jobs));
  if (tab === '로그') return nav + section('서비스별 앱 로그', buildQueue(jobs.filter(job => job.status !== 'queued')));
  if (tab === '설정') return nav + section('Git 저장소', `<div class="project-card">${escape(p.repository || '미연결')} ${p.repository ? ' · '+escape(p.branch) : ''}
    <p class="field-note">${p.gitAuth ? escape(p.gitAuth.provider+' · '+p.gitAuth.username) : ''}</p><div class="inline-actions">${link}
    ${p.repository ? `<button class="text-button" data-detach="${p.id}">연결 해제</button>` : ''}
    ${p.accountId ? '<button class="text-button" data-view="settings">계정 관리</button>' : p.repository ? `<button class="text-button" data-open="git-auth" data-project="${p.id}">프로젝트 PAT 관리</button>` : ''}</div></div>`)
    + section('환경 변수', `<div class="project-card">
      <p class="field-note">선택한 환경의 모든 앱 서비스에 다음 배포부터 적용합니다. 저장한 값은 다시 표시하지 않습니다.</p>
      ${(p.variables || []).map(v=>`<div class="inline-actions">${deploymentEnvironmentNames[v.environment]} · ${escape(v.name)} · ••••••
        <button class="text-button danger" data-unset="${v.environment}/${escape(v.name)}">삭제</button></div>`).join('')}
      <form id="variables" class="inline-actions"><label>환경<select name="target"><option value="dev">개발</option><option value="test">테스트</option><option value="release">운영</option></select></label>
        <label>이름<input name="key" required placeholder="APP_KEY" pattern="APP_[A-Z0-9_]{1,60}"></label>
        <label>값<input name="value" type="password" required maxlength="4096" autocomplete="off"></label><button class="button secondary">저장</button></form></div>`)
    + section('도메인', `<p class="field-note">${escape(p.domain || p.defaultUrl || '미설정')}</p><button class="text-button" data-view="shared">Nginx 설정</button>`)
    + section('MCP 연결', connections(state.bindings.filter(item => item.projectId === p.id)), `<button class="text-button" data-open="binding" data-project="${p.id}">연결 추가</button>`)
    + section('프로젝트 삭제', `<button class="text-button danger" data-delete="projects" data-id="${p.id}" data-name="${escape(p.name)}">프로젝트 삭제</button>`);
  return nav + section('운영 상태', `<div class="project-card">${runtimeStatus(jobs)}
    ${!services.length ? '<h3>아직 등록된 서비스가 없습니다.</h3>' : ''}
    ${jobs.filter(j=>j.active).map(j=>`<p class="field-note">${escape(services.find(item=>item.id===j.serviceId)?.name)} · ${escape(j.commitSha.slice(0,8))} · ${runtimeStatus([j])} ${j.checkedAt ? new Date(j.checkedAt).toLocaleString('ko-KR') : ''}</p>`).join('')}
    ${actions}</div>`) + (jobs.length ? section('최근 작업', buildQueue(jobs.slice(0,5))) : '');
}
const languageNames: Record<Language, string> = { python: 'Python', rust: 'Rust', typescript: 'TypeScript' };
function serviceTable(items = state.services) {
  if (!items.length) return empty('▦', '프로젝트에 서비스를 추가하세요', '같은 저장소에 있는 웹 앱, API, MCP를 서로 다른 서비스로 설정하세요.', state.projects.length ? 'service' : 'project', state.projects.length ? '서비스 추가' : '프로젝트 추가');
  return `<div class="table-wrap"><table><thead><tr><th>프로젝트 / 서비스</th><th>빌드 설정</th><th>접속 경로 / 포트</th><th>작업</th></tr></thead><tbody>${items.map(item => `<tr><td><strong>${escape(serviceDisplayName(item.name))}</strong><small>${escape(state.projects.find(p => p.id === item.projectId)?.name)} · ${languageNames[item.language]} · ${item.kind === 'mcp' ? 'MCP' : '앱'}</small></td><td><span class="endpoint">${escape(item.dockerfile)}</span><small>컨텍스트: ${escape(item.buildContext)}</small><small>소스: ${escape(item.sourcePath)}</small></td><td><span class="endpoint">${escape(item.basePath)}/</span><small>내부 포트 ${item.containerPort || '자동 확인'} · ${state.buildJobs.some(job => job.active && job.serviceId === item.id) ? '활성 배포 있음' : '미배포'}</small></td><td><div class="service-actions"><button class="text-button" data-plan="${item.id}">배포 계획</button><button class="text-button" data-edit="${item.id}">편집</button><button class="text-button danger" data-delete="services" data-id="${item.id}" data-name="${escape(item.name)}">삭제</button></div></td></tr>`).join('')}</tbody></table></div>`;
}

function buildQueue(items = state.buildJobs) {
  if (!items.length) return '<p class="quiet">등록된 배포 작업이 없습니다.</p>';
  const status = { queued: '대기', running: '실행 중', deployed: '완료', failed: '실패' };
  const rows = items.map(job => {
    const service = state.services.find(item => item.id === job.serviceId);
    const project = state.projects.find(item => item.id === service?.projectId);
    const label = job.active ? `활성${job.hostPort ? ` · 호스트 ${job.hostPort}` : ''}` : status[job.status];
    const evidence = job.evidence;
    const detail = evidence ? `<small title="${escape(evidence.image)}">이미지 ${escape(evidence.image.slice(7, 19))}${evidence.migrationVersion ? ` · DB ${escape(evidence.migrationVersion)}` : ''}</small>` : '';
    const active = state.buildJobs.find(j => j.serviceId === job.serviceId && j.active);
    const settings = service?.deployment;
    const canRestore = !project?.variables?.some(v=>v.environment===(settings?.environment || 'dev')) && active && !active.projectDeploymentId && !job.projectDeploymentId && job.status === 'deployed' && !job.active &&
      !settings?.databaseRef && !settings?.redisRef && !settings?.storageRef && !settings?.migration.length;
    const rollback = canRestore ? `<button class="text-button" data-rollback="${job.id}" data-active="${active.id}">이 버전 복구</button>` : '';
    const action = job.status === 'queued' ? `<button class="text-button" data-cancel-build="${escape(job.id)}">${job.projectDeploymentId ? '프로젝트 배포 취소' : '취소'}</button>` : deploymentLogButton(job.id, serviceDisplayName(service?.name) || '서비스');
    return `<tr><td>${escape(project?.name)} / ${escape(serviceDisplayName(service?.name))}</td><td><code class="endpoint" title="${escape(job.commitSha)}">${escape(job.commitSha.slice(0, 12))}</code></td><td>${new Date(job.createdAt).toLocaleString('ko-KR')}</td><td>${label}${job.phase && job.status !== 'deployed' ? `<small>${escape(job.phase)}</small>` : ''}${job.error ? `<small>${escape(job.error)}</small>` : ''}${detail}</td><td>${action}${rollback}</td></tr>`;
  }).join('');
  return `<div class="table-wrap"><table><thead><tr><th>프로젝트 / 서비스</th><th>커밋</th><th>등록 시각</th><th>상태</th><th>작업</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function deploymentLogButton(id: string, name: string): string {
  return `<button type="button" class="text-button" data-log-job="${escape(id)}" data-log-service="${escape(name)}" aria-label="${escape(name)} 로그 보기">로그 보기</button>`;
}

const deploymentLogDialog = $<HTMLDialogElement>('#deployment-log-dialog');
let logSession: { jobId: string; view: DeploymentLogView; request: number } | undefined;

async function showDeploymentLogs(view: DeploymentLogView) {
  const session = logSession;
  if (!session) return;
  session.view = view;
  const requestVersion = ++session.request;
  const output = $('#deployment-log-output');
  const errorMessageElement = $('#deployment-log-error');
  const status = $('#deployment-log-status');
  output.textContent = '';
  output.hidden = errorMessageElement.hidden = true;
  status.textContent = '앱 로그를 불러오는 중…';
  $('#deployment-logs-startup').setAttribute('aria-pressed', String(view === 'startup'));
  $('#deployment-logs-recent').setAttribute('aria-pressed', String(view === 'recent'));
  try {
    const logs = await request<DeploymentLogs>(`/api/build-jobs/${session.jobId}/logs?view=${view}`);
    if (logSession !== session || requestVersion !== session.request) return;
    const description = view === 'startup' ? '최근 실행이 시작된 뒤 첫 1분' : '최근 200줄';
    status.textContent = !logs.output.trim() ? `${description} 동안 기록된 로그가 없습니다.`
      : logs.truncated ? `${description} 중 표시 한도에 들어가는 부분입니다.` : description;
    output.textContent = logs.output;
    output.hidden = !logs.output.trim();
  } catch (error) {
    if (logSession !== session || requestVersion !== session.request) return;
    status.textContent = '';
    errorMessageElement.textContent = errorMessage(error);
    errorMessageElement.hidden = false;
  }
}

function openDeploymentLogs(jobId: string, service: string) {
  logSession = { jobId, view: 'startup', request: 0 };
  $('#deployment-log-title').textContent = `${service} 앱 로그`;
  deploymentLogDialog.showModal();
  void showDeploymentLogs('startup');
}

$('#close-deployment-logs').onclick = () => deploymentLogDialog.close();
deploymentLogDialog.addEventListener('close', () => {
  logSession = undefined;
  $('#deployment-log-output').replaceChildren();
});
$('#deployment-logs-startup').onclick = () => void showDeploymentLogs('startup');
$('#deployment-logs-recent').onclick = () => void showDeploymentLogs('recent');
$('#reload-deployment-logs').onclick = () => { if (logSession) void showDeploymentLogs(logSession.view); };

function mcpTable() {
  if (!state.mcps.length) return empty('⌘', '연결할 도구를 모아보세요', '외부 MCP를 등록하거나 직접 배포할 MCP를 연결하세요.', 'mcp', 'MCP 등록');
  return `<div class="table-wrap"><table><thead><tr><th>MCP / 연결 주소</th><th>출처</th><th>상태</th><th>연결</th><th><span class="sr-only">작업</span></th></tr></thead><tbody>${state.mcps.map(m => `<tr><td><strong>${escape(m.name)}</strong><small class="endpoint">${escape(m.endpoint)}</small></td><td>${m.source === 'managed' ? '직접 배포' : '외부 서비스'}</td><td><span class="badge neutral">연결 미확인</span></td><td>${state.bindings.filter(b => b.mcpId === m.id).length}개 프로젝트</td><td><button class="text-button danger" data-delete="mcps" data-id="${m.id}" data-name="${escape(m.name)}">삭제</button></td></tr>`).join('')}</tbody></table></div>`;
}
function connections(items = state.bindings) {
  const intro = '<p class="section-note">정책은 설계 정보로 저장됩니다. MCP 호출 및 실제 권한 집행은 후속 버전에서 지원합니다.</p>';
  if (!items.length) return intro + empty('⇄', '아직 연결된 MCP가 없습니다', '프로젝트와 MCP를 각각 등록한 다음 연결하세요.', state.projects.length && state.mcps.length ? 'binding' : '', 'MCP 연결');
  return intro + `<div class="connection-list">${items.map(b => `<div class="connection"><strong>${escape(state.projects.find(p => p.id === b.projectId)?.name)}</strong><span class="connection-arrow">→</span><strong>${escape(state.mcps.find(m => m.id === b.mcpId)?.name)}</strong><span class="badge">${b.policy === 'read-only' ? '읽기 전용 예정' : '승인 후 실행 예정'}</span><button class="text-button danger" data-delete="bindings" data-id="${b.id}" data-name="MCP 연결">해제</button></div>`).join('')}</div>`;
}
function activity(limit = 30) {
  if (!state.events.length) return '<div class="quiet">등록과 연결을 시작하면 변경 이력이 여기에 표시됩니다.</div>';
  return `<div class="activity-list">${state.events.slice(0, limit).map(e => `<div class="event"><span class="event-icon">↗</span><div><strong>${escape(e.name)}</strong><small>${escape(actionNames[e.action] ?? e.action)}</small></div><time>${new Date(e.createdAt).toLocaleString('ko-KR')}</time></div>`).join('')}</div>`;
}
function section(title: string, content: string, action = ''): string { return `<section><div class="section-heading"><h2>${title}</h2>${action}</div>${content}</section>`; }
function repositoryPanel() {
  const title = '저장소 · Forgejo';
  if (!forgejo) return section(title, '<p class="quiet">Forgejo 상태를 확인하고 있습니다.</p>');
  const { settings, state: status, url, message } = forgejo;
  const disabled = forgejoBusy ? 'disabled' : '';
  const labels = { unconfigured: '미설치', starting: '시작 중', setup: '초기 설정 필요', ready: '실행 중', stopped: '중지', unavailable: '연결할 수 없음' };
  const running = ['starting', 'setup', 'ready'].includes(status);
  const open = url && (status === 'ready' || status === 'setup') ? `<a class="button secondary" href="${escape(url)}" target="_blank" rel="noopener">Forgejo 열기</a>` : '';
  const lifecycle = settings ? `<p class="field-note">저장 경로 <strong>${escape(settings.dataPath)}</strong> · 포트 ${settings.port}</p>
      <div class="git-actions">${open}${running ? `<button class="button secondary" data-forgejo="stop" ${disabled}>중지</button>`
        : `<button class="button secondary" data-forgejo="start" ${disabled}>${status === 'unavailable' ? '다시 시작' : '시작'}</button>`}
        <button class="button secondary" data-forgejo="refresh" ${disabled}>상태 새로고침</button>
        <button class="button secondary" data-forgejo="diagnostics" ${forgejoDiagnosticBusy ? 'disabled' : disabled}>${forgejoDiagnosticBusy ? '진단 중…' : '진단 보기'}</button></div>`
    : `<form id="forgejo-start-form" class="shared-form">
      <label>호스트 저장 경로<input name="dataPath" required maxlength="1024" value="${escape(forgejo.defaultPath)}"></label>
      <button class="button primary" ${disabled}>설치 및 시작</button>
    </form>`;
  const authentication = status === 'ready' ? `<form id="forgejo-token-form" class="shared-form">
      <label>저장소 관리 토큰<input name="token" type="password" required maxlength="2048" autocomplete="off" spellcheck="false"></label>
      <button class="button secondary" ${disabled}>${settings?.owner ? '토큰 교체' : '토큰 등록'}</button>
      ${settings?.owner ? `<button type="button" class="text-button danger" data-forgejo="forget" ${disabled}>토큰 제거</button>` : ''}
    </form><p class="field-note">${settings?.owner ? `연결된 계정 ${escape(settings.owner)}. ` : ''}Forgejo 설정 → 애플리케이션에서 모든 저장소 접근, write:user, write:repository 권한으로 생성하세요.</p>` : '';
  const rows = repositories.map(repository => `<tr><td><a href="${escape(repository.cloneUrl.slice(0, -4))}" target="_blank" rel="noopener"><strong>${escape(repository.fullName)}</strong></a><small class="endpoint">${escape(repository.cloneUrl)}</small></td>
    <td>${repository.private ? '비공개' : '공개'}</td><td>${repository.empty ? '커밋 없음' : escape(repository.branch)}</td></tr>`).join('');
  return section(title, `<div class="project-card forgejo-panel"><strong>${labels[status]}</strong>
    <p role="status" class="section-note">${escape(forgejoMessage || message || (status === 'setup' ? 'Forgejo를 열고 첫 관리자 계정을 만드세요. 초기 설정의 HTTP 수신 포트는 3000입니다.' : ''))}</p>
    ${lifecycle}${forgejoDiagnostic ? `<pre class="field-note forgejo-output" role="status">${escape(forgejoDiagnostic)}</pre>` : ''}${authentication}
    ${status === 'ready' && settings?.owner ? `<form id="forgejo-repository-form" class="shared-form">
      <label>새 저장소 이름<input required maxlength="100" name="name" placeholder="objet-backend"></label>
      <label>공개 범위<select name="visibility"><option value="private">비공개</option><option value="public">공개</option></select></label>
      <label>초기 파일<select name="initialize"><option value="">빈 저장소</option><option value="yes">README 생성</option></select></label>
      <button class="button primary" ${disabled}>저장소 생성</button>
    </form>${rows ? `<div class="table-wrap"><table><thead><tr><th>저장소</th><th>공개 범위</th><th>브랜치</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<p class="field-note">표시할 저장소가 없습니다.</p>'}` : ''}
    </div>`);
}
async function loadForgejo() {
  clearTimeout(forgejoPoll);
  forgejo = await request<ForgejoStatus>('/api/forgejo');
  repositories = [];
  if (forgejo.state === 'ready' && forgejo.settings?.owner) {
    try { repositories = await request<ForgejoRepository[]>('/api/forgejo/repositories'); }
    catch (error) { forgejoMessage = errorMessage(error); }
  }
  if (view === 'shared') {
    render();
    if (forgejo.state === 'starting' && !forgejoBusy) {
      forgejoPoll = setTimeout(() => {
        if (view === 'shared' && !forgejoBusy) void loadForgejo().catch(showError);
      }, 3000);
    }
  }
}
async function changeForgejo(path: string, method: string, data?: unknown) {
  if (forgejoBusy) return;
  clearTimeout(forgejoPoll);
  forgejoDiagnostic = '';
  forgejoBusy = true;
  forgejoMessage = 'Forgejo 요청을 처리하고 있습니다.';
  render();
  try {
    await request(`/api/forgejo/${path}`, method, data);
    forgejoMessage = '';
  } catch (error) { forgejoMessage = errorMessage(error); }
  finally {
    forgejoBusy = false;
    await loadForgejo().catch(showError);
  }
}
async function showForgejoDiagnostic() {
  if (forgejoDiagnosticBusy || forgejoBusy) return;
  forgejoDiagnosticBusy = true;
  render();
  try { forgejoDiagnostic = (await request<{ output: string }>('/api/forgejo/diagnostics')).output; }
  catch (error) { forgejoDiagnostic = errorMessage(error); }
  finally {
    forgejoDiagnosticBusy = false;
    if (view === 'shared') render();
  }
}
window.addEventListener('focus', () => {
  if (view === 'shared' && forgejo?.state === 'setup' && !forgejoBusy) void loadForgejo().catch(showError);
});
function nginxPanel() {
  const domainSettings = state.deploymentDomain;
  const defaultDomain = domainSettings.editable ? `<form id="deployment-domain-form" class="shared-form">
    <label>기본 배포 도메인<input name="domain" value="${escape(domainSettings.domain)}" maxlength="253" placeholder="apps.example.com"></label>
    <button class="button secondary" ${nginxBusy ? 'disabled' : ''}>기본 도메인 저장</button>
    </form><p class="field-note">선택 항목입니다. 프로젝트 기본 주소에 사용합니다. 실제 서비스 연결은 아래 도메인에서 설정하세요.</p>`
    : `<p class="field-note">기본 배포 도메인 · ${escape(domainSettings.domain || '설치 설정에서 지정')}</p>`;
  if (!nginx) return section('Nginx', defaultDomain + '<p class="quiet">Nginx 상태를 확인하고 있습니다.</p>');
  const local = nginx.mode === 'docker';
  const selected = nginx.sites.find(site => site.domain === nginxEdit);
  const applied = nginx.applied;
  const sameSite = (site: NginxState['sites'][number], other?: NginxState['sites'][number]) =>
    Boolean(other && site.target === other.target && site.port === other.port && site.tls === other.tls && site.root === other.root);
  const editedDomains = nginx.sites.filter(site => !sameSite(site, applied.find(item => item.domain === site.domain))).map(site => site.domain);
  const removedDomains = applied.filter(site => !nginx!.sites.some(item => item.domain === site.domain)).map(site => site.domain);
  const statuses = { running: '실행 중', stopped: '중지', unavailable: '연결 확인 필요' };
  const button = (action: string, label: string, domain = '', disabled = false) =>
    `<button class="button secondary" type="button" data-nginx="${action}" data-domain="${escape(domain)}" ${nginxBusy || disabled ? 'disabled' : ''}>${label}</button>`;
  const choice = (value: string, label: string, chosen: string) =>
    `<option value="${escape(value)}" ${value === chosen ? 'selected' : ''}>${escape(label)}</option>`;
  const lanEnabled = nginx.bindAddress !== '127.0.0.1';
  const bindingForm = local ? `<form id="nginx-binding-form" class="shared-form">
    <label>접속 범위<select name="address">
      ${choice('127.0.0.1', '이 Mac에서만', nginx.bindAddress)}
      ${nginx.lanAddresses.map(address => choice(address, `LAN · ${address}`, nginx!.bindAddress)).join('')}
      ${lanEnabled && !nginx.lanAddresses.includes(nginx.bindAddress) ? `<option selected disabled value="${escape(nginx.bindAddress)}">사용할 수 없는 LAN 주소 · ${escape(nginx.bindAddress)}</option>` : ''}
    </select></label>
    <button class="button secondary" ${nginxBusy ? 'disabled' : ''}>접속 범위 적용</button>
    </form>
    ${lanEnabled && nginx.httpsPort ? `<p class="field-note">공유기 포트포워딩 대상 · 외부 TCP 443 → ${escape(nginx.bindAddress)}:${nginx.httpsPort}
      <br>HTTP를 외부에 제공하는 경우 · 외부 TCP 80 → ${escape(nginx.bindAddress)}:${nginx.httpPort}</p>`
      : '<p class="field-note">LAN 주소를 선택하고 Nginx를 시작하면 공유기에 입력할 주소와 포트가 표시됩니다.</p>'}` : '';
  const targets = local ? choice('port', '이 Mac의 앱 포트', selected?.target ?? 'port')
    : state.projects.filter(project => project.kind === 'app').map(project =>
      choice('project:' + project.id, project.name + ' · 프로젝트 운영 배포', selected?.target ?? '')).join('')
      + state.services.filter(service => state.buildJobs.some(job => job.serviceId === service.id && job.active))
      .map(service => choice('service:' + service.id, (state.projects.find(project => project.id === service.projectId)?.name ?? '') + ' / ' + serviceDisplayName(service.name), selected?.target ?? '')).join('');
  const tlsOptions = [['http','HTTP'], ['private','사설 CA'], ...(!local ? [['existing','기존 운영 인증서'], ['acme','Let’s Encrypt']] : [])]
    .map(([value, label]) => choice(value, label, selected?.tls ?? 'http')).join('');
  const rows = nginx.sites.map(site => {
    const saved = applied.find(item => item.domain === site.domain);
    const active = sameSite(site, saved);
    const port = site.tls === 'http' ? nginx!.httpPort : nginx!.httpsPort;
    const target = site.target === 'forgejo' ? 'Forgejo' : site.target === 'port' ? `127.0.0.1:${site.port}`
      : state.projects.find(project => 'project:' + project.id === site.target)?.name
        ?? (serviceDisplayName(state.services.find(service => 'service:' + service.id === site.target)?.name) || '서비스');
    const link = `${site.tls === 'http' ? 'http' : 'https'}://${site.domain}${local ? ':' + port : ''}`;
    return `<tr><td><strong>${escape(site.domain)}</strong><small>${escape(target)} · ${active ? '적용됨' : '초안'}</small>
      ${active && port && nginx!.status === 'running' ? `<small><a href="${escape(link)}" target="_blank" rel="noopener">열기 ↗</a></small>` : ''}</td>
      <td>${{ http: 'HTTP', private: '사설 CA', existing: '기존 인증서', acme: 'Let’s Encrypt' }[site.tls]}</td>
      <td><div class="git-actions">${button('edit', '편집', site.domain)}${button('inspect', 'DNS·인증서', site.domain)}
      ${site.tls === 'private' ? button('private', '사설 인증서 발급·갱신', site.domain) : ''}
      ${site.tls === 'acme' ? button('edit', '발급·갱신', site.domain) : ''}
      ${button('delete', '제거', site.domain)}</div></td></tr>`;
  }).join('');
  const certificateForm = selected?.tls === 'acme' ? `<form id="nginx-certificate-form" class="shared-form">
    <input type="hidden" name="domain" value="${escape(selected.domain)}">
    <label>검증 방식<select name="method"><option value="http">HTTP-01</option><option value="route53">DNS-01 · Route 53</option></select></label>
    <label>ACME 이메일<input name="email" type="email" placeholder="ops@example.com"></label>
    <label>실행 모드<select name="mode"><option value="staging">테스트</option><option value="production">실제 실행</option></select></label>
    <button name="action" value="issue" class="button secondary" ${nginxBusy ? 'disabled' : ''}>발급</button>
    <button name="action" value="renew" class="button secondary" ${nginxBusy ? 'disabled' : ''}>갱신</button>
    </form><p class="field-note">HTTP-01로 발급하려면 먼저 해당 도메인을 HTTP로 적용하세요. 발급 후 인증서 유형을 Let’s Encrypt로 적용합니다.</p>` : '';
  return section('Nginx', `<div class="project-card forgejo-panel nginx-panel">
    <div class="card-top"><strong>${statuses[nginx.status]}</strong><span class="badge neutral">${local ? 'Docker · 로컬' : 'Linux · systemd'}</span></div>
    ${nginx.httpPort ? `<p class="field-note">HTTP ${nginx.httpPort} · HTTPS ${nginx.httpsPort}</p>` : ''}
    <div class="git-actions">
      ${button('start', '시작', '', nginx.status === 'running')}${button('stop', '중지', '', nginx.status !== 'running')}${button('restart', '재시작', '', nginx.status !== 'running')}
      ${button('reload', '리로드', '', nginx.status !== 'running')}${button('logs', '최근 로그')}${local ? '' : button('timer', '자동 갱신 상태')}${button('refresh', '새로고침')}
    </div>
    ${nginxMessage ? `<pre class="field-note nginx-output" role="status">${escape(nginxMessage)}</pre>` : ''}
    ${bindingForm}
    ${defaultDomain}
    <h3>도메인</h3>
    ${local ? `<p class="field-note">${lanEnabled ? '다른 기기에서 쓸 서비스 이름을 도메인으로 등록하세요.' : 'localhost를 쓰거나 DNS·hosts에서 도메인을 이 Mac의 127.0.0.1에 연결하세요.'}</p>` : ''}
    <form id="nginx-site-form" class="shared-form">
      <input type="hidden" name="previous" value="${escape(selected?.domain ?? '')}">
      <label>도메인<input name="domain" value="${escape(selected?.domain ?? '')}" required maxlength="253" placeholder="${local ? 'localhost' : 'app.example.com'}"></label>
      <label>연결 대상<select name="target" required>${targets}${choice('forgejo', 'Forgejo', selected?.target ?? '')}</select></label>
      ${local ? `<label data-nginx-port ${selected?.target === 'forgejo' ? 'hidden' : ''}>앱 포트<input name="port" type="number" min="1024" max="65535" value="${selected?.target === 'port' ? selected.port : ''}" placeholder="3000"></label>` : ''}
      <label>인증서<select name="tls">${tlsOptions}</select></label>
      <button class="button primary" ${nginxBusy ? 'disabled' : ''}>${selected ? '도메인 수정' : '도메인 추가'}</button>
      ${selected ? button('clear', '편집 닫기') : ''}
    </form>
    ${certificateForm}
    ${nginx.ca ? '<p class="field-note"><a class="button secondary" href="/api/nginx/ca">사설 CA 인증서 내려받기</a> HTTPS에 접속하는 기기의 신뢰 저장소에 설치하세요.</p>' : ''}
    ${rows ? `<div class="table-wrap"><table><thead><tr><th>도메인</th><th>TLS</th><th>관리</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''}
    <h3>설정</h3>
    ${editedDomains.length ? `<p class="field-note">추가·변경 ${escape(editedDomains.join(', '))}</p>` : ''}
    ${removedDomains.length ? `<p class="field-note">연결 해제 예정 ${escape(removedDomains.join(', '))}</p>` : ''}
    <div class="git-actions">${button('validate', '초안 검증')}${button('apply', '설정 적용')}${button('rollback', '이전 설정 복원', '', !nginx.canRollback)}</div>
    <details><summary>초안 보기</summary><pre class="nginx-output">${escape(nginx.preview)}</pre></details>
    <details><summary>현재 적용 설정 보기</summary><pre class="nginx-output">${escape(nginx.current)}</pre></details>
    </div>`);
}
async function loadNginx() {
  nginx = await request<NginxState>('/api/nginx');
  if (view === 'shared') render();
}
async function changeNginx(path: string, method: string, data?: unknown, after?: () => void) {
  if (nginxBusy) return;
  nginxBusy = true;
  nginxMessage = 'Nginx 작업을 처리하고 있습니다.';
  render();
  try {
    const result = await request<{ output?: string; addresses?: string[]; certificate?: string }>(`/api/nginx/${path}`, method, data);
    nginxMessage = result.addresses
      ? `DNS ${result.addresses.join(', ') || '조회 결과 없음'}${result.certificate ? '\n' + result.certificate : ''}`
      : result.output || (path === 'validate' ? 'Nginx 설정 검증을 통과했습니다.' : '완료했습니다.');
    after?.();
  } catch (error) { nginxMessage = errorMessage(error); }
  finally { nginxBusy = false; await loadNginx().catch(showError); }
}
function sharedPanel() {
  if (!shared) return nginxPanel() + repositoryPanel() + '<p class="quiet">공용 환경 상태를 확인하고 있습니다.</p>';
  const statusNames: Record<string, string> = { running: '실행 중', absent: '미설치', exited: '중지', created: '생성됨', starting: '시작 중', restarting: '재시작 중', unhealthy: '상태 검사 실패', unknown: '연결 확인 필요' };
  const cards = shared.environments.map(item => `<article class="project-card">
    <h3>${item.environment}</h3>
    <ul class="shared-services">${item.services.map(service => `<li><strong>${sharedLabels[service.kind]}</strong><span>${escape(statusNames[service.status] ?? service.status)}</span></li>`).join('')}</ul>
    <button class="button secondary" data-start-shared="${item.environment}" ${sharedBusy ? 'disabled' : ''}>${item.services.every(service => service.status === 'running') ? '연결 확인' : '공용 환경 시작'}</button>
    <button class="button secondary" data-stop-shared="${item.environment}" ${sharedBusy || !item.services.some(service => ['running','starting','unhealthy'].includes(service.status)) ? 'disabled' : ''}>중지</button>
  </article>`).join('');
  const resourceName = (resource: SharedResource) => resource.kind === 'minio' ? resource.name.replaceAll('_', '-')
    : resource.kind === 'redis' ? `${resource.name}:${resource.environment}:*` : resource.name;
  const rows = shared.resources.map(resource => `<tr><td>${escape(state.projects.find(project => project.id === resource.projectId)?.name)}</td>
    <td>${resource.environment}</td><td>${sharedLabels[resource.kind]}<small class="endpoint">${escape(resourceName(resource))}</small></td>
    <td>${resource.ready ? '연결 가능' : '생성 다시 시도 필요'}</td></tr>`).join('');
  return nginxPanel() + repositoryPanel() + `<p role="status" class="section-note">${escape(sharedMessage)}</p><div class="card-grid">${cards}</div>` +
    section('프로젝트 자원', (state.projects.length ? `<form id="shared-resource-form" class="shared-form">
      <label>프로젝트<select name="projectId" required><option value="">프로젝트 선택</option>${options(state.projects)}</select></label>
      <label>환경<select name="environment"><option value="dev">dev</option><option value="test">test</option><option value="release">release</option></select></label>
      <label>자원<select name="kind"><option value="postgres">PostgreSQL DB</option><option value="minio">MinIO 버킷</option><option value="redis">Redis 사용자</option></select></label>
      <button class="button primary" ${sharedBusy ? 'disabled' : ''}>자원 준비</button>
    </form>` : '<p class="quiet">프로젝트를 등록하면 자원을 연결할 수 있습니다.</p>') +
    (rows ? `<div class="table-wrap"><table><thead><tr><th>프로젝트</th><th>환경</th><th>자원</th><th>상태</th></tr></thead><tbody>${rows}</tbody></table></div>` : ''));
}
async function loadShared() {
  shared = await request<NonNullable<typeof shared>>('/api/shared-environments');
  if (view === 'shared') render();
}
async function changeShared(path: string, body?: unknown) {
  if (sharedBusy) return;
  sharedBusy = true;
  sharedMessage = '공용 환경을 준비하고 있습니다.';
  render();
  try {
    await request(path, 'POST', body);
    sharedMessage = '완료했습니다.';
  } catch (error) { sharedMessage = errorMessage(error); }
  finally {
    sharedBusy = false;
    await loadShared().catch(showError);
    if (view === 'shared') render();
  }
}
document.addEventListener('change', event => {
  if (!(event.target instanceof HTMLSelectElement) || !event.target.matches('#nginx-site-form [name=target]')) return;
  const port = document.querySelector<HTMLElement>('[data-nginx-port]');
  if (port) port.hidden = event.target.value !== 'port';
});
document.addEventListener('submit', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !['nginx-site-form','nginx-certificate-form','nginx-binding-form','deployment-domain-form'].includes(form.id)) return;
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  if (form.id === 'deployment-domain-form') {
    const input = form.querySelector<HTMLInputElement>('[name=domain]')!;
    const button = form.querySelector('button')!;
    button.disabled = true;
    void request('/api/settings/deployment-domain', 'PUT', { domain: input.value.trim() })
      .then(() => { nginxMessage = '기본 배포 도메인을 저장했습니다.'; return refresh(); })
      .catch(showError).finally(() => { button.disabled = false; });
    return;
  }
  if (form.id === 'nginx-binding-form') {
    const address = data.address;
    if (!address || address === nginx?.bindAddress) return;
    const scope = address === '127.0.0.1' ? '이 Mac에서만 접속하도록' : `LAN ${address}에서도 접속하도록`;
    const restart = nginx?.status === 'running' ? '\n변경하는 동안 Nginx 연결이 잠시 중단됩니다.' : '';
    if (confirm(`Nginx를 ${scope} 변경할까요?${restart}`)) {
      void changeNginx('bind', 'POST', { address, confirmed: true });
    }
    return;
  }
  if (form.id === 'nginx-site-form') {
    void changeNginx('sites', 'PUT', { ...data, port: Number(data.port) }, () => { nginxEdit = String(data.domain).trim().toLowerCase(); });
    return;
  }
  const action = (event as SubmitEvent).submitter;
  if (!(action instanceof HTMLButtonElement)) return;
  const staging = data.mode === 'staging';
  if (!staging && !confirm(`${data.domain}의 실제 인증서를 ${action.value === 'issue' ? '발급' : '갱신'}할까요? 발급 시 Let’s Encrypt 약관 동의가 포함됩니다.`)) return;
  void changeNginx(action.value, 'POST', { ...data, staging, confirmed: !staging });
});
document.addEventListener('submit', event => {
  if (!(event.target instanceof HTMLFormElement) || event.target.id !== 'shared-resource-form') return;
  event.preventDefault();
  const data = new FormData(event.target);
  const project = state.projects.find(item => item.id === data.get('projectId'));
  if (project) void changeShared(`/api/projects/${project.id}/shared-resources`, { environment: data.get('environment'), kind: data.get('kind') });
});
function render() {
  const project = view === 'projects' && state.projects.find(p => p.id === detailId);
  const [breadcrumb, title, description] = titles[view];
  $('.actions').innerHTML = project ? '<button class="button secondary" data-view="projects">← 프로젝트 목록</button>'
    : view === 'mcps' ? '<button class="button primary" data-open="mcp">MCP 등록</button>'
    : ['overview','projects'].includes(view) ? '<button class="button primary" data-open="project">＋ 프로젝트 추가</button>' : '';
  $('.notice').hidden = true;
  $('#breadcrumb').textContent = breadcrumb; $('#page-title').textContent = title; $('#page-description').textContent = description;
  $('#nav-projects').textContent = String(state.projects.length); $('#nav-mcps').textContent = String(state.mcps.length);
  document.querySelectorAll<HTMLButtonElement>('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === view));
  const connect = '<button class="button secondary small" data-open="binding">＋ MCP 연결</button>';
  const summaries = view === 'overview' || view === 'projects' ? projectSummaries() : [];
  const active = state.buildJobs.filter(job=>job.active);
  const metrics = view !== 'overview' ? '' : `<div class="metrics">${[['프로젝트', state.projects.length, '등록된 앱과 MCP 서버', '▦'], ['정상 응답 서비스', active.filter(j=>healthState(j)==='ok').length, `활성 배포 ${active.length}개 기준`, '◈'], ['확인할 프로젝트', summaries.filter(entry=>entry.attention).length, '작업 실패 · 응답 오류 · 미확인', '△']].map(([label, number, sub, icon]) => `<div class="metric"><div>${label}<span>${icon}</span></div><strong>${number}<small>개</small></strong><p>${sub}</p></div>`).join('')}</div>`;
  if (project) {
    $('#page-title').textContent = project.name;
    $('#page-description').textContent = project.repository || 'Git 미연결';
    $('#content').innerHTML = projectDetail(project);
    return;
  }
  if (view === 'settings') { renderSettings(); return; }
  $('#content').innerHTML = view === 'overview' ? metrics + section('프로젝트', projectCards(summaries), '<button class="text-button" data-view="projects">모두 보기 ↗</button>') + section('최근 활동', activity(5))
    : view === 'projects' ? section(`프로젝트 <span class="count">${state.projects.length}</span>`, projectCards(summaries), '<button class="text-button" data-view="services">전체 서비스 및 배포 작업</button>')
    : view === 'services' ? section(`서비스 <span class="count">${state.services.length}</span>`, serviceTable(), '<button class="button secondary small" data-open="service">＋ 서비스 추가</button>') + section('배포 작업', buildQueue(), '<button class="text-button" data-refresh>새로고침</button>')
    : view === 'mcps' ? section(`MCP 레지스트리 <span class="count">${state.mcps.length}</span>`, mcpTable()) + section('프로젝트별 MCP 연결', connections(), connect)
    : view === 'shared' ? sharedPanel()
    : view === 'connections' ? section('프로젝트별 MCP 연결', connections(), connect)
    : section('변경 이력', activity());
}
const field = (label: string, name: string, placeholder = '', required = false, type = 'text', help = ''): string =>
  `<label>${label}<input name="${name}" type="${type}" placeholder="${placeholder}" ${required ? 'required' : ''} maxlength="${type === 'url' ? 2048 : 253}" ${help ? `aria-describedby="help-${name}"` : ''}></label>${help ? `<p class="deployment-field-help" id="help-${name}">${help}</p>` : ''}`;
const deploymentEnvironmentNames: Record<DeployEnvironment, string> = {
  dev: '개발 (dev)', test: '테스트 (test)', release: '운영 (release)'
};
const projectDeployDialog = $<HTMLDialogElement>('#project-deploy-dialog');
type ProjectDeploymentDialog = {
  project: ProjectView;
  plan?: ProjectDeploymentPreview;
  history?: ProjectDeployment[];
  busy: boolean;
  refreshVersion: number;
  timer?: ReturnType<typeof setTimeout>;
};
let projectDeploymentDialog: ProjectDeploymentDialog | undefined;
const projectDeployStatus = { queued: '대기 중', running: '배포 중', deployed: '완료', failed: '중단' };

function updateProjectDeployButtons(session: ProjectDeploymentDialog) {
  const pending = session.history?.some(item => item.status === 'queued' || item.status === 'running');
  for (const selector of ['#project-deploy-dev', '#project-deploy-test', '#project-deploy-release', '#start-project-deploy']) {
    $<HTMLButtonElement>(selector).disabled = session.busy || Boolean(pending);
  }
}

function projectDeployError(error: unknown) {
  $('#project-deploy-error').textContent = errorMessage(error);
  $('#project-deploy-error').hidden = false;
}

async function refreshProjectDeployments(session: ProjectDeploymentDialog) {
  clearTimeout(session.timer);
  const version = ++session.refreshVersion;
  try {
    const history = await request<ProjectDeployment[]>(`/api/projects/${session.project.id}/deployments`);
    if (projectDeploymentDialog !== session || session.refreshVersion !== version) return;
    const recent = ['dev', 'test', 'release'].flatMap(environment => {
      const item = history.find(entry => entry.environment === environment);
      return item ? [item] : [];
    });
    if (JSON.stringify(session.history) !== JSON.stringify(history)) {
      $('#project-deploy-history').innerHTML = recent.map(item => `
        <section class="deployment-guide">
          <h3>${deploymentEnvironmentNames[item.environment]} · ${projectDeployStatus[item.status]}</h3>
          <p>코드 버전 <code>${escape(item.commitSha.slice(0, 8))}</code></p>
          <ol>${item.steps.map(step => `<li><strong>${escape(serviceDisplayName(step.name))}</strong> · ${projectDeployStatus[step.status]}${step.phase && step.status !== 'deployed' ? ' · '+escape(step.phase) : ''}
            ${step.status === 'deployed' && step.address.startsWith('https://') ? `<a href="${escape(step.address)}" target="_blank" rel="noopener">접속 주소 열기</a>` : ''}
            ${step.status !== 'queued' ? deploymentLogButton(step.jobId, serviceDisplayName(step.name)) : ''}
            ${step.error ? `<div>${escape(step.error)}</div>` : ''}</li>`).join('')}</ol>
        </section>`).join('');
    }
    const wasPending = session.history?.some(item => item.status === 'queued' || item.status === 'running');
    session.history = history;
    updateProjectDeployButtons(session);
    if (recent.some(item => item.status === 'queued' || item.status === 'running')) {
      session.timer = setTimeout(() => void refreshProjectDeployments(session), 3000);
    } else if (wasPending) {
      await refresh();
    }
  } catch (error) {
    if (projectDeploymentDialog === session && session.refreshVersion === version) projectDeployError(error);
  }
}

function openProjectDeployment(project: ProjectView) {
  const session: ProjectDeploymentDialog = { project, busy: false, refreshVersion: 0 };
  projectDeploymentDialog = session;
  $('#project-deploy-title').textContent = `${project.name} 프로젝트 배포`;
  $('#project-deploy-preview').hidden = $('#project-deploy-error').hidden = true;
  $('#project-deploy-history').replaceChildren();
  $('#project-deploy-message').textContent = '배포할 환경을 선택하세요. 운영에는 테스트 배포를 마친 코드 버전을 사용합니다.';
  updateProjectDeployButtons(session);
  projectDeployDialog.showModal();
  void refreshProjectDeployments(session);
}

async function previewProjectDeployment(environment: ProjectDeployEnvironment) {
  const session = projectDeploymentDialog;
  if (!session || session.busy) return;
  session.busy = true;
  session.plan = undefined;
  updateProjectDeployButtons(session);
  $('#project-deploy-preview').hidden = $('#project-deploy-error').hidden = true;
  $('#project-deploy-message').textContent = '저장소에서 배포 설정을 읽는 중…';
  try {
    const plan = await request<ProjectDeploymentPreview>(`/api/projects/${session.project.id}/deployment-plan?environment=${environment}`);
    if (projectDeploymentDialog !== session) return;
    session.plan = plan;
    $('#project-preview-title').textContent = `${deploymentEnvironmentNames[environment]} 배포 순서`;
    $('#project-preview-version').textContent = [`코드 버전 ${plan.commit.sha.slice(0, 8)}`, plan.commit.subject].filter(Boolean).join(' · ');
    $('#project-preview-database').hidden = !plan.resources.length;
    $('#project-preview-database').textContent = `${plan.resources.map(kind => sharedLabels[kind]).join(', ')} 연결을 자동으로 준비합니다.`;
    $('#project-preview-steps').innerHTML = plan.steps.map(step => `<li><strong>${escape(serviceDisplayName(step.name))}</strong> <code>${escape(step.address)}</code></li>`).join('');
    $('#start-project-deploy').textContent = { dev: '개발 배포 시작', test: '테스트 배포 시작', release: '운영 배포 시작' }[environment];
    $('#project-deploy-message').textContent = '';
    $('#project-deploy-preview').hidden = false;
  } catch (error) {
    if (projectDeploymentDialog === session) {
      $('#project-deploy-message').textContent = '';
      projectDeployError(error);
    }
  } finally {
    session.busy = false;
    if (projectDeploymentDialog === session) updateProjectDeployButtons(session);
  }
}

async function submitProjectDeployment() {
  const session = projectDeploymentDialog;
  if (!session?.plan || session.busy) return;
  const { commit, environment } = session.plan;
  session.busy = true;
  updateProjectDeployButtons(session);
  $('#project-deploy-error').hidden = true;
  $('#project-deploy-message').textContent = session.plan.resources.length ? '데이터 연결을 준비하고 배포를 등록하는 중…' : '배포를 등록하는 중…';
  try {
    await request(`/api/projects/${session.project.id}/deployments`, 'POST', { environment, commitSha: commit.sha });
    if (projectDeploymentDialog !== session) return;
    session.plan = undefined;
    $('#project-deploy-preview').hidden = true;
    $('#project-deploy-message').textContent = '프로젝트 배포를 등록했습니다.';
    await refreshProjectDeployments(session);
    await refresh();
  } catch (error) {
    if (projectDeploymentDialog === session) {
      $('#project-deploy-message').textContent = '';
      projectDeployError(error);
    }
  } finally {
    session.busy = false;
    if (projectDeploymentDialog === session) updateProjectDeployButtons(session);
  }
}

$('#close-project-deploy').onclick = () => projectDeployDialog.close();
projectDeployDialog.addEventListener('close', () => {
  clearTimeout(projectDeploymentDialog?.timer);
  projectDeploymentDialog = undefined;
});
$('#project-deploy-dev').onclick = () => void previewProjectDeployment('dev');
$('#project-deploy-test').onclick = () => void previewProjectDeployment('test');
$('#project-deploy-release').onclick = () => void previewProjectDeployment('release');
$('#start-project-deploy').onclick = () => void submitProjectDeployment();
$('#refresh-project-deploy').onclick = () => {
  if (projectDeploymentDialog) void refreshProjectDeployments(projectDeploymentDialog);
};
const installerDialog = $<HTMLDialogElement>('#installer-dialog');
const installerCreate = $<HTMLFormElement>('#installer-create');
const installerUpload = $<HTMLFormElement>('#installer-upload');
const installerDraft = $<HTMLSelectElement>('#installer-draft');
const installerFile = $<HTMLInputElement>('#installer-file');
const installerOs = $<HTMLSelectElement>('#installer-os');
const installerArch = $<HTMLSelectElement>('#installer-arch');
const installerSha = $<HTMLInputElement>('#installer-sha');
const installerCommits = $<HTMLSelectElement>('#installer-commits');
const installerDrop = $('#installer-drop');
const installerStatuses = { draft: '작성 중', published: '공개', withdrawn: '철회' };
const installerPlatforms = { macos: 'macOS', windows: 'Windows' };
let installerPath = '';
let installerBusy = false;

function installerError(error: unknown) {
  $('#installer-error').textContent = errorMessage(error);
  $('#installer-error').hidden = false;
}
function renderInstallerAsset(base: string, release: InstallerRelease, asset: InstallerAsset) {
  const filename = escape(asset.filename);
  const file = release.status === 'published'
    ? `<a href="${base}/${release.id}/assets/${asset.id}" download>${filename}</a>` : filename;
  const domain = state.deploymentDomain.domain;
  const publicUrl = release.externalSharing && domain ? escape(`https://${domain}/downloads/${asset.id}`) : '';
  return `<li><strong>${file}</strong><div class="field-note">${installerPlatforms[asset.os]} · ${escape(asset.arch)} · ${asset.size.toLocaleString()} 바이트 · 등록 ${escape(new Date(asset.createdAt).toLocaleString())}</div>
    ${publicUrl ? `<div class="git-actions"><a href="${publicUrl}">공개 링크</a><button type="button" class="text-button" data-copy-installer-link="${publicUrl}" aria-label="${filename} 공개 링크 복사">공개 링크 복사</button></div>` : ''}
    <div class="field-note">서명 미검증${asset.os === 'macos' ? ' · 공증 미검증' : ''}</div>
    <code>SHA-256 ${escape(asset.sha256)}</code></li>`;
}
function renderInstallerRelease(base: string, release: InstallerRelease) {
  const publish = release.status === 'draft' && release.assets.length > 0;
  const withdraw = release.status === 'published';
  const action = publish || withdraw
    ? `<button type="button" class="button secondary small" data-installer-id="${release.id}" data-installer-action="${publish ? 'publish' : 'withdraw'}">${publish ? '공개' : '철회'}</button>` : '';
  const canShare = state.deploymentDomain.domain || release.externalSharing;
  const share = withdraw && canShare
    ? `<button type="button" class="button secondary small" data-installer-id="${release.id}" data-installer-action="${release.externalSharing ? 'disable-sharing' : 'enable-sharing'}">${release.externalSharing ? '외부 공유 끄기' : '외부 공유 켜기'}</button>`
    : '';
  return `<article class="deployment-guide installer-release">
    <div class="installer-release-header"><h4>${escape(release.version)} <span class="badge neutral">${installerStatuses[release.status]}</span></h4>${action || share ? `<div class="git-actions">${share}${action}</div>` : ''}</div>
    ${withdraw && !canShare ? `<p class="field-note">외부 공유를 사용하려면 기본 배포 도메인을 설정하세요.</p>` : ''}
    <p class="field-note">빌드 커밋 <code>${escape(release.commitSha)}</code></p>
    <p class="field-note">등록 ${escape(new Date(release.createdAt).toLocaleString())}${release.publishedAt ? ' · 공개 ' + escape(new Date(release.publishedAt).toLocaleString()) : ''}</p>
    ${release.assets.length ? `<ul class="installer-assets">${release.assets.map(asset => renderInstallerAsset(base, release, asset)).join('')}</ul>`
      : '<p class="field-note">등록된 설치 파일이 없습니다.</p>'}</article>`;
}
async function loadInstallerReleases(path: string, selected = installerDraft.value) {
  const releases = await request<InstallerRelease[]>(path);
  if (installerPath !== path) return;
  const drafts = releases.filter(release => release.status === 'draft');
  installerUpload.hidden = !drafts.length;
  installerDraft.innerHTML = options(drafts.map(release => ({ id: release.id, name: release.version })));
  if (drafts.some(release => release.id === selected)) installerDraft.value = selected;
  const active = releases.filter(release => release.status !== 'withdrawn');
  const withdrawn = releases.filter(release => release.status === 'withdrawn');
  const history = active.map(release => renderInstallerRelease(path, release)).join('');
  $('#installer-history').innerHTML = (history || '<p class="quiet">공개되거나 작성 중인 버전이 없습니다.</p>') +
    (withdrawn.length ? `<details class="git-auth-panel"><summary>철회한 버전 (${withdrawn.length})</summary>${withdrawn.map(release => renderInstallerRelease(path, release)).join('')}</details>` : '');
}
async function runInstallerAction(message: string, action: (path: string) => Promise<string | void>) {
  if (!installerPath || installerBusy) return;
  const path = installerPath;
  installerBusy = true;
  const controls = installerDialog.querySelectorAll<HTMLInputElement | HTMLButtonElement | HTMLSelectElement>('button, input, select');
  controls.forEach(control => { control.disabled = true; });
  $('#installer-error').hidden = true;
  $('#installer-message').textContent = message;
  try {
    $('#installer-message').textContent = await action(path) ?? '';
  } catch (error) {
    installerError(error);
    $('#installer-message').textContent = '';
  } finally {
    installerBusy = false;
    controls.forEach(control => { control.disabled = false; });
  }
}
async function refreshInstallerAfterSave(path: string, selected?: string) {
  try { await loadInstallerReleases(path, selected); }
  catch (error) { installerError(new Error(`저장했습니다. 버전 이력을 다시 읽으려면 새로고침을 누르세요. ${errorMessage(error)}`)); }
}
function openInstallerReleases(project: ProjectView) {
  const root = `/api/projects/${project.id}`;
  const path = `${root}/installer-releases`;
  installerPath = path;
  installerCreate.reset();
  installerUpload.reset();
  installerUpload.hidden = true;
  $<HTMLDetailsElement>('#installer-create-panel').open = false;
  $('#installer-history').replaceChildren();
  $('#installer-title').textContent = `${project.name} 설치형 버전`;
  $('#installer-commits-label').hidden = !project.repository;
  $('#installer-commit-note').hidden = true;
  installerCommits.innerHTML = '<option value="">직접 입력</option>';
  installerDialog.showModal();
  void runInstallerAction('버전 이력을 불러오는 중…', async current => { await loadInstallerReleases(current); });
  if (!project.repository) return;
  const firstOption = installerCommits.options[0];
  void request<GitCommit[]>(`${root}/commits`).then(commits => {
    if (!firstOption.isConnected) return;
    commits.forEach((commit, index) => {
      installerCommits.add(new Option(`${index === 0 ? '최신 · ' : ''}${commit.sha.slice(0, 12)} · ${commit.subject}`, commit.sha));
    });
  }).catch(() => {
    if (!firstOption.isConnected || !installerDialog.open) return;
    $('#installer-commit-note').textContent = '최근 커밋을 불러오지 못했습니다. 빌드에 사용한 전체 SHA를 직접 입력할 수 있습니다.';
    $('#installer-commit-note').hidden = false;
  });
}
function inferInstallerPlatform() {
  const filename = installerFile.files?.[0]?.name.toLowerCase() ?? '';
  installerOs.value = /\.(dmg|pkg)$/.test(filename) ? 'macos' : /\.(exe|msi)$/.test(filename) ? 'windows' : '';
  if (/[-_.](arm64|aarch64)(?=[-_.]|$)/.test(filename)) installerArch.value = 'arm64';
  else if (/[-_.](x64|x86_64|amd64)(?=[-_.]|$)/.test(filename) || /^dama-\d+\.\d+\.\d+-windows-setup\.exe$/.test(filename)) installerArch.value = 'x64';
  else installerArch.value = installerOs.value === 'macos' && /[-_.]universal(?=[-_.]|$)/.test(filename) ? 'universal' : '';
}
installerCommits.onchange = () => { if (installerCommits.value) installerSha.value = installerCommits.value; };
installerSha.oninput = () => { installerCommits.value = installerSha.value; };
installerFile.onchange = inferInstallerPlatform;
installerDrop.ondragover = event => {
  event.preventDefault();
  if (!installerBusy) installerDrop.classList.add('drag-over');
};
installerDrop.ondragleave = () => installerDrop.classList.remove('drag-over');
installerDrop.ondrop = event => {
  event.preventDefault();
  installerDrop.classList.remove('drag-over');
  if (installerBusy || event.dataTransfer?.files.length !== 1) return;
  installerFile.files = event.dataTransfer.files;
  inferInstallerPlatform();
};
$('#close-installer').onclick = () => installerDialog.close();
installerDialog.addEventListener('cancel', event => { if (installerBusy) event.preventDefault(); });
installerDialog.addEventListener('close', () => { if (!installerDialog.open) installerPath = ''; });
$('#installer-refresh').onclick = () => void runInstallerAction('버전 이력을 불러오는 중…', async path => { await loadInstallerReleases(path); });
installerCreate.onsubmit = event => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(installerCreate));
  void runInstallerAction('버전을 등록하는 중…', async path => {
    const release = await request<InstallerRelease>(path, 'POST', data);
    installerCreate.reset();
    $<HTMLDetailsElement>('#installer-create-panel').open = false;
    await refreshInstallerAfterSave(path, release.id);
    return `${release.version} 버전을 등록했습니다. 설치 파일을 추가하세요.`;
  });
};
installerUpload.onsubmit = event => {
  event.preventDefault();
  const file = installerFile.files?.[0];
  if (!file) return;
  const release = installerDraft.value;
  const params = new URLSearchParams({ os: installerOs.value, arch: installerArch.value, filename: file.name });
  void runInstallerAction('설치 파일을 올리고 SHA-256을 계산하는 중…', async path => {
    const asset = await request<InstallerAsset>(`${path}/${release}/assets?${params}`, 'POST', file);
    installerUpload.reset();
    await refreshInstallerAfterSave(path, release);
    return `${asset.filename} 파일을 확인했습니다.`;
  });
};
$('#installer-history').addEventListener('click', event => {
  const button = event.target instanceof Element ? event.target.closest<HTMLButtonElement>('[data-installer-action], [data-copy-installer-link]') : null;
  if (!button) return;
  const { installerId, installerAction, copyInstallerLink } = button.dataset;
  if (copyInstallerLink) {
    void runInstallerAction('링크를 복사하는 중…', async () => {
      try { await navigator.clipboard.writeText(copyInstallerLink); }
      catch { throw new Error('링크를 복사할 수 없습니다. 공개 링크의 주소를 직접 복사하세요.'); }
      return '공개 링크를 복사했습니다.';
    });
    return;
  }
  if (installerAction === 'enable-sharing' || installerAction === 'disable-sharing') {
    const enabled = installerAction === 'enable-sharing';
    if (enabled && !confirm('이 버전의 설치 파일을 외부에 공유할까요? 링크를 가진 누구나 다운로드할 수 있습니다.')) return;
    void runInstallerAction('외부 공유 설정을 저장하는 중…', async path => {
      await request<InstallerRelease>(`${path}/${installerId}/external-sharing`, 'PUT', { enabled });
      await refreshInstallerAfterSave(path);
      return enabled ? '외부 공유를 켰습니다.' : '외부 공유를 껐습니다.';
    });
    return;
  }
  if (installerAction !== 'publish' && installerAction !== 'withdraw') return;
  const publishing = installerAction === 'publish';
  if (!confirm(publishing ? '이 버전을 공개할까요? 공개 후에는 설치 파일을 변경할 수 없습니다.' : '이 버전을 철회할까요? 공개 다운로드가 중단됩니다.')) return;
  void runInstallerAction(publishing ? '버전을 공개하는 중…' : '버전을 철회하는 중…', async path => {
    const release = await request<InstallerRelease>(`${path}/${installerId}/${installerAction}`, 'POST');
    await refreshInstallerAfterSave(path);
    return `${release.version} 버전을 ${publishing ? '공개' : '철회'}했습니다.`;
  });
});

const options = (items: readonly { id: string; name: string }[]): string => items.map(item => `<option value="${item.id}">${escape(item.name)}</option>`).join('');
function gitFields(auth?: GitAuthSummary | null): string {
  return '<div class="git-fields">' +
    '<label>Git 제공자<select name="gitProvider"><option value="">주소로 자동 선택</option><option value="github">GitHub</option><option value="gitlab">GitLab</option><option value="forgejo">Forgejo</option></select></label>' +
    field('Git 사용자 이름', 'gitUsername', 'GitHub·Forgejo 사용자 이름') +
    '<label>PAT<input name="gitToken" type="password" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="' +
    (auth ? '교체할 때 새 토큰 입력' : '저장소 읽기 전용 토큰') + '"></label>' +
    '<div class="git-actions"><button type="button" class="button secondary" data-check-git>연결 확인</button>' +
    (auth ? '<button type="button" class="text-button danger" data-remove-git>PAT 삭제</button>' : '') +
    '</div><p id="git-status" role="status" class="field-note" hidden></p></div>';
}
function gitAuthFromForm(body: Record<string, unknown>) {
  if (!body.gitToken) return undefined;
  return { provider: body.gitProvider, username: body.gitUsername, token: body.gitToken };
}
function providerFor(repository: string) {
  try {
    const url = new URL(repository.trim());
    return url.origin === forgejo?.url ? 'forgejo'
      : url.hostname === 'github.com' ? 'github' : url.hostname === 'gitlab.com' ? 'gitlab' : '';
  } catch { return ''; }
}
const accountDialog = $<HTMLDialogElement>('#account-dialog');
let repositoryProject = '';
let rotating = '';
const accountLabel = (a: GitAccount) => a.origin + ' · ' + a.username;
function renderSettings() {
  $('#content').innerHTML = section('Git 계정', '<div class="account-list" id="account-list">불러오는 중…</div>',
    '<button class="button primary small" data-account="">＋ 계정 추가</button>') +
    section('저장 공간', `<div class="project-card"><div id="storage-output" role="status">측정 중…</div>
      <button class="text-button" data-refresh>다시 측정</button>
      <p class="field-note">30일 이상 중지된 독립 배포 컨테이너 중 최근 두 버전과 마운트·승격·복구 참조를 제외합니다. 이미지, 볼륨과 공용 캐시는 유지합니다.</p>
      <div class="inline-actions"><button class="button secondary" id="preview-cleanup">정리 미리보기</button>
      <button class="button secondary" id="auto-cleanup" disabled>자동 정리 조회 중</button></div>
      <div id="cleanup-result" class="field-note" role="status"></div></div>`) +
    section('새 앱 컨테이너 로그', `<div class="project-card"><label>순환 저장 정책<select disabled id="log-mode">
      <option value="economy">절약형 · 10MB × 3개</option><option value="standard">표준형 · 20MB × 3개</option>
      <option value="debug">상세 보관 · 50MB × 3개 (1시간 동안 새로 생성할 앱)</option></select></label>
      <p class="field-note">상세 보관 종료 후 새 앱은 절약형으로 생성됩니다. 기존 컨테이너는 재배포 전까지 생성 당시 한도를 유지합니다.</p>
      <button class="button secondary" disabled id="save-logs">정책 저장</button><p id="policy-status" role="status"></p></div>`);
  const list = $('#account-list');
  void request<GitAccount[]>('/api/git-accounts').then(accounts => {
    list.innerHTML = accounts.map(a => `<div class="project-card"><h3>${escape(accountLabel(a))}</h3>
      <p>연결 프로젝트 · ${escape(state.projects.filter(p=>p.accountId===a.id).map(p=>p.name).join(', ') || '없음')}</p>
      <div class="inline-actions"><button class="button secondary small" data-import="${a.id}">저장소 보기</button>
      <button class="text-button" data-account="${a.id}" data-provider="${a.provider}">PAT 교체</button>
      <button class="text-button danger" data-forget="${a.id}">계정 삭제</button></div></div>`).join('') || '<p class="quiet">등록된 Git 계정이 없습니다.</p>';
  }).catch(error => { list.textContent = errorMessage(error); });
  const storage = $('#storage-output');
  void request<{total:number|null;available:number|null;docker:string|null}>('/api/storage').then(info => {
    const size = (bytes:number) => (bytes / 1024**3).toFixed(1) + ' GiB';
    storage.textContent = (info.total && info.available !== null ? `DB 디스크 · 전체 ${size(info.total)} 중 ${size(info.available)} 사용 가능` : '디스크 확인 불가') +
      '\nDocker 전체 · 항목 / 사용량 / Docker가 계산한 회수 가능량\n' + (info.docker || 'Docker 확인 불가');
  }).catch(error => { storage.textContent = errorMessage(error); });
  const picker = $<HTMLSelectElement>('#log-mode'), save = $<HTMLButtonElement>('#save-logs'), status = $('#policy-status');
  const preview = $<HTMLButtonElement>('#preview-cleanup');
  const auto = $<HTMLButtonElement>('#auto-cleanup');
  const report = $('#cleanup-result');
  const updateAuto = (enabled:boolean) => {
    auto.textContent = enabled ? '자동 정리 끄기' : '매일 자동 정리 켜기';
    auto.disabled = false;
    auto.onclick = async () => {
      if (!enabled && !confirm('워커가 매일 위 조건에 맞는 중지 컨테이너를 최대 50개 삭제합니다. 쓰기 계층과 로그는 복구할 수 없습니다. 활성화할까요?')) return;
      auto.disabled = true;
      try {
        await request('/api/storage/cleanup','PUT',{enabled:!enabled,confirmed:true});
        updateAuto(!enabled);
      } catch (error) { report.textContent = errorMessage(error); auto.disabled = false; }
    };
  };
  preview.onclick = async () => {
    report.textContent = '확인 중…';
    preview.disabled = true;
    try {
      const {items} = await request<{items:{id:string;service:string;bytes:number;job:string}[]}>('/api/storage/cleanup');
      report.textContent = items.length ? `쓰기 계층 합계 ${(items.reduce((n,i)=>n+i.bytes,0)/1048576).toFixed(1)} MiB (로그 제외) · ${items.map(i=>i.service+' '+i.job.slice(0,8)).join(', ')} ` : '정리할 컨테이너가 없습니다.';
      if (!items.length) return;
      const clean = document.createElement('button');
      clean.className = 'text-button danger';
      clean.textContent = `${items.length}개 삭제`;
      report.append(clean);
      clean.onclick = async () => {
        if (!confirm('표시된 중지 컨테이너의 쓰기 계층과 로그를 영구 삭제할까요?')) return;
        clean.disabled = preview.disabled = true;
        try {
          const result = await request<{removed:number;skipped:number;failed:number}>('/api/storage/cleanup','POST',{ids:items.map(i=>i.id),confirmed:true});
          report.textContent = `정리 ${result.removed} · 제외 ${result.skipped} · 실패 ${result.failed}`;
        } catch (error) { report.textContent = errorMessage(error); }
        finally { preview.disabled = false; }
      };
    } catch (error) { report.textContent = errorMessage(error); }
    finally { preview.disabled = false; }
  };
  void request<{mode:string;cleanup:boolean}>('/api/settings/logs').then(data => {
    updateAuto(data.cleanup);
    picker.value = data.mode;
    picker.disabled = save.disabled = false;
  }).catch(error=>{ status.textContent = errorMessage(error); });
  save.onclick = async () => {
    picker.disabled = save.disabled = true;
    try { await request('/api/settings/logs','PUT',{mode:picker.value}); status.textContent = '저장했습니다.'; }
    catch (error) { status.textContent = errorMessage(error); }
    finally { picker.disabled = save.disabled = false; }
  };
}
$('#account-cancel').onclick = () => accountDialog.close();
accountDialog.onclose = () => { $<HTMLInputElement>('#account-token').value = ''; };
$<HTMLFormElement>('#account-form').onsubmit = async event => {
  event.preventDefault();
  const save = $<HTMLButtonElement>('#account-save');
  save.disabled = true;
  try {
    const saved = await request<GitAccount>('/api/git-accounts' + (rotating ? '/' + rotating : ''), rotating ? 'PUT' : 'POST',
      { provider: $<HTMLSelectElement>('#provider').value, token: $<HTMLInputElement>('#account-token').value });
    accountDialog.close();
    if ($<HTMLDialogElement>('#editor').open) {
      const select = $<HTMLSelectElement>('#git-account');
      select.add(new Option(accountLabel(saved), saved.id));
      select.value = saved.id;
      select.dispatchEvent(new Event('change'));
    } else if (view === 'settings') renderSettings();
  } catch (error) { $('#account-error').textContent = errorMessage(error); }
  finally { save.disabled = false; }
};
function wireRepositoryPicker(initial = '') {
  const account = $<HTMLSelectElement>('#git-account');
  const picker = $<HTMLSelectElement>('#repo-picker');
  const note = $('#repo-note');
  const search = $<HTMLInputElement>('#repo-search');
  const url = control('repository') as HTMLInputElement;
  const branch = control('branch');
  const name = repositoryProject ? null : control('name');
  const legacy = document.querySelector<HTMLDetailsElement>('#legacy-auth');
  let version = 0;
  let items: ForgejoRepository[] = [];
  let autoName = '';
  function filter() {
    const term = search.value.toLowerCase().trim();
    picker.replaceChildren(new Option('저장소 선택', ''));
    for (const item of items.filter(r=>r.fullName.toLowerCase().includes(term))) {
      picker.add(new Option(item.fullName + (item.private ? ' · 비공개' : ''), item.cloneUrl));
    }
    picker.value = items.some(item=>item.cloneUrl===url.value) ? url.value : '';
    note.textContent = picker.options.length > 1 ? '' : '일치하는 저장소가 없습니다.';
  }
  picker.onchange = () => {
    const selected = items.find(r => r.cloneUrl === picker.value);
    url.value = selected?.cloneUrl || '';
    branch.value = selected?.branch || 'main';
    if (name && (!name.value.trim() || name.value === autoName)) name.value = autoName = selected?.name || '';
    if (legacy) control('gitProvider').value = providerFor(url.value);
    note.textContent = selected?.empty ? '첫 커밋을 푸시한 뒤 배포할 수 있습니다.' : '';
  };
  search.oninput = filter;
  account.onchange = async () => {
    const versionAtStart = ++version;
    const id = account.value;
    const shared = id && id !== 'local';
    url.value = search.value = '';
    branch.value = 'main';
    picker.replaceChildren();
    items = [];
    $('#repo-options').hidden = !id;
    if (legacy) {
      legacy.hidden = Boolean(shared);
      control('gitToken').value = '';
    }
    note.textContent = '';
    if (!id) return;
    note.textContent = '저장소 목록을 불러오는 중…';
    try {
      const rows = await request<ForgejoRepository[]>(id === 'local' ? '/api/forgejo/repositories' : '/api/git-accounts/'+id+'/repositories');
      if (versionAtStart !== version || !account.isConnected) return;
      items = rows;
      filter();
    } catch (error) { if (versionAtStart === version) note.textContent = errorMessage(error); }
  };
  url.onchange = () => { if (legacy) control('gitProvider').value = providerFor(url.value); };
  void request<GitAccount[]>('/api/git-accounts').then(rows => {
    if (!account.isConnected) return;
    for (const a of rows) if (![...account.options].some(o=>o.value===a.id)) account.add(new Option(accountLabel(a), a.id));
    if (initial && !account.value && !url.value) { account.value = initial; account.dispatchEvent(new Event('change')); }
  }).catch(error => { note.textContent = errorMessage(error); });
}
function openEditor(type: EditorType, projectId = '', serviceId = '', accountId = ''): void {
  const gitProject = type === 'git-auth' ? state.projects.find(item => item.id === projectId) : undefined;
  if (type === 'git-auth' && !gitProject?.repository) return;
  editorType = type;
  editingServiceId = type === 'service' ? serviceId : '';
  editingGitProjectId = gitProject?.id ?? '';
  $<HTMLFormElement>('#editor-form').reset(); $('#form-error').hidden = true;
  $('#dialog-title').textContent = { service: serviceId ? '서비스 배포 설정' : '서비스 추가', project: '프로젝트 추가', mcp: 'MCP 등록', binding: '프로젝트에 MCP 연결', 'git-auth': 'Git 인증 관리' }[type];
  $<HTMLButtonElement>('#submit-dialog').disabled = false;
  $('#submit-dialog').textContent = type === 'git-auth' ? (gitProject?.gitAuth ? 'PAT 교체' : 'PAT 저장') : serviceId ? '설정 저장' : '등록하기';
  repositoryProject = type === 'project' ? projectId : '';
  if (type === 'project') {
    const existing = state.projects.find(p => p.id === projectId);
    $('#dialog-title').textContent = existing ? 'Git 저장소 연결' : '프로젝트 추가';
    $('#submit-dialog').textContent = existing ? '연결 저장' : '프로젝트 생성';
    $('#form-fields').innerHTML = (existing ? `<p class="field-note">${escape(existing.name)} · 저장하면 기존 연결과 프로젝트 전용 PAT가 교체됩니다.</p>`
      : field('프로젝트 이름', 'name', '예: DocFlow', true)) +
      `<details class="git-auth-panel" id="git-panel" ${existing || accountId ? 'open' : ''}><summary>Git 저장소 연결${existing ? '' : ' · 선택'}</summary>
      <label>Git 계정<select id="git-account" name="accountId"><option value="">직접 URL 입력</option><option value="local">공용 Forgejo 목록</option></select></label>
      <button type="button" data-account="" class="text-button">＋ Git 계정 추가</button>
      <div id="repo-options" hidden><label>저장소 검색<input id="repo-search" type="search"></label><label>저장소<select id="repo-picker"></select></label></div>
      <p class="field-note" role="status" id="repo-note"></p>` + field('Git 저장소 URL','repository','https://github.com/owner/repo',Boolean(existing),'url') +
      field('배포 브랜치','branch','main',true) +
      (existing ? '' : '<details id="legacy-auth" class="git-auth-panel"><summary>프로젝트 전용 PAT</summary>'+gitFields()+'</details>') + '</details>' +
      (existing ? '' : '<details class="git-auth-panel"><summary>고급 설정</summary><label>프로젝트 유형<select name="kind"><option value="app">애플리케이션</option><option value="mcp">MCP 서버</option></select></label>'+field('도메인 · 선택','domain','app.example.com')+'</details>');
    control('branch').value = existing?.branch || 'main';
    wireRepositoryPicker(accountId);
  }
  if (gitProject) {
    $('#form-fields').innerHTML = `<p class="field-note endpoint">${escape(gitProject.repository)}</p>
      <p class="field-note">${gitProject.gitAuth ? 'PAT 저장됨' : '등록된 PAT 없음'}</p>` + gitFields(gitProject.gitAuth);
    if (gitProject.gitAuth) {
      control('gitProvider').value = gitProject.gitAuth.provider;
      control('gitUsername').value = gitProject.gitAuth.username;
    } else {
      control('gitProvider').value = providerFor(gitProject.repository);
    }
    control('gitToken').required = true;
  }
  if (type === 'service') {
    $('#form-fields').innerHTML = `
      <fieldset class="deployment-fields">
        <legend>서비스와 접속 주소</legend>
        <label>프로젝트<select name="projectId" required><option value="">프로젝트 선택</option>${options(state.projects)}</select></label>
        ${field('관리 화면에 표시할 이름', 'name', 'backend', true)}
        <label>사용할 환경<select name="environment" aria-describedby="help-environment">${Object.entries(deploymentEnvironmentNames).map(([value, name]) => `<option value="${value}">${name}</option>`).join('')}</select></label>
        <p class="deployment-field-help" id="help-environment">개발 중이면 개발, 배포를 미리 확인하려면 테스트, 실제 사용자에게 제공하려면 운영을 고르세요. 연결할 데이터도 이 환경을 기준으로 선택합니다.</p>
        ${field('주소 끝에 붙일 단어 · 선택', 'routeSegment', 'api', false, 'text', '예를 들어 <code>api</code>를 입력하면 프로젝트 주소 뒤에 <code>/api/</code>가 붙습니다. 비워 두면 프로젝트 주소를 그대로 사용합니다.')}
        <p id="service-address-preview" class="field-note endpoint" aria-live="polite"></p>
      </fieldset>
      <fieldset class="deployment-fields">
        <legend>앱을 만드는 방법</legend>
        <div class="field-row"><label>프로그래밍 언어<select name="language"><option value="python">Python</option><option value="rust">Rust</option><option value="typescript">TypeScript</option></select></label>
          <label>서비스 유형<select name="kind"><option value="app">애플리케이션</option><option value="mcp">MCP 서버</option></select></label></div>
        ${field('앱 코드가 있는 폴더', 'sourcePath', 'apps/api', true, 'text', '저장소에서 이 서비스의 코드가 있는 폴더입니다. 저장소 맨 위에 있으면 <code>.</code>을 입력하세요.')}
        ${field('빌드 방법을 적어 둔 파일 (Dockerfile)', 'dockerfile', 'apps/api/Dockerfile', true, 'text', '저장소 맨 위를 기준으로 파일 위치를 적습니다. 기본값 <code>Dockerfile</code>을 찾지 못하면 Dama가 앱 폴더를 확인하고, 지원하는 npm·Python 프로젝트는 빌드 방법을 자동으로 찾습니다.')}
        ${field('빌드에 사용할 폴더 (빌드 컨텍스트)', 'buildContext', '.', true, 'text', 'Docker가 빌드할 때 파일을 읽을 수 있는 범위입니다. 앱과 공용 코드가 여러 폴더에 나뉘어 있으면 저장소 전체를 뜻하는 <code>.</code>을 사용하세요.')}
      </fieldset>
      <fieldset class="deployment-fields">
        <legend>앱 실행과 정상 작동 확인</legend>
        ${field('앱이 컨테이너 안에서 사용하는 포트', 'containerPort', '자동 확인', false, 'number', '예를 들어 앱이 <code>0.0.0.0:4000</code>에서 요청을 받으면 <code>4000</code>을 입력하세요. 비우면 Dama가 Docker 이미지 설정에서 찾습니다.')}
        <label>서버가 앱에 연결할 포트 범위<select name="portClass" aria-describedby="help-portClass"><option value="web">웹 화면 · 3000–3999</option><option value="api">API / MCP · 4000–4999</option></select></label>
        <p class="deployment-field-help" id="help-portClass">Dama가 서버 내부에서 쓸 빈 번호를 이 범위에서 자동으로 고릅니다. 사용자는 위의 접속 주소로 들어옵니다.</p>
        ${field('앱이 켜졌는지 확인할 경로', 'healthPath', '/health', false, 'text', '로그인 없이 성공 응답을 주는 앱 내부 경로를 적으세요. 비우면 Dama가 <code>/health</code>, <code>/healthz</code>, <code>/readyz</code>, <code>/health/ready</code>를 순서대로 확인합니다.')}
        <label class="checkbox-line"><input type="checkbox" name="serveAtRoot" aria-describedby="help-serveAtRoot"> 커스텀 도메인의 루트 경로(/)로 배포</label>
        <p class="deployment-field-help" id="help-serveAtRoot">앱을 접두사 없이 빌드합니다. 배포 후 공용 환경의 Nginx에서 도메인을 연결하세요.</p>
      </fieldset>
      <fieldset class="deployment-fields">
        <legend>데이터 연결 · 필요한 경우</legend>
        <p class="deployment-field-help">목록에 필요한 연결이 없으면 공용 환경에서 해당 환경을 시작하고, 프로젝트 자원에서 같은 환경의 자원을 준비하세요.</p>
        <label>데이터베이스 (PostgreSQL)<select name="databaseRef"><option value="">연결 없음</option></select></label>
        <div class="field-row"><label>파일 저장소 (MinIO)<select name="storageRef"><option value="">연결 없음</option></select></label>
          <label>캐시·메시지 저장소 (Redis)<select name="redisRef"><option value="">연결 없음</option></select></label></div>
        <details class="deployment-guide"><summary>앱이 연결 정보를 읽는 방법</summary>
          <ul><li>PostgreSQL은 <code>DATABASE_URL</code>을 읽습니다.</li>
          <li>MinIO는 <code>S3_ENDPOINT</code>, 버킷과 S3 접근 키를 읽습니다.</li>
          <li>Redis는 <code>REDIS_URL</code>로 접속하고 <code>REDIS_KEY_PREFIX</code>를 키와 채널 앞에 붙입니다.</li></ul>
        </details>
        <label>배포 전에 DB 구조를 준비할 명령 (마이그레이션)<input name="migration" aria-describedby="help-migration" placeholder='["/app/migrate"]' maxlength="8000"></label>
        <p class="deployment-field-help" id="help-migration">연결한 DB에 테이블을 만들거나 구조를 갱신해야 할 때 입력하세요. 명령과 인자를 <code>["node","migrate.js"]</code>처럼 적습니다.</p>
      </fieldset>
      <fieldset class="deployment-fields">
        <legend>테스트와 운영 배포</legend>
        <div id="test-command-field">
          <label>테스트 환경에서 실행할 검사 명령<input name="verification" aria-describedby="help-verification" placeholder='["/app/verify"]' maxlength="8000"></label>
          <p class="deployment-field-help" id="help-verification">예를 들어 앱이 DB를 읽을 수 있는지 검사하는 명령을 <code>["node","verify.js"]</code>처럼 적습니다.</p>
        </div>
        <label class="checkbox-line"><input type="checkbox" name="portableImage" aria-describedby="help-portableImage"> 테스트를 통과한 빌드를 운영에서 재사용</label>
        <p class="deployment-field-help" id="help-portableImage">테스트와 운영 서비스 모두에서 켜면 운영 배포 시 검사를 통과한 테스트 빌드가 필요합니다. 앱이 빌드할 때 접속 주소를 확정한다면 두 환경에서 이 옵션을 끄고 주소별로 빌드하세요.</p>
        ${field('변경을 추적할 파일이나 폴더 · 선택', 'watchPaths', 'apps/api/**, packages/shared/**', false, 'text', '여러 경로는 쉼표로 구분하세요. 현재는 목록을 저장하며 자동 배포는 실행하지 않습니다.')}
      </fieldset>`;
    const item = state.services.find(item => item.id === serviceId);
    const defaults = item ?? { name: '', projectId: projectId || state.projects[0]?.id || '', language: 'python', kind: 'app', sourcePath: '.', dockerfile: 'Dockerfile', buildContext: '.', healthPath: '', routeSegment: '' };
    for (const key of ['projectId','name','language','kind','sourcePath','dockerfile','buildContext','healthPath','routeSegment'] as const) control(key).value = defaults[key];
    control('containerPort').value = item?.containerPort ? String(item.containerPort) : '';
    control('watchPaths').value = item?.watchPaths.join(', ') ?? '';
    const settings = item?.deployment;
    control('portClass').value = settings?.portClass ?? (item?.kind === 'mcp' || item?.name === 'api' || item?.name.endsWith('-api') || item?.routeSegment === 'api' ? 'api' : 'web');
    control('environment').value = settings?.environment ?? 'dev';
    control('migration').value = settings?.migration.length ? JSON.stringify(settings.migration) : '';
    control('verification').value = settings?.verification?.length ? JSON.stringify(settings.verification) : '';
    $<HTMLInputElement>('[name=portableImage]').checked = settings?.portableImage ?? !item;
    $<HTMLInputElement>('[name=serveAtRoot]').checked = settings?.serveAtRoot === true;
    const environmentSelect = control('environment');
    const projectSelect = control('projectId');
    const routeInput = control('routeSegment');
    const addressPreview = $('#service-address-preview');
    const updateAddressPreview = () => {
      const project = state.projects.find(project => project.id === projectSelect.value);
      const route = routeInput.value.trim();
      const address = project && (project.defaultUrl || project.basePath + '/');
      addressPreview.textContent = address
        ? `${project.defaultUrl ? '배포 후 접속 주소' : '배포 경로'} · ${address}${route ? route + '/' : ''}`
        : '프로젝트를 선택하면 배포 주소가 표시됩니다.';
    };
    updateAddressPreview();
    projectSelect.addEventListener('change', updateAddressPreview);
    routeInput.addEventListener('input', updateAddressPreview);
    const boundSelectors = { postgres: control('databaseRef'), minio: control('storageRef'), redis: control('redisRef') };
    const currentRefs = { postgres: settings?.databaseRef, minio: settings?.storageRef, redis: settings?.redisRef };
    type Choice = { id: string; environment: DeployEnvironment; name?: string };
    let optionRequest = 0;
    async function refreshResources(restore = false) {
      const version = ++optionRequest;
      const environment = environmentSelect.value;
      const project = projectSelect.value;
      const [db, resources] = await Promise.all([
        request<Choice[]>(`/api/database-connections?projectId=${encodeURIComponent(project)}`),
        request<SharedResource[]>('/api/shared-resources')
      ]);
      if (version !== optionRequest || !projectSelect.isConnected) return;
      for (const kind of ['postgres', 'minio', 'redis'] as const) {
        const field = boundSelectors[kind];
        const choices: Choice[] = kind === 'postgres' ? db : resources.filter(resource => resource.kind === kind && resource.projectId === project && resource.ready);
        const matching = choices.filter(entry => entry.environment === environment);
        const keep = restore && settings?.environment === environment ? currentRefs[kind] || '' : '';
        if (keep && !matching.some(entry => entry.id === keep)) matching.push({ id: keep, environment: environment as DeployEnvironment });
        field.replaceChildren(new Option('연결 없음', ''), ...matching.map(entry => new Option(entry.name || entry.id, entry.id)));
        field.value = keep;
      }
    }
    for (const kind of ['postgres', 'minio', 'redis'] as const) {
      const current = currentRefs[kind];
      if (current) {
        (boundSelectors[kind] as HTMLSelectElement).add(new Option(current, current));
        boundSelectors[kind].value = current;
      }
    }
    const clearResources = () => {
      for (const field of Object.values(boundSelectors)) field.replaceChildren(new Option('연결 없음', ''));
      void refreshResources().catch(showError);
    };
    void refreshResources(true).catch(showError);
    projectSelect.addEventListener('change', clearResources);
    const toggleVerification = () => { $('#test-command-field').hidden = environmentSelect.value !== 'test'; };
    toggleVerification();
    environmentSelect.addEventListener('change', () => { clearResources(); toggleVerification(); });
    control('projectId').disabled = Boolean(item);
    $<HTMLInputElement>('[name=containerPort]').min = '1'; $<HTMLInputElement>('[name=containerPort]').max = '65535';
    $<HTMLInputElement>('[name=watchPaths]').maxLength = 8000;
    control('language').addEventListener('change', () => { control('containerPort').value = String(({ python: 8000, rust: 8080, typescript: 3000 } as Record<string, number>)[control('language').value]); });
    if (projectId) control('projectId').value = projectId;
    $<HTMLButtonElement>('#submit-dialog').disabled = !state.projects.length;
  }
  if (type === 'mcp') {
    $('#form-fields').innerHTML = field('MCP 이름', 'name', 'my-tools', true) + '<label>출처<select name="source" id="mcp-source"><option value="external">외부 MCP</option><option value="managed">직접 배포할 MCP</option></select></label>' + `<label id="managed-field" hidden>배포 프로젝트<select name="projectId"><option value="">MCP 제공 프로젝트 선택</option>${options(state.projects.filter(p => p.kind === 'mcp' || state.services.some(item => item.projectId === p.id && item.kind === 'mcp')))}</select></label><label id="managed-service-field" hidden>MCP 제공 서비스<select name="serviceId" aria-label="MCP 제공 서비스"><option value="">기존 MCP 프로젝트 사용</option></select></label>` + field('Streamable HTTP 연결 주소', 'endpoint', 'https://tools.example.com/mcp', true, 'url') + field('인증 참조 · 선택', 'credentialRef', 'env:MY_MCP_TOKEN') + '<p class="field-note">비밀값 대신 참조 이름만 저장하세요. 인증 참조 해석과 실제 연결은 아직 실행하지 않습니다.</p>';
    const provider = control('projectId');
    const fillServices = () => {
      control('serviceId').innerHTML = '<option value="">기존 MCP 프로젝트 사용</option>' + options(state.services.filter(item => item.projectId === provider.value && item.kind === 'mcp'));
    };
    provider.addEventListener('change', fillServices);
    $<HTMLSelectElement>('#mcp-source').addEventListener('change', () => { $('#managed-field').hidden = $('#managed-service-field').hidden = control('source').value !== 'managed'; fillServices(); });
  }
  if (type === 'binding') {
    $('#form-fields').innerHTML = `<label>사용할 프로젝트<select name="projectId" required><option value="">프로젝트 선택</option>${options(state.projects)}</select></label><label>연결할 MCP<select name="mcpId" required><option value="">MCP 선택</option>${options(state.mcps)}</select></label><label>향후 실행 정책<select name="policy"><option value="read-only">읽기 전용</option><option value="approval-required">승인 후 실행</option></select></label><p class="field-note">정책을 저장하는 단계입니다. MCP 실행 기능은 아직 제공하지 않습니다.</p>`;
    if (projectId) control('projectId').value = projectId;
    $<HTMLButtonElement>('#submit-dialog').disabled = !state.projects.length || !state.mcps.length;
  }
  $<HTMLDialogElement>('#editor').showModal();
}
async function verifyGit(button: HTMLButtonElement) {
  const body = Object.fromEntries(new FormData($<HTMLFormElement>('#editor-form')));
  const auth = gitAuthFromForm(body);
  const status = $('#git-status');
  status.hidden = false;
  if (!auth && !editingGitProjectId) {
    status.textContent = '연결을 확인할 PAT를 입력하세요.';
    return;
  }
  button.disabled = true;
  status.textContent = '저장소 읽기 권한을 확인하는 중…';
  try {
    if (editingGitProjectId) {
      await request(`/api/projects/${editingGitProjectId}/git-auth/check`, 'POST', auth ? { gitAuth: auth } : {});
    } else {
      await request('/api/git-auth/check', 'POST', { repository: body.repository, gitAuth: auth });
    }
    status.textContent = '저장소를 읽을 수 있습니다.';
  } catch (error) { status.textContent = errorMessage(error); }
  finally { button.disabled = false; }
}
document.addEventListener('submit', async event => {
  if (!(event.target instanceof HTMLFormElement) || event.target.id !== 'variables') return;
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  const button = form.querySelector('button')!;
  button.disabled = true;
  try {
    await request(`/api/projects/${detailId}/variables/${data.get('target')}/${data.get('key')}`, 'PUT', {value:data.get('value')});
    form.reset();
    await refresh();
  } catch (error) { showError(error); }
  finally { button.disabled = false; }
});
document.addEventListener('click', async event => {
  const button = event.target instanceof Element ? event.target.closest('button') : null; if (!button) return;
  if (button.dataset.unset) {
    if (!confirm('이 환경 변수를 삭제할까요? 다음 배포부터 적용됩니다.')) return;
    try { await request('/api/projects/'+detailId+'/variables/'+button.dataset.unset,'DELETE'); await refresh(); }
    catch (error) { showError(error); }
    return;
  }
  if (button.dataset.rollback) {
    if (!confirm('이전 이미지로 다시 배포할까요? DB와 파일은 복원되지 않습니다.')) return;
    button.disabled = true;
    try {
      await request('/api/build-jobs/'+button.dataset.rollback+'/rollback','POST',{activeId:button.dataset.active,confirmed:true});
      await refresh();
    } catch (error) { showError(error); }
    finally { button.disabled = false; }
    return;
  }
  if (button.dataset.detail) { detailId = button.dataset.detail; tab = '개요'; view = 'projects'; render(); return; }
  if (button.dataset.tab) { tab = button.dataset.tab; render(); return; }
  if (button.dataset.repository) { openEditor('project', button.dataset.repository); return; }
  if (button.dataset.import) { openEditor('project', '', '', button.dataset.import); return; }
  if (button.dataset.account !== undefined) {
    rotating = button.dataset.account;
    const provider = $<HTMLSelectElement>('#provider');
    provider.value = button.dataset.provider || 'github';
    provider.disabled = Boolean(rotating);
    $('#account-error').textContent = '';
    $('#account-title').textContent = rotating ? '연결된 모든 프로젝트의 PAT 교체' : 'Git 계정 추가';
    accountDialog.showModal();
    return;
  }
  if (button.dataset.forget || button.dataset.detach) {
    if (!confirm(button.dataset.forget ? 'Dama에서 이 계정을 삭제할까요?' : '저장소 연결과 이 프로젝트 전용 PAT를 제거할까요? 공용 계정은 유지됩니다.')) return;
    try {
      if (button.dataset.forget) await request('/api/git-accounts/'+button.dataset.forget, 'DELETE');
      else await request('/api/projects/'+button.dataset.detach+'/repository', 'PUT', {repository:''});
      await refresh();
    } catch (error) { showError(error); }
    return;
  }
  if (button.dataset.logJob) {
    openDeploymentLogs(button.dataset.logJob, button.dataset.logService ?? '서비스');
    return;
  }
  if (button.dataset.view && isView(button.dataset.view)) {
    $('#error').hidden = true;
    detailId = ''; view = button.dataset.view; render();
    if (view === 'shared') void Promise.all([loadShared(), loadForgejo(), loadNginx()]).catch(showError);
  }
  if (button.dataset.nginx) {
    const { nginx: action, domain = '' } = button.dataset;
    if (action === 'refresh') { nginxMessage = ''; await loadNginx().catch(showError); return; }
    if (action === 'edit' || action === 'clear') { nginxEdit = action === 'edit' ? domain : ''; render(); return; }
    if (action === 'delete') {
      if (confirm(`${domain}을 초안에서 제거할까요? 설정을 적용하면 연결이 해제됩니다.`)) {
        await changeNginx(`sites?domain=${encodeURIComponent(domain)}`, 'DELETE', undefined, () => { nginxEdit = ''; });
      }
      return;
    }
    if (action === 'inspect') { await changeNginx(`inspect?domain=${encodeURIComponent(domain)}`, 'GET'); return; }
    if (['stop','restart','rollback'].includes(action)) {
      const domains = nginx?.applied.map(site => site.domain).join(', ');
      if (!confirm(`Nginx에서 ${button.textContent?.trim()}을 실행할까요?${domains ? '\n연결된 도메인 ' + domains : ''}`)) return;
    }
    await changeNginx(action, 'POST', { domain, confirmed: true });
    return;
  }
  if (button.dataset.forgejo === 'start') await changeForgejo('start', 'POST', {});
  if (button.dataset.forgejo === 'stop' && confirm('Forgejo를 중지할까요? 저장소에 접속할 수 없게 됩니다.')) await changeForgejo('stop', 'POST');
  if (button.dataset.forgejo === 'refresh') { forgejoMessage = ''; await loadForgejo().catch(showError); }
  if (button.dataset.forgejo === 'diagnostics') await showForgejoDiagnostic();
  if (button.dataset.forgejo === 'forget' && confirm('Dama에서 Forgejo 관리 토큰을 제거할까요?')) await changeForgejo('token', 'DELETE');
  if (button.dataset.startShared) await changeShared(`/api/shared-environments/${button.dataset.startShared}/start`);
  if (button.dataset.stopShared && confirm(`${button.dataset.stopShared} 공용 환경을 중지하면 연결된 앱의 DB·저장소·Redis 접속이 끊깁니다. 중지할까요?`)) {
    await changeShared(`/api/shared-environments/${button.dataset.stopShared}/stop`, { confirmed: true });
  }
  if (button.dataset.open && isEditorType(button.dataset.open)) openEditor(button.dataset.open, button.dataset.project ?? '');
  if (button.dataset.projectInstallers) {
    const project = state.projects.find(item => item.id === button.dataset.projectInstallers);
    if (project) openInstallerReleases(project);
    return;
  }
  if (button.dataset.projectDeploy) {
    const project = state.projects.find(item => item.id === button.dataset.projectDeploy);
    if (project) openProjectDeployment(project);
    return;
  }
  if (button.hasAttribute('data-check-git')) await verifyGit(button);
  if (button.hasAttribute('data-remove-git') && editingGitProjectId && confirm('저장된 PAT를 삭제할까요?')) {
    button.disabled = true;
    try {
      await request(`/api/projects/${editingGitProjectId}/git-auth`, 'DELETE');
      $<HTMLDialogElement>('#editor').close();
      await refresh();
    } catch (error) { showError(error); }
    finally { button.disabled = false; }
  }
  if (button.dataset.edit) openEditor('service', '', button.dataset.edit);
  if (button.dataset.plan) {
    try {
      lastPlan = await request<DeploymentPlan>(`/api/services/${button.dataset.plan}/deployment-plan`);
      $('#plan-output').textContent = JSON.stringify(lastPlan, null, 2);
      const service = state.services.find(item => item.id === lastPlan?.serviceId);
      $('#plan-build-source').textContent = service?.dockerfile === 'Dockerfile'
        ? `Dockerfile 우선 · 없으면 ${service.sourcePath}에서 자동 생성`
        : service ? `${service.dockerfile} · 빌드에 사용할 폴더 ${service.buildContext === '.' ? '저장소 전체 (.)' : service.buildContext}` : '서비스 설정 확인';
      $('#plan-listen-address').textContent = service?.containerPort ? `0.0.0.0:${service.containerPort}` : '이미지에서 자동 확인';
      $('#plan-base-path').textContent = lastPlan.defaultUrl || `${lastPlan.basePath}/`;
      $('#plan-health-path').textContent = lastPlan.healthCheck.detectPath ? '실행 후 자동 확인' : `${service?.healthPath ?? lastPlan.healthCheck.path} (지정됨)`;
      $('#plan-environment').textContent = deploymentEnvironmentNames[lastPlan.settings?.environment ?? 'dev'];
      const form = $<HTMLFormElement>('#queue-build-form');
      form.reset();
      form.hidden = !lastPlan.source.repository;
      const promotion = configurePromotion(lastPlan);
      $('#queue-build-error').hidden = true;
      $<HTMLDialogElement>('#plan-dialog').showModal();
      void showDeploymentResources(lastPlan);
      if (!form.hidden && !promotion) void loadDeploymentCommits(lastPlan);
    } catch (error) { showError(error); }
  }
  if (button.hasAttribute('data-refresh')) await refresh().catch(showError);
  if (button.dataset.cancelBuild) {
    button.disabled = true;
    try { await request(`/api/build-jobs/${button.dataset.cancelBuild}`, 'DELETE'); await refresh(); }
    catch (error) { showError(error); button.disabled = false; }
  }
  if (button.dataset.delete) {
    if (!confirm(`“${button.dataset.name}” 항목을 삭제할까요? 관련 MCP 연결도 해제됩니다. 실제 컨테이너나 외부 서비스는 삭제되지 않습니다.`)) return;
    button.disabled = true;
    try { await request(`/api/${button.dataset.delete}/${button.dataset.id}`, 'DELETE'); await refresh(); }
    catch (error) { showError(error); button.disabled = false; }
  }
});
document.addEventListener('submit', event => {
  const form = event.target;
  if (!(form instanceof HTMLFormElement) || !['forgejo-start-form', 'forgejo-token-form', 'forgejo-repository-form'].includes(form.id)) return;
  event.preventDefault();
  const data = new FormData(form);
  if (form.id === 'forgejo-start-form') void changeForgejo('start', 'POST', { dataPath: data.get('dataPath') });
  if (form.id === 'forgejo-token-form') void changeForgejo('token', 'PUT', { token: data.get('token') });
  if (form.id === 'forgejo-repository-form') void changeForgejo('repositories', 'POST', {
    name: data.get('name'), private: data.get('visibility') === 'private', initialize: data.get('initialize') === 'yes'
  });
});
$<HTMLDialogElement>('#editor').addEventListener('close', () => {
  const secret = $<HTMLFormElement>('#editor-form').elements.namedItem('gitToken');
  if (secret instanceof HTMLInputElement) secret.value = '';
});
$('#close-dialog').onclick = $('#cancel-dialog').onclick = () => $<HTMLDialogElement>('#editor').close();
$<HTMLFormElement>('#editor-form').addEventListener('submit', async event => {
  event.preventDefault();
  const body: Record<string, unknown> = Object.fromEntries(new FormData($<HTMLFormElement>('#editor-form')));
  if (body.accountId === 'local') delete body.accountId;
  if (editorType === 'project' && body.accountId && !body.repository) {
    $('#form-error').textContent = '저장소를 선택하거나 직접 URL 입력으로 전환하세요.';
    $('#form-error').hidden = false;
    return;
  }
  const auth = gitAuthFromForm(body);
  delete body.gitToken;
  delete body.gitProvider;
  delete body.gitUsername;
  if (editorType === 'project' && auth) body.gitAuth = auth;
  if (editorType === 'mcp') body.transport = 'streamable-http';
  if (editorType === 'service') {
    let migration: unknown = [];
    let verification: unknown = [];
    try {
      if (body.migration) migration = JSON.parse(String(body.migration));
      if (body.environment === 'test' && body.verification) verification = JSON.parse(String(body.verification));
    }
    catch { $('#form-error').textContent = 'DB 준비 명령과 테스트 검사 명령을 ["node","파일.js"] 형식으로 입력하세요.'; $('#form-error').hidden = false; return; }
    body.deployment = { portClass: body.portClass, environment: body.environment, databaseRef: body.databaseRef, storageRef: body.storageRef, redisRef: body.redisRef, migration, verification, portableImage: body.portableImage === 'on', serveAtRoot: body.serveAtRoot === 'on' };
    for (const key of ['portClass', 'environment', 'databaseRef', 'storageRef', 'redisRef', 'migration', 'verification', 'portableImage', 'serveAtRoot']) delete body[key];
    if (String(body.containerPort ?? '').trim()) body.containerPort = Number(body.containerPort);
    else delete body.containerPort;
    body.watchPaths = String(body.watchPaths ?? '').split(',').map(path => path.trim()).filter(Boolean);
  }
  const path = editorType === 'git-auth' ? `/api/projects/${editingGitProjectId}/git-auth` : editorType === 'service' ? (editingServiceId ? `/api/services/${editingServiceId}` : `/api/projects/${body.projectId}/services`) : editorType === 'project' ? '/api/projects' : editorType === 'mcp' ? '/api/mcps' : `/api/projects/${body.projectId}/bindings`;
  $<HTMLButtonElement>('#submit-dialog').disabled = true;
  try {
    const saved = await request<{id:string}>(repositoryProject ? '/api/projects/'+repositoryProject+'/repository' : path,
      repositoryProject || editingServiceId || editingGitProjectId ? 'PUT' : 'POST', editorType === 'git-auth' ? auth : body);
    if (editorType === 'project') { detailId = saved.id; tab = '개요'; view = 'projects'; }
    $<HTMLDialogElement>('#editor').close();
    await refresh().catch(showError);
  }
  catch (error) { $('#form-error').textContent = errorMessage(error); $('#form-error').hidden = false; }
  finally { $<HTMLButtonElement>('#submit-dialog').disabled = false; }
});
$('#close-plan').onclick = () => $<HTMLDialogElement>('#plan-dialog').close();
const queueBuildForm = $<HTMLFormElement>('#queue-build-form');
const deployCommit = $<HTMLSelectElement>('#deploy-commit');
async function showDeploymentResources(plan: DeploymentPlan) {
  const list = $('#plan-resource-checks');
  const settings = plan.settings;
  const refs = { postgres: settings?.databaseRef, minio: settings?.storageRef, redis: settings?.redisRef };
  const kinds = Object.keys(refs) as SharedKind[];
  const render = (statuses: Partial<Record<SharedKind, string>>) => {
    list.replaceChildren(...kinds.map(kind => {
      const item = document.createElement('li');
      item.textContent = `${sharedLabels[kind]} · ${statuses[kind] ?? '연결 안 함'}`;
      return item;
    }));
  };
  if (!settings || !kinds.some(kind => refs[kind])) { render({}); return; }
  const pending = Object.fromEntries(kinds.filter(kind => refs[kind]).map(kind => [kind, '확인 중…']));
  render(pending);
  const [managed, external] = await Promise.allSettled([
    request<NonNullable<typeof shared>>('/api/shared-environments'),
    refs.postgres ? request<{ id: string; environment: string }[]>(`/api/database-connections?projectId=${encodeURIComponent(plan.projectId)}`) : Promise.resolve([])
  ]);
  if (lastPlan !== plan || !$<HTMLDialogElement>('#plan-dialog').open) return;
  const statuses: Partial<Record<SharedKind, string>> = {};
  for (const kind of kinds) {
    if (!refs[kind]) continue;
    if (managed.status === 'rejected') { statuses[kind] = '공용 환경 상태를 확인할 수 없음'; continue; }
    const resource = managed.value.resources.find(item => item.id === refs[kind] && item.kind === kind
      && item.projectId === plan.projectId && item.environment === settings.environment);
    if (!resource && kind === 'postgres' && external.status === 'rejected') {
      statuses[kind] = 'DB 연결 목록을 확인할 수 없음';
    } else if (!resource && kind === 'postgres' && external.status === 'fulfilled' &&
        external.value.some(item => item.id === refs[kind] && item.environment === settings.environment)) {
      statuses[kind] = '기존 DB 설정됨 · 앱 접속 미확인';
    } else if (!resource?.ready) {
      statuses[kind] = '연결할 자원을 확인하세요';
    } else {
      const environment = managed.value.environments.find(item => item.environment === settings.environment);
      const status = environment?.services.find(item => item.kind === kind)?.status;
      statuses[kind] = status === 'running' ? '공용 환경 실행 중 · 앱 접속 미확인'
        : status === 'unknown' || !status ? '공용 환경 상태를 확인할 수 없음'
        : status === 'starting' || status === 'restarting' ? '공용 환경 준비 중'
        : status === 'unhealthy' ? '공용 환경 상태 검사 실패'
        : '공용 환경이 실행 중인지 확인하세요';
    }
  }
  render(statuses);
}

function configurePromotion(plan: DeploymentPlan) {
  const select = $<HTMLSelectElement>('[name=promoteJobId]');
  const retry = $<HTMLButtonElement>('#reload-commits');
  const active = plan.settings?.environment === 'release' && plan.settings.portableImage;
  $('#promotion-label').hidden = !active;
  $('#commit-label').hidden = !!active;
  retry.hidden = !!active;
  retry.disabled = false;
  deployCommit.disabled = !!active;
  deployCommit.required = !active;
  deployCommit.replaceChildren();
  select.disabled = !active;
  select.required = !!active;
  $<HTMLButtonElement>('#queue-build-submit').disabled = !active;
  $('#queue-build-note').textContent = '';
  select.replaceChildren(new Option('테스트 빌드 선택', ''));
  if (!active) return false;
  const jobs = state.buildJobs.filter(job => job.status === 'deployed' && job.evidence?.verifiedAt && state.services.some(service =>
    service.id === job.serviceId && service.projectId === plan.projectId && service.deployment?.environment === 'test' && service.deployment.portableImage));
  for (const job of jobs.reverse()) {
    const service = state.services.find(entry => entry.id === job.serviceId);
    select.add(new Option(`${service?.name} · ${job.commitSha.slice(0, 12)}`, job.id));
  }
  $('#queue-build-note').textContent = jobs.length
    ? '같은 저장소와 빌드 설정으로 검사를 통과한 테스트 빌드를 선택하세요.'
    : '재사용할 테스트 빌드가 없습니다. 같은 프로젝트의 테스트 서비스에서 빌드 재사용을 켜고 검사 명령을 설정한 뒤 먼저 배포하세요.';
  $<HTMLButtonElement>('#queue-build-submit').disabled = !jobs.length;
  return true;
}
async function loadDeploymentCommits(plan: DeploymentPlan) {
  const submit = $<HTMLButtonElement>('#queue-build-submit');
  const retry = $<HTMLButtonElement>('#reload-commits');
  const note = $('#queue-build-note');
  const error = $('#queue-build-error');
  const isCurrent = () => lastPlan === plan && $<HTMLDialogElement>('#plan-dialog').open;
  submit.disabled = true;
  retry.disabled = true;
  error.hidden = true;
  deployCommit.replaceChildren(new Option('커밋을 불러오는 중…', ''));
  note.textContent = `${plan.source.branch} 브랜치에서 배포할 코드 버전을 선택하세요.`;
  try {
    const items = await request<GitCommit[]>(`/api/services/${plan.serviceId}/commits`);
    if (!isCurrent()) return;
    deployCommit.replaceChildren(...items.map(({ sha, subject }, index) =>
      new Option(`${index === 0 ? '최신 · ' : ''}${subject || '제목 없음'} · ${sha.slice(0, 8)}`, sha)));
    if (!items.length) deployCommit.add(new Option('배포할 커밋이 없습니다', ''));
    submit.disabled = !items.length;
  } catch (reason) {
    if (!isCurrent()) return;
    deployCommit.replaceChildren(new Option('커밋을 불러오지 못했습니다', ''));
    error.textContent = errorMessage(reason);
    error.hidden = false;
  } finally {
    if (isCurrent()) retry.disabled = false;
  }
}
$('#reload-commits').onclick = () => { if (lastPlan) void loadDeploymentCommits(lastPlan); };
queueBuildForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (!lastPlan) return;
  const fields = new FormData(queueBuildForm);
  const promoteJobId = fields.get('promoteJobId');
  const commitSha = promoteJobId ? state.buildJobs.find(job => job.id === promoteJobId)?.commitSha : fields.get('commitSha');
  if (!commitSha) return;
  const submit = $<HTMLButtonElement>('#queue-build-submit');
  const errorElement = $('#queue-build-error');
  errorElement.hidden = true;
  submit.disabled = true;
  try {
    await request(`/api/services/${lastPlan.serviceId}/build-jobs`, 'POST', { commitSha, ...(promoteJobId ? { promoteJobId } : {}) });
    $<HTMLDialogElement>('#plan-dialog').close();
    await refresh().catch(showError);
  } catch (error) {
    errorElement.textContent = errorMessage(error);
    errorElement.hidden = false;
  } finally { submit.disabled = false; }
});
$('#download-plan').onclick = () => {
  if (!lastPlan) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(lastPlan, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = `dama-${lastPlan.serviceId}-plan.json`; link.click(); URL.revokeObjectURL(url);
};
refresh().catch(showError);

// Do not replace open forms, steal keyboard focus or poll idle workspaces.
async function watchDeployments() {
  const pending = state.buildJobs.some(job => job.status === 'queued' || job.status === 'running');
  const active = state.buildJobs.some(job => job.active);
  const visible = () => !document.hidden && !document.querySelector('dialog[open]') &&
    (view === 'overview' || (view === 'projects' && (!detailId || tab !== '설정')) || view === 'services');
  if ((pending || active) && visible()) {
    const version = refreshVersion;
    try {
      const next = await request<Snapshot>('/api/state');
      if (version === refreshVersion && visible()) {
        const focused = document.activeElement;
        const index = [...$('#content').querySelectorAll('button')].findIndex(el=>el===focused);
        state = next;
        render();
        if (index >= 0) $('#content').querySelectorAll('button')[index]?.focus({preventScroll:true});
      }
    } catch (error) {
      if (visible() && version === refreshVersion) {
        for (const job of state.buildJobs) job.checkedAt = null;
        render();
        showError(error);
      }
    }
  }
  setTimeout(watchDeployments, pending ? 5000 : 30000);
}
setTimeout(watchDeployments, 5000);
