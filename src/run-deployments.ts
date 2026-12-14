import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { cleanRetired, previewCleanup } from './storage.js';
import { createStore } from './store.js';
import { sampleHealth, deployNext, recoverDeployment, restoreAtStartup, waitForDeploymentDependencies } from './deploy-worker.js';
import { configuredDeploymentDomain } from './routing.js';
import { nginxUpstreamsPath } from './nginx-sites.js';

async function main(): Promise<void> {
  const mode = process.argv[2] ?? '--once';
  if (!['--once', '--watch', '--boot-watch', '--recover'].includes(mode) || process.argv.length > 3) {
    throw new Error('사용법: npm run deploy:worker -- [--once|--watch|--boot-watch|--recover]');
  }
  const watching = mode === '--watch' || mode === '--boot-watch';
  const { DAMA_NGINX_INCLUDE, DAMA_NGINX_UPSTREAMS, DAMA_NGINX_CONFIG, DAMA_NGINX_PROBE } = process.env;
  if (!DAMA_NGINX_INCLUDE || !DAMA_NGINX_CONFIG) throw new Error('DAMA_NGINX_INCLUDE과 DAMA_NGINX_CONFIG를 지정하세요.');
  const domain = configuredDeploymentDomain();
  if (!DAMA_NGINX_PROBE && !domain) throw new Error('DAMA_DEPLOYMENT_DOMAIN 또는 DAMA_NGINX_PROBE를 지정하세요.');
  const probe = new URL(DAMA_NGINX_PROBE || `https://${domain}`);
  if (probe.href !== probe.origin + '/' || !(probe.protocol === 'https:' || probe.protocol === 'http:' && probe.hostname === '127.0.0.1')) {
    throw new Error('검증 주소는 HTTPS origin 또는 로컬 127.0.0.1 HTTP origin이어야 합니다.');
  }
  const config = { include: resolve(DAMA_NGINX_INCLUDE), upstreams: nginxUpstreamsPath(DAMA_NGINX_INCLUDE, DAMA_NGINX_UPSTREAMS),
    nginxConfig: resolve(DAMA_NGINX_CONFIG), probeOrigin: probe.origin,
    dashboardPort: probe.protocol === 'https:' ? Number(process.env.PORT ?? 3100) : undefined };
  const store = createStore(resolve(process.env.DAMA_DB ?? 'data/dama.sqlite'));
  let stopping = false;
  let maintenance: Promise<void> | undefined;
  let monitor: Promise<Set<string> | void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => { stopping = true; });
  try {
    if (mode === '--recover') {
      await recoverDeployment(store, config);
      console.log('이전 배포 설정 복구 완료');
      return;
    }
    if (watching && !await waitForDeploymentDependencies(config, () => stopping)) return;
    if (mode === '--boot-watch') {
      await restoreAtStartup(store, config);
      if (process.env.INVOCATION_ID && !stopping) {
        const ready = resolve(process.env.DAMA_DB ?? 'data/dama.sqlite') + '.worker-ready';
        const temporary = ready + '.' + process.env.INVOCATION_ID;
        writeFileSync(temporary, process.env.INVOCATION_ID, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, ready);
      }
      console.log('기존 배포 확인 완료');
      if (stopping) return;
    }
    while (existsSync('/var/run/dama-upgrade')) {
      if (stopping) return;
      await delay(500);
    }
    let retryAfter = Date.now() + 60_000;
    if (watching) {
      const poll = () => {
        if (!maintenance && !stopping && store.claimCleanup()) {
          maintenance = previewCleanup(store).then(async items => {
            if (items.length && !stopping && store.cleanupEnabled()) await cleanRetired(store,items.map(item=>item.id));
          }).catch(() => console.error('중지된 컨테이너 자동 정리 실패')).finally(() => { maintenance = undefined; });
        }
        if (!monitor && !stopping) monitor = sampleHealth(store, config.probeOrigin)
          .catch(() => console.error('배포 상태 기록 실패')).finally(() => { monitor = undefined; });
      };
      poll();
      timer = setInterval(poll, 60000);
    }
    do {
      if (mode === '--boot-watch' && Date.now() >= retryAfter) {
        retryAfter = Date.now() + 60_000;
        await restoreAtStartup(store, config, 'retry');
      }
      try {
        if (!await deployNext(store, config)) {
          if (mode === '--once') console.log('대기 중인 빌드가 없습니다.');
          else await delay(1000);
        }
      } catch (error) {
        if (mode === '--once' || store.runningBuildId()) throw error;
        console.error(error instanceof Error ? error.message : error);
      }
    } while (watching && !stopping);
  } finally {
    clearInterval(timer);
    await Promise.all([monitor,maintenance]);
    store.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
