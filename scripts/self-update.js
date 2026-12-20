// The bot's own updater (the Node version of the updater in FluffyTeddyy's other apps).
//
// update.sh runs it in a throwaway copy of the bot's container, with the bot's folder mounted at
// /install, so the Pi doesn't need Node. One small request to GitHub: if the latest release is
// newer than package.json, its discord-music-bot.tar.gz is downloaded, checked and copied over the
// install. The host's own files (.env, cookies.txt, logs, data/) are never touched. Files an older
// version shipped (its MANIFEST.txt) that the new one doesn't are removed. Anything going wrong
// leaves the current version in place.
//
//   node scripts/self-update.js [--root DIR] [--check] [--auto]
//     --check  only say whether there is a new version
//     --auto   the nightly run: does nothing when AUTO_UPDATE=false in .env, and waits while music
//              is playing (up to 3 hours, then it tries again the next night)
//
// Exit code 10 means a new version was installed (update.sh then rebuilds and restarts the bot),
// 0 means nothing changed, 1 means the check or the update failed.
// A git checkout (the developer's copy) is never updated over the top: git does that.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MANIFEST = 'MANIFEST.txt';
export const UPDATED = 10;
const NAME = 'discord-music-bot';
const ASSET = /^discord-music-bot(-v?\d[\w.-]*)?\.tar\.gz$/;
const MAX_DOWNLOAD = 50 * 1024 * 1024;
// The host's own files: never overwritten or removed by an update.
const KEEP_FILES = ['.env', 'cookies.txt'];
const KEEP_DIRS = ['data/', 'node_modules/', 'dist/', '.git/'];
const WAIT_STEP_MS = 5 * 60_000;
const WAIT_MAX_MS = 3 * 3600_000;
const STALE_MS = 10 * 60_000; // the bot rewrites data/activity.json at least every 5 minutes

const log = (msg) => console.log(msg);

// ------------------------------------------------------------------ pure helpers (tested)

