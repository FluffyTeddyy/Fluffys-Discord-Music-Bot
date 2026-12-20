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
const { classifyError, streamInfo, ffmpegInputArgs } = await import('../src/sources/ytdlp.js');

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

test('streamInfo: YouTube audio is read directly once it is available', () => {
  const s = streamInfo({
    duration: 212,
    available_at: 1766000006,
    requested_formats: [
      {
        url: 'https://rr1.googlevideo.com/videoplayback?expire=1766021600&itag=251',
        protocol: 'https',
        http_headers: { 'User-Agent': 'UA', Accept: '*/*' },
      },
    ],
  });
  assert.equal(s.direct, true);
  assert.equal(s.availableAt, 1766000006000);
  assert.equal(s.expiresAt, 1766021600000);
  assert.equal(s.duration, 212);
  assert.deepEqual(ffmpegInputArgs(s).slice(-4), ['-user_agent', 'UA', '-headers', 'Accept: */*\r\n']);
});

test('streamInfo: live, cookie and segmented formats go through yt-dlp', () => {
  const base = { url: 'https://example.com/a.m4a', protocol: 'https' };
  assert.equal(streamInfo(base).direct, true);
  assert.equal(streamInfo({ ...base, is_live: true }).direct, false);
  assert.equal(streamInfo({ ...base, cookies: 'a=b' }).direct, false);
  assert.equal(streamInfo({ ...base, protocol: 'http_dash_segments' }).direct, false);
  assert.equal(streamInfo({ ...base, protocol: 'm3u8_native' }).direct, true);
  assert.equal(streamInfo({ requested_formats: [base, base] }).direct, false);
  assert.equal(streamInfo({}).direct, false);
});

test('ffmpegInputArgs drops headers that could inject extra lines', () => {
  const args = ffmpegInputArgs({ headers: { 'User-Agent': 'x\r\nEvil: 1', A: 'ok', B: 'bad\nline' } });
  assert.ok(!args.includes('-user_agent'));
  assert.equal(args[args.indexOf('-headers') + 1], 'A: ok\r\n');
});
