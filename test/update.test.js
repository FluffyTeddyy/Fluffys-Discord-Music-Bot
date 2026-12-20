import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  parseVersion, isNewer, repoFromPackage, unsafePath, kept, untar, releaseFiles,
  autoUpdateEnabled, isBusy, applyFiles, MANIFEST,
} from '../scripts/self-update.js';
import { bumped, latestLine } from '../scripts/publish-release.js';

// A minimal ustar writer, enough to build test archives.
function header(name, { size = 0, type = '0', mode = 0o644, prefix = '' } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100);
  h.write(`${mode.toString(8).padStart(7, '0')}\0`, 100);
  h.write('0000000\0', 108);
  h.write('0000000\0', 116);
  h.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  h.write('00000000000\0', 136);
  h.write(type, 156);
  h.write('ustar\x0000', 257);
  h.write(prefix, 345, 155);
  h.fill(' ', 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return h;
}
function tar(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    parts.push(header(e.name, { size: data.length, type: e.type, mode: e.mode, prefix: e.prefix }));
    parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
const PKG = JSON.stringify({ name: 'discord-music-bot', version: '1.2.0' });

test('versions', () => {
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion('2.0'), [2, 0, 0]);
  assert.deepEqual(parseVersion('junk'), [0, 0, 0]);
  assert.ok(isNewer('v1.10.0', '1.9.9'));
  assert.ok(!isNewer('1.1.0', '1.1.0'));
  assert.ok(!isNewer('1.0.9', '1.1.0'));
  assert.equal(bumped('1.2.3'), '1.2.4');
  assert.equal(bumped('1.2.3', true), '1.3.0');
  assert.equal(
    latestLine('x Latest version: 1.0.0, released May 2026 y', '1.0.1', new Date(2026, 11, 20)),
    'x Latest version: 1.0.1, released December 2026 y',
  );
});

test('repo from package.json', () => {
  assert.equal(repoFromPackage({ repository: { url: 'https://github.com/A/B-c.d' } }), 'A/B-c.d');
  assert.equal(repoFromPackage({ repository: 'git+https://github.com/A/B.git' }), 'A/B');
  assert.equal(repoFromPackage({ repository: 'git@github.com:A/B.git' }), 'A/B');
  assert.equal(repoFromPackage({}), null);
});

test('unsafe paths and kept files', () => {
  for (const bad of ['/etc/passwd', '../x', 'a/../../x', 'C:/x', 'a\\b', '']) assert.ok(unsafePath(bad), bad);
  for (const ok of ['src/index.js', 'a/..b/c', '.env.example']) assert.ok(!unsafePath(ok), ok);
  for (const k of ['.env', 'cookies.txt', 'update.log', 'data/guilds.json', 'node_modules/x/y.js', '.git/HEAD']) assert.ok(kept(k), k);
  for (const k of ['.env.example', 'src/index.js', 'update.sh']) assert.ok(!kept(k), k);
});

test('auto-update switch and busy check', () => {
  assert.ok(autoUpdateEnabled('', {}));
  assert.ok(autoUpdateEnabled('AUTO_UPDATE=true\n', {}));
  assert.ok(!autoUpdateEnabled('X=1\nAUTO_UPDATE = "false" # off\n', {}));
  assert.ok(!autoUpdateEnabled('# AUTO_UPDATE=true\n', { AUTO_UPDATE: 'no' }));
  assert.ok(autoUpdateEnabled('# AUTO_UPDATE=false\n', {}));
  const now = Date.now();
  assert.ok(isBusy({ playing: 1, at: now - 60_000 }, now));
  assert.ok(!isBusy({ playing: 0, at: now }, now));
  assert.ok(!isBusy({ playing: 2, at: now - 3600_000 }, now), 'stale file = bot not running');
  assert.ok(!isBusy(null, now));
});

