// Control page: runs in Chrome/Edge. Listens to the mic, decides what the overlay shows,
// and pushes that state to the OBS overlay. On the web, app/backend.js answers the /api/* calls
// below (Supabase, Vercel functions); with the desktop app, server.js does.
//
// Two signals, combined:
//  1. Volume (Web Audio, ~60fps)  -> idle vs talking. Instant, no network.
//  2. Speech -> text -> keyword triggers. Two engines (config.sttEngine):
//     - Chrome's Web Speech API: interim results arrive word-by-word, so a keyword fires
//       ~200-500ms after you say it. Free, instant, but often mishears.
//     - Groq Whisper (whisper-large-v3): each spoken phrase is recorded and sent through the
//       local server. Much more accurate; text arrives ~0.5-1s after you pause.
//     "hybrid" runs both: Chrome for instant keywords, Whisper to catch what Chrome missed
//     and to feed the meaning match with accurate sentences.

const $ = (s) => document.querySelector(s);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

let config = null;
let listening = false;
let rec = null;
let recSession = 0;
let audioCtx = null, analyser = null, micStream = null;

let lastLoud = 0;
let talking = false;
let activeTrigger = null;
let triggerTimer = null;
let seq = 0;
let lastSentKey = '';

let library = [];              // categories from db/reactions/*.json
let triggers = [];             // effective list: library reactions + your triggers (merged)
let lastAnyFireAt = -1e9;      // for the library's global cooldown
let lastMemeAt = -1e9;         // memes have their own, longer cooldown
let sem = null;                // semantic.js module once loaded
let semReady = false;
const keywordHitKeys = new Set(); // results where a keyword already fired (skip meaning match)

const gifLen = new Map();      // src -> full play length in ms (from server)
const firedCounts = new Map(); // "session:resultIndex" -> { triggerId: count already fired }
const lastFiredAt = new Map(); // triggerId -> timestamp (cooldown)

// ---------- config ----------
async function loadConfig() {
  config = await (await fetch('/api/config')).json();
  if (!config || typeof config !== 'object' || config.error) config = {}; // never stop here: defaults below
  config.triggers = Array.isArray(config.triggers) ? config.triggers : [];
  config.volumeThreshold ||= 0.01;
  config.lang ||= 'en-US';
  config.triggers.forEach((t, i) => { t.id ||= `t${Date.now()}${i}`; });
  const loadError = window.VoiceGifApp?.loadError?.();
  if (loadError) logEvent(`⚠ ${loadError}`);
  config.fit ||= 'contain';
  $('#threshold').value = config.volumeThreshold;
  $('#lang').value = config.lang;
  $('#fit').value = config.fit;
  config.transition ||= 'pop';
  config.transitionMs ||= 220;
  $('#transition').value = config.transition;
  $('#transitionMs').value = config.transitionMs;
  $('#transitionMsVal').textContent = config.transitionMs + ' ms';
  config.useLibrary ??= true;
  config.semanticMatch ??= true;
  config.semanticThreshold ||= 0.6;
  config.accuracyMode ||= 'precise';
  // What your voice controls. New accounts start with map commands only (Settings → General).
  config.features = { ...FEATURE_DEFAULTS, ...(config.features || {}) };
  renderFeatures();
  config.speakCommands ??= false;
  $('#speakCommands').checked = config.speakCommands;
  loadRealm();
  config.aloneOnly ??= DEFAULT_ALONE;
  $('#aloneOnly').value = config.aloneOnly.join(', ');
  $('#accuracyMode').value = config.accuracyMode;
  config.showCaptions ??= true;
  config.showChatPrompts ??= true;
  $('#showChatPrompts').checked = config.showChatPrompts;
  config.globalCooldownMs ??= 1500;
  config.memeCooldownMs ??= 8000;
  config.showEmojiBadge ??= true;
  $('#memeCooldown').value = config.memeCooldownMs / 1000;
  $('#memeCooldownVal').textContent = config.memeCooldownMs / 1000 + ' s';
  $('#showEmojiBadge').checked = config.showEmojiBadge;
  checkMemeStatus();
  config.disabledCategories ||= [];
  config.sttEngine ||= 'hybrid';            // browser | hybrid | groq
  config.whisperModel ||= '';                // empty = server default (whisper-large-v3)
  config.whisperBackend ||= 'auto';          // groq | local | auto
  config.localWhisperModel ||= 'onnx-community/whisper-tiny.en';
  config.groqMaxPerMin ??= 18;               // stay under Groq's 20 requests/minute
  $('#whisperBackend').value = config.whisperBackend;
  $('#localModel').value = config.localWhisperModel;
  $('#sttEngine').value = config.sttEngine;
  checkWhisperStatus();
  config.claudeMode ||= 'off';               // off | unsure | always (cloud AI, any provider)
  config.claudeMinScore ??= 0.35;            // "unsure" = local AI score between this and the threshold
  config.aiProvider ||= 'claude';            // claude | gemini | nvidia | custom
  config.aiModels ||= { claude: config.claudeModel || '' };
  $('#claudeMode').value = config.claudeMode;
  $('#aiProvider').value = config.aiProvider;
  checkClaudeStatus();
  $('#useLibrary').checked = config.useLibrary;
  $('#semanticMatch').checked = config.semanticMatch;
  $('#showCaptions').checked = config.showCaptions;
  $('#semThreshold').value = config.semanticThreshold;
  $('#semThresholdVal').textContent = Number(config.semanticThreshold).toFixed(2);
  config.triggers.forEach((t) => fetchGifLen(t.gif));
  updateThresholdUI();
  renderEditor();
  await loadLibrary();
  sendState(true);
  if (config.semanticMatch) loadSemantic();
}

// ---------- reaction library (db/reactions/*.json) ----------
async function loadLibrary() {
  try { library = await (await fetch('/api/library')).json(); } catch { library = []; }
  buildTriggers();
  checkMemeStatus();
}

// Combine library + your triggers into one list used for matching.
// A library reaction that shares a keyword with one of your triggers is merged INTO yours
// (your GIF wins; you gain its extra keywords, aliases, examples and caption).
const DEFAULT_ALONE = ['chat', 'comment', 'mind', 'run', 'running', 'fast', 'love', 'win', 'cry', 'crying', 'hide', 'hiding'];
const ALONE_MAX = 3; // "said alone" = a finished phrase of at most 3 words
// ---------- voice features (Settings → General) ----------
const FEATURE_DEFAULTS = { map: true, chase: false, streak: false, festive: false, emojis: false, memes: false };
const COMMAND_FEATURES = ['map', 'chase', 'streak', 'festive'];
const commandsOn = () => COMMAND_FEATURES.some((f) => config.features?.[f]);
// Memes search Tenor / GIPHY with your own key, so they need one saved (Settings → Advanced).
const hasMemeKey = () => { const k = window.VoiceGifApp?.secrets?.() || {}; return !window.VoiceGifApp || !!(k.tenor || k.giphy); };
const memesOn = () => !!config.features?.memes && hasMemeKey();
const categoryOn = (cat) => (cat.meme ? memesOn() : !!config.features?.emojis);
function renderFeatures() {
  if (!config?.features) return;
  for (const cb of document.querySelectorAll('[data-feature]')) {
    const f = cb.dataset.feature;
    cb.checked = f === 'memes' ? memesOn() : !!config.features[f];
    if (f === 'memes') cb.disabled = !hasMemeKey();
  }
  const hint = $('#memeKeyHint');
  if (hint) hint.hidden = hasMemeKey();
}
for (const cb of document.querySelectorAll('[data-feature]')) {
  cb.onchange = () => {
    config.features[cb.dataset.feature] = cb.checked;
    saveConfig();
    buildTriggers();
    renderLibrary();
    loadRealm();
  };
}
window.refreshFeatures = () => { renderFeatures(); if (config?.features) { buildTriggers(); loadRealm(); } };

