// Checks that everything the bot needs works on this machine, without connecting to Discord.
//   npm run selftest            (or inside Docker:  docker compose run --rm bot npm run selftest)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'musicbot-selftest-'));
if (!process.env.DATA_DIR && !fs.existsSync(path.join(import.meta.dirname, '..', '.env'))) process.env.DATA_DIR = tmp;

const { config } = await import('../src/config.js');
const { run, sleep } = await import('../src/util/proc.js');
const ytdlp = await import('../src/sources/ytdlp.js');
const { searchBest } = await import('../src/sources/resolve.js');
const { fetchSpotify } = await import('../src/sources/spotify.js');

let failed = 0;
async function check(name, fn) {
  const t0 = Date.now();
  try {
    const detail = await fn();
    console.log(`  ok    ${name}${detail ? ` - ${detail}` : ''} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (err) {
    failed++;
    console.log(`  FAIL  ${name} - ${err.message.split('\n')[0]}`);
  }
}

console.log('Music bot self-test\n');

await check('Node.js version', () => {
  const [maj, min] = process.versions.node.split('.').map(Number);
  if (maj < 22 || (maj === 22 && min < 12)) throw new Error(`Node ${process.versions.node}; need 22.12 or newer`);
  return process.versions.node;
});

await check('Voice libraries (Opus + DAVE encryption)', async () => {
  const voice = await import('@discordjs/voice');
  const report = voice.generateDependencyReport();
  const opus = /opusscript: \d|@discordjs\/opus: \d/.test(report);
  const dave = /@snazzah\/davey: \d/.test(report);
  if (!opus) throw new Error('no Opus encoder found (npm install)');
  if (!dave) throw new Error('@snazzah/davey missing: Discord voice needs it since March 2026 (npm install)');
  await import('@snazzah/davey'); // loads the native part for this CPU
  return 'found';
});

await check('ffmpeg', async () => {
  const r = await run(config.ffmpegPath, ['-hide_banner', '-version'], { timeoutMs: 15000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return r.stdout.split('\n')[0].replace(/ Copyright.*/, '');
});

await check('yt-dlp', async () => `version ${await ytdlp.version()}`);

await check('JavaScript runtime for YouTube (Node via --js-runtimes)', async () => {
  const r = await run(config.ytdlpPath, ['--ignore-config', '--js-runtimes', `node:${process.execPath}`, '--version'], {
    timeoutMs: 30000,
  });
  if (r.code !== 0) throw new Error(`yt-dlp too old for --js-runtimes; update it. ${r.stderr.trim()}`);
  return 'accepted';
});

let found;
await check('YouTube search', async () => {
  found = await searchBest('rick astley never gonna give you up');
  if (!found) throw new Error('no results');
  return `${found.title} (${found.channel})`;
});

let stream;
await check('YouTube audio stream (this is the part that breaks when YouTube changes things)', async () => {
  stream = await ytdlp.resolveStream(found?.url || 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  if (!stream.url) throw new Error('no audio stream found');
  return stream.direct ? 'found, plays directly' : 'found, plays through yt-dlp';
});

await check('Streaming + decoding 5 seconds of it', async () => {
  if (!stream?.direct) throw new Error(stream ? 'skipped (not a direct stream)' : 'skipped (no stream)');
  const wait = stream.availableAt + 300 - Date.now();
  if (wait > 0) await sleep(Math.min(wait, 15_000));
  const out = path.join(tmp, 'sample.raw');
  const r = await run(
    config.ffmpegPath,
    ['-hide_banner', '-loglevel', 'error', '-nostdin', ...ytdlp.ffmpegInputArgs(stream), '-ss', '30', '-i', stream.url,
      '-t', '5', '-vn', '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11', '-ac', '2', '-ar', '48000', '-f', 's16le', '-y', out],
    { timeoutMs: 60_000 },
  );
  const bytes = fs.existsSync(out) ? fs.statSync(out).size : 0;
  if (r.code !== 0 || bytes < 4 * 192_000) throw new Error(r.stderr.trim().split('\n').pop() || 'no audio came out');
  return 'ok';
});

await check('Spotify links (no account needed)', async () => {
  const r = await fetchSpotify('track', '4cOdK2wGLETKBW3PvgPWqT');
  return `${r.tracks[0].title} - ${r.tracks[0].artist}`;
});

await check('Data folder writable', () => {
  const f = path.join(config.dataDir, '.write-test');
  fs.writeFileSync(f, 'ok');
  fs.rmSync(f);
  return config.dataDir;
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed.` : '\nAll good.');
process.exit(failed ? 1 : 0);
