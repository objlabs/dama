export type ProjectKind = 'app' | 'mcp';
export type Language = 'python' | 'rust' | 'typescript';
export type BindingPolicy = 'read-only' | 'approval-required';
export type ResourceType = 'projects' | 'services' | 'mcps' | 'bindings';
export type JsonObject = Record<string, unknown>;

export interface Address { basePath: string; defaultUrl: string }
export interface ProjectInput { name: string; kind: ProjectKind; repository: string; branch: string; domain: string }
export interface Project extends ProjectInput { id: string; createdAt: string }
export type GitProvider = 'github' | 'gitlab' | 'forgejo';
export type GitCommit = { sha: string; subject: string };
export type ForgejoSettings = { dataPath: string; port: number; owner: string | null };
export type ForgejoStatus = {
  settings: ForgejoSettings | null; defaultPath: string; url: string | null;
  state: 'unconfigured' | 'starting' | 'setup' | 'ready' | 'stopped' | 'unavailable';
  message?: string;
};
export type ForgejoRepository = { name: string; fullName: string; cloneUrl: string; branch: string; private: boolean; empty: boolean };
export type NginxSite = { domain: string; target: string; port: number; tls: 'http' | 'private' | 'existing' | 'acme'; root?: true };
export type NginxState = {
  mode: 'docker' | 'systemd'; status: 'running' | 'stopped' | 'unavailable'; httpPort: number; httpsPort: number;
  bindAddress: string; lanAddresses: string[];
  sites: NginxSite[]; applied: NginxSite[]; canRollback: boolean; preview: string; current: string; ca: boolean;
};
export interface GitAuth { provider: GitProvider; username: string; token: string }
export type GitAuthSummary = Omit<GitAuth, 'token'>;
export interface GitAccount extends GitAuthSummary { id: string; origin: string }
export type ProjectView = Project & Address & { variables?: {environment: DeployEnvironment; name: string}[]; accountId?: string; gitAuth: GitAuthSummary | null };
export type PortClass = 'web' | 'api';
export type DeployEnvironment = 'dev' | 'test' | 'release';
export type ProjectDeployEnvironment = DeployEnvironment;
export type SharedKind = 'postgres' | 'minio' | 'redis';
export interface SharedResource {
  id: string; projectId: string; environment: DeployEnvironment; kind: SharedKind;
  name: string; ready: boolean;
}
export interface ServiceDeployment {
  portClass: PortClass;
  environment: DeployEnvironment;
  databaseRef: string;
  storageRef?: string;
  redisRef?: string;
  migration: string[];
  verification?: string[];
  portableImage: boolean;
  serveAtRoot?: boolean;
  /** Largest request body Nginx forwards, in MiB. Nginx's 1 MiB default applies when unset. */
  maxRequestMegabytes?: number;
}
export interface BuildEvidence {
  image: string;
  migrationVersion?: string;
  migratedAt?: string;
  verifiedAt?: string;
}
export interface ServiceInput {
  name: string; kind: ProjectKind; language: Language; sourcePath: string;
  dockerfile: string; buildContext: string; containerPort: number;
  routeSegment: string; healthPath: string; watchPaths: string[];
  deployment?: ServiceDeployment;
}
export interface Service extends ServiceInput, Address { id: string; projectId: string; createdAt: string; updatedAt: string }
export type ServiceRow = Omit<Service, keyof Address | 'watchPaths' | 'deployment'> & { watchPaths: string; deployment: string; automaticPort: number };
export interface McpInput {
  name: string; source: 'external' | 'managed'; transport: 'streamable-http';
  endpoint: string; projectId: string | null; serviceId: string | null; credentialRef: string;
}
export interface McpServer extends McpInput { id: string; createdAt: string; status: 'unverified' }
export interface BindingInput { mcpId: string; policy: BindingPolicy }
export interface Binding extends BindingInput { id: string; projectId: string; createdAt: string }
export interface Activity { id: number; action: string; resourceId: string; name: string; createdAt: string }
export interface Snapshot {
  deploymentDomain: { domain: string; editable: boolean };
  projects: ProjectView[]; services: Service[]; mcps: McpServer[];
  bindings: Binding[]; events: Activity[]; buildJobs: BuildJobSummary[];
  capabilities: { deployment: boolean; mcpExecution: boolean; authentication: boolean };
}
export interface NginxRoute { projectId: string; routeSegment?: string; upstreamPort: number; stripPrefix?: boolean; maxRequestMegabytes?: number }
export interface NginxManifest { routes: NginxRoute[]; domain?: string; tls?: { certificate?: string; privateKey?: string } }
export type BuildStatus = 'queued' | 'running' | 'deployed' | 'failed';
export interface BuildJobSummary {
  id: string; serviceId: string; commitSha: string; createdAt: string;
  status: BuildStatus; active: number; error: string | null;
  phase?: string | null;
  health?: string | null;
  checkedAt?: string | null;
  evidence?: BuildEvidence | null;
  hostPort?: number | null;
  projectDeploymentId?: string | null;
}
export interface ProjectDeploymentStep {
  phase?: string | null;
  jobId: string;
  name: string;
  address: string;
  status: BuildStatus;
  error: string | null;
}
export type DeploymentLogView = 'startup' | 'recent';
export interface DeploymentLogs { output: string; truncated: boolean }
export interface ProjectDeployment {
  id: string;
  environment: ProjectDeployEnvironment;
  commitSha: string;
  status: BuildStatus;
  createdAt: string;
  steps: ProjectDeploymentStep[];
}
export interface ProjectDeploymentPreview {
  environment: ProjectDeployEnvironment;
  commit: GitCommit;
  resources: SharedKind[];
  steps: Pick<ProjectDeploymentStep, 'name' | 'address'>[];
}
export interface Release {
  offline?: boolean;
  projectId: string; routeSegment: string; upstreamPort: number; maxRequestMegabytes?: number;
  deploymentId: string; container: string; healthPath: string; image: string;
  stripPrefix?: boolean;
  upstreamHealthPath?: string;
  containerPort?: number;
  projectIngress?: true;
}
export interface ClaimedBuild extends BuildJob {
  plan: DeploymentPlan | null;
}
export interface BuildJob extends BuildJobSummary {
  source: Omit<DeploymentPlan['source'], 'commit'>;
  build: DeploymentPlan['build'];
}
export interface ComposeExecution {
  buildArgs: Record<string, string>;
  environment: Record<string, string>;
  entrypoint?: string[];
  command?: string[];
  healthArgs?: string[];
  projectNetwork?: { dependencies: string[] };
  projectIngress?: { address: string };
}
export interface ProjectDeploymentService {
  input: ServiceInput;
  resources: SharedKind[];
  useSavedMigration?: true;
  execution?: ComposeExecution;
}
export interface DeploymentPlan {
  mode: 'preview'; executableByApi: false; projectId: string; serviceId: string; language: Language;
  source: { repository: string; branch: string; sourcePath: string; commit: null };
  basePath: string; defaultUrl: string;
  build: { cwd: 'repository-root'; argv: string[] };
  run: { argv: string[] }; discoverPort: { argv: string[] };
  healthCheck: { path: string; origin: string; timeoutSeconds: number; detectPath?: boolean };
  nginxRoute: { projectId: string; routeSegment: string; upstreamPort: null; maxRequestMegabytes?: number };
  watchPaths: string[]; requirements: string[];
  settings?: ServiceDeployment;
  execution?: ComposeExecution;
  rollback?: { jobId: string; image: string; replaces: string };
  promotion?: { jobId: string; image: string };
}
export type InstallerAsset = {
  id: string;
  os: 'macos' | 'windows';
  arch: 'arm64' | 'x64' | 'universal';
  filename: string;
  size: number;
  sha256: string;
  createdAt: string;
};
export type InstallerRelease = {
  id: string;
  version: string;
  commitSha: string;
  status: 'draft' | 'published' | 'withdrawn';
  createdAt: string;
  publishedAt: string | null;
  externalSharing: boolean;
  assets: InstallerAsset[];
};
