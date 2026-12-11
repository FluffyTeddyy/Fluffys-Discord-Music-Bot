// Everything that talks to yt-dlp lives here.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from '../config.js';
import { run } from '../util/proc.js';
import { logger } from '../log.js';

const log = logger('yt-dlp');

let cookieFile = '';
if (config.ytdlpCookies) {
  // yt-dlp writes cookies back to the file it reads, so give it a private copy
  // (the original may be mounted read-only or shared with a browser export).
  try {
    cookieFile = path.join(config.dataDir, 'cookies-runtime.txt');
    fs.copyFileSync(config.ytdlpCookies, cookieFile);
    fs.chmodSync(cookieFile, 0o600);
  } catch (err) {
    log.warn(`YTDLP_COOKIES is set but ${config.ytdlpCookies} could not be read: ${err.message}`);
    cookieFile = '';
  }
}

export function baseArgs() {
  const args = [
    '--ignore-config',
    '--no-warnings',
    '--no-progress',
    '--no-playlist',
    '--socket-timeout', '20',
    '--retries', '3',
    '--extractor-retries', '3',
    // Deno (bundled with yt-dlp[default,deno]) is used by default; also allow the Node
    // that runs this bot as a JavaScript runtime for YouTube's player challenges.
    '--js-runtimes', `node:${process.execPath}`,
  ];
  if (cookieFile) args.push('--cookies', cookieFile);
  if (config.potProviderUrl) {
    args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  }
  args.push(...config.ytdlpExtraArgs);
  return args;
}

export class YtdlpError extends Error {
  constructor(message, kind = 'unknown', stderr = '') {
    super(message);
    this.kind = kind;
    this.stderr = stderr;
  }
}

/** Turn yt-dlp's stderr into a short reason and a category the player can act on. */
export function classifyError(stderr = '') {
  const lines = stderr.split(/\r?\n/).filter((l) => /ERROR/i.test(l));
  const raw = (lines.at(-1) || stderr.trim().split(/\r?\n/).at(-1) || 'unknown error')
    .replace(/^ERROR:\s*/i, '')
    .replace(/^\[[^\]]+\]\s*[\w-]+:\s*/, '')
    .slice(0, 300);
  const s = stderr.toLowerCase();
  let kind = 'unknown';
  if (/sign in to confirm (your|you.re) age|age.restricted|inappropriate for some users/.test(s)) kind = 'age';
  else if (/sign in to confirm you.re not a bot|not a bot|po token|http error 429|too many requests/.test(s)) kind = 'blocked';
  else if (/not available in your country|blocked it in your country|geo.?restrict|uploader has not made this video available/.test(s)) kind = 'region';
  else if (/private video|video (is )?unavailable|has been removed|account associated with this video has been terminated|does not exist|no longer available|copyright/.test(s)) kind = 'unavailable';
  else if (/members.only|join this channel/.test(s)) kind = 'members';
  else if (/premieres in|live event will begin|this live event/.test(s)) kind = 'upcoming';
  else if (/http error 403|requested format is not available|no video formats found|only images are available/.test(s)) kind = 'format';
  else if (/unable to download|timed out|connection|network|resolve host|getaddrinfo/.test(s)) kind = 'network';
  return { kind, message: raw };
}

export const friendlyReason = {
  age: 'age-restricted (needs YouTube cookies)',
  blocked: 'YouTube blocked the request (bot check)',
  region: 'not available in this country',
  unavailable: 'video is unavailable or removed',
  members: 'members-only video',
  upcoming: 'premiere/live event has not started',
  format: 'YouTube refused the audio stream',
  network: 'network problem',
  unknown: 'could not be played',
};

let onBlockedHook = null;
/** Called (at most once per hour by the updater) when YouTube starts refusing requests. */
export function onBlocked(fn) {
  onBlockedHook = fn;
}

function fail(stderr, fallbackMsg) {
  const { kind, message } = classifyError(stderr);
  if ((kind === 'blocked' || kind === 'format') && onBlockedHook) onBlockedHook(kind);
  return new YtdlpError(message || fallbackMsg, kind, stderr);
}

/** Run yt-dlp with -J and parse the JSON. `flat` lists playlists/searches without resolving each entry. */
export async function getJson(target, { flat = false, playlist = false, limit, extra = [], timeoutMs = 60_000 } = {}) {
  const args = [...baseArgs(), '-J'];
  if (flat) args.push('--flat-playlist');
  if (playlist) args.push('--yes-playlist');
  if (limit) args.push('--playlist-end', String(limit));
  args.push(...extra, '--', target);
  log.debug('getJson', target);
  const { code, stdout, stderr } = await run(config.ytdlpPath, args, { timeoutMs });
  if (code !== 0 || !stdout.trim()) throw fail(stderr, `yt-dlp exited with code ${code}`);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new YtdlpError('yt-dlp returned unreadable output', 'unknown', stderr);
  }
}

