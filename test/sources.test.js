import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSpotifyUrl, isSpotifyShortLink, parseEmbedHtml, entityToTracks } from '../src/sources/spotify.js';

test('parseSpotifyUrl handles links, intl links, embeds and URIs', () => {
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=abc'), {
    type: 'track',
    id: '4cOdK2wGLETKBW3PvgPWqT',
  });
  assert.deepEqual(parseSpotifyUrl('https://open.spotify.com/intl-de/album/1DFixLWuPkv3KT3TnV35m3'), {
    type: 'album',
    id: '1DFixLWuPkv3KT3TnV35m3',
  });
  assert.deepEqual(parseSpotifyUrl('spotify:playlist:37i9dQZF1DXcBWIGoYBM5M'), {
    type: 'playlist',
    id: '37i9dQZF1DXcBWIGoYBM5M',
  });
  assert.equal(parseSpotifyUrl('https://example.com/track/4cOdK2wGLETKBW3PvgPWqT'), null);
  assert.ok(isSpotifyShortLink('https://spotify.link/AbCdEf'));
});

const page = (entity) =>
  `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { state: { data: { entity } } } },
  })}</script></html>`;

test('embed track page → one track with artists and seconds', () => {
  const entity = parseEmbedHtml(
    page({ name: 'Song', uri: 'spotify:track:abcdefghijkl', artists: [{ name: 'A' }, { name: 'B' }], duration: 201500 }),
  );
  const { tracks } = entityToTracks('track', entity);
  assert.deepEqual(tracks[0], { title: 'Song', artist: 'A, B', duration: 202, spotifyId: 'abcdefghijkl', thumbnail: '' });
});

test('embed playlist page → list, skipping unplayable tracks', () => {
  const entity = parseEmbedHtml(
    page({
      name: 'Mix',
      coverArt: { sources: [{ url: 'small', width: 64 }, { url: 'big', width: 640 }] },
      trackList: [
        { uri: 'spotify:track:one111111111', title: 'One', subtitle: 'X', duration: 60000 },
        { uri: 'spotify:track:two222222222', title: 'Two', subtitle: 'Y', duration: 1000, isPlayable: false },
      ],
    }),
  );
  const res = entityToTracks('playlist', entity);
  assert.equal(res.name, 'Mix');
  assert.equal(res.tracks.length, 1);
  assert.equal(res.tracks[0].thumbnail, 'big');
  assert.equal(res.tracks[0].duration, 60);
});

test('parseEmbedHtml fails clearly on a changed page', () => {
  assert.throws(() => parseEmbedHtml('<html></html>'), /format changed/);
});
