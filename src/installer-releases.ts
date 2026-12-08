import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, renameSync } from 'node:fs';
import { mkdir, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { DatabaseSync } from 'node:sqlite';
import type { InstallerAsset, InstallerRelease } from './types.js';
import { commitSha, fail, HttpError } from './validation.js';

export const maxInstallerBytes = 2 * 1024 ** 3;
type ReleaseRow = Omit<InstallerRelease, 'assets' | 'externalSharing'> & { externalSharing: number };
type AssetInput = Pick<InstallerAsset, 'os' | 'arch' | 'filename'>;
const releaseColumns = 'id, version, commitSha, status, createdAt, publishedAt, externalSharing';
const assetColumns = 'id, os, arch, filename, size, sha256, createdAt';

export function installerAssetInput(params: URLSearchParams): AssetInput {
  const os = params.get('os');
  const arch = params.get('arch');
  const filename = params.get('filename');
  if (os !== 'macos' && os !== 'windows') fail('macOS 또는 Windows를 선택하세요.');
  if (arch !== 'x64' && arch !== 'arm64' && !(arch === 'universal' && os === 'macos')) fail('운영체제에 맞는 아키텍처를 선택하세요.');
  const extension = os === 'macos' ? /\.(dmg|pkg)$/i : /\.(exe|msi)$/i;
  if (!filename || filename.length > 200 || /[\\/\x00-\x1f\x7f]/.test(filename) || !extension.test(filename)) {
    fail(os === 'macos' ? 'macOS .dmg 또는 .pkg 파일을 선택하세요.' : 'Windows .exe 또는 .msi 파일을 선택하세요.');
  }
  return { os, arch, filename };
}

export function installerReleases(db: DatabaseSync, directory: string | undefined, requireProject: (id: string) => unknown) {
  function getRelease(projectId: string, releaseId: string): ReleaseRow {
    const release = db.prepare(`SELECT ${releaseColumns} FROM installer_releases WHERE projectId=? AND id=?`)
      .get(projectId, releaseId) as ReleaseRow | undefined;
    if (!release) throw new HttpError(404, '설치형 버전을 찾을 수 없습니다.');
    return release;
  }
  function assets(releaseId: string) {
    return db.prepare(`SELECT ${assetColumns} FROM installer_assets WHERE releaseId=? ORDER BY os, arch`)
      .all(releaseId) as InstallerAsset[];
  }
  function withAssets(row: ReleaseRow): InstallerRelease {
    return { ...row, externalSharing: row.externalSharing === 1, assets: assets(row.id) };
  }
  function storage() {
    if (!directory) throw new HttpError(503, '설치 파일을 등록하려면 디스크에 저장된 Dama 데이터베이스가 필요합니다.');
    return directory;
  }
  async function openAsset(asset: InstallerAsset | undefined) {
    if (!asset) throw new HttpError(404, '공개된 설치 파일을 찾을 수 없습니다.');
    const file = await open(join(storage(), asset.id), 'r');
    try {
      if ((await file.stat()).size !== asset.size) throw new Error('Stored installer size does not match the release record.');
      return { asset, stream: file.createReadStream() };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  return {
    list(projectId: string): InstallerRelease[] {
      requireProject(projectId);
      const rows = db.prepare(`SELECT ${releaseColumns} FROM installer_releases WHERE projectId=? ORDER BY createdAt DESC, id DESC`)
        .all(projectId) as ReleaseRow[];
      return rows.map(withAssets);
    },
    create(projectId: string, version: unknown, sha: unknown): InstallerRelease {
      requireProject(projectId);
      if (typeof version !== 'string' || version.length > 64 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
        fail('버전은 1.2.3처럼 숫자 세 부분으로 입력하세요.');
      }
      const release: InstallerRelease = {
        id: randomUUID(), version, commitSha: commitSha(sha), status: 'draft',
        createdAt: new Date().toISOString(), publishedAt: null, externalSharing: false, assets: []
      };
      const result = db.prepare(`
        INSERT INTO installer_releases(id, projectId, version, commitSha, status, createdAt) VALUES (?,?,?,?,?,?)
        ON CONFLICT(projectId, version) DO NOTHING
      `).run(release.id, projectId, release.version, release.commitSha, release.status, release.createdAt);
      if (!result.changes) throw new HttpError(409, '이 프로젝트에 같은 버전이 이미 등록되어 있습니다.');
      return release;
    },
    changeStatus(projectId: string, releaseId: string, action: 'publish' | 'withdraw') {
      const publishing = action === 'publish';
      const result = publishing
        ? db.prepare(`
            UPDATE installer_releases SET status='published', publishedAt=?
            WHERE projectId=? AND id=? AND status='draft'
              AND EXISTS (SELECT 1 FROM installer_assets WHERE releaseId=installer_releases.id)
          `).run(new Date().toISOString(), projectId, releaseId)
        : db.prepare(`UPDATE installer_releases SET status='withdrawn', externalSharing=0 WHERE projectId=? AND id=? AND status='published'`)
          .run(projectId, releaseId);
      const release = getRelease(projectId, releaseId);
      if (!result.changes) throw new HttpError(409, publishing
        ? '설치 파일이 등록된 작성 중 버전만 공개할 수 있습니다.'
        : '공개된 버전만 철회할 수 있습니다.');
      return withAssets(release);
    },
    setExternalSharing(projectId: string, releaseId: string, enabled: boolean): InstallerRelease {
      const result = db.prepare(`
        UPDATE installer_releases SET externalSharing=?
        WHERE projectId=? AND id=? AND status='published'
      `).run(Number(enabled), projectId, releaseId);
      const release = getRelease(projectId, releaseId);
      if (!result.changes) throw new HttpError(409, '공개된 버전만 외부 공유를 설정할 수 있습니다.');
      return withAssets(release);
    },
    async upload(projectId: string, releaseId: string, input: AssetInput, source: AsyncIterable<Buffer>) {
      if (getRelease(projectId, releaseId).status !== 'draft') throw new HttpError(409, '작성 중 버전에만 파일을 등록할 수 있습니다.');
      const root = storage();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      const temporary = join(root, `${id}.upload`);
      const destination = join(root, id);
      let placed = false;
      let committed = false;
      let size = 0;
      const hash = createHash('sha256');
      async function* measure() {
        for await (const chunk of source) {
          size += chunk.length;
          if (size > maxInstallerBytes) throw new HttpError(413, '설치 파일은 2 GiB까지 등록할 수 있습니다.');
          hash.update(chunk);
          yield chunk;
        }
      }
      try {
        await pipeline(measure(), createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }));
        if (!size) fail('빈 파일은 등록할 수 없습니다.');
        const asset: InstallerAsset = { id, ...input, size, sha256: hash.digest('hex'), createdAt: new Date().toISOString() };
        db.exec('BEGIN IMMEDIATE');
        try {
          const existing = db.prepare(`SELECT ${assetColumns} FROM installer_assets WHERE releaseId=? AND os=? AND arch=?`)
            .get(releaseId, input.os, input.arch) as InstallerAsset | undefined;
          if (existing && existing.sha256 !== asset.sha256) {
            throw new HttpError(409, '이 버전에 같은 운영체제·아키텍처의 다른 파일이 있습니다. 변경된 파일은 새 버전에 등록하세요.');
          }
          if (!existing) {
            if (getRelease(projectId, releaseId).status !== 'draft') throw new HttpError(409, '업로드 중에 버전 상태가 변경됐습니다.');
            renameSync(temporary, destination);
            placed = true;
            db.prepare('INSERT INTO installer_assets(id,releaseId,os,arch,filename,size,sha256,createdAt) VALUES (?,?,?,?,?,?,?,?)')
              .run(id, releaseId, asset.os, asset.arch, asset.filename, asset.size, asset.sha256, asset.createdAt);
          }
          db.exec('COMMIT');
          committed = true;
          return { asset: existing ?? asset, created: !existing };
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      } finally {
        if (!placed || !committed) await rm(placed ? destination : temporary, { force: true });
      }
    },
    async download(projectId: string, releaseId: string, assetId: string) {
      const release = getRelease(projectId, releaseId);
      const asset = release.status === 'published'
        ? db.prepare(`SELECT ${assetColumns} FROM installer_assets WHERE releaseId=? AND id=?`).get(releaseId, assetId) as InstallerAsset | undefined
        : undefined;
      return openAsset(asset);
    },
    downloadShared(assetId: string) {
      const asset = db.prepare(`
        SELECT ${assetColumns} FROM installer_assets
        WHERE id=? AND releaseId IN (SELECT id FROM installer_releases WHERE status='published' AND externalSharing=1)
      `).get(assetId) as InstallerAsset | undefined;
      return openAsset(asset);
    }
  };
}
