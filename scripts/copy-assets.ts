import { copyFileSync, cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = new URL('../../public/', import.meta.url);
const output = new URL('../public/', import.meta.url);
export function copyAssets(): void {
  mkdirSync(fileURLToPath(output), { recursive: true });
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
  if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('Set a numeric Dama release version in package.json.');
  const index = readFileSync(new URL('index.html', source), 'utf8');
  writeFileSync(new URL('index.html', output), index.replace('{{DAMA_VERSION}}', version));
  for (const name of ['style.css', 'dama-icon.png']) copyFileSync(new URL(name, source), new URL(name, output));
}
copyAssets();
cpSync(new URL('../../node_modules/yaml/', import.meta.url), new URL('../src/node_modules/yaml/', import.meta.url), { recursive: true });
