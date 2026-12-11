// Reads settings from environment variables (and a .env file next to package.json, if present).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (err) {
    console.error(`Could not read ${envFile}: ${err.message}`);
  }
}

const env = (name, fallback = '') => {
  const v = process.env[name];
  return v === undefined || v.trim() === '' ? fallback : v.trim();
};
const num = (name, fallback) => {
  const v = Number(env(name, String(fallback)));
  return Number.isFinite(v) ? v : fallback;
};
const bool = (name, fallback) => {
  const v = env(name, '').toLowerCase();
  if (!v) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v);
};
const list = (name) =>
  env(name, '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

const dataDir = path.resolve(ROOT, env('DATA_DIR', 'data'));
fs.mkdirSync(dataDir, { recursive: true });

function loadOrCreateSecret() {
  const fromEnv = env('DASHBOARD_SECRET');
  if (fromEnv) return fromEnv;
  const file = path.join(dataDir, 'dashboard-secret');
  try {
    const s = fs.readFileSync(file, 'utf8').trim();
    if (s.length >= 32) return s;
  } catch {}
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, s, { mode: 0o600 });
  return s;
}

// Split a string of extra command-line args, honouring "double" and 'single' quotes.
function splitArgs(str) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(str))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

export const config = {
  token: env('DISCORD_TOKEN'),
  guildIds: list('GUILD_IDS'),
  dataDir,
  cacheDir: path.resolve(ROOT, env('CACHE_DIR', path.join(dataDir, 'cache'))),
  cacheMaxBytes: num('CACHE_MAX_MB', 1000) * 1024 * 1024,
  maxCacheTrackSeconds: num('MAX_CACHE_TRACK_MINUTES', 30) * 60,

  ytdlpPath: env('YTDLP_PATH', 'yt-dlp'),
  ffmpegPath: env('FFMPEG_PATH', 'ffmpeg'),
  ytdlpCookies: env('YTDLP_COOKIES') ? path.resolve(ROOT, env('YTDLP_COOKIES')) : '',
  potProviderUrl: env('POT_PROVIDER_URL'),
  ytdlpExtraArgs: splitArgs(env('YTDLP_EXTRA_ARGS')),
  ytdlpUpdateCmd: env('YTDLP_UPDATE_CMD'),
  ytdlpUpdateHours: num('YTDLP_UPDATE_HOURS', 24),

  dashboardEnabled: bool('DASHBOARD_ENABLED', true),
  dashboardPort: num('DASHBOARD_PORT', 8080),
  dashboardHost: env('DASHBOARD_HOST', '0.0.0.0'),
  dashboardUrl: env('DASHBOARD_URL').replace(/\/+$/, ''),
  dashboardSecret: loadOrCreateSecret(),

  idleTimeout: num('IDLE_TIMEOUT_SECONDS', 300),
  aloneTimeout: num('ALONE_TIMEOUT_SECONDS', 120),
  defaultVolume: Math.min(200, Math.max(0, num('DEFAULT_VOLUME', 80))),
  normalizeAudio: bool('NORMALIZE_AUDIO', true),
  maxQueue: num('MAX_QUEUE', 1000),
  maxPlaylistTracks: num('MAX_PLAYLIST_TRACKS', 200),
  searchSuggestions: bool('SEARCH_SUGGESTIONS', true),
  djRole: env('DJ_ROLE'),
  logLevel: env('LOG_LEVEL', 'info'),
};

fs.mkdirSync(config.cacheDir, { recursive: true });
