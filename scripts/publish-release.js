// Publishes a new version on GitHub (maintainer only). Every installed bot picks it up the next
// night (update.sh --auto, set up by install.sh), or right away with: bash update.sh
//
//   npm run release -- "What changed"                    1.2.3 -> 1.2.4
//   npm run release -- "What changed" --minor            1.2.3 -> 1.3.0
//   npm run release -- "What changed" --version 2.0.0
//
// Runs the tests, bumps the version (package.json, package-lock.json and the README's
// "Latest version: ..." line), builds the package (npm run package), then `git add -A`, commits,
// pushes and creates the GitHub release with discord-music-bot.tar.gz attached. Check `git status`
// first: everything in the folder that isn't ignored goes into the commit.
// Needs Git and the GitHub CLI (gh), signed in. Ported from appkit/publish_release.py.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAME = 'discord-music-bot';
const ASSET = `${NAME}.tar.gz`; // a fixed name, so releases/latest/download/discord-music-bot.tar.gz always works
const CO_AUTHOR = 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>';
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December'];
const LATEST_LINE = /Latest version: [0-9.]+, released [A-Z][a-z]+ [0-9]{4}/;

export function bumped(current, minor = false) {
  const [major, mi, patch] = [...current.split('.').map(Number), 0, 0, 0].slice(0, 3);
  return minor ? `${major}.${mi + 1}.0` : `${major}.${mi}.${patch + 1}`;
}

export function latestLine(text, version, day = new Date()) {
  return text.replace(LATEST_LINE, `Latest version: ${version}, released ${MONTHS[day.getMonth()]} ${day.getFullYear()}`);
}

function findExe(name, ...fallbacks) {
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], { encoding: 'utf8' });
  const found = which.status === 0 && which.stdout.split(/\r?\n/).find(Boolean);
  if (found) return found.trim();
  const fb = fallbacks.find((f) => fs.existsSync(f));
  if (fb) return fb;
  throw new Error(`${name} not found. Install it (winget install ${name === 'git' ? 'Git.Git' : 'GitHub.cli'}).`);
}

function run(cmd, args, { capture = false } = {}) {
  console.log('>', path.parse(cmd).name, ...args.map((a) => (a.length > 60 ? `${a.slice(0, 57)}...` : a)));
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit' });
  if (r.status !== 0) throw new Error(`failed: ${path.parse(cmd).name} ${args[0]} ${(capture && r.stderr) || r.error?.message || ''}`.trim());
  return (r.stdout || '').trim();
}

/** Sets the version field(s) in package.json / package-lock.json and returns the old text (for undo). */
function setVersionField(file, version) {
  const text = fs.readFileSync(file, 'utf8');
  // package.json has one top-level "version"; package-lock.json has it twice (top and packages[""])
  let n = 0;
  const out = text.replace(/("version":\s*")[^"]+(")/g, (m, a, b) => (n++ < (file.endsWith('lock.json') ? 2 : 1) ? `${a}${version}${b}` : m));
  fs.writeFileSync(file, out);
  return text;
}

function main(argv) {
  const opts = { minor: false, version: null, notes: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--minor') opts.minor = true;
    else if (argv[i] === '--version') opts.version = argv[++i];
    else if (!opts.notes) opts.notes = argv[i];
  }
  if (!opts.notes) {
    console.log('Usage: npm run release -- "What changed" [--minor | --version X.Y.Z]');
    return 2;
  }
  if (opts.version && !/^\d+\.\d+\.\d+$/.test(opts.version)) throw new Error('--version needs three numbers, like 2.0.0');

  const git = findExe('git', 'C:\\Program Files\\Git\\cmd\\git.exe');
  const gh = findExe('gh', 'C:\\Program Files\\GitHub CLI\\gh.exe');
  // gh calls git itself: make sure it can find it
  process.env.PATH = path.dirname(git) + path.delimiter + (process.env.PATH || '');

  run(process.execPath, ['--test', 'test/*.test.js']);

  const pkgFile = path.join(ROOT, 'package.json');
  const lockFile = path.join(ROOT, 'package-lock.json');
  const readmeFile = path.join(ROOT, 'README.md');
  const current = JSON.parse(fs.readFileSync(pkgFile, 'utf8')).version;
  const version = opts.version || bumped(current, opts.minor);
  console.log(`Version ${current} -> ${version}`);

  const backup = [[pkgFile, setVersionField(pkgFile, version)], [lockFile, setVersionField(lockFile, version)]];
  const readme = fs.readFileSync(readmeFile, 'utf8');
  backup.push([readmeFile, readme]);
  if (LATEST_LINE.test(readme)) fs.writeFileSync(readmeFile, latestLine(readme, version));
  else console.log("README has no 'Latest version: ...' line to update");

  const releaseDir = path.join(ROOT, 'dist', 'release');
  const asset = path.join(releaseDir, ASSET);
  try {
    run(process.execPath, ['scripts/package.js']);
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'dist', `${NAME}-${version}.tar.gz`), asset);
  } catch (err) {
    for (const [file, text] of backup) fs.writeFileSync(file, text);
    throw err;
  }

  run(git, ['add', '-A']);
  run(git, ['commit', '-m', `v${version}: ${opts.notes}`, '-m', CO_AUTHOR]);
  run(git, ['push']);
  run(gh, ['release', 'create', `v${version}`, asset, '--title', `v${version}`, '--notes', opts.notes]);
  console.log(`\nPublished v${version}. Installed bots update to it tonight (or right away with: bash update.sh).`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