let aloneSet = new Set();
function buildTriggers() {
  aloneSet = new Set((config.aloneOnly || []).map((w) => tokens(w).join(' ')).filter(Boolean));
  const custom = config.triggers.map((t) => ({
    ...t, source: 'custom', keywords: [...t.keywords], examples: [...(t.examples || [])],
  }));
  const byKeyword = new Map();
  for (const c of custom) for (const k of c.keywords) byKeyword.set(phraseKey(k), c);

  const lib = [];
  for (const cat of library) {
    const enabled = config.useLibrary && categoryOn(cat) && !config.disabledCategories.includes(cat.category);
    for (const r of cat.reactions) {
      r._mergedInto = null;
      if (!enabled) continue;
      const words = [...(r.keywords || []), ...(r.aliases || [])];
      // Quick replies ("yes", "wait") never merge into your triggers: they'd lose the short-only guard.
      const owner = cat.short || r.short ? null : words.map((k) => byKeyword.get(phraseKey(k))).find(Boolean);
      if (owner) {
        r._mergedInto = owner.id;
        owner.keywords = [...new Set([...owner.keywords, ...words])];
        owner.examples.push(...(r.examples || []));
        owner.caption ||= r.caption;
        owner.chat ||= r.chat;
        continue;
      }
      lib.push({
        id: `${cat.category}.${r.id}`, source: 'library', category: cat.category, game: !!cat.game,
        short: !!(cat.short || r.short),
        meme: !!cat.meme, name: r.name || '', search: r.search || r.name || '', imgflip: r.imgflip || '',
        keywords: words, examples: r.examples || [], caption: r.caption || '', chat: r.chat || '',
        gif: r.gif || '', fallback: r.emoji || '✨',
        durationMs: r.durationMs ?? (cat.meme ? 4500 : r.gif ? 0 : 2500),
      });
    }
  }
  triggers = [...lib, ...custom];
  for (const t of triggers) {
    t._seqs = t.keywords.map(tokens).filter((s) => s.length);
    // Your everyday single words ("chat", "run", "love"…) only count when said on their own,
    // e.g. "chat!" or "run run run", not "let me read the chat".
    t._alone = new Set(t.source === 'custom'
      ? t._seqs.filter((q) => q.length === 1 && aloneSet.has(q[0])).map((q) => q.join(' ')) : []);
    if (t.gif && !t.meme) fetchGifLen(t.gif); // memes: fixed time, no need to download 1000 GIFs
  }
  renderLibrary();
  scheduleSemanticIndex();
}
let rebuildTimer = null;
function scheduleRebuild() { clearTimeout(rebuildTimer); rebuildTimer = setTimeout(buildTriggers, 500); }

// ---------- meaning match (semantic.js) ----------
async function loadSemantic() {
  if (sem) return;
  setSem('AI: loading…', 'warn');
  try {
    sem = await import('./semantic.js');
    await sem.load((pct) => setSem(`AI: downloading model ${pct}%`, 'warn'));
    semReady = true;
    scheduleSemanticIndex(0);
  } catch (err) {
    sem = null;
    setSem('AI: failed to load (offline?)', 'bad');
    logEvent('meaning match failed to load: ' + err.message);
  }
}
let semIndexTimer = null;
function scheduleSemanticIndex(delay = 800) {
  if (!semReady) return;
  clearTimeout(semIndexTimer);
  semIndexTimer = setTimeout(async () => {
    setSem('AI: indexing…', 'warn');
    const t0 = performance.now();
    const n = await sem.setTriggers(triggers.filter((t) => !t.short)); // quick replies are exact-word only
    setSem(`AI: ready (${n} reactions)`, 'on');
    console.log(`meaning index built for ${n} triggers in ${Math.round(performance.now() - t0)} ms`);
  }, delay);
}
async function checkMeaning(text) {
  rememberSentence(text);
  if (text.trim().split(/\s+/).length < 3) return; // too short to mean much
  let m = null;
  if (config.semanticMatch && semReady) {
    const t0 = performance.now();
    m = await sem.bestMatch(text);
    if (m) {
      const ms = Math.round(performance.now() - t0);
      // Each reaction needs to clear its own bar: memes need a closer match than normal reactions.
      const pick = (m.ranked || [m]).find((x) => x.score >= meaningBar(x.trigger));
      const bar = meaningBar(m.trigger);
      $('#lastMeaning').textContent = pick
        ? `“${text.trim()}” → ${pick.trigger.caption || pick.trigger.id} (${pick.score.toFixed(2)} ✓, like “${pick.example}”, ${ms} ms)`
        : `“${text.trim()}” → closest: ${m.trigger.caption || m.trigger.id} (${m.score.toFixed(2)}, needs ${bar.toFixed(2)}: not shown, ${ms} ms)`;
      if (pick) { fire(pick.trigger, text, `meaning ${pick.score.toFixed(2)}`); return; }
    }
  }
  // Local check wasn't confident → maybe ask the cloud AI. In Precise/Balanced it's only asked when
  // the sentence is at least somewhat close to a reaction; ordinary chatter isn't sent at all.
  const unsure = m ? m.score >= Math.max(config.claudeMinScore, acc().aiMinScore) : !semReady;
  if ((config.claudeMode === 'always' && (unsure || !acc().aiMinScore)) || (config.claudeMode === 'unsure' && unsure)) askClaude(text, m?.top);
}

// ---------- Claude layer (server → Claude API) ----------
const recentSentences = [];
function rememberSentence(text) {
  recentSentences.push(text.trim());
  if (recentSentences.length > 4) recentSentences.shift();
}
let claudeBusy = false;
let claudeQueued = null;
let claudeCalls = 0, claudeTokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

let aiPausedUntil = 0;
async function askClaude(text, shortlist) {
  if (!claudeReady) return;
  if (performance.now() < aiPausedUntil) return; // provider said "rate limited": rest it instead of hammering
  if (claudeBusy) { claudeQueued = { text, shortlist }; return; } // keep only the newest sentence while one is in flight
  claudeBusy = true;
  const askedAt = performance.now();
  setClaude(`${aiLabel()}: thinking…`, 'warn');
  try {
    // With ~1,300 reactions the full list is too big to send every time, so the cloud model
    // chooses among the in-browser model's 30 best guesses (or the non-meme list if that isn't loaded).
    const pool = shortlist?.length ? shortlist : triggers.filter((t) => !t.short && !t.meme);
    const catalog = pool.map((t) => ({
      id: t.id, caption: t.caption || '',
      keywords: t.keywords.slice(0, 8), examples: (t.examples || []).slice(0, 3),
    }));
    const res = await fetch('/api/ai/classify', {
      method: 'POST',
      body: JSON.stringify({ provider: config.aiProvider, model: aiModel(), text, context: recentSentences.slice(0, -1), catalog }),
    });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || res.statusText);
    claudeCalls++;
    for (const k of Object.keys(claudeTokens)) claudeTokens[k] += r.usage?.[k] || 0;
    const secs = ((performance.now() - askedAt) / 1000).toFixed(1);
    const stale = performance.now() - askedAt > 5000; // moment has passed; don't show a late reaction
    const t = triggers.find((x) => x.id === r.reaction);
    const accept = t && acc().aiAccept.includes(r.confidence) && !stale; // Precise: only "high" confidence
    $('#lastClaude').textContent = `${aiLabel()}: “${text.trim()}” → ${r.reaction} (${r.confidence}${r.refusal ? ', declined' : ''}, ${secs}s${stale ? ', too late, skipped' : ''})`;
    $('#claudeUsage').textContent = `${claudeCalls} calls this session · tokens in ${claudeTokens.input} + cached ${claudeTokens.cacheRead} · out ${claudeTokens.output}`;
    if (accept) fire(t, text, `${config.aiProvider} ${r.confidence}`);
    setClaude(`${aiLabel()}: ready (${aiModel()})`, 'on');
  } catch (err) {
    if (/rate limit|429|quota/i.test(err.message)) {
      aiPausedUntil = performance.now() + 60000;
      setClaude(`${aiLabel()}: rate-limited, resting 60 s`, 'bad');
      setTimeout(checkClaudeStatus, 60050);
    } else setClaude(`${aiLabel()}: error`, 'bad');
    logEvent(`${aiLabel()}: ${err.message}`);
  } finally {
    claudeBusy = false;
    if (claudeQueued) { const next = claudeQueued; claudeQueued = null; askClaude(next.text, next.shortlist); }
  }
}

let claudeReady = false;
let aiProviders = {}; // from /api/ai/status: { claude: {label, ready, message, models, defaultModel}, gemini: … }
const aiLabel = () => aiProviders[config.aiProvider]?.label || config.aiProvider;
const aiModel = () => config.aiModels[config.aiProvider] || aiProviders[config.aiProvider]?.defaultModel || '';

async function checkClaudeStatus() {
  try {
    aiProviders = await (await fetch('/api/ai/status')).json();
  } catch { claudeReady = false; setClaude('Cloud AI: server not reachable', 'bad'); return; }
  // Show which providers have a key, and fill the model suggestions for the chosen one.
  for (const opt of $('#aiProvider').options) {
    const p = aiProviders[opt.value];
    if (p) opt.textContent = `${p.label}${p.ready ? '' : ' (no key)'}`;
  }
  const p = aiProviders[config.aiProvider] || {};
  $('#claudeModels').innerHTML = (p.models || []).map((m) => `<option value="${m}">`).join('');
  $('#claudeModel').value = aiModel();
  $('#claudeModel').placeholder = p.defaultModel || 'model id';
  if (config.claudeMode === 'off') { claudeReady = false; setClaude(`${aiLabel()}: off`, ''); return; }
  claudeReady = !!p.ready && !!aiModel();
  setClaude(claudeReady ? `${aiLabel()}: ready (${aiModel()})` : `${aiLabel()}: ${p.ready ? 'choose a model' : p.message}`, claudeReady ? 'on' : 'bad');
}
function setClaude(text, cls) {
  const el = $('#claudeStatus');
  el.textContent = text;
  el.className = 'pill ' + (cls === 'on' ? 'on' : cls === 'warn' ? 'trigger' : cls === 'bad' ? 'bad' : '');
}

