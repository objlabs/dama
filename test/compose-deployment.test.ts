import assert from 'node:assert/strict';
import { test } from 'node:test';
import { composeDeployment } from '../src/compose-deployment.js';
import { createStore } from '../src/store.js';
import { sharedRuntime } from '../src/shared-environment.js';

test('Compose dependencies give each app only its required managed connections', () => {
  const source = `
services:
  site:
    build: ./site
    environment: [REDIS_URL, THEME=light]
    depends_on: [cache, api]
    healthcheck:
      test: [CMD, wget, -q, -O, "-", "http://127.0.0.1:8080/health"]
      interval: 2s
  api:
    build: { context: ".", dockerfile: apps/api/Dockerfile, args: { APP_MODE: build } }
    command: [node, server.js]
    environment:
      DATABASE_URL: postgresql://local-only@db/db
      S3_BUCKET:
    depends_on:
      db: { condition: service_healthy }
      files: { condition: service_started }
  cache:
    image: redis:7-alpine
  db:
    image: postgres:17-alpine
  files:
    image: minio/minio:latest
`;
  const steps = composeDeployment(source, 'dev');
  assert.deepEqual(steps.map(step => step.input.name), ['api-dev', 'site-dev']);
  const [api, site] = steps;
  assert.deepEqual(api.resources, ['postgres', 'minio']);
  assert.deepEqual(site.resources, ['redis']);
  assert.deepEqual(api.execution?.buildArgs, { APP_MODE: 'build' });
  assert.deepEqual(api.execution?.command, ['node', 'server.js']);
  assert.deepEqual(api.execution?.environment, {});
  assert.deepEqual(site.execution?.environment, { THEME: 'light' });
  assert.deepEqual(api.execution?.projectNetwork, { dependencies: [] });
  assert.deepEqual(site.execution?.projectNetwork, { dependencies: ['api-dev'] });
  assert.match(site.execution?.healthArgs?.[1] ?? '', /127\.0\.0\.1:8080\/health/);
  assert.equal(site.input.dockerfile, 'site/Dockerfile');

  const store = createStore(':memory:');
  try {
    const project = store.createProject({ name: 'app', kind: 'app', repository: 'https://example.test/team/app', branch: 'main', domain: '' });
    const refs = Object.fromEntries((['postgres', 'minio', 'redis'] as const).map(kind => {
      const { resource } = store.ensureSharedResource(project.id, 'dev', kind);
      store.finishSharedResource(resource.id);
      return [kind, resource.id];
    }));
    store.enqueueProjectDeployment(project.id, 'dev', 'a'.repeat(40), steps, refs);
    const job = store.claimBuild()!;
    assert.equal(job.plan?.settings?.databaseRef, refs.postgres);
    assert.equal(job.plan?.settings?.storageRef, refs.minio);
    assert.equal(job.plan?.settings?.redisRef, undefined);
    assert.match(sharedRuntime(store, refs.postgres, project.id, 'dev', 'postgres')!.database!.runtimeUrl, /@postgres:5432\//);
    assert.equal(sharedRuntime(store, refs.minio, project.id, 'dev', 'minio')!.variables!.S3_ENDPOINT, 'http://minio:9000');
    assert.match(sharedRuntime(store, refs.redis, project.id, 'dev', 'redis')!.variables!.REDIS_URL ?? '', /@redis:6379\//);
    assert.throws(() => sharedRuntime(store, refs.redis, project.id, 'test', 'redis'), /현재 프로젝트·환경/);
  } finally { store.close(); }
});

test('Compose rejects invalid dependency cycles and unsupported host mounts before queuing a build', () => {
  assert.throws(() => composeDeployment('services: { api: { build: ".", depends_on: [web] }, web: { build: ".", depends_on: [api] } }', 'test'), /순환 의존성/);
  assert.throws(() => composeDeployment('services: { api: { build: ".", volumes: ["/:/host"] } }', 'test'), /volumes.*지원하지 않습니다/);
  assert.throws(() => composeDeployment('services: { api: { build: "../../outside" } }', 'test'), /저장소 밖/);
});