const pickThumb = (e) =>
  e.thumbnail ||
  (Array.isArray(e.thumbnails) && e.thumbnails.length ? e.thumbnails[e.thumbnails.length - 1].url : '') ||
  (e.ie_key === 'Youtube' || e.extractor_key === 'Youtube' ? `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg` : '');

/** Convert a yt-dlp entry (full or flat) into the bot's track shape. */
export function entryToTrack(e) {
  const extractor = String(e.ie_key || e.extractor_key || e.extractor || '').toLowerCase();
  let source = 'url';
  if (extractor.startsWith('youtube')) source = 'youtube';
  else if (extractor.startsWith('soundcloud')) source = 'soundcloud';
  else if (extractor.startsWith('bandcamp')) source = 'bandcamp';
  let url = e.webpage_url || e.url || e.original_url || '';
  if (source === 'youtube' && /^[\w-]{11}$/.test(e.id || '')) url = `https://www.youtube.com/watch?v=${e.id}`;
  return {
    title: e.track || e.title || 'Unknown title',
    artist: e.artist || e.creator || e.uploader || e.channel || '',
    channel: e.channel || e.uploader || '',
    duration: Number(e.duration) || 0,
    url,
    source,
    videoId: source === 'youtube' ? e.id : undefined,
    thumbnail: pickThumb(e),
    isLive: Boolean(e.is_live || e.live_status === 'is_live'),
    viewCount: Number(e.view_count) || 0,
  };
}

/** Search a site. site: 'yt' (YouTube) or 'sc' (SoundCloud). Returns tracks. */
export async function search(query, n = 5, site = 'yt') {
  const prefix = site === 'sc' ? 'scsearch' : 'ytsearch';
  const data = await getJson(`${prefix}${n}:${query}`, { flat: true, timeoutMs: 40_000 });
  return (data.entries || [])
    .filter((e) => e && e.id && (e.ie_key || e.url))
    .filter((e) => !/\/(channel|c|user|playlist)\b/.test(String(e.url || '')) && e._type !== 'playlist')
    .map(entryToTrack)
    .filter((t) => t.url);
}

/**
 * Download the best audio of `url` into `dir/<key>.<ext>`.
 * Resolves with { file, info } — or { file: null, info: null } when the video is live or longer
 * than `maxSeconds` (those are streamed instead of cached).
 * The 'Sleeping x seconds as required by the site' wait happens in here, which is why the
 * player prepares the next song in advance.
 */
export async function download(url, dir, key, { maxSeconds = 1800, timeoutMs = 10 * 60_000 } = {}) {
  const args = [
    ...baseArgs(),
    '-f', 'bestaudio/best',
    '--no-mtime',
    '--no-simulate',
    '--match-filter', `!is_live & live_status!=is_live & duration<=?${Math.round(maxSeconds)}`,
    '--print', 'after_move:%(.{filepath,id,title,track,artist,uploader,channel,duration,thumbnail,webpage_url,extractor_key})j',
    '-o', path.join(dir, `${key}.%(ext)s`),
    '--', url,
  ];
  const { code, stdout, stderr } = await run(config.ytdlpPath, args, { timeoutMs });
  if (code !== 0) throw fail(stderr, `download failed (code ${code})`);
  const line = stdout.trim().split(/\r?\n/).filter((l) => l.startsWith('{')).at(-1);
  // --print makes yt-dlp quiet, so a clean exit without output means the match filter skipped it
  // (live stream or too long to cache).
  if (!line) return { file: null, info: null };
  const info = JSON.parse(line);
  if (!info.filepath || !fs.existsSync(info.filepath)) throw fail(stderr, 'downloaded file is missing');
  return { file: info.filepath, info };
}

/**
 * Stream mode for live streams and very long videos: yt-dlp writes the media to stdout.
 * Returns the child process; its stdout is the media stream.
 */
export function spawnStream(url) {
  const args = [...baseArgs(), '-f', 'bestaudio/best', '--no-part', '-o', '-', '--', url];
  const child = spawn(config.ytdlpPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr = (stderr + d.toString()).slice(-16000);
  });
  child.getError = () => fail(stderr, 'stream failed');
  child.getStderr = () => stderr;
  return child;
}

export async function version() {
  const { stdout } = await run(config.ytdlpPath, ['--version'], { timeoutMs: 20_000 });
  return stdout.trim();
}
