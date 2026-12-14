import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('systemd readiness rejects stale, missing, stopped and restarting workers without reading logs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dama-ready-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const helper = await readFile('scripts/start-wsl-services.sh', 'utf8');
  const file = join(root, 'dama.sqlite.worker-ready');
  const invocation = 'a'.repeat(32);
  await writeFile(join(root, 'systemctl'), `#!/bin/bash
case "$1" in
  is-active) exit "$ACTIVE" ;;
  show)
    if [[ "$RESTART" == yes && -e "$CHECKED" ]]; then echo "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    else touch "$CHECKED"; echo "$INVOCATION"; fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  const check = (active = '0', restart = 'no') => spawnSync('bash', ['-s', '--', '--worker-ready'], {
    input: helper.replace('/var/lib/dama/dama.sqlite.worker-ready', '"$READY"'),
    env: { PATH: root + ':/usr/bin:/bin', READY: file, INVOCATION: invocation, ACTIVE: active, RESTART: restart,
      CHECKED: join(root, restart) }
  }).status;
  assert.equal(check(), 1);
  await writeFile(file, 'b'.repeat(32));
  assert.equal(check(), 1);
  await writeFile(file, invocation);
  assert.equal(check(), 0);
  assert.equal(check('3'), 1);
  assert.equal(check('0', 'yes'), 1);
});