async function saveConfig() {
  const res = await fetch('/api/config', { method: 'POST', body: JSON.stringify(config) });
  $('#saveMsg').textContent = res.ok ? `Saved ${new Date().toLocaleTimeString()}` : 'Save failed';
  if (!res.ok) { try { logEvent('settings: ' + (await res.json()).error); } catch {} }
}

async function loadGifList() {
  const files = await (await fetch('/api/gifs')).json();
  $('#gifList').innerHTML = files.map((f) => `<option value="${f}">`).join('');
}

// Ask the server how long a GIF plays, so "full" triggers show the whole animation once.
async function fetchGifLen(src) {
  if (!src || gifLen.has(src)) return gifLen.get(src);
  try {
    const info = await (await fetch('/api/gifinfo?src=' + encodeURIComponent(src))).json();
    if (info.durationMs > 0) gifLen.set(src, info.durationMs);
    renderLenHints();
  } catch {}
  return gifLen.get(src);
}
function triggerDuration(tr) {
  if (tr.durationMs > 0) return tr.durationMs;   // fixed time set by user
  const full = gifLen.get(tr.gif) || 3000;       // "full": one complete loop of the GIF
  return tr.source === 'library' ? Math.min(full, 6000) : full;
}

// ---------- keyword matching ----------
// Words are reduced to a simple stem so "subscribed"/"subscribing" match "subscribe",
// "lagging" matches "lag", "follows" matches "follow".
function stem(w) {
  w = w.replace(/'s$/, '');
  if (w.length > 4) w = w.replace(/(ing|ed|es|s)$/, '');
  w = w.replace(/([^aeiou])\1$/, '$1');
  if (w.length > 3) w = w.replace(/e$/, '');
  return w;
}
// Whisper writes numbers as digits ("5 stars", "4K", "100%"); keywords use words ("five stars").
const ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = ' ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
function numWords(n) {
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '');
  if (n < 1000) return (n >= 200 ? ONES[Math.floor(n / 100)] + ' ' : '') + 'hundred' + (n % 100 ? ' ' + numWords(n % 100) : '');
  return String(n);
}
function tokens(s) {
  return s.toLowerCase().replace(/[’]/g, "'")
    .replace(/(\d)([a-z])/g, '$1 $2')                    // "4k" -> "4 k"
    .replace(/\b\d{1,3}\b/g, (d) => numWords(Number(d)))  // "5" -> "five"
    .replace(/[^\p{L}\p{M}\p{N}\s']/gu, ' ').trim().split(/\s+/).filter(Boolean).map(stem); // \p{M}: Hindi vowel signs
}
const phraseKey = (s) => tokens(s).join(' ');
function countSeq(hay, needle) {
  let n = 0;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    n++;
  }
  return n;
}

// Interim results for the same utterance arrive many times ("hel", "hello", "hello every"...),
// so we count occurrences per result and only fire when the count goes UP.
// `alts` = Chrome's top guesses for the phrase; a keyword in ANY guess counts (helps with glitches).
// If several triggers match at once, the longest (most specific) phrase wins.
// Quick replies ("yes", "nice", "wait") only fire when they're basically ALL you said
// (a finished phrase of at most SHORT_MAX words), so they don't pop up in every sentence.
const SHORT_MAX = 4;

// Accuracy (config.accuracyMode): how sure the app must be before showing anything.
//   precise  – fewer, surer reactions (default)
//   balanced – in between
//   lively   – react to almost everything (the old behaviour)
const ACC = {
  precise:  { semFloor: 0.65, memeFloor: 0.75, gapMs: 3000, aiAccept: ['high'],           aiMinScore: 0.45, interimAlts: false, stable: 2, onePerPhrase: true },
  balanced: { semFloor: 0.58, memeFloor: 0.68, gapMs: 2000, aiAccept: ['high', 'medium'], aiMinScore: 0.40, interimAlts: false, stable: 2, onePerPhrase: true },
  lively:   { semFloor: 0,    memeFloor: 0.60, gapMs: 0,    aiAccept: ['high', 'medium'], aiMinScore: 0,    interimAlts: true,  stable: 1, onePerPhrase: false },
};
const acc = () => ACC[config?.accuracyMode] || ACC.precise;
const meaningBar = (tr) => Math.max(config.semanticThreshold, acc().semFloor, tr?.meme ? acc().memeFloor : 0);

const stableSeen = new Map(); // interim result key -> { id, count, n }
function checkKeywords(key, alts, skipFiredSince = 0, isFinal = true) {
  const a = acc();
  // Chrome's 2nd/3rd guesses are often wrong words. While you're still talking only its best guess
  // counts; on the finished phrase, lower guesses count for multi-word phrases only.
  const useAlts = isFinal || a.interimAlts ? alts : alts.slice(0, 1);
  const altToks = useAlts.map(tokens);
  const fired = firedCounts.get(key) || {};
  let best = null;
  const hits = [];
  for (const tr of triggers) {
    if (skipFiredSince && (lastFiredAt.get(tr.id) || -1e9) >= skipFiredSince) continue; // Chrome already showed it
    let count = 0, len = 0, heard = alts[0];
    altToks.forEach((toks, ai) => {
      if (tr.short && (!isFinal || toks.length > SHORT_MAX)) return;
      let c = 0, l = 0;
      const alonePhrase = isFinal && toks.length <= ALONE_MAX;
      for (const kw of tr._seqs) {
        if (ai > 0 && kw.length < 2 && !a.interimAlts) continue; // single words only from the best guess
        if (!alonePhrase && tr._alone.size && tr._alone.has(kw.join(' '))) continue; // everyday word inside a sentence
        const n = countSeq(toks, kw); if (n) { c += n; l = Math.max(l, kw.length); }
      }
      if (c > count) { count = c; len = l; heard = useAlts[ai]; }
    });
    if (count > (fired[tr.id] || 0)) {
      hits.push([tr.id, count]);
      // Longest phrase wins; on a tie, game-pack phrases ("pallet stun") beat general ones
      // ("let's go"), then your own triggers beat other library entries.
      const score = len * 10 + (tr.game ? 2 : 0) + (tr.source === 'custom' ? 1 : 0);
      if (!best || score > best.score) best = { tr, score, heard, count };
    }
  }
  if (!best) return;
  // While you're still talking, Chrome keeps changing its mind ("hook" → "hooked" → "look at").
  // Only fire once the same word has stayed in its guess for `stable` updates in a row.
  if (!isFinal && a.stable > 1) {
    const s0 = stableSeen.get(key);
    const n = s0 && s0.id === best.tr.id ? s0.n + 1 : 1; // same reaction still winning
    stableSeen.set(key, { id: best.tr.id, n });
    if (n < a.stable) return;
  }
  stableSeen.delete(key);
  for (const [id, c] of hits) fired[id] = c;
  firedCounts.set(key, fired);
  keywordHitKeys.add(key);
  fire(best.tr, best.heard, 'keyword');
}

function fire(tr, heard = '(test)', how = 'test') {
  const now = performance.now();
  const isTest = how === 'test';
  if (!isTest && now - (lastFiredAt.get(tr.id) || -1e9) < config.cooldownMs) return;
  // Library + meaning matches share a global cooldown so normal talk can't spam the screen.
  if (!isTest && tr.source !== 'custom' && now - lastAnyFireAt < config.globalCooldownMs) return;
  if (!isTest && /^(meaning|claude|gemini|nvidia|custom)/.test(how) && now - lastAnyFireAt < config.globalCooldownMs) return;
  // Precise/Balanced: a minimum gap between ANY two reactions, so one sentence can't set off a chain.
  if (!isTest && acc().gapMs && now - lastAnyFireAt < acc().gapMs) return;
  // Memes are the big moments: at most one every memeCooldownMs, so the stream isn't a meme wall.
  if (!isTest && tr.meme && now - lastMemeAt < config.memeCooldownMs) return;
  if (tr.meme) lastMemeAt = now;
  lastFiredAt.set(tr.id, now);
  lastAnyFireAt = now;
  activeTrigger = tr;
  seq++;
  clearTimeout(triggerTimer);
  triggerTimer = setTimeout(() => { activeTrigger = null; sendState(); }, triggerDuration(tr));
  log(tr, heard, how);
  sendState();
  if (tr.meme && !tr.gif) fetchMemeImage(tr, seq);
}

// First time a meme fires, ask the server for its image (Imgflip / GIPHY / Tenor). The emoji and
// caption show instantly; the image replaces the emoji as soon as it's loaded. Cached forever after.
const memeLookups = new Set();
async function fetchMemeImage(tr, firedSeq) {
  if (memeLookups.has(tr.id)) return;
  memeLookups.add(tr.id);
  try {
    const q = new URLSearchParams({ id: tr.id, q: tr.search || tr.name || tr.caption, imgflip: tr.imgflip || '' });
    const r = await (await fetch('/api/meme-media?' + q)).json();
    if (r.url) {
      tr.gif = r.url;
      if (activeTrigger === tr && seq === firedSeq) sendState();
    } else if (r.reason === 'no-key') memeLookups.delete(tr.id);
  } catch { memeLookups.delete(tr.id); }
}

// ---------- state -> server ----------
function currentState() {
  if (activeTrigger) {
    return {
      mode: 'trigger', id: activeTrigger.id, gif: activeTrigger.gif, fallback: activeTrigger.fallback, seq,
      caption: config.showCaptions ? activeTrigger.caption || '' : '',
      chat: config.showChatPrompts ? activeTrigger.chat || '' : '', // e.g. "TYPE F IN CHAT"
      badge: config.showEmojiBadge ? activeTrigger.fallback || '' : '', // emoji in the corner over a meme/GIF
    };
  }
  const base = talking ? config.talking : config.idle;
  return { mode: talking ? 'talking' : 'idle', gif: base.gif, fallback: base.fallback };
}

function sendState(force = false) {
  if (!config) return;
  const s = currentState();
  const key = JSON.stringify(s);
  if (!force && key === lastSentKey) return;
  lastSentKey = key;
  const label = $('#modeLabel');
  label.textContent = s.mode === 'trigger' ? `trigger: ${s.id}` : s.mode;
  label.className = 'pill ' + (s.mode === 'trigger' ? 'trigger' : s.mode === 'talking' ? 'on' : '');
  fetch('/api/state', { method: 'POST', body: key, keepalive: true }).catch(() => {});
}

// ---------- volume / talking detection ----------
async function startAudio() {
  micStream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
  });
  audioCtx = new AudioContext();
  // Volume is measured on the audio thread (AudioWorklet), NOT with requestAnimationFrame:
  // rAF pauses when the Chrome tab/window is hidden behind OBS, which used to freeze
  // the overlay in whatever state it was in (usually "talking").
  const url = URL.createObjectURL(new Blob([LEVEL_WORKLET], { type: 'text/javascript' }));
  await audioCtx.audioWorklet.addModule(url);
  const meter = new AudioWorkletNode(audioCtx, 'level-meter');
  const mute = audioCtx.createGain();
  mute.gain.value = 0; // keep the graph running without playing the mic back
  audioCtx.createMediaStreamSource(micStream).connect(meter).connect(mute).connect(audioCtx.destination);
  meter.port.onmessage = (e) => { onLevel(e.data.rms); onAudioChunk(e.data.pcm, e.data.rms, audioCtx.sampleRate); };
  analyser = meter;

  const draw = () => {          // visual meter only; fine if it pauses in background
    if (!listening) return;
    $('#level').style.width = Math.min(100, (latestRms / 0.15) * 100) + '%';
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}

