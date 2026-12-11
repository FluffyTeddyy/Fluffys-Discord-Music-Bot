// Autoplay / radio: when the queue runs out, keep playing songs related to what people asked for.
// Uses YouTube Music's "radio" mix for a song (the same list the YouTube Music app plays).
import { getJson, entryToTrack } from '../sources/ytdlp.js';
import { normalize } from '../sources/match.js';
import { logger } from '../log.js';

const log = logger('autoplay');

const MIN_SECONDS = 60;
const MAX_SECONDS = 15 * 60;
const JUNK = /\b(1|2|3|10)\s*hours?\b|full album|compilation|nonstop|non-stop|playlist|mix 20\d\d|megamix|\blive stream\b|\bslowed\b|sped up|nightcore|8d audio|reaction|karaoke|instrumental version/i;

async function fetchMix(videoId) {
  const targets = [
    `https://music.youtube.com/watch?v=${videoId}&list=RDAMVM${videoId}`,
    `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`,
  ];
  for (const target of targets) {
    try {
      const data = await getJson(target, { flat: true, playlist: true, limit: 30, timeoutMs: 40_000 });
      const tracks = (data.entries || []).filter((e) => e && e.id).map(entryToTrack);
      if (tracks.length > 1) return tracks.filter((t) => t.videoId !== videoId);
    } catch (err) {
      log.warn(`mix for ${videoId} failed: ${err.message}`);
    }
  }
  return [];
}

// A rough "same song" key so the radio doesn't play a second upload of something it just played.
function songKey(t) {
  return normalize(String(t.title || '').replace(/\s*[([][^)\]]*[)\]]/g, ' ').replace(/\s+-\s+topic$/i, '')).slice(0, 40);
}

export class Autoplay {
  constructor() {
    this.seedId = null;
    this.pool = [];
    this.usedSeeds = new Set();
    this.skipped = new Set(); // autoplay songs someone skipped quickly: never suggest again this session
  }

  reset() {
    this.seedId = null;
    this.pool = [];
    this.usedSeeds.clear();
  }

  noteSkip(track) {
    if (track?.autoplay && track.videoId) this.skipped.add(track.videoId);
  }

  /**
   * Pick the next radio song. `recent` is everything played/queued recently (tracks).
   * Seeds from the last song a person asked for; when that mix runs dry, from the latest radio song.
   */
  async next(recent) {
    const withId = recent.filter((t) => t?.videoId);
    const userSeed = withId.find((t) => !t.autoplay);
    const seed = userSeed?.videoId || withId[0]?.videoId;
    if (!seed) return null;

    if (seed !== this.seedId) {
      this.seedId = seed;
      this.pool = [];
      this.usedSeeds.clear();
    }

    const recentIds = new Set(withId.map((t) => t.videoId));
    const recentKeys = new Set(recent.map(songKey));
    const ok = (t) =>
      t.videoId &&
      !recentIds.has(t.videoId) &&
      !this.skipped.has(t.videoId) &&
      !recentKeys.has(songKey(t)) &&
      !t.isLive &&
      (!t.duration || (t.duration >= MIN_SECONDS && t.duration <= MAX_SECONDS)) &&
      !JUNK.test(t.title);

    for (let attempt = 0; attempt < 3; attempt++) {
      this.pool = this.pool.filter(ok);
      if (this.pool.length) {
        // Mixes are already ordered by relevance; a little randomness keeps repeats of the same seed fresh.
        const i = Math.floor(Math.random() * Math.min(3, this.pool.length));
        return this.pool.splice(i, 1)[0];
      }
      // Refill: first from the seed itself, then from recent songs not used as a seed yet.
      const nextSeed = [seed, ...withId.map((t) => t.videoId)].find((id) => !this.usedSeeds.has(id));
      if (!nextSeed) {
        this.usedSeeds.clear();
        continue;
      }
      this.usedSeeds.add(nextSeed);
      this.pool = await fetchMix(nextSeed);
      log.debug(`mix from ${nextSeed}: ${this.pool.length} songs`);
    }
    return null;
  }
}
