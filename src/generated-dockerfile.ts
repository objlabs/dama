import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export class BuildConfigurationError extends Error {}

async function optionalFile(directory: string, name: string): Promise<string | undefined> {
  const path = join(directory, name);
  try {
    if (!(await lstat(path)).isFile()) throw new BuildConfigurationError(`${name}은 소스 폴더의 일반 파일이어야 합니다.`);
    return await readFile(path, 'utf8');
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function generatedDockerfile(directory: string): Promise<{ recipe: string; ignore: string }> {
  const [npmManifest, procfile, ignore] = await Promise.all([
    optionalFile(directory, 'package.json'), optionalFile(directory, 'Procfile'), optionalFile(directory, '.dockerignore')
  ]);
  const exclusions = [
    ignore ?? '', '**/.git', '**/.env', '**/.env.*', '**/node_modules', '**/.venv', '**/__pycache__', '**/.dama-build-recipe-*'
  ].join('\n') + '\n';
  if (npmManifest !== undefined) {
    let manifest: { scripts?: Record<string, unknown>; workspaces?: unknown };
    try {
      const parsed: unknown = JSON.parse(npmManifest);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      manifest = parsed;
    } catch { throw new BuildConfigurationError('package.json 형식을 확인하세요.'); }
    if (manifest.workspaces) throw new BuildConfigurationError('npm 워크스페이스에는 서비스 Dockerfile이 필요합니다.');
    if (typeof manifest.scripts?.start !== 'string' || !manifest.scripts.start.trim()) {
      throw new BuildConfigurationError('package.json에 서버를 시작하는 scripts.start가 필요합니다.');
    }
    if (await optionalFile(directory, 'package-lock.json') === undefined) {
      throw new BuildConfigurationError('npm 의존성을 설치하려면 package-lock.json이 필요합니다.');
    }
    const nodeVersion = (await optionalFile(directory, '.nvmrc'))?.trim();
    const nodeMajor = nodeVersion === undefined ? '22' : /^v?(22|24)(?:\.\d+){0,2}$/.exec(nodeVersion)?.[1];
    if (!nodeMajor) throw new BuildConfigurationError('.nvmrc에서 Node.js 22 또는 24를 지정하거나 Dockerfile을 제공하세요.');
    const build = typeof manifest.scripts.build === 'string' && manifest.scripts.build.trim();
    return {
      ignore: exclusions,
      recipe: `FROM node:${nodeMajor}-bookworm-slim
WORKDIR /app
RUN chown node:node /app
ARG DAMA_BASE_PATH
ENV PORT=8080 HOST=0.0.0.0
COPY --chown=node:node . .
USER node
RUN npm ci
${build ? 'RUN npm run build\n' : ''}EXPOSE 8080
CMD ["npm", "start"]
`
    };
  }

  if (await optionalFile(directory, 'requirements.txt') !== undefined) {
    const web = procfile?.split(/\r?\n/).filter(line => /^web:[ \t]*\S/.test(line)) ?? [];
    if (web.length !== 1) throw new BuildConfigurationError('Python 앱을 실행할 명령을 Procfile의 web 항목에 지정하세요.');
    const command = web[0].slice(4).trim();
    const pythonVersion = (await optionalFile(directory, '.python-version'))?.trim();
    const pythonMinor = pythonVersion === undefined ? '3.13' : /^(3\.(?:12|13|14))(?:\.\d+)?$/.exec(pythonVersion)?.[1];
    if (!pythonMinor) throw new BuildConfigurationError('.python-version에서 Python 3.12~3.14를 지정하거나 Dockerfile을 제공하세요.');
    return {
      ignore: exclusions,
      recipe: `FROM python:${pythonMinor}-slim
WORKDIR /app
ENV PORT=8080 HOST=0.0.0.0 PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
COPY . .
RUN python -m pip install --no-cache-dir -r requirements.txt
USER 65532:65532
EXPOSE 8080
CMD ${JSON.stringify(['/bin/sh', '-c', command])}
`
    };
  }
  throw new BuildConfigurationError('지원하는 자동 빌드 설정을 찾지 못했습니다. npm의 package.json·package-lock.json 또는 Python의 requirements.txt·Procfile을 확인하세요.');
}
