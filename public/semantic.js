// Meaning match: understands WHAT you said, not just exact words.
//
// A small sentence-embedding model (all-MiniLM-L6-v2, ~23 MB, quantized) turns each sentence into a
// 384-number "meaning vector"; similar meanings give similar vectors, so "thanks for watching, see
// you tomorrow" lands close to the "goodbye" examples even though no keyword matched.
//
// Speed:
//  - The model runs in a Web Worker (semantic-worker.js), so indexing ~1,300 reactions never
//    blocks speech recognition or keyword matching on the page.
//  - Every example's vector is saved in IndexedDB, so after the first run the index loads in
//    well under a second instead of ~20 s. Only new/edited examples are computed again.
//  - Matching one spoken sentence: ~5–15 ms.

const MODEL_KEY = 'all-MiniLM-L6-v2/q8';
let worker = null, ready = false, nextId = 1;
const pending = new Map();
const vecCache = new Map(); // text -> Float32Array
let index = [];             // [{ trigger, texts, vecs }]

export const isReady = () => ready;

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ ...msg, id }, transfer || []);
  });
}

export async function load(onProgress = () => {}) {
  if (ready) return;
  worker = new Worker(new URL('./semantic-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    if (data.type === 'progress') return onProgress(data.pct);
    const p = pending.get(data.id);
    if (!p) return;
    pending.delete(data.id);
    data.ok ? p.resolve(data) : p.reject(new Error(data.error));
  };
  await call({ type: 'load' });
  ready = true;
}

async function embed(texts) {
  const r = await call({ type: 'embed', texts });
  const out = [];
  for (let i = 0; i < texts.length; i++) out.push(r.flat.slice(i * r.dim, (i + 1) * r.dim));
  return out;
}

// ---------- IndexedDB vector cache ----------
let dbp = null;
function db() {
  dbp ||= new Promise((resolve) => {
    try {
      const req = indexedDB.open('voice-gif-meaning', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('vec');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
  return dbp;
}
async function idbGetMany(keys) {
  const d = await db();
  if (!d) return [];
  return new Promise((resolve) => {
    const out = new Array(keys.length);
    try {
      const st = d.transaction('vec').objectStore('vec');
      let left = keys.length;
      if (!left) return resolve(out);
      keys.forEach((k, i) => {
        const r = st.get(MODEL_KEY + '|' + k);
        r.onsuccess = () => { out[i] = r.result; if (!--left) resolve(out); };
        r.onerror = () => { if (!--left) resolve(out); };
      });
    } catch { resolve(out); }
  });
}
async function idbPutMany(entries) {
  const d = await db();
  if (!d || !entries.length) return;
  try {
    const tx = d.transaction('vec', 'readwrite');
    const st = tx.objectStore('vec');
    for (const [k, v] of entries) st.put(v, MODEL_KEY + '|' + k);
  } catch {}
}

async function embedCached(texts) {
  let missing = [...new Set(texts.filter((t) => !vecCache.has(t)))];
  if (missing.length) {
    const stored = await idbGetMany(missing);
    missing.forEach((t, i) => { if (stored[i]) vecCache.set(t, stored[i]); });
    missing = missing.filter((t) => !vecCache.has(t));
  }
  for (let i = 0; i < missing.length; i += 64) {
    const batch = missing.slice(i, i + 64);
    const vecs = await embed(batch);
    batch.forEach((t, j) => vecCache.set(t, vecs[j]));
    idbPutMany(batch.map((t, j) => [t, vecs[j]]));
  }
  return texts.map((t) => vecCache.get(t));
}

// What each trigger "means": its example sentences, keywords and caption.
export async function setTriggers(triggers) {
  const items = [];
  for (const trigger of triggers) {
    const texts = [...new Set(
      (trigger.meme
        ? [...(trigger.examples || []), trigger.name, trigger.caption, ...trigger.keywords.slice(0, 3)]
        : [...(trigger.examples || []), ...trigger.keywords, trigger.caption])
        .filter(Boolean).map((s) => s.toLowerCase().trim()).filter((s) => s.length > 1),
    )].slice(0, 14);
    if (texts.length) items.push({ trigger, texts });
  }
  const all = await embedCached(items.flatMap((x) => x.texts)); // one pass: cache lookup + batches
  let o = 0;
  index = items.map(({ trigger, texts }) => ({ trigger, texts, vecs: all.slice(o, (o += texts.length)) }));
  return index.length;
}

// Best matching trigger for a spoken sentence: { trigger, score (0..1), example, top }
// `top` = the 30 closest reactions, used as the shortlist for the cloud AI.
export async function bestMatch(text, topN = 30) {
  if (!ready || !index.length) return null;
  const [v] = await embed([text.toLowerCase()]);
  const scored = [];
  for (const item of index) {
    let bestS = -1, bestK = 0;
    for (let k = 0; k < item.vecs.length; k++) {
      const u = item.vecs[k];
      let s = 0;
      for (let i = 0; i < u.length; i++) s += u[i] * v[i];
      if (s > bestS) { bestS = s; bestK = k; }
    }
    scored.push({ trigger: item.trigger, score: bestS, example: item.texts[bestK] });
  }
  scored.sort((a, b) => b.score - a.score);
  return { ...scored[0], ranked: scored.slice(0, topN), top: scored.slice(0, topN).map((x) => x.trigger) };
}
