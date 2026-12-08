import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { DeploymentLogs, DeploymentLogView } from './types.js';
import { HttpError } from './validation.js';

const exec = promisify(execFile);
const limit = 64 * 1024;

async function dockerQuery(args: string[]): Promise<string> {
  try {
    const { stdout } = await exec('docker', args, { timeout: 5000, maxBuffer: 8192, windowsHide: true });
    return stdout.trim();
  } catch {
    throw new HttpError(503, 'Docker에서 앱 컨테이너를 확인하지 못했습니다. 잠시 후 다시 시도하세요.');
  }
}

export async function deploymentLogs(id: string, view: DeploymentLogView): Promise<DeploymentLogs> {
  const container = await dockerQuery(['container', 'ls', '--all', '--no-trunc', '--format', '{{.ID}}',
    '--filter', `name=^/dama-release-${id}$`, '--filter', `label=team.objlabs.dama.deployment=${id}`]);
  if (!/^[a-f0-9]{64}$/.test(container)) {
    throw new HttpError(404, '앱 컨테이너가 아직 시작되지 않았거나 이미 정리되었습니다.');
  }

  let selection = ['--tail', '200'];
  if (view === 'startup') {
    const startedAt = await dockerQuery(['container', 'inspect', '--format', '{{.State.StartedAt}}', container]);
    const started = Date.parse(startedAt);
    if (!Number.isFinite(started) || started <= 0) throw new HttpError(409, '앱 컨테이너가 아직 시작되지 않았습니다.');
    selection = ['--since', startedAt, '--until', new Date(started + 60_000).toISOString()];
  }

  return new Promise<DeploymentLogs>((resolve, reject) => {
    const child = spawn('docker', ['logs', '--timestamps', ...selection, container], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, windowsHide: true
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const collect = (data: Buffer) => {
      if (truncated) return;
      const remaining = limit - size;
      chunks.push(data.subarray(0, remaining));
      size += Math.min(data.length, remaining);
      if (data.length > remaining) {
        truncated = true;
        child.kill();
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.once('error', () => reject(new HttpError(503, '앱 로그를 읽지 못했습니다. 잠시 후 다시 시도하세요.')));
    child.once('close', code => {
      if (code === 0 || truncated) resolve({ output: Buffer.concat(chunks).toString('utf8'), truncated });
      else reject(new HttpError(503, '앱 로그를 읽지 못했습니다. 컨테이너 상태를 다시 확인하세요.'));
    });
  });
}
