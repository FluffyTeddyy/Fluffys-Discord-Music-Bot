import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, cleanTitle, rankCandidates, isPlausible } from '../src/sources/match.js';

test('normalize strips accents, punctuation and case', () => {
  assert.equal(normalize('Beyoncé – Halo!'), 'beyonce halo');
  assert.equal(normalize("Don't Stop Me Now"), 'dont stop me now');
  assert.equal(normalize('Simon & Garfunkel'), 'simon and garfunkel');
});

test('cleanTitle drops feat. and remaster suffixes', () => {
  assert.equal(cleanTitle('Get Lucky (feat. Pharrell Williams)'), 'Get Lucky');
  assert.equal(cleanTitle('Bohemian Rhapsody - Remastered 2011'), 'Bohemian Rhapsody');
  assert.equal(cleanTitle('Song - Radio Edit'), 'Song');
});

test('prefers the studio version over live, sped up and 10 hour uploads', () => {
  const wanted = { title: 'Blinding Lights', artist: 'The Weeknd', duration: 200 };
  const cands = [
    { title: 'The Weeknd - Blinding Lights (Live at the Grammys)', channel: 'Grammys', duration: 260 },
    { title: 'Blinding Lights (sped up)', channel: 'speedy', duration: 160 },
    { title: 'Blinding Lights 10 hours', channel: 'loops', duration: 36000 },
    { title: 'Blinding Lights', channel: 'The Weeknd - Topic', duration: 201 },
    { title: 'The Weeknd - Blinding Lights (Official Video)', channel: 'TheWeekndVEVO', duration: 262 },
  ];
  const ranked = rankCandidates(wanted, cands);
  assert.equal(ranked[0].channel, 'The Weeknd - Topic');
  assert.ok(ranked.at(-1).title.match(/sped up|10 hours|Live/));
});

test('a requested variant is not penalised', () => {
  const wanted = { query: 'blinding lights sped up' };
  const ranked = rankCandidates(wanted, [
    { title: 'Blinding Lights (Official Audio)', channel: 'The Weeknd', duration: 200 },
    { title: 'Blinding Lights (sped up)', channel: 'speedy', duration: 160 },
  ]);
  assert.match(ranked[0].title, /sped up/);
});

test('isPlausible rejects other songs and wrong lengths', () => {
  const wanted = { title: 'Mr. Brightside', artist: 'The Killers', duration: 222 };
  assert.ok(isPlausible(wanted, { title: 'The Killers - Mr. Brightside', duration: 224 }));
  assert.ok(!isPlausible(wanted, { title: 'The Killers - Somebody Told Me', duration: 197 }));
  assert.ok(!isPlausible(wanted, { title: 'Mr. Brightside (1 hour)', duration: 3600 }));
});
