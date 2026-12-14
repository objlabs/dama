import type { Store } from './store.js';
import type { GitAuth, JsonObject, ForgejoRepository } from './types.js';
import { requireLocalForgejo } from './forgejo.js';
import { gitRepository } from './git-auth.js';
import { HttpError, text } from './validation.js';

type Credential = GitAuth & { origin: string };

async function providerRequest(store: Store, account: Credential, endpoint: string): Promise<unknown> {
  const { provider, origin, token } = account;
  const base = provider === 'github' ? 'https://api.github.com' : provider === 'gitlab' ? 'https://gitlab.com/api/v4' : origin + '/api/v1';
  if (provider === 'forgejo') {
    if (store.forgejoOrigin() !== origin) throw new HttpError(409, '현재 Forgejo 주소와 계정이 다릅니다.');
    await requireLocalForgejo(store, origin);
  }
  const headers: Record<string, string> = provider === 'gitlab' ? { 'PRIVATE-TOKEN': token }
    : { Authorization: (provider === 'github' ? 'Bearer ' : 'token ') + token };
  try {
    const res = await fetch(base + endpoint, { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (res.status === 401) throw new HttpError(422, 'Git 인증이 거부됐습니다. PAT를 확인하세요.');
    if (res.status === 403 || res.status === 429) throw new HttpError(422, '저장소 조회 권한 또는 요청 한도를 확인하세요.');
    if (!res.ok) throw new Error();
    return await res.json();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, 'Git 서버에 연결할 수 없습니다. 잠시 후 다시 시도하세요.');
  }
}

export async function verifyAccount(store: Store, body: JsonObject, id?: string) {
  const provider = body.provider;
  const origin = provider === 'github' ? 'https://github.com' : provider === 'gitlab' ? 'https://gitlab.com' : store.forgejoOrigin();
  if (!origin || (provider !== 'github' && provider !== 'gitlab' && provider !== 'forgejo'))
    throw new HttpError(400, 'Git 제공자와 Forgejo 설정을 확인하세요.');
  const token = text(body.token, 'PAT', 2048);
  if (/\s/.test(token)) throw new HttpError(400, 'PAT에 공백이 포함되어 있습니다.');
  const account: Credential = { origin, token, provider, username: '' };
  const profile = await providerRequest(store, account, '/user') as JsonObject | null;
  account.username = text(provider === 'gitlab' ? profile?.username : profile?.login, 'Git 사용자 이름', 120);
  await accountRepositories(store, account);
  return store.saveAccount(origin, account, id);
}

export async function accountRepositories(store: Store, account: Credential): Promise<ForgejoRepository[]> {
  const { origin, provider } = account;
  const gitlab = provider === 'gitlab';
  const path = gitlab ? '/projects?membership=true&per_page=50' : '/user/repos?' + (provider === 'github' ? 'per_page=50' : 'limit=50');
  const result: ForgejoRepository[] = [];
  for (let page = 1; page <= 40; page++) {
    const rows = await providerRequest(store, account, path + '&page=' + page);
    if (!Array.isArray(rows)) throw new HttpError(502, '저장소 목록 형식을 확인하세요.');
    for (const item of rows) {
      const fullName = text(gitlab ? item?.path_with_namespace : item?.full_name, '저장소 이름', 1024);
      const cloneUrl = gitRepository(origin + '/' + fullName + '.git', store.forgejoOrigin());
      if (cloneUrl.origin !== origin || cloneUrl.pathname !== '/' + fullName + '.git') throw new HttpError(422, '저장소 경로가 올바르지 않습니다.');
      result.push({ name: fullName.split('/').at(-1)!, fullName, cloneUrl: cloneUrl.href,
        branch: item.default_branch || 'main', private: gitlab ? item.visibility !== 'public' : Boolean(item.private), empty: Boolean(item.empty) });
    }
    if (!rows.length || (provider !== 'forgejo' && rows.length < 50)) return result;
  }
  throw new HttpError(422, '저장소 조회 범위를 초과했습니다. URL을 직접 입력하세요.');
}
