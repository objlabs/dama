import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { generatedDockerfile } from '../src/generated-dockerfile.js';

test('generates an npm image from a locked project and its declared scripts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dama-npm-recipe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', start: 'node dist/index.js' } }));
  await assert.rejects(generatedDockerfile(directory), /package-lock\.json/);
  await writeFile(join(directory, 'package-lock.json'), '{}');
  await writeFile(join(directory, '.nvmrc'), 'v24.1.0\n');
  await writeFile(join(directory, '.dockerignore'), 'data/private');
  const { recipe, ignore } = await generatedDockerfile(directory);
  assert.match(recipe, /^FROM node:24-bookworm-slim/);
  assert.match(recipe, /RUN npm ci\nRUN npm run build/);
  assert.match(recipe, /CMD \["npm", "start"\]/);
  assert.match(ignore, /data\/private\n.*\n\*\*\/\.env/);
});

test('generates a Python image from requirements and an explicit web command', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dama-python-recipe-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'requirements.txt'), 'gunicorn==23.0.0\n');
  await assert.rejects(generatedDockerfile(directory), /Procfile/);
  await writeFile(join(directory, 'Procfile'), 'web: gunicorn --bind "0.0.0.0:$PORT" web:app\nworker: python worker.py\n');
  const { recipe } = await generatedDockerfile(directory);
  assert.match(recipe, /^FROM python:3\.13-slim/);
  assert.match(recipe, /python -m pip install --no-cache-dir -r requirements\.txt/);
  assert.deepEqual(JSON.parse(recipe.split('\n').find(line => line.startsWith('CMD '))!.slice(4)),
    ['/bin/sh', '-c', 'gunicorn --bind "0.0.0.0:$PORT" web:app']);
});