// ~every 21ms from the audio thread, even when the tab is in the background.
// Sends the loudness AND the raw samples (the samples are recorded for Whisper).
const LEVEL_WORKLET = `
class LevelMeter extends AudioWorkletProcessor {
  constructor() { super(); this.sum = 0; this.n = 0; this.buf = new Float32Array(1024); }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.sum += ch[i] * ch[i];
        this.buf[this.n++] = ch[i];
        if (this.n === 1024) {
          this.port.postMessage({ rms: Math.sqrt(this.sum / 1024), pcm: this.buf }, [this.buf.buffer]);
          this.buf = new Float32Array(1024); this.sum = 0; this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('level-meter', LevelMeter);`;

let latestRms = 0;
let lastLevelAt = 0;
function onLevel(rms) {
  latestRms = rms;
  const now = performance.now();
  lastLevelAt = now;
  if (rms > config.volumeThreshold) lastLoud = now;
  const t = now - lastLoud < config.talkHangoverMs;
  if (t !== talking) { talking = t; sendState(); }
}

function stopAudio() {
  micStream?.getTracks().forEach((t) => t.stop());
  audioCtx?.close();
  micStream = audioCtx = analyser = null;
  latestRms = 0;
  $('#level').style.width = '0';
}

// ---------- Groq Whisper: accurate speech-to-text ----------
// The mic samples are cut into phrases with the volume meter: a phrase starts when you get
// louder than the talking threshold (plus 0.4s before it, so the first word isn't clipped) and
// ends after a short pause. Each phrase goes to /api/stt as a 16 kHz WAV.
const WH = { rate: 16000, preRollMs: 400, silenceMs: 650, maxMs: 10000, minVoicedMs: 300, mergeMaxMs: 20000 };
// Whisper-only mode has no instant Chrome keywords, so phrases are cut shorter to keep reactions quick:
// sent after a 0.5 s pause, and never held longer than 4.5 s even if you talk without pausing.
const whSilenceMs = () => (config.sttEngine === 'groq' ? 500 : WH.silenceMs);
const whMaxMs = () => (config.sttEngine === 'groq' ? 4500 : WH.maxMs);
let whisperInfo = { ready: false };
let whPre = [], whPreMs = 0;           // last ~0.4s before speech starts
let whSeg = null;                      // phrase being recorded
let whBusy = false, whQueue = [];      // one request in flight; the rest wait (merged)
let whPausedUntil = 0, whCalls = 0, whSegN = 0;

// Where Whisper runs (config.whisperBackend):
//   'groq'  – Groq cloud (whisper-large-v3): most accurate, but ~20 requests/min on the base plan
//   'local' – OpenAI Whisper tiny/base inside this browser: free, offline, no limits, a bit less accurate
//   'auto'  – Groq while it has room; local Whisper takes the overflow and covers rate limits
const groqTimes = [];   // when recent Groq requests were sent (limiter)
function groqHasRoom() {
  const now = performance.now();
  while (groqTimes.length && now - groqTimes[0] > 60000) groqTimes.shift();
  return groqTimes.length < (config.groqMaxPerMin || 18);
}
const groqOk = () => config?.whisperBackend !== 'local' && whisperInfo.ready && performance.now() > whPausedUntil;
const localOk = () => config?.whisperBackend !== 'groq' && localReady;
const whisperOn = () => config?.sttEngine !== 'browser' && (groqOk() || localOk());
const whisperUsable = whisperOn;
// Chrome's recognizer runs in browser/hybrid mode, and as a backup when Whisper can't be used.
const browserSRWanted = () => !!SR && (config.sttEngine !== 'groq' || !whisperUsable());

async function checkWhisperStatus() {
  try { whisperInfo = await (await fetch('/api/stt/status')).json(); }
  catch { whisperInfo = { ready: false, message: 'server not reachable' }; }
  $('#whisperModels').innerHTML = (whisperInfo.models || []).map((m) => `<option value="${m}">`).join('');
  $('#whisperModel').value = config.whisperModel || whisperInfo.defaultModel || '';
  if (config.sttEngine !== 'browser' && config.whisperBackend !== 'groq') loadLocalWhisper();
  showWhisperState();
}
function showWhisperState() {
  if (config.sttEngine === 'browser') return setWhisper('whisper: off', '');
  const b = config.whisperBackend;
  if (b === 'local') {
    return setWhisper(localReady ? `whisper: local (${localName()})` : localLoading ? `whisper: loading local ${localPct}%` : 'whisper: local failed', localReady ? 'on' : localLoading ? 'warn' : 'bad');
  }
  if (!whisperInfo.ready) {
    if (b === 'auto' && localReady) return setWhisper(`whisper: local (${localName()}) · no Groq key`, 'on');
    return setWhisper(`whisper: ${whisperInfo.message}`, 'bad');
  }
  if (performance.now() < whPausedUntil) return setWhisper(b === 'auto' && localReady ? 'whisper: Groq resting → local' : 'whisper: Groq rate-limited', b === 'auto' && localReady ? 'warn' : 'bad');
  setWhisper(b === 'auto' ? `whisper: Groq + local${localReady ? '' : localLoading ? ` (loading ${localPct}%)` : ''}` : 'whisper: Groq', 'on');
}

