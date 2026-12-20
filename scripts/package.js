// Builds dist/discord-music-bot-<version>.tar.gz: everything needed to run the bot on a Pi,
// without node_modules, .env, data or tests. Run with:  npm run package
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'discord-music-bot';
const INCLUDE = [
  'src', 'public', 'scripts',
  'Dockerfile', 'docker-compose.yml', '.dockerignore', '.env.example',
  'package.json', 'package-lock.json', 'install.sh', 'update.sh', 'README.md', 'LICENSE',
];
const MANIFEST = 'MANIFEST.txt'; // lets the updater remove files a later version drops

const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const dist = join(ROOT, 'dist');
const stage = join(dist, NAME);
const archive = `${NAME}-${version}.tar.gz`;

rmSync(stage, { recursive: true, force: true });
rmSync(join(dist, archive), { force: true });
mkdirSync(stage, { recursive: true });

for (const item of INCLUDE) {
  const from = join(ROOT, item);
  if (!existsSync(from)) throw new Error(`Missing ${item}`);
  cpSync(from, join(stage, item), { recursive: true });
}

// Linux needs LF line endings (a CRLF install.sh or Dockerfile breaks on the Pi).
const shipped = [];
(function walk(dir, rel) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p, `${rel}${name}/`); continue; }
    const text = readFileSync(p, 'utf8');
    if (text.includes('\r\n')) writeFileSync(p, text.replaceAll('\r\n', '\n'));
    shipped.push(`${rel}${name}`);
  }
})(stage, '');
shipped.push(MANIFEST);
writeFileSync(join(stage, MANIFEST), shipped.sort().join('\n') + '\n');
const files = shipped.length;

const tar = process.platform === 'win32' ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
const res = spawnSync(tar, ['-czf', archive, NAME], { cwd: dist, stdio: 'inherit' });
if (res.status !== 0) throw new Error(`tar failed (${res.error?.message || `exit ${res.status}`})`);
rmSync(stage, { recursive: true, force: true });

const size = statSync(join(dist, archive)).size;
console.log(`Packed ${files} files → ${join(dist, archive)} (${Math.round(size / 1024)} KB)`);
