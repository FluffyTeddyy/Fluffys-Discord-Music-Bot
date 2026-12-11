// Modules that read the config: point the data folder at a temp dir before importing them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'musicbot-test-'));
process.env.DATA_DIR = tmp;
process.env.DASHBOARD_SECRET = 'test-secret-test-secret-test-secret-1234';

const { parseTime, fmtTime } = await import('../src/discord/ui.js');
const { makeToken, verifyToken } = await import('../src/dashboard/server.js');
const { parseYouTubeUrl } = await import('../src/sources/resolve.js');
const { classifyError } = await import('../src/sources/ytdlp.js');
const { cacheKeyFor } = await import('../src/player/cache.js');

test('parseTime / fmtTime', () => {
  assert.equal(parseTime('1:30'), 90);
  assert.equal(parseTime('90'), 90);
  assert.equal(parseTime('1:02:03'), 3723);
  assert.equal(parseTime('2m10s'), 130);
  assert.equal(parseTime('1h'), 3600);
  assert.equal(parseTime('soon'), null);
  assert.equal(fmtTime(3723), '1:02:03');
  assert.equal(fmtTime(65), '1:05');
});

test('dashboard tokens verify, and reject tampering and expiry', () => {
  const t = makeToken('111', '222');
  const v = verifyToken(t);
  assert.equal(v.guildId, '111');
  assert.equal(v.userId, '222');
  const [body, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ g: '999', u: '222', e: Date.now() + 1e9 })).toString('base64url');
  assert.equal(verifyToken(`${forged}.${sig}`), null);
  assert.equal(verifyToken(`${body}.x${sig.slice(1)}`), null);
  assert.equal(verifyToken(makeToken('111', '222', undefined, -1)), null);
  assert.equal(verifyToken(makeToken('111', '222', 'other-secret')), null);
  assert.equal(verifyToken('garbage'), null);
});

test('parseYouTubeUrl', () => {
  assert.equal(parseYouTubeUrl('https://youtu.be/dQw4w9WgXcQ?t=3').videoId, 'dQw4w9WgXcQ');
  const w = parseYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123');
  assert.equal(w.videoId, 'dQw4w9WgXcQ');
  assert.equal(w.listId, 'PL123');
  assert.equal(parseYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  assert.equal(parseYouTubeUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ').videoId, 'dQw4w9WgXcQ');
  assert.ok(parseYouTubeUrl('https://www.youtube.com/playlist?list=PL123').isPlaylistPage);
  assert.equal(parseYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ'), null);
});

test('yt-dlp errors are classified', () => {
  assert.equal(classifyError("ERROR: [youtube] x: Sign in to confirm you're not a bot").kind, 'blocked');
  assert.equal(classifyError('ERROR: [youtube] x: Sign in to confirm your age').kind, 'age');
  assert.equal(classifyError('ERROR: [youtube] x: This video is unavailable').kind, 'unavailable');
});

test('cache keys', () => {
  assert.equal(cacheKeyFor('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'yt_dQw4w9WgXcQ');
  assert.match(cacheKeyFor('https://soundcloud.com/a/b'), /^u_[0-9a-f]{20}$/);
});