// ---------- local Whisper (public/whisper-worker.js) ----------
let localWorker = null, localReady = false, localLoading = false, localPct = 0, localModel = '';
let localId = 1;
const localPending = new Map();
// English models are faster; for Hindi/other languages the multilingual tiny model is used.
function wantedLocalModel() {
  const m = config.localWhisperModel || 'onnx-community/whisper-tiny.en';
  const lang = (config.lang || 'en-US').slice(0, 2).toLowerCase();
  return lang !== 'en' && /\.en$/.test(m) ? m.replace(/\.en$/, '') : m;
}
const localName = () => (localModel || wantedLocalModel()).split('/').pop().replace('whisper-', '');
function localCall(msg, transfer) {
  return new Promise((resolve, reject) => {
    const id = localId++;
    localPending.set(id, { resolve, reject });
    localWorker.postMessage({ ...msg, id }, transfer || []);
  });
}
async function loadLocalWhisper() {
  const model = wantedLocalModel();
  if (localLoading || (localReady && localModel === model)) return;
  localLoading = true; localReady = false; localPct = 0;
  if (!localWorker) {
    localWorker = new Worker('whisper-worker.js', { type: 'module' });
    localWorker.onmessage = ({ data }) => {
      if (data.type === 'progress') { localPct = data.pct; showWhisperState(); return; }
      const p = localPending.get(data.id);
      if (!p) return;
      localPending.delete(data.id);
      data.ok ? p.resolve(data) : p.reject(new Error(data.error));
    };
  }
  showWhisperState();
  try {
    await localCall({ type: 'load', model });
    localModel = model; localReady = true;
    logEvent(`local Whisper ready (${localName()})`);
  } catch (err) {
    logEvent('local Whisper failed to load: ' + err.message);
  } finally {
    localLoading = false;
    showWhisperState();
    pumpWhisper();
  }
}
const LANG_NAMES = { en: 'english', hi: 'hindi', es: 'spanish', fr: 'french', de: 'german', pt: 'portuguese', ja: 'japanese', ko: 'korean', ru: 'russian', ar: 'arabic', bn: 'bengali', ta: 'tamil', te: 'telugu', mr: 'marathi', ur: 'urdu' };
// Small Whisper models "hear" these in noise; drop them when the clip is short.
const LOCAL_JUNK = /^(you|thank you|thanks|thanks for watching|thank you for watching|bye|so|okay|oh|uh|um|hmm|music|applause|silence|blank audio)$/i;
async function transcribeLocal(job) {
  const lang = (config.lang || 'en-US').slice(0, 2).toLowerCase();
  const audio = job.pcm.slice(); // copy: the original stays usable if we need to retry
  const r = await localCall({ type: 'transcribe', audio, language: LANG_NAMES[lang] }, [audio.buffer]);
  let text = r.text.replace(/\[[^\]]*\]|\([^)]*\)|[♪♫*]/g, '').replace(/\s+/g, ' ').trim();
  const bare = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, '').trim();
  const secs = job.pcm.length / WH.rate;
  const dropped = !bare || bare === 'you' || (LOCAL_JUNK.test(bare) && secs < 1.5);
  return { text: dropped ? '' : text, raw: r.text, dropped, ms: r.ms };
}
function setWhisper(text, cls) {
  const el = $('#whisperStatus');
  el.textContent = text;
  el.className = 'pill ' + (cls === 'on' ? 'on' : cls === 'warn' ? 'trigger' : cls === 'bad' ? 'bad' : '');
}

function onAudioChunk(pcm, rms, rate) {
  if (!listening || !whisperUsable()) { whSeg = null; whPre = []; whPreMs = 0; return; }
  const ms = (pcm.length / rate) * 1000;
  const loud = rms > config.volumeThreshold;
  if (!whSeg) {
    whPre.push(pcm); whPreMs += ms;
    while (whPreMs > WH.preRollMs && whPre.length > 1) whPreMs -= (whPre.shift().length / rate) * 1000;
    if (!loud) return;
    whSeg = { chunks: whPre, ms: whPreMs, voicedMs: 0, quietMs: 0, rate, startedAt: performance.now() - whPreMs };
    whPre = []; whPreMs = 0;
    return;
  }
  whSeg.chunks.push(pcm); whSeg.ms += ms;
  if (loud) { whSeg.voicedMs += ms; whSeg.quietMs = 0; } else whSeg.quietMs += ms;
  if (whSeg.quietMs >= whSilenceMs() || whSeg.ms >= whMaxMs()) endPhrase();
}

function endPhrase() {
  const seg = whSeg; whSeg = null;
  if (!seg || seg.voicedMs < WH.minVoicedMs) return; // a click or a cough
  const raw = new Float32Array(seg.chunks.reduce((n, c) => n + c.length, 0));
  let o = 0; for (const c of seg.chunks) { raw.set(c, o); o += c.length; }
  const pcm = downsample(raw, seg.rate, WH.rate);
  const last = whQueue[whQueue.length - 1];
  // Still waiting on Groq? Join this phrase onto the queued one (fewer requests, same words).
  if (last && (last.pcm.length + pcm.length) / WH.rate * 1000 < WH.mergeMaxMs) {
    const joined = new Float32Array(last.pcm.length + pcm.length);
    joined.set(last.pcm); joined.set(pcm, last.pcm.length);
    last.pcm = joined;
  } else whQueue.push({ pcm, startedAt: seg.startedAt, n: ++whSegN });
  pumpWhisper();
}

function downsample(buf, from, to) {
  if (from === to) return buf;
  const ratio = from / to, out = new Float32Array(Math.floor(buf.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio), b = Math.min(buf.length, Math.floor((i + 1) * ratio));
    let sum = 0; for (let j = a; j < b; j++) sum += buf[j];
    out[i] = sum / Math.max(1, b - a);
  }
  return out;
}

function toWav(pcm, rate) {
  const v = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, pcm[i])) * 0x7fff, true);
  return v.buffer;
}

// Spelling hints for Whisper: the games you play and your own trigger words ("Porton", "gen"…).
// Kept short on purpose: a long word list makes Whisper "hear" those words in noise.
function whisperPrompt() {
  const games = library.filter((c) => c.game && !config.disabledCategories.includes(c.category)).map((c) => c.title);
  const words = [...new Set(config.triggers.flatMap((t) => t.keywords || []))].slice(0, 25);
  return `Live gaming stream. ${games.join(', ')}. ${words.join(', ')}.`.slice(0, 600);
}

let pumpRetry = null;
async function pumpWhisper() {
  if (whBusy || !whQueue.length) return;
  // Pick where this phrase goes. Groq only while it's under the per-minute limit; otherwise local.
  const viaGroq = groqOk() && groqHasRoom();
  const viaLocal = !viaGroq && localOk();
  if (!viaGroq && !viaLocal) {
    // Groq is full this minute and there's no local Whisper: wait for a free slot (phrases merge meanwhile).
    clearTimeout(pumpRetry);
    if (groqOk()) pumpRetry = setTimeout(pumpWhisper, Math.max(200, 60000 - (performance.now() - groqTimes[0])));
    return;
  }
  const job = whQueue.shift();
  whBusy = true;
  const t0 = performance.now();
  try {
    if (viaLocal) {
      const r = await transcribeLocal(job);
      whCalls++;
      $('#whisperStats').textContent = `Whisper (local ${localName()}): ${(job.pcm.length / WH.rate).toFixed(1)}s of speech → text in ${Math.round(r.ms)} ms · ${whCalls} phrases this session` +
        (r.dropped && r.raw ? ` · ignored noise “${r.raw}”` : '');
      if (r.text && listening) onWhisperText(r.text, job);
      return;
    }
    groqTimes.push(performance.now());
    const q = new URLSearchParams({
      model: config.whisperModel || whisperInfo.defaultModel || '',
      lang: (config.lang || 'en-US').split('-')[0].toLowerCase(),
      prompt: whisperPrompt(),
    });
    const res = await fetch('/api/stt?' + q, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: toWav(job.pcm, WH.rate) });
    const r = await res.json();
    if (!res.ok) {
      const e = new Error(r.error || res.statusText); e.status = res.status; e.retryAfter = r.retryAfter; throw e;
    }
    whCalls++;
    const secs = job.pcm.length / WH.rate;
    $('#whisperStats').textContent = `Whisper (Groq): ${secs.toFixed(1)}s of speech → text in ${Math.round(performance.now() - t0)} ms · ${groqTimes.length}/${config.groqMaxPerMin || 18} Groq requests this minute · ${whCalls} phrases this session` +
      (r.dropped && r.raw ? ` · ignored noise “${r.raw}”` : '');
    showWhisperState();
    if (r.text && listening) onWhisperText(r.text, job);
  } catch (err) {
    if (err.status === 429 || err.status === 401 || err.status === 403) {
      // Rate limit or bad key: rest Groq. Local Whisper (auto mode) takes over at once and this
      // phrase is retried there; without it, Chrome's recognizer is the backup.
      const wait = err.status === 429 ? Math.max(10, err.retryAfter || 20) : 60;
      whPausedUntil = performance.now() + wait * 1000;
      if (localOk()) whQueue.unshift(job); else whQueue = [];
      setTimeout(showWhisperState, wait * 1000 + 50);
      if (listening && !localOk()) scheduleRestart(0);
      showWhisperState();
    } else setWhisper('whisper: error', 'bad');
    logEvent(`whisper: ${err.message}`);
  } finally {
    whBusy = false;
    pumpWhisper();
  }
}