export function parseVersion(v) {
  const m = String(v ?? '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [m[1], m[2] || 0, m[3] || 0].map(Number) : [0, 0, 0];
}

export function isNewer(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/** "owner/repo" from package.json's repository field. */
export function repoFromPackage(pkg) {
  const url = typeof pkg?.repository === 'string' ? pkg.repository : pkg?.repository?.url;
  const m = String(url || '').match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function unsafePath(name) {
  return (
    !name ||
    name.includes('\\') ||
    name.includes(':') ||
    name.includes('\0') ||
    name.startsWith('/') ||
    name.split('/').some((part) => part === '..')
  );
}

export function kept(rel) {
  return KEEP_FILES.includes(rel) || rel.endsWith('.log') || KEEP_DIRS.some((d) => rel === d.slice(0, -1) || rel.startsWith(d));
}

function cstr(b) {
  const z = b.indexOf(0);
  return b.subarray(0, z < 0 ? b.length : z).toString('utf8');
}

function parsePax(buf) {
  const out = {};
  let i = 0;
  while (i < buf.length) {
    const sp = buf.indexOf(0x20, i);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(i, sp).toString(), 10);
    if (!(len > 0)) break;
    const rec = buf.subarray(sp + 1, i + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    i += len;
  }
  return out;
}

/** Reads an (uncompressed) tar archive. Only plain files and folders are allowed. */
export function untar(buf) {
  const out = [];
  let off = 0;
  let pax = {};
  let longName = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = parseInt(cstr(h.subarray(124, 136)).trim() || '0', 8);
    const mode = parseInt(cstr(h.subarray(100, 108)).trim() || '644', 8);
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    let name = cstr(h.subarray(0, 100));
    if (cstr(h.subarray(257, 263)).startsWith('ustar')) {
      const prefix = cstr(h.subarray(345, 500));
      if (prefix) name = `${prefix}/${name}`;
    }
    if (!Number.isFinite(size) || off + 512 + size > buf.length) throw new Error('the package is damaged');
    const data = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      pax = parsePax(data);
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      longName = cstr(data);
      continue;
    }
    name = (pax.path ?? longName ?? name).replace(/^(\.\/)+/, '');
    pax = {};
    longName = null;
    if (!name || name === '.' || name === './') continue;
    if (type === '0' || type === '7') out.push({ name, type: 'file', mode, data: Buffer.from(data) });
    else if (type === '5') out.push({ name: name.replace(/\/+$/, ''), type: 'dir' });
    else throw new Error(`the package contains a link or special file (${name})`);
  }
  return out;
}

/** Turns the archive's entries into Map(relative path -> {data, mode}), checked and without the top folder. */
export function releaseFiles(entries) {
  for (const e of entries) if (unsafePath(e.name)) throw new Error(`the package contains an unsafe path (${e.name})`);
  const files = entries.filter((e) => e.type === 'file');
  const tops = new Set(entries.map((e) => e.name.split('/')[0]));
  const strip = tops.size === 1 && files.every((f) => f.name.includes('/'));
  const map = new Map();
  for (const f of files) {
    const rel = strip ? f.name.slice(f.name.indexOf('/') + 1) : f.name;
    if (rel) map.set(rel, { data: f.data, mode: f.mode });
  }
  let pkg = null;
  try {
    pkg = JSON.parse(map.get('package.json')?.data.toString('utf8'));
  } catch {}
  if (pkg?.name !== NAME || !map.has('src/index.js')) throw new Error(`the download doesn't look like ${NAME}`);
  return map;
}

export function autoUpdateEnabled(envText, env = process.env) {
  const m = String(envText || '').match(/^[ \t]*AUTO_UPDATE[ \t]*=[ \t]*["']?([^"'\s#]*)/m);
  const v = (m ? m[1] : env.AUTO_UPDATE || '').toLowerCase();
  return !['false', '0', 'no', 'off'].includes(v);
}

/** Is music playing right now, going by data/activity.json? A stale file means the bot isn't running. */
export function isBusy(activity, now = Date.now()) {
  return Boolean(activity && activity.playing > 0 && now - activity.at < STALE_MS);
}

/** Copies the new files over root and removes the ones the old version shipped but the new one doesn't. */
export function applyFiles(root, files) {
  const manifest = path.join(root, MANIFEST);
  const oldFiles = fs.existsSync(manifest) ? fs.readFileSync(manifest, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  // Write everything next to its target first, then swap them all in, so a failure half-way
  // (full SD card) leaves the old version whole.
  const staged = [];
  try {
    for (const [rel, f] of files) {
      if (kept(rel)) continue;
      const dst = path.join(root, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(`${dst}.update-new`, f.data);
      if (f.mode & 0o111) fs.chmodSync(`${dst}.update-new`, 0o755);
      staged.push(dst);
    }
  } catch (err) {
    for (const dst of staged) fs.rmSync(`${dst}.update-new`, { force: true });
    throw err;
  }
  for (const dst of staged) fs.renameSync(`${dst}.update-new`, dst);
  let removed = 0;
  for (const rel of oldFiles) {
    if (files.has(rel) || kept(rel) || unsafePath(rel)) continue;
    const p = path.join(root, rel);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      fs.rmSync(p);
      removed++;
    }
  }
  return { written: staged.length, removed };
}

// ------------------------------------------------------------------ network

async function latestRelease(repo) {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
    headers: { 'User-Agent': `${NAME}-updater`, Accept: 'application/vnd.github+json' },
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 404) return null; // no release yet
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  const rel = await res.json();
  const asset = (rel.assets || []).find((a) => ASSET.test(a.name));
  return { version: String(rel.tag_name || '').replace(/^v/i, ''), notes: rel.body || '', url: asset?.browser_download_url };
}

async function download(url) {
  const res = await fetch(url, { headers: { 'User-Agent': `${NAME}-updater` }, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`the download failed (${res.status})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_DOWNLOAD) throw new Error('the download is far too big');
  return buf;
}

// ------------------------------------------------------------------ main

function readActivity(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, 'activity.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function waitUntilIdle(dataDir) {
  const start = Date.now();
  let said = false;
  while (isBusy(readActivity(dataDir))) {
    if (Date.now() - start >= WAIT_MAX_MS) return false;
    if (!said) log('Music is playing, so the update waits until it stops (checking every 5 minutes).');
    said = true;
    await new Promise((r) => setTimeout(r, WAIT_STEP_MS));
  }
  return true;
}

export async function main(argv = process.argv.slice(2)) {
  const arg = (name) => argv.includes(name);
  const rootIdx = argv.indexOf('--root');
  const root = path.resolve(rootIdx >= 0 ? argv[rootIdx + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const mine = pkg.version;
  const repo = process.env.UPDATE_REPO || repoFromPackage(pkg);
  const envFile = path.join(root, '.env');

  if (arg('--auto') && !autoUpdateEnabled(fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '')) {
    log('Automatic updates are off (AUTO_UPDATE=false in .env). Update by hand with: bash update.sh');
    return 0;
  }
  if (!repo) {
    log('package.json has no GitHub repository to update from.');
    return 1;
  }
  if (fs.existsSync(path.join(root, '.git')) && !arg('--check')) {
    log('This folder is a git checkout: update it with git pull instead.');
    return 0;
  }

  let rel;
  try {
    rel = await latestRelease(repo);
  } catch (err) {
    log(`Couldn't check for updates (${err.cause?.code || err.message}). Keeping version ${mine}.`);
    return 1;
  }
  if (!rel || !isNewer(rel.version, mine)) {
    log(`The bot is up to date (version ${mine}).`);
    return 0;
  }
  log(`A new version is out: ${rel.version} (you have ${mine}).`);
  if (rel.notes.trim()) log(`  ${rel.notes.trim().slice(0, 1500).replace(/\r?\n/g, '\n  ')}`);
  if (arg('--check')) return 0;
  if (!rel.url) {
    log(`That release has no ${NAME}.tar.gz to install.`);
    return 1;
  }
  if (arg('--auto') && !(await waitUntilIdle(process.env.DATA_DIR || path.join(root, 'data')))) {
    log('Music was still playing after 3 hours. The update tries again tomorrow night.');
    return 0;
  }
  try {
    log('Downloading and installing it...');
    const files = releaseFiles(untar(zlib.gunzipSync(await download(rel.url))));
    const { written, removed } = applyFiles(root, files);
    log(`Updated to ${rel.version} (${written} files${removed ? `, ${removed} old ones removed` : ''}).`);
    return UPDATED;
  } catch (err) {
    log(`The update failed (${err.message}). The bot keeps its current version and tries again next time.`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (code) => (process.exitCode = code),
    (err) => {
      console.error(`The updater crashed: ${err.stack || err}`);
      process.exitCode = 1;
    },
  );
}
