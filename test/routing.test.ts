import { test } from 'node:test';
import assert from 'node:assert/strict';
import { projectAddress, nginxConfig } from '../src/routing.js';
import { parseProjectDeployment } from '../src/project-deployment.js';
const id = '00000000-0000-4000-8000-000000000001';
const domain = 'apps.example.test';

test('UUID base path is stable and input cannot inject Nginx directives', () => {
  assert.deepEqual(projectAddress(id, domain), { basePath: `/${id}`, defaultUrl: `https://apps.example.test/${id}/` });
  assert.throws(() => nginxConfig({ domain: 'host.test; return 200', routes: [] }), /DNS/);
  assert.throws(() => projectAddress('../admin'));
  assert.throws(() => projectAddress(`${id}; return 200;`));
  // @ts-expect-error Exercise invalid runtime input even though TypeScript rejects it.
  assert.throws(() => nginxConfig({ domain, routes: [{ projectId: id, upstreamPort: '3000; return 200;' }] }));
  assert.throws(() => nginxConfig({ domain, routes: [{ projectId: id, upstreamPort: 80 }] }));
  assert.throws(() => nginxConfig({ domain, routes: [{ projectId: id, upstreamPort: 32780 }, { projectId: id, upstreamPort: 32781 }] }));
});

test('HTTP bootstrap works without certificate files and cannot proxy unverified apps', () => {
  const config = nginxConfig({ domain, routes: [] }, { bootstrap: true });
  assert.match(config, /listen 80;/);
  assert.match(config, /location \^~ \/\.well-known\/acme-challenge\//);
  assert.doesNotMatch(config, /ssl_certificate|listen 443|proxy_pass/);
});

test('HTTPS config keeps UUID paths, isolates prefixes and retains ACME endpoint', () => {
  const config = nginxConfig({ domain, routes: [{ projectId: id, upstreamPort: 32780 }] });
  assert.match(config, /server_name apps\.example\.test;/);
  assert.ok(config.includes(`location = /${id} {`));
  assert.ok(config.includes(`location ^~ /${id}/ {`));
  assert.ok(config.includes(`return 308 /${id}/$is_args$args;`));
  assert.ok(config.includes('proxy_pass http://127.0.0.1:32780;'));
  assert.doesNotMatch(config, /proxy_pass http:\/\/127\.0\.0\.1:32780\//);
  assert.match(config, /fullchain\.pem/);
  assert.match(config, /proxy_set_header Upgrade \$http_upgrade;/);
  assert.match(config, /proxy_buffering off;/);
  assert.ok(config.includes('proxy_pass http://127.0.0.1:3100/downloads/$1;'));
  assert.ok(config.includes('limit_except GET { deny all; }'));
  assert.match(config, /return 308 https:\/\/apps\.example\.test\$request_uri;/);
});

test('monorepo services route independently and reuse an existing wildcard certificate', () => {
  const config = nginxConfig({
    domain, tls: { certificate: '/etc/nginx/ssl/example.test-chain.pem', privateKey: '/etc/nginx/ssl/example.test-key.pem' },
    routes: [{ projectId: id, routeSegment: '', upstreamPort: 32780 }, { projectId: id, routeSegment: 'api', upstreamPort: 32781 }]
  });
  assert.ok(config.includes(`location ^~ /${id}/ {`));
  assert.ok(config.includes(`location ^~ /${id}/api/ {`));
  assert.ok(config.includes('proxy_pass http://127.0.0.1:32781;'));
  assert.ok(config.includes('ssl_certificate "/etc/nginx/ssl/example.test-chain.pem";'));
  assert.doesNotMatch(config, /letsencrypt/);
  assert.throws(() => nginxConfig({ domain, routes: [], tls: { certificate: '/tmp/a"; return 200;' } }));
  assert.throws(() => nginxConfig({ domain, routes: [{ projectId: id, routeSegment: '../evil', upstreamPort: 3000 }] }));
});

test('a service can raise its own request size limit from dama.json', () => {
  const manifest = (extra: object) => JSON.stringify({ version: 1, services: [{ name: 'api', language: 'rust', portClass: 'api', routes: { test: 'test', release: '' }, ...extra }] });
  const parsed = parseProjectDeployment(manifest({ maxRequestMegabytes: 2048 }));
  assert.equal(parsed.test[0].input.deployment?.maxRequestMegabytes, 2048);
  assert.equal(parsed.release[0].input.deployment?.maxRequestMegabytes, 2048);
  assert.equal(parseProjectDeployment(manifest({})).test[0].input.deployment?.maxRequestMegabytes, undefined);
  for (const bad of [0, 1.5, 10241, '2g']) assert.throws(() => parseProjectDeployment(manifest({ maxRequestMegabytes: bad })), /최대 요청 크기/);

  const other = '00000000-0000-4000-8000-000000000002';
  const config = nginxConfig({ domain, routes: [
    { projectId: id, routeSegment: 'test', upstreamPort: 4998, maxRequestMegabytes: 2048 },
    { projectId: other, upstreamPort: 3999 }
  ] });
  const limited = config.slice(config.indexOf(`location ^~ /${id}/test/`), config.indexOf(`location = /${other}`));
  assert.match(limited, /client_max_body_size 2048m;\n\s+proxy_request_buffering off;/);
  assert.equal(config.match(/client_max_body_size/g)?.length, 1);
  // @ts-expect-error Exercise invalid runtime input even though TypeScript rejects it.
  assert.throws(() => nginxConfig({ domain, routes: [{ projectId: id, upstreamPort: 4998, maxRequestMegabytes: '1g; return 200' }] }));
});