function onWhisperText(text, job) {
  appendFinal(text);
  if (handleCommand(text, 'Whisper')) return;
  const key = `wh:${job.n}`;
  // Hybrid: Chrome may already have fired a reaction during this phrase, so skip
  // anything that fired since the phrase started; Whisper only adds what Chrome missed.
  const hybrid = config.sttEngine === 'hybrid' && recRunning;
  const since = hybrid ? job.startedAt : 0;
  const firedDuringPhrase = hybrid && lastAnyFireAt >= job.startedAt;
  // Precise/Balanced: one reaction per phrase. If Chrome already reacted, Whisper doesn't add another.
  if (!(firedDuringPhrase && acc().onePerPhrase)) checkKeywords(key, [text], since);
  if (!keywordHitKeys.has(key) && !firedDuringPhrase) checkMeaning(text);
  keywordHitKeys.delete(key);
  firedCounts.delete(key);
}

// ---------- Realm Explorer voice commands (dbd.cabon.in) ----------
// "map update to Blood Lodge", "chase timer start", "killer streak Bubba plus one", "celebration christmas".
// Parsed in voice-commands.js, sent by the local server (realm.js) with your private control key.
let realmCatalog = { maps: [], killers: [] }, realmInfo = { ready: false };
const recentCmds = new Map(); // command -> when it last ran (Chrome + Whisper run it once)
async function loadRealm() {
  try {
    [realmInfo, realmCatalog] = await Promise.all([
      fetch('/api/realm/status').then((r) => r.json()), fetch('/api/realm/catalog').then((r) => r.json()),
    ]);
  } catch { realmInfo = { ready: false, missing: ['server'] }; }
  const el = $('#realmStatus');
  if (!commandsOn()) { el.textContent = 'commands: off'; el.className = 'pill'; return; }
  el.textContent = realmInfo.ready ? `connected · ${realmCatalog.maps.length} maps · ${realmCatalog.killers.length} killers · ${(realmCatalog.festive || []).length} celebrations` : realmInfo.missing?.includes('sign-in') ? 'Realm Explorer: sign in' : `not connected: ${(realmInfo.missing || []).join(', ')}`;
  el.className = 'pill ' + (realmInfo.ready ? 'on' : 'bad');
}
function realmLog(text, ok = true) {
  $('#realmLast').textContent = `${new Date().toLocaleTimeString()} ${text}`;
  $('#realmLast').style.color = ok ? '' : 'var(--bad, #e66)';
  logEvent(`🗺️ ${text}`);
}
// Returns true when `text` was a command (so it isn't also used for reactions).
function handleCommand(text, source = 'voice') {
  if (!commandsOn() || !window.VoiceCommands) return false;
  const cmd = VoiceCommands.parse(text, realmCatalog);
  if (!cmd) return false;
  if (cmd.error) { realmLog(`${cmd.error} (heard “${text.trim()}”)`, false); return true; }
  if (!config.features[cmd.target]) { realmLog(`${cmd.label}: turned off (Settings → General)`, false); return true; }
  // Chrome and Whisper both hear the same sentence: run it once.
  const key = [cmd.target, cmd.action, cmd.arg, cmd.value].join('|');
  const now = performance.now();
  for (const [k, at] of recentCmds) if (now - at > 4000) recentCmds.delete(k);
  if (recentCmds.has(key)) return true;
  recentCmds.set(key, now);
  sendCommand(cmd, text, source);
  return true;
}
async function sendCommand(cmd, heard, source) {
  if (!realmInfo.ready) { realmLog(`${cmd.label}: not sent, Realm Explorer isn't connected`, false); return; }
  try {
    const res = await fetch('/api/realm/command', { method: 'POST', body: JSON.stringify({ target: cmd.target, action: cmd.action, arg: cmd.arg ?? null, value: cmd.value ?? null }) });
    const r = await res.json();
    if (!res.ok) throw new Error(r.error || res.statusText);
    realmLog(`✓ ${cmd.label} ← “${heard.trim()}” (${source})`);
    if (config.speakCommands && 'speechSynthesis' in window) {
      speechSynthesis.cancel();
      speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(cmd.label.replace(/^Map: /, 'Map ').replace(/\(.*\)/, '')), { rate: 1.15, volume: 0.8 }));
    }
  } catch (err) {
    realmLog(`✗ ${cmd.label}: ${err.message}`, false);
  }
}

// ---------- speech recognition (Chrome / Edge Web Speech API) ----------
function startRecognition() {
  if (!SR) { if (config.sttEngine === 'browser') setStatus('No SpeechRecognition (use Chrome/Edge, or pick Groq Whisper)'); return; }
  rec = new SR();
  rec.lang = config.lang || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 3; // Chrome's top 3 guesses; keywords are checked in all of them

  rec.onstart = () => { if (!browserSRWanted()) { try { rec.abort(); } catch {} return; } recRunning = true; recStartedAt = performance.now(); setStatus('listening', true); setSpeech('speech: on', 'on'); };
  rec.onresult = (e) => {
    lastResultAt = performance.now();
    recBackoff = 100;
    setSpeech('speech: hearing you', 'on');
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      const text = r[0].transcript;
      const alts = Array.from(r, (a) => a.transcript);
      const key = `${recSession}:${i}`;
      // A command in progress ("map update to…") doesn't also trigger reactions.
      const isCmd = commandsOn() && window.VoiceCommands?.looksLikeCommand(text);
      if (r.isFinal && handleCommand(text, 'Chrome')) { keywordHitKeys.delete(key); continue; }
      if (!isCmd) checkKeywords(key, alts, 0, r.isFinal);
      if (r.isFinal) {
        // With Whisper on, Whisper writes the transcript and runs the meaning match
        // (its text is far more accurate). Chrome is only used for instant keywords.
        if (!whisperUsable()) {
          appendFinal(text);
          // Sentence finished and no keyword fired → try matching by meaning.
          if (!keywordHitKeys.has(key)) checkMeaning(text);
        }
        keywordHitKeys.delete(key);
      } else interim += text;
    }
    $('#interimText').textContent = interim;
  };
  rec.onerror = (e) => {
    if (e.error === 'no-speech') return;
    if (e.error === 'aborted') { setSpeech('speech: aborted (another tab/app using it?)', 'bad'); return; }
    setSpeech('speech error: ' + e.error, 'bad');
    logEvent(`speech error: ${e.error}`);
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') stop();
  };
  // Chrome ends recognition after silence, ~60s, or a network hiccup. Restart so it stays "always on".
  rec.onend = () => {
    recRunning = false;
    if (!listening) return;
    recSession++;
    firedCounts.clear();
    keywordHitKeys.clear();
    stableSeen.clear();
    $('#interimText').textContent = '';
    setSpeech('speech: restarting…', 'warn');
    scheduleRestart();
  };
  scheduleRestart(0);
}

// Restart with backoff. Previously a failed start() was swallowed silently and speech
// recognition stayed dead while the volume meter kept the "talking" GIF going.
let recRunning = false, recBackoff = 100, restartTimer = null;
let lastResultAt = 0, recStartedAt = 0;
function scheduleRestart(delay = recBackoff) {
  if (restartTimer) return; // one pending restart at a time (don't keep pushing it back)
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!listening || recRunning || !rec || !browserSRWanted()) return;
    try {
      rec.lang = config.lang || 'en-US';
      rec.start();
    } catch (err) {
      if (err.name === 'InvalidStateError') return; // already starting; onstart will follow
      logEvent('speech restart failed: ' + err.message);
      scheduleRestart();
    }
  }, delay);
  recBackoff = Math.min(recBackoff * 2, 4000);
}

// Watchdog: catches the cases Chrome doesn't report.
//  - recognition ended and never restarted
//  - recognition "running" but deaf: you're clearly talking yet no words for 10s
setInterval(() => {
  if (!listening) return;
  const now = performance.now();
  if (now - lastLevelAt > 2000 && talking) { talking = false; sendState(); } // mic stream died
  if (!rec) return;
  if (!browserSRWanted()) { if (recRunning) { try { rec.abort(); } catch {} } return; } // Whisper-only mode
  if (!recRunning) { scheduleRestart(); return; }
  const talkingRecently = now - lastLoud < 1500;
  const deafFor = now - Math.max(lastResultAt, recStartedAt);
  if (talkingRecently && deafFor > 10000) {
    logEvent('speech stalled (voice detected, no words for 10s) → restarting');
    setSpeech('speech: stalled, restarting…', 'warn');
    try { rec.abort(); } catch {}
  }
}, 2000);

// ---------- start / stop ----------
// Chrome allows only ONE speech recognition at a time. Two control tabs (or the old
// automated .html page) keep aborting each other, so a new tab takes over and the others stop.
const tabChannel = 'BroadcastChannel' in window ? new BroadcastChannel('voice-gif-control') : null;
if (tabChannel) tabChannel.onmessage = (e) => {
  if (e.data === 'claim' && listening) { stop(); setStatus('stopped: another tab took over'); }
};

