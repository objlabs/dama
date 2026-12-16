import type { NginxSite } from './types.js';
import { isIP } from 'node:net';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { requestBodyLimit, serviceAddress } from './routing.js';
import { fail, HttpError } from './validation.js';
import type { Store } from './store.js';

const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const nginxUpstreamsFile = '/etc/nginx/dama/service-upstreams.conf';

export function nginxUpstreamsPath(include: string, configured?: string): string | undefined {
  if (configured) return resolve(configured);
  const companion = resolve(dirname(include), basename(nginxUpstreamsFile));
  return existsSync(companion) ? companion : undefined;
}

export function nginxDomain(value: unknown): string {
  if (typeof value !== 'string') return fail('도메인을 입력하세요.');
  const domain = value.trim().toLowerCase();
  if (domain === 'localhost' || isIP(domain) === 4 || (hostname.test(domain) && !/^[\d.]+$/.test(domain))) return domain;
  return fail('도메인 또는 localhost를 입력하세요.');
}

export function rootSiteRelease(releases: ReturnType<Store['activeReleases']>, target: string) {
  return releases.find(release => release.stripPrefix &&
    (`service:${release.serviceId}` === target || release.projectIngress && `project:${release.projectId}` === target));
}

export function nginxUpstreamBinding(target: string, port: number): string {
  const key = target.replace(/^service:/, '');
  return `    ${key} 127.0.0.1:${port};`;
}

export function nginxSitesConfig(sites: NginxSite[], store: Store, local: boolean): string {
  const deploymentHost = store.getDeploymentDomain();
  const roots = sites.filter(site => site.root);
  const rootMap = roots.length ? `map $host $dama_service_id {
    default "";
${roots.map(site => `    ${site.domain} ${site.target.replace(/^service:/, '')};`).join('\n')}
}
map $dama_service_id $dama_service_upstream {
    default "";
    include ${nginxUpstreamsFile};
}

` : '';
  const blocks = sites.map(site => {
    const { domain, tls } = site;
    const address = local ? 'host.docker.internal' : '127.0.0.1';
    const legacyService = !site.root && site.target.startsWith('service:');
    const release = legacyService ? store.activeReleases().find(item => `service:${item.serviceId}` === site.target) : undefined;
    if (legacyService && !release) throw new HttpError(409, '연결된 서비스의 활성 배포를 찾을 수 없습니다.');
    const releasePath = release ? serviceAddress(release.projectId, release.routeSegment).basePath : '';
    if (releasePath && !deploymentHost) throw new HttpError(409, '운영 서버의 기본 배포 도메인을 지정하세요.');
    const upstream = site.root ? 'http://$dama_service_upstream' : releasePath ? 'https://127.0.0.1' : `http://${address}:${site.port}`;
    const target = site.root ? `    location / {
        if ($dama_service_upstream = "") { return 503; }` : releasePath ? `    location = / { return 308 ${releasePath}/; }
    location = ${releasePath} { return 308 ${releasePath}/$is_args$args; }
    location / { return 404; }
    location ^~ ${releasePath}/ {` : '    location / {';
    const route = `${target}
        proxy_pass ${upstream};
        proxy_http_version 1.1;
        proxy_set_header Host ${releasePath ? deploymentHost : '$http_host'};
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $dama_site_upgrade;
        proxy_buffering off;
        proxy_read_timeout 300s;${requestBodyLimit(release?.maxRequestMegabytes)}${releasePath ? `
        proxy_ssl_server_name on;
        proxy_ssl_name ${deploymentHost};
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;` : ''}
    }`;
    const cert = tls === 'existing' ? '/etc/dama/nginx-default'
      : tls === 'private' ? `/etc/dama/certs/${domain}` : `/etc/letsencrypt/live/${domain}`;
    // HTTP remains usable for local development when the HTTPS port differs from 443.
    const challenge = local ? '' : `
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/dama-acme;
        try_files $uri =404;
    }`;
    const http = `server {
    listen 80;
    server_name ${domain};
    if ($host != ${domain}) { return 421; }${challenge}
${tls === 'http' || local ? route : '    location / { return 308 https://$host$request_uri; }'}
}`;
    return tls === 'http' ? http : `${http}
server {
    listen 443 ssl;
    server_name ${domain};
    if ($host != ${domain}) { return 421; }
    ssl_certificate "${cert}/fullchain.pem";
    ssl_certificate_key "${cert}/privkey.pem";
    ssl_protocols TLSv1.2 TLSv1.3;
${route}
}`;
  });
  const base = local ? 'server { listen 80 default_server; server_name _; return 404; }\n' : '# Dama managed sites\n';
  return blocks.length ? base + rootMap + "map $http_upgrade $dama_site_upgrade { default upgrade; '' close; }\n\n" + blocks.join('\n\n') + '\n' : base;
}

export function productionService(store: Store, value: string): string {
  if (!value.startsWith('service:')) throw new HttpError(400, '배포된 서비스 또는 Forgejo를 선택하세요.');
  const id = value.slice('service:'.length);
  store.getService(id);
  if (!store.activeReleases().some(release => release.serviceId === id)) {
    throw new HttpError(409, '서비스를 먼저 배포하세요.');
  }
  return id;
}
