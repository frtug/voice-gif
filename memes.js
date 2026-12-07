// Meme images: finds a picture/GIF for each meme in db/reactions (files with "meme": true).
//
// Where images come from, in order:
//   1. "gif" written in the meme's JSON record (your own file or URL) → always wins
//   2. Imgflip's free template list (no key) when the record names an Imgflip template ("imgflip")
//   3. GIF search: GIPHY (GIPHY_API_KEY) or Tenor (TENOR_API_KEY), using the record's "search" text
// Every answer is saved in db/meme-media.json, so each meme is looked up only once, ever.

const fs = require('fs');
const path = require('path');

const CACHE_FILE = path.join(__dirname, 'db', 'meme-media.json');
let cache = {};
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => fs.writeFile(CACHE_FILE, JSON.stringify(cache, null, 1), () => {}), 500);
}

// A provider that rejects its key (400/401/403) is switched off until the server restarts,
// with one clear log line, instead of failing on every meme.
const badKey = { giphy: false, tenor: false };
const giphyKey = () => (badKey.giphy ? '' : process.env.GIPHY_API_KEY || '');
const tenorKey = () => (badKey.tenor ? '' : process.env.TENOR_API_KEY || '');
function keyRejected(provider, status) {
  if (![400, 401, 403].includes(status) || badKey[provider]) return;
  badKey[provider] = true;
  const name = provider === 'giphy' ? 'GIPHY_API_KEY' : 'TENOR_API_KEY';
  console.error(`[memes] ${provider} rejected ${name} (HTTP ${status}). Check the key in .env and restart. Using other sources meanwhile.`);
}
const RATING = process.env.MEME_RATING || 'pg-13'; // stream-safe by default

function providers() {
  return { imgflip: true, giphy: !!giphyKey(), tenor: !!tenorKey() };
}

// ---- Imgflip: top 100 meme templates, no key needed ----
let imgflip = null, imgflipAt = 0;
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
async function imgflipTemplates() {
  if (imgflip && Date.now() - imgflipAt < 24 * 3600e3) return imgflip;
  const r = await fetch('https://api.imgflip.com/get_memes', { signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  imgflip = new Map((j.data?.memes || []).map((m) => [norm(m.name), m.url]));
  imgflipAt = Date.now();
  return imgflip;
}

async function searchGiphy(q, key = giphyKey()) {
  const u = new URL('https://api.giphy.com/v1/gifs/search');
  u.search = new URLSearchParams({ api_key: key, q, limit: '1', rating: RATING, lang: 'en' });
  const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) { keyRejected('giphy', r.status); const e = new Error(`GIPHY ${r.status}`); e.status = r.status; throw e; }
  const g = (await r.json()).data?.[0];
  const im = g?.images || {};
  return (im.downsized_medium || im.fixed_height || im.original || {}).url || '';
}

async function searchTenor(q, key = tenorKey()) {
  const u = new URL('https://tenor.googleapis.com/v2/search');
  u.search = new URLSearchParams({ key, q, limit: '1', media_filter: 'gif,mediumgif',
    contentfilter: RATING === 'g' ? 'high' : 'medium', client_key: 'voice-gif' });
  const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) { keyRejected('tenor', r.status); const e = new Error(`Tenor ${r.status}`); e.status = r.status; throw e; }
  const f = (await r.json()).results?.[0]?.media_formats || {};
  return (f.mediumgif || f.gif || {}).url || '';
}

// meme: { id, search, imgflip } → { url, source } ('' when nothing found / no provider)
// keys: { giphy, tenor } — a user's own keys (hosted app); without them, .env is used.
async function resolve(meme, keys) {
  if (keys) return resolveWithKeys(meme, keys);
  const key = meme.id;
  if (cache[key]?.url) return cache[key];
  let url = '', source = '';
  if (meme.imgflip) {
    try { url = (await imgflipTemplates()).get(norm(meme.imgflip)) || ''; if (url) source = 'imgflip'; } catch {}
  }
  const q = meme.search || meme.name || '';
  if (!url && q && giphyKey()) { try { url = await searchGiphy(q); source = url ? 'giphy' : ''; } catch (e) { if (!badKey.giphy) throw e; } }
  if (!url && q && tenorKey()) { try { url = await searchTenor(q); source = url ? 'tenor' : ''; } catch (e) { if (!badKey.tenor) throw e; } }
  if (!url && !giphyKey() && !tenorKey()) return { url: '', source: '', reason: 'no-key' };
  const out = { url, source, q, at: new Date().toISOString() };
  cache[key] = out; // also remember "nothing found", so we don't search again
  save();
  return out;
}

// Hosted app: Imgflip, then the user's own GIPHY / Tenor key. Not written to the cache file.
async function resolveWithKeys(meme, { giphy = '', tenor = '' }) {
  if (cache[meme.id]?.url) return cache[meme.id];
  let url = '', source = '';
  if (meme.imgflip) {
    try { url = (await imgflipTemplates()).get(norm(meme.imgflip)) || ''; if (url) source = 'imgflip'; } catch {}
  }
  const q = meme.search || '';
  if (!url && q && giphy) { try { url = await searchGiphy(q, giphy); source = url ? 'giphy' : ''; } catch {} }
  if (!url && q && tenor) { try { url = await searchTenor(q, tenor); source = url ? 'tenor' : ''; } catch {} }
  return { url, source };
}

function cached(id) { return cache[id]?.url || ''; }
function setManual(id, url) { cache[id] = { url, source: 'manual', at: new Date().toISOString() }; save(); }

// ---- background "find images for all memes" ----
// GIPHY's free (beta) key allows ~100 searches/hour, so we go slowly by default.
const job = { running: false, done: 0, total: 0, found: 0, error: '' };
async function prefetch(memes) {
  if (job.running) return job;
  const todo = memes.filter((m) => !cache[m.id]);
  Object.assign(job, { running: true, done: 0, total: todo.length, found: 0, error: '' });
  const delay = Number(process.env.MEME_PREFETCH_DELAY_MS) || (giphyKey() ? 36000 : 1200);
  (async () => {
    for (const m of todo) {
      if (!job.running) break;
      try {
        const r = await resolve(m);
        if (r.reason === 'no-key' && !m.imgflip) { job.done++; continue; }
        if (r.url) job.found++;
      } catch (e) {
        job.error = e.message;
        if (e.status === 429) { await new Promise((r) => setTimeout(r, 15 * 60e3)); }
      }
      job.done++;
      // Imgflip-only lookups are free and instant; only searches are throttled.
      if (!m.imgflip || !cache[m.id]?.url) await new Promise((r) => setTimeout(r, giphyKey() || tenorKey() ? delay : 0));
    }
    job.running = false;
  })();
  return job;
}
function stopPrefetch() { job.running = false; return job; }

function status() {
  const urls = Object.values(cache).filter((c) => c.url).length;
  return { providers: providers(), rejected: { ...badKey }, cached: urls, job: { ...job } };
}

module.exports = { resolve, cached, setManual, prefetch, stopPrefetch, status };
