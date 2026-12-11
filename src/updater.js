// Keeps yt-dlp fresh. YouTube changes often, and an old yt-dlp is the #1 reason songs stop playing.
// Runs YTDLP_UPDATE_CMD at startup, every YTDLP_UPDATE_HOURS, and (at most once an hour) when
// YouTube starts blocking or refusing formats.
import { config } from './config.js';
import { logger } from './log.js';
import { run } from './util/proc.js';
import { onBlocked, version } from './sources/ytdlp.js';

const log = logger('updater');
const HOUR = 3600_000;

let running = null;
let lastRun = 0;
let lastResult = null;
let timer = null;

export function updaterStatus() {
  return { enabled: Boolean(config.ytdlpUpdateCmd), lastRun, lastResult };
}

/** Run the update command once. Concurrent calls share the same run. */
export function updateYtdlp(reason = 'scheduled') {
  if (!config.ytdlpUpdateCmd) return Promise.resolve(null);
  if (running) return running;
  running = (async () => {
    lastRun = Date.now();
    const before = await version().catch(() => '?');
    log.info(`Updating yt-dlp (${reason}); current version ${before}`);
    try {
      const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
      const args = process.platform === 'win32' ? ['/d', '/s', '/c', config.ytdlpUpdateCmd] : ['-c', config.ytdlpUpdateCmd];
      const res = await run(shell, args, { timeoutMs: 5 * 60_000 });
      const after = await version().catch(() => '?');
      if (res.code !== 0) {
        lastResult = { ok: false, at: Date.now(), version: after, error: (res.stderr.trim() || res.stdout.trim()).split('\n').slice(-3).join(' ') };
        log.warn(`yt-dlp update failed (exit ${res.code}): ${lastResult.error}`);
      } else {
        lastResult = { ok: true, at: Date.now(), version: after, changed: after !== before };
        log.info(after !== before ? `yt-dlp updated ${before} → ${after}` : `yt-dlp is up to date (${after})`);
      }
    } catch (err) {
      lastResult = { ok: false, at: Date.now(), error: err.message };
      log.warn(`yt-dlp update failed: ${err.message}`);
    } finally {
      running = null;
    }
    return lastResult;
  })();
  return running;
}

export function startUpdater() {
  if (!config.ytdlpUpdateCmd) {
    log.info('YTDLP_UPDATE_CMD not set, automatic yt-dlp updates are off.');
    return;
  }
  updateYtdlp('startup');
  const every = Math.max(1, config.ytdlpUpdateHours) * HOUR;
  timer = setInterval(() => updateYtdlp('scheduled'), every);
  timer.unref();
  onBlocked((kind) => {
    if (Date.now() - lastRun < HOUR) return;
    updateYtdlp(`YouTube ${kind === 'format' ? 'refused the audio formats' : 'blocked a request'}`);
  });
}

export function stopUpdater() {
  clearInterval(timer);
}
