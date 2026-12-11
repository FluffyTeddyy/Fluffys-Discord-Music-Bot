// Picks the right upload for a song: the original studio version, not a live cut,
// a cover, a sped-up edit, a 10-hour loop or a reaction video.

const STOP = new Set([
  'the', 'a', 'an', 'and', 'of', 'to', 'in', 'on', 'for', 'with', 'by', 'ft', 'feat', 'featuring',
  'official', 'video', 'audio', 'music', 'lyrics', 'lyric', 'hd', 'hq', '4k', 'mv', 'remastered', 'remaster',
  'version', 'original', 'visualizer', 'topic', 'x', 'vs',
]);

// Words that mean "a different version of the song". Penalised unless the request asks for them.
const VARIANTS = [
  'live', 'cover', 'remix', 'sped up', 'speed up', 'slowed', 'reverb', 'nightcore', '8d', 'karaoke',
  'instrumental', 'reaction', 'reacts', 'tutorial', 'lesson', 'how to play', 'hour', 'hours', 'loop',
  'bass boosted', 'acoustic', 'piano', 'guitar', 'drum', 'mashup', 'parody', 'concert', 'session',
  'extended', 'clean', 'chipmunk', 'daycore', 'tiktok', 'shorts', 'fan made', 'teaser', 'trailer', 'snippet',
  'demo', 'unplugged', 'remake', 'edit', 'vip', 'bootleg', 'flip', 'perform', 'performance', 'rehearsal',
];

export function normalize(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export const tokens = (s) => normalize(s).split(' ').filter((t) => t && !STOP.has(t));

const has = (text, phrase) => new RegExp(`(^| )${phrase.replace(/ /g, ' ')}( |$)`).test(text);

/** Remove "(feat. X)", "- Remastered 2011" etc. from a title so it compares cleanly. */
export function cleanTitle(title) {
  return String(title || '')
    .replace(/\s*[([](?:feat|ft|with)\.?\s[^)\]]*[)\]]/gi, '')
    .replace(/\s+-\s+(?:\d{4}\s+)?remaster(?:ed)?(?:\s+\d{4})?.*$/i, '')
    .replace(/\s+-\s+(?:single|radio|album)\s+(?:version|edit)$/i, '')
    .trim();
}

/**
 * Score a candidate upload against what we want. Higher is better.
 * wanted: { title, artist?, duration? (s), query? }  candidate: { title, channel, duration, rank }
 */
export function scoreCandidate(wanted, cand, rank = 0) {
  const wantTitle = cleanTitle(wanted.title || wanted.query || '');
  const wantText = normalize(`${wanted.title || ''} ${wanted.artist || ''} ${wanted.query || ''}`);
  const candTitle = normalize(cand.title);
  const candChannel = normalize(cand.channel || cand.artist || '');
  const candAll = new Set(tokens(`${cand.title} ${cand.channel || cand.artist || ''}`));

  let score = 0;

  const tt = tokens(wantTitle);
  if (tt.length) {
    const hit = tt.filter((t) => candAll.has(t)).length / tt.length;
    score += hit * 40;
    if (hit < 0.5) score -= 25;
  }

  const firstArtist = String(wanted.artist || '').split(/,|&| x | feat\.? /i)[0];
  const at = tokens(firstArtist);
  if (at.length) {
    const hit = at.filter((t) => candAll.has(t)).length / at.length;
    score += hit * 25;
    if (hit === 0) score -= 10;
    if (candChannel.replace(/ topic$/, '').replace(/ /g, '') === normalize(firstArtist).replace(/ /g, '')) score += 8;
  }

  if (/ topic$/.test(candChannel)) score += 12; // YouTube Music "Artist - Topic" = official audio
  if (has(candTitle, 'official audio')) score += 6;
  else if (has(candTitle, 'official music video') || has(candTitle, 'official video')) score += 2;
  if (/\bvevo\b/.test(candChannel)) score += 3;

  for (const v of VARIANTS) {
    if (has(candTitle, v) && !has(wantText, v)) score -= v === 'edit' || v === 'clean' ? 8 : 25;
  }

  const wd = Number(wanted.duration) || 0;
  const cd = Number(cand.duration) || 0;
  if (wd && cd) {
    const diff = Math.abs(wd - cd);
    if (diff <= 3) score += 20;
    else if (diff <= 8) score += 14;
    else if (diff <= 20) score += 6;
    else if (diff <= 60) score -= 4;
    else score -= 20;
  } else if (cd > 20 * 60 && !/(mix|album|hour|set|podcast|live)/.test(wantText)) {
    score -= 15;
  }

  score -= rank * (wanted.artist ? 1.5 : 4);
  return score;
}

/** Sort candidates by score (best first) and attach the score. */
export function rankCandidates(wanted, candidates) {
  return candidates
    .map((c, i) => ({ ...c, score: scoreCandidate(wanted, c, i) }))
    .sort((a, b) => b.score - a.score);
}

/** Is this candidate plausibly the same song? Used to accept fallback uploads. */
export function isPlausible(wanted, cand) {
  const tt = tokens(cleanTitle(wanted.title || wanted.query || ''));
  if (!tt.length) return true;
  const candAll = new Set(tokens(`${cand.title} ${cand.channel || cand.artist || ''}`));
  const hit = tt.filter((t) => candAll.has(t)).length / tt.length;
  if (hit < 0.6) return false;
  const wd = Number(wanted.duration) || 0;
  const cd = Number(cand.duration) || 0;
  if (wd && cd && Math.abs(wd - cd) > Math.max(30, wd * 0.25)) return false;
  return true;
}