test('untar + releaseFiles: strips the top folder, long names, modes', () => {
  const long = `${'d'.repeat(90)}/${'f'.repeat(40)}.js`;
  const entries = untar(tar([
    { name: 'discord-music-bot/', type: '5' },
    { name: 'discord-music-bot/package.json', data: PKG },
    { name: 'discord-music-bot/src/index.js', data: 'ok' },
    { name: 'discord-music-bot/update.sh', data: '#!/bin/bash', mode: 0o755 },
    // ustar splits a long path into prefix + name
    { name: `${'f'.repeat(40)}.js`, prefix: `discord-music-bot/${'d'.repeat(90)}`, data: 'long' },
  ]));
  const files = releaseFiles(entries);
  assert.deepEqual([...files.keys()].sort(), ['package.json', 'src/index.js', 'update.sh', long].sort());
  assert.equal(files.get(long).data.toString(), 'long');
  assert.ok(files.get('update.sh').mode & 0o100);
});

test('untar rejects links, releaseFiles rejects traversal and foreign packages', () => {
  assert.throws(() => untar(tar([{ name: 'x/link', type: '2' }])), /link/);
  assert.throws(() => releaseFiles(untar(tar([
    { name: 'discord-music-bot/package.json', data: PKG },
    { name: 'discord-music-bot/src/index.js', data: 'ok' },
    { name: 'discord-music-bot/../../evil', data: 'x' },
  ]))), /unsafe/);
  assert.throws(() => releaseFiles(untar(tar([
    { name: 'other/package.json', data: JSON.stringify({ name: 'other' }) },
    { name: 'other/src/index.js', data: 'ok' },
  ]))), /doesn't look like/);
  assert.throws(() => untar(tar([{ name: 'a', data: 'x'.repeat(2000) }]).subarray(0, 1024)), /damaged/);
});

test('untar reads an archive made by the system tar', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-tar-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const top = path.join(tmp, 'discord-music-bot');
  fs.mkdirSync(path.join(top, 'src', 'a'.repeat(60), 'b'.repeat(60)), { recursive: true });
  fs.writeFileSync(path.join(top, 'package.json'), PKG);
  fs.writeFileSync(path.join(top, 'src', 'index.js'), 'ok');
  fs.writeFileSync(path.join(top, 'src', 'a'.repeat(60), 'b'.repeat(60), 'deep.js'), 'deep');
  const tarExe = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = spawnSync(tarExe, ['-cf', 'out.tar', 'discord-music-bot'], { cwd: tmp });
  if (r.error || r.status !== 0) return t.skip('no tar program');
  const files = releaseFiles(untar(fs.readFileSync(path.join(tmp, 'out.tar'))));
  assert.equal(files.get('src/index.js').data.toString(), 'ok');
  assert.equal(files.get(`src/${'a'.repeat(60)}/${'b'.repeat(60)}/deep.js`).data.toString(), 'deep');
});

test('applyFiles: writes, keeps host files, removes dropped files', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-apply-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put('.env', 'TOKEN=secret');
  put('data/guilds.json', '{}');
  put('src/old.js', 'old');
  put('src/index.js', 'v1');
  put('mine.txt', 'not ours');
  put(MANIFEST, ['src/index.js', 'src/old.js', MANIFEST].join('\n'));
  const files = new Map([
    ['src/index.js', { data: Buffer.from('v2'), mode: 0o644 }],
    ['src/new.js', { data: Buffer.from('new'), mode: 0o644 }],
    ['.env', { data: Buffer.from('TOKEN=from-release'), mode: 0o644 }],
    [MANIFEST, { data: Buffer.from(['src/index.js', 'src/new.js', MANIFEST].join('\n')), mode: 0o644 }],
  ]);
  const r = applyFiles(root, files);
  const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
  assert.equal(read('src/index.js'), 'v2');
  assert.equal(read('src/new.js'), 'new');
  assert.equal(read('.env'), 'TOKEN=secret');
  assert.equal(read('data/guilds.json'), '{}');
  assert.equal(read('mine.txt'), 'not ours');
  assert.ok(!fs.existsSync(path.join(root, 'src/old.js')));
  assert.equal(r.removed, 1);
  assert.ok(!fs.readdirSync(path.join(root, 'src')).some((f) => f.endsWith('.update-new')));
});