async function start() {
  if (!config) { setStatus('loading your settings… press Start again in a moment'); return; }
  try {
    tabChannel?.postMessage('claim');
    recBackoff = 100;
    listening = true;
    await startAudio();
    startRecognition();
    $('#startBtn').textContent = 'Stop listening';
  } catch (err) {
    stop(); // first: stop() resets the status line
    const msg = err.name === 'NotAllowedError' ? 'microphone blocked: click the 🔒 next to the address, allow Microphone, then press Start'
      : err.name === 'NotFoundError' ? 'no microphone found: plug one in or pick it in your browser settings'
        : err.name === 'NotReadableError' ? 'the microphone is busy in another app (OBS, Discord…): free it and press Start'
          : 'mic error: ' + err.message;
    setStatus(msg);
    $('#status').className = 'pill bad';
    logEvent(`⚠ ${msg}`);
  }
}
function stop() {
  listening = false;
  clearTimeout(restartTimer);
  restartTimer = null;
  try { rec?.abort(); } catch {}
  rec = null;
  recRunning = false;
  whSeg = null; whQueue = []; whPre = []; whPreMs = 0;
  setSpeech('speech: off', '');
  stopAudio();
  talking = false; activeTrigger = null;
  sendState();
  setStatus('stopped');
  $('#startBtn').textContent = 'Start listening';
}

// ---------- UI ----------
function setStatus(text, on = false) {
  $('#status').textContent = text;
  $('#status').className = 'pill' + (on ? ' on' : '');
}
function setSpeech(text, cls) {
  const el = $('#speechStatus');
  el.textContent = text;
  el.className = 'pill ' + (cls === 'on' ? 'on' : cls === 'warn' ? 'trigger' : cls === 'bad' ? 'bad' : '');
}
function logEvent(text) {
  const li = document.createElement('li');
  li.className = 'sys';
  li.textContent = `${new Date().toLocaleTimeString()} ${text}`;
  $('#log').prepend(li);
}
function appendFinal(text) {
  const el = $('#finalText');
  el.textContent = (el.textContent + ' ' + text).slice(-600);
  el.parentElement.scrollTop = 1e9;
}
function setSem(text, cls) {
  const el = $('#semStatus');
  el.textContent = text;
  el.className = 'pill ' + (cls === 'on' ? 'on' : cls === 'warn' ? 'trigger' : cls === 'bad' ? 'bad' : '');
}
function log(tr, heard, how = 'test') {
  const li = document.createElement('li');
  li.innerHTML = `${new Date().toLocaleTimeString()} <b>${esc(tr.caption || tr.id)}</b> <span class="how">${esc(how)}</span> ← “${esc(heard.trim())}”`;
  $('#log').prepend(li);
  while ($('#log').children.length > 50) $('#log').lastChild.remove();
}
function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function updateThresholdUI() {
  $('#thresholdVal').textContent = Number(config.volumeThreshold).toFixed(3);
  $('#thresholdMark').style.left = Math.min(100, (config.volumeThreshold / 0.15) * 100) + '%';
}

function input(value, onInput, attrs = '') {
  const el = document.createElement('input');
  el.value = value ?? '';
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  el.addEventListener('input', () => { onInput(el.value); scheduleRebuild(); });
  return el;
}
function cell(cls, child) {
  const td = document.createElement('td');
  td.className = cls;
  if (child) td.append(child);
  return td;
}

function renderEditor() {
  const base = $('#baseRows'); base.innerHTML = '';
  for (const name of ['idle', 'talking']) {
    const s = config[name];
    const tr = document.createElement('tr');
    const note = document.createElement('span');
    note.className = 'hint';
    note.textContent = name === 'idle' ? 'when silent' : 'when talking';
    tr.append(
      cell('name', Object.assign(document.createElement('b'), { textContent: name })),
      cell('', note),
      cell('', input(s.gif, (v) => (s.gif = v), { list: 'gifList', placeholder: 'gifs/file.gif or https://…' })),
      cell('emoji', input(s.fallback, (v) => (s.fallback = v))),
      cell('cap'), cell('dur'), cell('act'),
    );
    base.append(tr);
  }

  const body = $('#triggerRows'); body.innerHTML = '';
  config.triggers.forEach((t, idx) => {
    const tr = document.createElement('tr');
    const test = Object.assign(document.createElement('button'), { className: 'small', textContent: 'Test' });
    test.onclick = () => fire(triggers.find((x) => x.source === 'custom' && x.id === t.id) || t);
    const del = Object.assign(document.createElement('button'), { className: 'small', textContent: '✕' });
    del.onclick = () => { config.triggers.splice(idx, 1); renderEditor(); scheduleRebuild(); };
    const act = cell('act'); act.append(test, ' ', del);
    tr.append(
      cell('name', input(t.id, (v) => (t.id = v))),
      cell('', input(t.keywords.join(', '), (v) => (t.keywords = v.split(',').map((k) => k.trim()).filter(Boolean)), { placeholder: 'hello, hi everyone' })),
      cell('', input(t.gif, (v) => { t.gif = v; fetchGifLen(v); renderLenHints(); }, { list: 'gifList', placeholder: 'gifs/file.gif or https://…' })),
      cell('emoji', input(t.fallback, (v) => (t.fallback = v))),
      cell('cap', input(t.caption, (v) => (t.caption = v), { placeholder: 'from library' })),
      durCell(t),
      act,
    );
    body.append(tr);
  });
}

// Duration cell: empty = "full" (play the whole GIF once); a number = fixed milliseconds.
function durCell(t) {
  const td = cell('dur');
  td.append(input(t.durationMs > 0 ? t.durationMs : '', (v) => { t.durationMs = Number(v) > 0 ? Number(v) : 0; renderLenHints(); },
    { type: 'number', min: 300, step: 100, placeholder: 'full' }));
  const hint = document.createElement('div');
  hint.className = 'hint lenhint';
  hint.dataset.id = t.id;
  td.append(hint);
  return td;
}
function renderLenHints() {
  for (const el of document.querySelectorAll('.lenhint')) {
    const t = config.triggers.find((x) => x.id === el.dataset.id);
    if (!t) continue;
    const len = gifLen.get(t.gif);
    if (!len) { el.textContent = ''; continue; }
    const secs = (len / 1000).toFixed(1) + 's';
    el.textContent = t.durationMs > 0 && t.durationMs < len ? `⚠ GIF is ${secs}, cut off` : `GIF ${secs}`;
  }
}

// ---------- library panel ----------
// "Now playing": game packs (files with "game": true) are switched so only the chosen one is on.
// General packs (greetings, hype, horror, memes…) are not affected.
function renderNowPlaying() {
  const games = library.filter((c) => c.game);
  const on = games.filter((c) => !config.disabledCategories.includes(c.category));
  const value = on.length === games.length ? 'all' : on.length === 1 ? on[0].category : on.length === 0 ? 'none' : 'mixed';
  $('#nowPlaying').innerHTML =
    `<option value="all">All game packs</option>` +
    games.map((c) => `<option value="${esc(c.category)}">${esc(c.icon)} ${esc(c.title)}</option>`).join('') +
    `<option value="none">No game pack</option>` +
    (value === 'mixed' ? `<option value="mixed">Custom mix</option>` : '');
  $('#nowPlaying').value = value;
}
// ---------- meme images ----------
let memePoll = null;
async function checkMemeStatus() {
  try {
    const st = await (await fetch('/api/meme-media/status')).json();
    const p = st.providers, j = st.job;
    const bad = Object.entries(st.rejected || {}).filter(([, v]) => v).map(([k]) => (k === 'giphy' ? 'GIPHY' : 'Tenor'));
    const src = (p.giphy ? 'GIPHY' : p.tenor ? 'Tenor' : 'Imgflip only (add GIPHY_API_KEY for all memes)') +
      (bad.length ? ` · ⚠ ${bad.join(' & ')} key rejected, check .env` : '');
    const memeCount = triggers.filter((t) => t.meme).length;
    $('#memeStatus').textContent = `Meme images: ${st.cached} found · source: ${src}` +
      (j.running ? ` · finding ${j.done}/${j.total}…` : j.total ? ` · last run ${j.found} found of ${j.total}` : '') +
      (j.error ? ` · ${j.error}` : '') + (memeCount ? ` · ${memeCount} memes loaded` : '');
    $('#memeFetch').textContent = j.running ? 'Stop finding' : 'Find all meme images';
    clearTimeout(memePoll);
    if (j.running) memePoll = setTimeout(checkMemeStatus, 3000);
    else if (j.total && j.done === j.total) { memePoll = null; }
  } catch { $('#memeStatus').textContent = 'Meme images: server not reachable'; }
}

