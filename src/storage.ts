import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { HttpError } from './validation.js';
import type { Store } from './store.js';

const exec = promisify(execFile);
const age = 30 * 86400000;
async function docker(args: string[]) {
  try {
    const { stdout } = await exec('docker', args, { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
    return stdout.trim();
  } catch { throw new HttpError(503, 'Docker 정리 대상을 확인할 수 없습니다. 실행 상태와 권한을 확인하세요.'); }
}

export interface CleanupItem { id: string; job: string; service: string; bytes: number }

async function inspectCandidate(store: Store, id: string): Promise<CleanupItem | undefined> {
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const fields = ['.Name','.State.Status','.State.FinishedAt','.Image','len .Mounts','.SizeRw',
    'index .Config.Labels "team.objlabs.dama.deployment"', 'index .Config.Labels "team.objlabs.dama.service"'];
  const result = await docker(['container','inspect','--size','--format',fields.map(f=>'{{'+f+'}}').join('|'),id]);
  const [name,status,finished,image,mounts,size,job,service] = result.split('|');
  if (status !== 'exited' || mounts !== '0' || !(Date.parse(finished) < Date.now()-age) ||
      !/^[a-f0-9-]{36}$/.test(job) || name !== '/dama-release-'+job || !/^\d+$/.test(size)) return;
  const record = store.retiredContainer(job);
  if (!record || record.image !== image || record.serviceId !== service || record.container !== name.slice(1)) return;
  return { id, job, service: record.name, bytes: Number(size) };
}

export async function previewCleanup(store: Store) {
  const ids = await docker(['container','ls','-aq','--no-trunc','--filter','status=exited','--filter','label=team.objlabs.dama.deployment']);
  const items: CleanupItem[] = [];
  for (const id of ids.split(/\s+/)) {
    const item = await inspectCandidate(store,id);
    if (item) items.push(item);
    if (items.length === 50) break;
  }
  return items;
}

export async function cleanRetired(store: Store, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some(id=>typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)))
    throw new HttpError(400, '미리보기에서 정리 대상을 확인하세요.');
  const result = { removed: 0, skipped: 0, failed: 0 };
  for (const id of new Set<string>(ids)) {
    try {
      const item = await inspectCandidate(store,id);
      if (!item) { result.skipped++; continue; }
      // No force, no volumes. A concurrently restarted container must survive.
      await docker(['container','rm',item.id]);
      result.removed++;
    } catch { result.failed++; }
  }
  store.recordCleanup(result);
  return result;
}
