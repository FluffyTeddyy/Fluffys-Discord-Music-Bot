// Downloaded audio files, kept on disk so songs start instantly and repeat plays cost nothing.
// Least-recently-used files are deleted when the cache grows past CACHE_MAX_MB.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { download } from '../sources/ytdlp.js';
import { config } from '../config.js';
import { run } from '../util/proc.js';
import { logger } from '../log.js';

const log = logger('cache');

const TARGET_LUFS = -14; // what YouTube and Spotify normalise to

/**
 * Measure a file's integrated loudness (EBU R128) and return the gain in dB that brings it to
 * TARGET_LUFS. Done once per download, so every song plays at about the same loudness.
 */
export async function measureGain(file) {
  try {
    const { stderr } = await run(
      config.ffmpegPath,
      ['-hide_banner', '-nostats', '-nostdin', '-i', file, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'],
      { timeoutMs: 120_000 },
    );
    const m = stderr.match(/Integrated loudness:[\s\S]*?I:\s*(-?[\d.]+)\s*LUFS/);
    if (!m) return null;
    const lufs = Number(m[1]);
    if (!Number.isFinite(lufs) || lufs < -70) return null;
    return Math.round(Math.max(-15, Math.min(4, TARGET_LUFS - lufs)) * 10) / 10;
  } catch {
    return null;
  }
}

export function cacheKeyFor(url) {
  const yt = String(url).match(/[?&]v=([\w-]{11})/) || String(url).match(/youtu\.be\/([\w-]{11})/);
  if (yt) return `yt_${yt[1]}`;
  return `u_${crypto.createHash('sha1').update(String(url)).digest('hex').slice(0, 20)}`;
}

const TEMP_FILE = /\.(part|ytdl|temp|tmp)$|\.part-Frag\d+/i;

export class AudioCache {
  constructor(dir, maxBytes) {
    this.dir = dir;
    this.maxBytes = maxBytes;
    this.entries = new Map(); // key -> { file, size, lastUsed, info }
    this.pending = new Map(); // key -> Promise
    this.pins = new Map(); // key -> count (files that are playing right now)
    fs.mkdirSync(dir, { recursive: true });
    this.scan();
  }

  scan() {
    for (const name of fs.readdirSync(this.dir)) {
      const full = path.join(this.dir, name);
      if (TEMP_FILE.test(name)) {
        fs.rmSync(full, { force: true });
        continue;
      }
      if (name.endsWith('.info.json')) continue;
      const key = name.replace(/\.[^.]+$/, '');
      let info = null;
      try {
        info = JSON.parse(fs.readFileSync(path.join(this.dir, `${key}.info.json`), 'utf8'));
      } catch {}
      try {
        const st = fs.statSync(full);
        if (st.isFile()) this.entries.set(key, { file: full, size: st.size, lastUsed: st.mtimeMs, info });
      } catch {}
    }
    log.info(`${this.entries.size} cached songs, ${(this.totalBytes() / 1048576).toFixed(0)} MB`);
  }

  totalBytes() {
    let n = 0;
    for (const e of this.entries.values()) n += e.size;
    return n;
  }

  get(key) {
    const e = this.entries.get(key);
    if (!e) return null;
    if (!fs.existsSync(e.file)) {
      this.entries.delete(key);
      return null;
    }
    e.lastUsed = Date.now();
    const now = new Date();
    fs.utimes(e.file, now, now, () => {});
    return e;
  }

  /**
   * Make sure `url` is on disk. Resolves { file, info } — file is null when the video should be
   * streamed instead (live, or longer than maxSeconds). Concurrent calls share one download.
   */
  ensure(url, { maxSeconds } = {}) {
    const key = cacheKeyFor(url);
    const hit = this.get(key);
    if (hit) return Promise.resolve({ key, file: hit.file, info: hit.info, cached: true });
    if (this.pending.has(key)) return this.pending.get(key);
    const p = (async () => {
      const t0 = Date.now();
      const { file, info } = await download(url, this.dir, key, { maxSeconds });
      if (!file) return { key, file: null, info: null, cached: false };
      const small = info && {
        title: info.track || info.title,
        artist: info.artist || info.uploader || info.channel || '',
        channel: info.channel || info.uploader || '',
        duration: Number(info.duration) || 0,
        thumbnail: info.thumbnail || '',
        id: info.id,
        gainDb: config.normalizeAudio ? await measureGain(file) : null,
      };
      try {
        fs.writeFileSync(path.join(this.dir, `${key}.info.json`), JSON.stringify(small));
      } catch {}
      const size = fs.statSync(file).size;
      this.entries.set(key, { file, size, lastUsed: Date.now(), info: small });
      log.debug(`downloaded ${key} (${(size / 1048576).toFixed(1)} MB) in ${Date.now() - t0} ms`);
      this.evict();
      return { key, file, info: small, cached: false };
    })().finally(() => this.pending.delete(key));
    this.pending.set(key, p);
    return p;
  }

  pin(key) {
    this.pins.set(key, (this.pins.get(key) || 0) + 1);
  }

  unpin(key) {
    const n = (this.pins.get(key) || 0) - 1;
    if (n <= 0) this.pins.delete(key);
    else this.pins.set(key, n);
  }

  remove(key) {
    const e = this.entries.get(key);
    this.entries.delete(key);
    if (e) fs.rm(e.file, { force: true }, () => {});
    fs.rm(path.join(this.dir, `${key}.info.json`), { force: true }, () => {});
  }

  evict() {
    let total = this.totalBytes();
    if (total <= this.maxBytes) return;
    const oldest = [...this.entries.entries()]
      .filter(([key]) => !this.pins.has(key))
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    for (const [key, e] of oldest) {
      if (total <= this.maxBytes * 0.9) break;
      this.remove(key);
      total -= e.size;
    }
  }

  stats() {
    return { songs: this.entries.size, bytes: this.totalBytes(), maxBytes: this.maxBytes };
  }
}