// "Streaming on": platform packs (Twitch bits, YouTube Super Chats, TikTok gifts…).
// Tick every platform you multistream to; the others' words stay off.
function renderPlatforms() {
  const root = $('#platforms');
  const plats = library.filter((c) => c.platform);
  root.innerHTML = '';
  for (const c of plats) {
    const l = document.createElement('label');
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !config.disabledCategories.includes(c.category) });
    cb.onchange = () => {
      config.disabledCategories = cb.checked
        ? config.disabledCategories.filter((x) => x !== c.category)
        : [...config.disabledCategories, c.category];
      buildTriggers(); saveConfig();
    };
    l.append(cb, ` ${c.icon} ${c.platformName || c.title}`);
    root.append(l);
  }
}
function setNowPlaying(choice) {
  const games = library.filter((c) => c.game).map((c) => c.category);
  const others = config.disabledCategories.filter((c) => !games.includes(c));
  const off = choice === 'all' ? [] : choice === 'none' ? games : games.filter((c) => c !== choice);
  config.disabledCategories = [...others, ...off];
  buildTriggers();
  saveConfig();
}

function renderLibrary() {
  const root = $('#library');
  if (!root) return;
  renderNowPlaying();
  renderPlatforms();
  root.innerHTML = '';
  const total = library.reduce((n, c) => n + c.reactions.length, 0);
  $('#libCount').textContent = `${library.length} categories · ${total} reactions`;
  for (const cat of library) {
    const det = document.createElement('details');
    det.className = 'libcat';
    const on = !config.disabledCategories.includes(cat.category);
    const sum = document.createElement('summary');
    const cb = Object.assign(document.createElement('input'), { type: 'checkbox', checked: on });
    cb.onclick = (e) => e.stopPropagation();
    cb.onchange = () => {
      config.disabledCategories = cb.checked
        ? config.disabledCategories.filter((c) => c !== cat.category)
        : [...config.disabledCategories, cat.category];
      buildTriggers(); saveConfig();
    };
    sum.append(cb, ` ${cat.icon} ${cat.title} `, Object.assign(document.createElement('span'), {
      className: 'hint', textContent: cat.error ? `⚠ ${cat.error}` : `${cat.reactions.length} · ${cat.file}`,
    }));
    det.append(sum);
    const grid = document.createElement('div');
    grid.className = 'chips';
    for (const r of cat.reactions) {
      const chip = document.createElement('div');
      chip.className = 'chip' + (on && config.useLibrary && categoryOn(cat) ? '' : ' off');
      const kws = [...(r.keywords || []), ...(r.aliases || [])];
      chip.innerHTML = `<span class="em">${esc(r.emoji || '✨')}</span>
        <div class="txt"><b>${esc(r.caption || r.id)}</b>${r.gif ? ' <span class="hint">GIF</span>' : ''}${r.chat ? ` <span class="hint" title="Chat prompt: ${esc(r.chat)}">💬</span>` : ''}
        <small>${esc(kws.slice(0, 5).join(', '))}${kws.length > 5 ? '…' : ''}</small>
        ${r._mergedInto ? `<small class="merged">→ uses your “${esc(r._mergedInto)}” trigger</small>` : ''}</div>`;
      const test = Object.assign(document.createElement('button'), { className: 'small', textContent: 'Test' });
      test.onclick = () => {
        const t = triggers.find((x) => x.id === (r._mergedInto || `${cat.category}.${r.id}`));
        if (t) fire(t);
      };
      chip.append(test);
      grid.append(chip);
    }
    det.append(grid);
    root.append(det);
  }
}

// ---------- wire up ----------
$('#nowPlaying').onchange = (e) => { if (e.target.value !== 'mixed') setNowPlaying(e.target.value); };
$('#useLibrary').onchange = (e) => { config.useLibrary = e.target.checked; buildTriggers(); saveConfig(); };
$('#showCaptions').onchange = (e) => { config.showCaptions = e.target.checked; saveConfig(); };
$('#showChatPrompts').onchange = (e) => { config.showChatPrompts = e.target.checked; saveConfig(); };
$('#semanticMatch').onchange = (e) => {
  config.semanticMatch = e.target.checked;
  if (config.semanticMatch) loadSemantic(); else setSem('AI: off', '');
  saveConfig();
};
$('#semThreshold').oninput = (e) => {
  config.semanticThreshold = Number(e.target.value);
  $('#semThresholdVal').textContent = config.semanticThreshold.toFixed(2);
};
$('#semThreshold').onchange = () => saveConfig();
$('#accuracyMode').onchange = (e) => { config.accuracyMode = e.target.value; saveConfig(); };
$('#speakCommands').onchange = (e) => { config.speakCommands = e.target.checked; saveConfig(); };
$('#realmTest').onkeydown = (e) => {
  if (e.key !== 'Enter' || !e.target.value.trim()) return;
  if (!handleCommand(e.target.value, 'typed')) realmLog(`Not a command: “${e.target.value.trim()}”`, false);
  recentCmds.clear(); // typed tests may repeat
  e.target.select();
};
$('#aloneOnly').onchange = (e) => {
  config.aloneOnly = e.target.value.split(',').map((w) => w.trim().toLowerCase()).filter(Boolean);
  buildTriggers(); saveConfig();
};
$('#reloadLib').onclick = loadLibrary;
$('#memeCooldown').oninput = (e) => { config.memeCooldownMs = Number(e.target.value) * 1000; $('#memeCooldownVal').textContent = e.target.value + ' s'; };
$('#memeCooldown').onchange = () => saveConfig();
$('#showEmojiBadge').onchange = (e) => { config.showEmojiBadge = e.target.checked; saveConfig(); sendState(true); };
$('#memeFetch').onclick = async () => {
  const st = await (await fetch('/api/meme-media/status')).json();
  await fetch(st.job.running ? '/api/meme-media/stop' : '/api/meme-media/prefetch', { method: 'POST' });
  checkMemeStatus();
  if (!st.job.running) setTimeout(loadLibrary, 4000); // pick up images found so far
};
$('#claudeMode').onchange = (e) => { config.claudeMode = e.target.value; checkClaudeStatus(); saveConfig(); };
$('#claudeModel').onchange = (e) => { config.aiModels[config.aiProvider] = e.target.value.trim(); checkClaudeStatus(); saveConfig(); };
$('#aiProvider').onchange = (e) => { config.aiProvider = e.target.value; checkClaudeStatus(); saveConfig(); };
$('#tryText').onkeydown = (e) => {
  if (e.key !== 'Enter' || !e.target.value.trim()) return;
  const text = e.target.value;
  if (handleCommand(text, 'typed')) { e.target.select(); return; }
  const key = `typed:${Date.now()}`;
  checkKeywords(key, [text]);
  if (!keywordHitKeys.has(key)) checkMeaning(text);
  keywordHitKeys.delete(key);
  e.target.select();
};
$('#sttEngine').onchange = (e) => {
  config.sttEngine = e.target.value; whPausedUntil = 0;
  checkWhisperStatus(); saveConfig();
  if (listening) scheduleRestart(0); // watchdog stops Chrome's recognizer if it's no longer wanted
};
$('#whisperModel').onchange = (e) => { config.whisperModel = e.target.value.trim(); saveConfig(); };
$('#whisperBackend').onchange = (e) => { config.whisperBackend = e.target.value; whPausedUntil = 0; checkWhisperStatus(); saveConfig(); if (listening) scheduleRestart(0); };
$('#localModel').onchange = (e) => { config.localWhisperModel = e.target.value; saveConfig(); loadLocalWhisper(); };
$('#fit').onchange = (e) => { config.fit = e.target.value; saveConfig(); };
$('#transition').onchange = (e) => { config.transition = e.target.value; saveConfig(); };
$('#transitionMs').oninput = (e) => { config.transitionMs = Number(e.target.value); $('#transitionMsVal').textContent = e.target.value + ' ms'; };
$('#transitionMs').onchange = () => saveConfig();
$('#startBtn').onclick = () => (listening ? stop() : start());
$('#addBtn').onclick = () => {
  config.triggers.push({ id: `trigger${config.triggers.length + 1}`, keywords: [], gif: '', fallback: '✨', durationMs: 2500 });
  renderEditor();
};
$('#saveBtn').onclick = () => { saveConfig(); buildTriggers(); };
$('#threshold').oninput = (e) => { config.volumeThreshold = Number(e.target.value); updateThresholdUI(); };
$('#lang').onchange = (e) => {
  config.lang = e.target.value.trim() || 'en-US';
  if (config.whisperBackend !== 'groq' && config.sttEngine !== 'browser') loadLocalWhisper(); // Hindi etc. → multilingual model
  if (listening) { try { rec.stop(); } catch {} } // onend restarts with new lang
  if (rec) rec.lang = config.lang;
};
$('#preview').src = 'overlay.html?preview=1';

loadConfig();
loadGifList();
if (!SR) setStatus('No Chrome speech here: Settings → Advanced → Engine → Whisper only');
