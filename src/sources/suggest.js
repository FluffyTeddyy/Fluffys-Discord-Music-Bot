// Search-as-you-type suggestions for /play (YouTube's public suggest endpoint).
import { config } from '../config.js';

const cache = new Map();

export async function suggest(query) {
  const q = String(query || '').trim();
  if (!config.searchSuggestions || q.length < 2 || /^https?:/i.test(q)) return [];
  const key = q.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  try {
    const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&hl=en&q=${encodeURIComponent(q)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return [];
    const j = JSON.parse(await res.text());
    const list = Array.isArray(j?.[1]) ? j[1].filter((s) => typeof s === 'string').slice(0, 10) : [];
    if (cache.size > 500) cache.clear();
    cache.set(key, list);
    return list;
  } catch {
    return [];
  }
}
