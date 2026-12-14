import type { DatabaseSync } from 'node:sqlite';
export const schemaVersion = 16;

export function migrateDatabase(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > schemaVersion) throw new Error('현재 앱보다 새로운 데이터베이스 버전입니다.');
    if (version < 2) db.exec(`
      CREATE TABLE services (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('app','mcp')),
        language TEXT NOT NULL CHECK(language IN ('python','rust','typescript')),
        sourcePath TEXT NOT NULL, dockerfile TEXT NOT NULL, buildContext TEXT NOT NULL,
        containerPort INTEGER NOT NULL CHECK(containerPort BETWEEN 1 AND 65535),
        routeSegment TEXT NOT NULL, healthPath TEXT NOT NULL, watchPaths TEXT NOT NULL,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
        UNIQUE(projectId, name), UNIQUE(projectId, routeSegment)
      );
      ALTER TABLE mcps ADD COLUMN serviceId TEXT REFERENCES services(id) ON DELETE RESTRICT;
    `);
    if (version < 3) db.exec(`
      CREATE TABLE build_jobs (
        id TEXT PRIMARY KEY,
        serviceId TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        commitSha TEXT NOT NULL,
        source TEXT NOT NULL,
        build TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        UNIQUE(serviceId, commitSha)
      );

    `);
    if (version < 4) db.exec(`
      ALTER TABLE build_jobs RENAME TO build_jobs_v3;
      CREATE TABLE build_jobs (
        id TEXT PRIMARY KEY,
        serviceId TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
        commitSha TEXT NOT NULL,
        source TEXT NOT NULL,
        build TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        plan TEXT,
        status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','running','deployed','failed')),
        error TEXT,
        release TEXT,
        active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1))
      );
      INSERT INTO build_jobs(id,serviceId,commitSha,source,build,createdAt)
        SELECT id,serviceId,commitSha,source,build,createdAt FROM build_jobs_v3 ORDER BY rowid;
      DROP TABLE build_jobs_v3;
      CREATE UNIQUE INDEX build_pending_commit ON build_jobs(serviceId,commitSha) WHERE status IN ('queued','running');
      CREATE UNIQUE INDEX build_single_runner ON build_jobs(status) WHERE status='running';
      CREATE UNIQUE INDEX build_active_service ON build_jobs(serviceId) WHERE active=1;
    `);
    if (version < 5) db.exec(`
      CREATE TABLE IF NOT EXISTS project_git_auth (
        projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('github','gitlab')),
        username TEXT NOT NULL, ciphertext TEXT NOT NULL
      );
    `);
    if (version < 6) {
      // Older migration fixtures may already contain a newer services table.
      const services = db.prepare('PRAGMA table_info(services)').all() as { name: string }[];
      if (!services.some(column => column.name === 'deployment')) {
        db.exec("ALTER TABLE services ADD COLUMN deployment TEXT NOT NULL DEFAULT '{}'");
      }
      db.exec('ALTER TABLE build_jobs ADD COLUMN evidence TEXT');
    }
    if (version < 7) db.exec(`
      CREATE TABLE IF NOT EXISTS shared_resources (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        environment TEXT NOT NULL CHECK(environment IN ('dev','test','release')),
        kind TEXT NOT NULL CHECK(kind IN ('postgres','minio','redis')),
        name TEXT NOT NULL,
        ready INTEGER NOT NULL DEFAULT 0 CHECK(ready IN (0,1)),
        ciphertext TEXT NOT NULL,
        UNIQUE(projectId, environment, kind)
      );
    `);
    if (version < 8) db.exec(`
      ALTER TABLE project_git_auth RENAME TO project_git_auth_v7;
      CREATE TABLE project_git_auth (
        projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        provider TEXT NOT NULL CHECK(provider IN ('github','gitlab','forgejo')),
        username TEXT NOT NULL, ciphertext TEXT NOT NULL
      );
      INSERT INTO project_git_auth SELECT * FROM project_git_auth_v7;
      DROP TABLE project_git_auth_v7;
      CREATE TABLE IF NOT EXISTS forgejo_settings (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        dataPath TEXT NOT NULL,
        port INTEGER NOT NULL CHECK(port BETWEEN 3000 AND 3999),
        owner TEXT,
        ciphertext TEXT
      );
    `);
    if (version < 9) db.exec(`
      CREATE TABLE IF NOT EXISTS nginx_state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        draft TEXT NOT NULL, applied TEXT NOT NULL, previous TEXT
      );
      INSERT OR IGNORE INTO nginx_state(id,draft,applied) VALUES(1,'[]','[]');
    `);
    if (version < 10) {
      const columns = db.prepare('PRAGMA table_info(nginx_state)').all() as { name: string }[];
      if (!columns.some(column => column.name === 'bindAddress')) {
        db.exec("ALTER TABLE nginx_state ADD COLUMN bindAddress TEXT NOT NULL DEFAULT '127.0.0.1'");
      }
    }
    if (version < 11) db.exec(`
      CREATE TABLE IF NOT EXISTS deployment_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        domain TEXT NOT NULL DEFAULT ''
      );
      INSERT OR IGNORE INTO deployment_settings(id) VALUES(1);
    `);
    if (version < 12) {
      const columns = db.prepare('PRAGMA table_info(services)').all() as { name: string }[];
      if (!columns.some(column => column.name === 'automaticPort')) {
        db.exec('ALTER TABLE services ADD COLUMN automaticPort INTEGER NOT NULL DEFAULT 0 CHECK(automaticPort IN (0,1))');
      }
    }
    if (version < 13) db.exec(`
      CREATE TABLE IF NOT EXISTS project_deployments (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment TEXT NOT NULL CHECK(environment IN ('dev','test','release')),
        commitSha TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        stepCount INTEGER NOT NULL CHECK(stepCount > 0)
      );
      CREATE INDEX IF NOT EXISTS project_deployments_project ON project_deployments(projectId);
      ALTER TABLE build_jobs ADD COLUMN projectDeploymentId TEXT REFERENCES project_deployments(id) ON DELETE CASCADE;
      ALTER TABLE build_jobs ADD COLUMN staged INTEGER NOT NULL DEFAULT 0 CHECK(staged IN (0,1));
      CREATE INDEX build_project_deployment ON build_jobs(projectDeploymentId);
    `);
    if (version < 14) db.exec(`
      CREATE TABLE IF NOT EXISTS installer_releases (
        id TEXT PRIMARY KEY,
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
        version TEXT NOT NULL,
        commitSha TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('draft','published','withdrawn')),
        createdAt TEXT NOT NULL,
        publishedAt TEXT,
        UNIQUE(projectId, version)
      );
      CREATE TABLE IF NOT EXISTS installer_assets (
        id TEXT PRIMARY KEY,
        releaseId TEXT NOT NULL REFERENCES installer_releases(id) ON DELETE RESTRICT,
        os TEXT NOT NULL CHECK(os IN ('macos','windows')),
        arch TEXT NOT NULL CHECK(arch IN ('arm64','x64','universal')),
        filename TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size > 0),
        sha256 TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        UNIQUE(releaseId, os, arch),
        CHECK(os = 'macos' OR arch != 'universal')
      );
    `);
    if (version < 15) db.exec(`
      ALTER TABLE installer_releases ADD COLUMN externalSharing INTEGER NOT NULL DEFAULT 0
        CHECK(externalSharing IN (0,1) AND (externalSharing = 0 OR status = 'published'));
    `);
    if (version < 16) db.exec(`
      CREATE TABLE IF NOT EXISTS git_accounts (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL, origin TEXT NOT NULL,
        username TEXT NOT NULL, ciphertext TEXT NOT NULL, UNIQUE(origin,username)
      );
      CREATE TABLE IF NOT EXISTS project_accounts (
        projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        accountId TEXT NOT NULL REFERENCES git_accounts(id) ON DELETE RESTRICT
      );
      CREATE TABLE IF NOT EXISTS project_variables (
        projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        environment TEXT NOT NULL CHECK(environment IN ('dev','test','release')),
        name TEXT NOT NULL, ciphertext TEXT NOT NULL, PRIMARY KEY(projectId, environment, name)
      );
      CREATE TABLE IF NOT EXISTS deployment_progress (
        jobId TEXT PRIMARY KEY REFERENCES build_jobs(id) ON DELETE CASCADE,
        phase TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS runtime_health (
        jobId TEXT PRIMARY KEY REFERENCES build_jobs(id) ON DELETE CASCADE,
        status TEXT NOT NULL, checkedAt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS cleanup_policy (
        id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL, lastRun INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS log_policy (
        id INTEGER PRIMARY KEY CHECK(id=1), mode TEXT NOT NULL, untilTime INTEGER
      );
    `);
    db.exec(`PRAGMA user_version = ${schemaVersion}`);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}
