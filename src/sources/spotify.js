// Reads Spotify tracks, albums, playlists and artists (top tracks) from Spotify's public
// embed pages, so no Spotify developer account is needed. Audio itself comes from YouTube.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

const URL_RE =
  /^(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:embed\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{10,40})/i;
const URI_RE = /^spotify:(track|album|playlist|artist):([A-Za-z0-9]{10,40})$/i;

export function parseSpotifyUrl(input) {
  const s = String(input).trim();
  const m = s.match(URL_RE) || s.match(URI_RE);
  return m ? { type: m[1].toLowerCase(), id: m[2] } : null;
}

export const isSpotifyShortLink = (s) => /^https?:\/\/(spotify\.link|spoti\.fi)\//i.test(String(s).trim());

/** Follow a spotify.link / spoti.fi short link to the open.spotify.com URL. */
export async function expandShortLink(url) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(15000) });
  if (parseSpotifyUrl(res.url)) return res.url;
  const html = await res.text();
  const m = html.match(/https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(?:track|album|playlist|artist)\/[A-Za-z0-9]+/);
  if (!m) throw new Error('could not follow the Spotify short link');
  return m[0];
}

/** Pull the embed page's JSON entity out of its HTML. Exported for tests. */
export function parseEmbedHtml(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Spotify page format changed (no data found)');
  const data = JSON.parse(m[1]);
  const entity = data?.props?.pageProps?.state?.data?.entity;
  if (!entity) throw new Error('Spotify item not found (private or removed?)');
  return entity;
}

const pickCover = (entity) => {
  const sources = entity?.coverArt?.sources || entity?.visualIdentity?.image || [];
  const best = [...sources].sort((a, b) => (b.width || 0) - (a.width || 0))[0];
  return best?.url || '';
};

/** Turn an embed entity into { name, tracks[] } with plain metadata (title, artists, duration in s). */
export function entityToTracks(type, entity) {
  const cover = pickCover(entity);
  if (type === 'track') {
    const artists = (entity.artists || []).map((a) => a.name).filter(Boolean);
    return {
      name: entity.name || entity.title,
      tracks: [
        {
          title: entity.name || entity.title || 'Unknown title',
          artist: artists.join(', '),
          duration: Math.round((entity.duration || 0) / 1000),
          spotifyId: (entity.uri || '').split(':').pop() || entity.id,
          thumbnail: cover,
        },
      ],
    };
  }
  const list = entity.trackList || [];
  return {
    name: entity.name || entity.title || 'Spotify list',
    tracks: list
      .filter((t) => t && t.title && t.isPlayable !== false)
      .map((t) => ({
        title: t.title,
        artist: (t.subtitle || '').replace(/ /g, ' '),
        duration: Math.round((t.duration || 0) / 1000),
        spotifyId: (t.uri || '').split(':').pop(),
        thumbnail: cover,
      })),
  };
}

export async function fetchSpotify(type, id) {
  const res = await fetch(`https://open.spotify.com/embed/${type}/${id}`, {
    headers: { 'User-Agent': UA, 'Accept-Language': 'en' },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404) throw new Error('Spotify item not found');
  if (!res.ok) throw new Error(`Spotify answered HTTP ${res.status}`);
  return entityToTracks(type, parseEmbedHtml(await res.text()));
}
