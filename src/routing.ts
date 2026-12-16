import type { Address, NginxManifest } from './types.js';
import { deploymentDomain, HttpError, maxRequestMegabytes } from './validation.js';

export function configuredDeploymentDomain(): string {
  if (process.env.DAMA_DEPLOYMENT_DOMAIN) return deploymentDomain(process.env.DAMA_DEPLOYMENT_DOMAIN);
  // Older systemd installations recorded their HTTPS hostname in the probe URL.
  if (process.env.DAMA_NGINX_CONFIG && process.env.DAMA_NGINX_PROBE?.startsWith('https://')) {
    return deploymentDomain(new URL(process.env.DAMA_NGINX_PROBE).hostname);
  }
  return '';
}
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const downloadPathPattern = '^/downloads/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$';
export const installerDownloadPath = new RegExp(downloadPathPattern);

export function installerDownloadsLocation(port: number): string {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Dama 다운로드 포트가 올바르지 않습니다.');
  return `    location ~ "${downloadPathPattern}" {
        limit_except GET { deny all; }
        proxy_pass http://127.0.0.1:${port}/downloads/$1;
        proxy_set_header Host 127.0.0.1:${port};
        proxy_cache off;
        proxy_buffering off;
    }`;
}
export function projectAddress(id: string, domain = ''): Address {
  if (!uuidPattern.test(id)) throw new HttpError(400, '프로젝트 UUID가 올바르지 않습니다.');
  const basePath = `/${id}`;
  return { basePath, defaultUrl: domain ? `https://${domain}${basePath}/` : '' };
}
export function serviceAddress(projectId: string, segment = '', domain = ''): Address {
  const project = projectAddress(projectId);
  if (segment && !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(segment)) throw new HttpError(400, '서비스 접속 경로가 올바르지 않습니다.');
  const basePath = project.basePath + (segment ? `/${segment}` : '');
  return { basePath, defaultUrl: domain ? `https://${domain}${basePath}/` : '' };
}
/** Raises Nginx's 1 MiB body limit for a service and streams the body instead of buffering it to disk. */
export function requestBodyLimit(megabytes: number | undefined): string {
  if (megabytes === undefined) return '';
  if (!Number.isInteger(megabytes) || megabytes < 1 || megabytes > maxRequestMegabytes) throw new Error('최대 요청 크기가 올바르지 않습니다.');
  return `
        client_max_body_size ${megabytes}m;
        proxy_request_buffering off;`;
}
export function nginxLocations(routes: (NginxManifest['routes'][number] & { deploymentId?: string })[]): string {
  const ids = new Set();
  return routes.map(route => {
    const { basePath } = serviceAddress(route.projectId, route.routeSegment ?? '');
    if (ids.has(basePath.toLowerCase())) throw new Error('중복 서비스 접속 경로입니다.');
    ids.add(basePath.toLowerCase());
    const port = route.upstreamPort;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('upstreamPort는 1024~65535 정수여야 합니다.');
    if (route.deploymentId && !uuidPattern.test(route.deploymentId)) throw new Error('배포 ID가 올바르지 않습니다.');
    const body = requestBodyLimit(route.maxRequestMegabytes);
    const marker = route.deploymentId ? `
        proxy_hide_header X-Dama-Deployment;
        add_header X-Dama-Deployment ${route.deploymentId} always;` : '';
    // A trailing slash replaces the matching location prefix with the upstream root.
    return `    location = ${basePath} {
        return 308 ${basePath}/$is_args$args;
    }
    location ^~ ${basePath}/ {
        proxy_pass http://127.0.0.1:${port}${route.stripPrefix === true ? '/' : ''};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Prefix ${basePath};
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $dama_connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 300s;${body}${marker}
    }`;
  }).join('\n');
}
export function nginxConfig(manifest: NginxManifest, { bootstrap = false }: { bootstrap?: boolean } = {}): string {
  if (!Array.isArray(manifest.routes)) throw new Error('manifest.routes 배열이 필요합니다.');
  const deploymentHost = deploymentDomain(manifest.domain ?? configuredDeploymentDomain());
  const locations = nginxLocations(manifest.routes);
  const challenge = `    location ^~ /.well-known/acme-challenge/ {
        root /var/www/dama-acme;
        default_type text/plain;
        try_files $uri =404;
    }`;
  const http = `server {
    listen 80;
    server_name ${deploymentHost};
${challenge}
    location / {
${bootstrap ? '        return 404;' : `        return 308 https://${deploymentHost}$request_uri;`}
    }
}`;
  if (bootstrap) return `# Dama: HTTP-only certificate bootstrap. Include inside nginx http {}.\n${http}\n`;
  function certificatePath(value: unknown, fallback: string): string {
    const path = value ?? fallback;
    if (typeof path !== 'string' || !/^(?:\/|[A-Za-z]:\/)[A-Za-z0-9_./ -]+$/.test(path)) throw new Error('인증서 경로는 Nginx에서 읽을 절대 경로여야 합니다.');
    return `"${path}"`;
  }
  const certificate = certificatePath(manifest.tls?.certificate, `/etc/letsencrypt/live/${deploymentHost}/fullchain.pem`);
  const key = certificatePath(manifest.tls?.privateKey, `/etc/letsencrypt/live/${deploymentHost}/privkey.pem`);
  return `# Generated by Dama. Include inside nginx http {}.
# Service paths are forwarded according to each route's prefix mode.
map $http_upgrade $dama_connection_upgrade {
    default upgrade;
    '' close;
}
${http}
server {
    listen 443 ssl;
    server_name ${deploymentHost};
    ssl_certificate ${certificate};
    ssl_certificate_key ${key};
    ssl_protocols TLSv1.2 TLSv1.3;
${locations}
${installerDownloadsLocation(3100)}
    location / {
        return 404;
    }
}
`;
}
