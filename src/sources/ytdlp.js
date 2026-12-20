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

// Protocols ffmpeg can open by itself (everything else goes through the yt-dlp pipe).
const DIRECT_PROTOCOLS = new Set(['http', 'https', 'm3u8', 'm3u8_native']);

/**
 * Turn yt-dlp's -J output (with -f bestaudio/best) into what the player needs to stream it.
 * `direct` is true when ffmpeg can read `url` straight from the site; otherwise the player
 * pipes the audio through yt-dlp (live streams, cookie-protected or segmented formats).
 */
export function streamInfo(info) {
  const fmt = info.requested_formats?.length === 1 ? info.requested_formats[0] : info;
  const url = fmt.url || '';
  const protocol = String(fmt.protocol || '').split('+')[0];
  const isLive = Boolean(info.is_live || info.live_status === 'is_live');
  const expire = url.match(/[?&/]expire[=/](\d{9,})/);
  const availableAt = Number(fmt.available_at || info.available_at) || 0;
  return {
    url,
    headers: fmt.http_headers || info.http_headers || {},
    // YouTube refuses the audio URL (403) until this moment, a few seconds after it's handed out.
    availableAt: availableAt ? availableAt * 1000 : 0,
    expiresAt: expire ? Number(expire[1]) * 1000 : 0,
    direct: Boolean(url) && DIRECT_PROTOCOLS.has(protocol) && !fmt.cookies && !isLive && !(info.requested_formats?.length > 1),
    isLive,
    duration: Number(info.duration) || 0,
    thumbnail: info.thumbnail || '',
  };
}

/**
 * Find the audio stream of a page URL without downloading anything (takes a few seconds,
 * which is why the player does this for the next song while the current one plays).
 */
export async function resolveStream(url, { timeoutMs = 60_000 } = {}) {
  const info = await getJson(url, { extra: ['-f', 'bestaudio/best'], timeoutMs });
  return streamInfo(info);
}

/** ffmpeg input options that make it read `s` (from streamInfo) like the site expects. */
export function ffmpegInputArgs(s) {
  const args = [
    '-reconnect', '1',
    '-reconnect_streamed', '1',
    '-reconnect_on_network_error', '1',
    '-reconnect_delay_max', '5',
    '-rw_timeout', '20000000', // give up on a connection that hangs for 20 s (then it reconnects)
  ];
  const ua = Object.entries(s.headers || {}).find(([k]) => k.toLowerCase() === 'user-agent')?.[1];
  const other = Object.entries(s.headers || {})
    .filter(([k, v]) => k.toLowerCase() !== 'user-agent' && v != null && !/[\r\n]/.test(`${k}${v}`))
    .map(([k, v]) => `${k}: ${v}\r\n`)
    .join('');
  if (ua && !/[\r\n]/.test(ua)) args.push('-user_agent', ua);
  if (other) args.push('-headers', other);
  return args;
}

/**
 * Pipe mode for live streams and formats ffmpeg can't open itself: yt-dlp writes the media
 * to stdout. Returns the child process; its stdout is the media stream.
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
