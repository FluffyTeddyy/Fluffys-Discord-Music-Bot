// Turns whatever someone typed into /play into tracks.
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getJson, search, entryToTrack, YtdlpError } from './ytdlp.js';
import { parseSpotifyUrl, isSpotifyShortLink, expandShortLink, fetchSpotify } from './spotify.js';
import { rankCandidates, isPlausible } from './match.js';

export class UserError extends Error {}

export function makeTrack(base, requestedBy = null) {
  return {
    id: crypto.randomUUID(),
    title: base.title || 'Unknown title',
    artist: base.artist || '',
    channel: base.channel || '',
    duration: Number(base.duration) || 0,
    url: base.url || '',
    source: base.source || 'url',
    videoId: base.videoId,
    thumbnail: base.thumbnail || '',
    isLive: Boolean(base.isLive),
    // Spotify tracks are matched to a YouTube upload only when they are about to play.
    match: base.match || null,
    autoplay: Boolean(base.autoplay),
    requestedBy: requestedBy ? { id: requestedBy.id, name: requestedBy.name } : null,
    addedAt: Date.now(),
  };
}

export function parseYouTubeUrl(input) {
  let u;
  try {
    u = new URL(input);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^(www\.|m\.)/, '');
  if (host === 'youtu.be') {
    const id = u.pathname.slice(1, 12);
    return /^[\w-]{11}$/.test(id) ? { videoId: id, listId: u.searchParams.get('list') } : null;
  }
  if (!['youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) return null;
  const listId = u.searchParams.get('list');
  let videoId = u.searchParams.get('v');
  const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{11})/);
  if (m) videoId = m[1];
  if (videoId && !/^[\w-]{11}$/.test(videoId)) videoId = null;
  return { videoId, listId, isPlaylistPage: u.pathname === '/playlist' };
}

async function youtubeVideoQuick(videoId) {
  // oEmbed answers in a fraction of a second; the duration is filled in when the audio stream is looked up.
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  try {
    const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(url)}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const j = await res.json();
      return {
        title: j.title,
        artist: j.author_name,
        channel: j.author_name,
        url,
        source: 'youtube',
        videoId,
        thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      };
    }
  } catch {}
  // Not embeddable, private, age-restricted... let yt-dlp have a proper look (and a proper error).
  return entryToTrack(await getJson(url));
}

/** Search YouTube and pick the best-matching upload. */
export async function searchBest(query) {
  let results = await search(query, 6, 'yt');
  if (!results.length) results = await search(query, 4, 'sc');
  if (!results.length) throw new UserError(`Nothing found for **${query}**.`);
  return rankCandidates({ query }, results)[0];
}

/** Find the YouTube upload for a Spotify track (title + artist + length). */
export async function matchMetadata(meta) {
  const firstArtists = String(meta.artist || '').split(', ').slice(0, 2).join(' ');
  const results = await search(`${firstArtists} ${meta.title}`.trim(), 6, 'yt');
  const ranked = rankCandidates(meta, results);
  const best = ranked.find((c) => isPlausible(meta, c)) || ranked[0];
  if (!best) throw new YtdlpError(`no YouTube upload found for ${meta.artist} - ${meta.title}`, 'unavailable');
  return best;
}

/** What a replacement upload should look like when a track fails. */
export function wantedFor(track) {
  if (track.match) return track.match;
  return {
    title: track.title.replace(/\s*[([][^)\]]*[)\]]/g, ' ').trim() || track.title,
    artist: '',
    duration: track.duration,
  };
}

/** Other uploads of the same song (YouTube first, then SoundCloud), best first. */
export async function findAlternates(track, excludeUrls = new Set()) {
  const wanted = wantedFor(track);
  const q = `${wanted.artist ? String(wanted.artist).split(', ')[0] + ' ' : ''}${wanted.title}`;
  const out = [];
  try {
    const yt = rankCandidates(wanted, await search(q, 8, 'yt'));
    out.push(...yt.filter((c) => isPlausible(wanted, c)));
  } catch {}
  try {
    const sc = rankCandidates(wanted, await search(q, 5, 'sc'));
    out.push(...sc.filter((c) => isPlausible(wanted, c) && c.score > 20));
  } catch {}
  return out.filter((c) => !excludeUrls.has(c.url)).slice(0, 4);
}

/**
 * Resolve /play input. Returns { tracks, playlistName? }.
 */
export async function resolve(input, requestedBy) {
  let q = String(input || '').trim();
  if (!q) throw new UserError('Tell me what to play.');
  if (/^<.*>$/.test(q)) q = q.slice(1, -1);
  const limit = config.maxPlaylistTracks;

  if (isSpotifyShortLink(q)) q = await expandShortLink(q);
  const sp = parseSpotifyUrl(q);
  if (sp) {
    const { name, tracks } = await fetchSpotify(sp.type, sp.id);
    if (!tracks.length) throw new UserError('That Spotify link has no playable tracks.');
    return {
      playlistName: sp.type === 'track' ? undefined : name,
      tracks: tracks.slice(0, limit).map((t) =>
        makeTrack(
          {
            ...t,
            source: 'spotify',
            url: t.spotifyId ? `https://open.spotify.com/track/${t.spotifyId}` : '',
            match: { title: t.title, artist: t.artist, duration: t.duration },
          },
          requestedBy,
        ),
      ),
    };
  }

  if (/^https?:\/\//i.test(q)) {
    const yt = parseYouTubeUrl(q);
    if (yt?.videoId) {
      // A watch link that is also part of a mix/playlist: play just the video.
      return { tracks: [makeTrack(await youtubeVideoQuick(yt.videoId), requestedBy)] };
    }
    const isList = Boolean(yt?.listId);
    const target = isList ? `https://www.youtube.com/playlist?list=${yt.listId}` : q;
    const data = await getJson(target, { flat: true, playlist: true, limit, timeoutMs: 90_000 });
    if (Array.isArray(data.entries)) {
      const tracks = data.entries
        .filter((e) => e && (e.url || e.webpage_url) && e.title !== '[Private video]' && e.title !== '[Deleted video]')
        .map(entryToTrack)
        .slice(0, limit)
        .map((t) => makeTrack(t, requestedBy));
      if (!tracks.length) throw new UserError('That playlist is empty or private.');
      return { tracks, playlistName: data.title || 'playlist' };
    }
    return { tracks: [makeTrack(entryToTrack(data), requestedBy)] };
  }

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(q)) throw new UserError('Only http(s) links are supported.');

  return { tracks: [makeTrack(await searchBest(q), requestedBy)] };
}
