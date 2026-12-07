// Hosted backend for the control page. control.js was written for the local Node server and
// calls fetch('/api/...'). On the web there is no such server, so this file answers those calls:
//
//   settings        → Supabase (voice_gif_load / voice_gif_save), or this browser when signed out
//   overlay state   → Supabase Realtime broadcast "voice-gif:<overlay key>" (+ the preview iframe)
//   library, GIFs   → static files built by scripts/build-web.mjs, your uploads in Supabase Storage
//   Realm Explorer  → voice_control_me() with your sign-in (no control key)
//   meme images     → /api/meme-media with your own Tenor / GIPHY key
//   Groq / cloud AI → /api/stt and /api/ai-classify, only with your own saved key
//
// Load order: app/env.js → app/backend.js → control.js.
(function () {
  const ENV = window.VOICE_GIF_ENV || {};
  // Paths are relative to the page, so the app works at / and inside Realm Explorer at /voice/.
  const API = ENV.apiBase || '/api'; // the server functions (Realm Explorer: /api/voice)
  const here = (path) => new URL(path, document.baseURI).href;
  const SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
  const BUCKET = 'voice-gif-media';
  const LOCAL_CONFIG = 'voice-gif:config';
  const origFetch = window.fetch.bind(window);
  const preview = new BroadcastChannel('voice-gif-preview');

  let sb = null;
  let session = null;
  let overlayKey = null;
  let channel = null;
  let lastState = null;
  let currentConfig = null; // what the control page is using now (for the preview iframe)
  let secrets = {}; // { groq: '…abcd', anthropic: … }
  let loadError = ''; // your saved settings couldn't be loaded: run on defaults, save nothing
  const changeHandlers = new Set();
  const emit = () => changeHandlers.forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });

  const httpError = (status, message) => Object.assign(new Error(message), { status });
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const user = () => session?.user || null;

  // ---------- Supabase + sign-in ----------
  const ready = (async () => {
    // Inside Realm Explorer the public Supabase settings come from its server (/api/voice/env).
    if (ENV.envUrl && !ENV.supabaseUrl) {
      try { Object.assign(ENV, await (await origFetch(ENV.envUrl)).json()); } catch (err) { console.warn('Voice GIF: settings not loaded', err); }
    }
    if (!ENV.supabaseUrl || !ENV.supabaseAnonKey) { console.warn('Voice GIF: no Supabase settings, running signed out'); return; }
    const { createClient } = await import(SUPABASE_JS);
    sb = createClient(ENV.supabaseUrl, ENV.supabaseAnonKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
    });
    session = (await sb.auth.getSession()).data.session;
    sb.auth.onAuthStateChange((_event, next) => {
      const before = session?.user?.id || null;
      session = next;
      // Signing in or out swaps every setting: simplest and safest is a fresh start.
      if ((next?.user?.id || null) !== before) location.reload();
    });
    // callRpc, not rpc: rpc waits for `ready`, and this IS `ready` (it would wait for itself forever).
    if (session) await refreshSecrets(callRpc);
  })().catch((err) => console.error('Voice GIF: Supabase failed to load', err));

  async function rpc(name, args) {
    await ready;
    return callRpc(name, args);
  }
  async function callRpc(name, args) {
    if (!sb) throw httpError(503, 'Online features are not available');
    const { data, error } = await sb.rpc(name, args);
    if (error) throw httpError(error.code === '42501' ? 401 : 400, error.message);
    return data;
  }

  async function refreshSecrets(call = rpc) {
    try { secrets = (await call('voice_gif_secret_status')) || {}; } catch { secrets = {}; }
    return secrets;
  }

  // ---------- overlay channel ----------
  function joinChannel() {
    if (!sb || !overlayKey || channel) return;
    channel = sb.channel(`voice-gif:${overlayKey}`, { config: { broadcast: { self: false } } });
    // A freshly opened overlay asks "hello?": answer with what's on screen right now.
    channel.on('broadcast', { event: 'hello' }, () => { if (lastState) channel.send({ type: 'broadcast', event: 'state', payload: lastState }); })
      .subscribe();
  }
  function leaveChannel() {
    if (channel) { sb.removeChannel(channel); channel = null; }
  }

  // ---------- settings ----------
  let defaultsCache = null;
  async function defaults() {
    defaultsCache ||= await (await origFetch(here('app/default-config.json'))).json();
    return structuredClone(defaultsCache);
  }
  const readLocal = () => { try { return JSON.parse(localStorage.getItem(LOCAL_CONFIG) || 'null'); } catch { return null; } };
  const writeLocal = (cfg) => { try { localStorage.setItem(LOCAL_CONFIG, JSON.stringify(cfg)); } catch {} };

  async function loadConfig() {
    await ready;
    const base = await defaults();
    if (!user()) return (currentConfig = { ...base, ...(readLocal() || {}) });
    let r;
    try {
      r = await rpc('voice_gif_load', { p_rotate: false });
    } catch (err) {
      console.error('Voice GIF: could not load your settings', err);
      loadError = `Your saved settings didn't load (${err.message}). Using defaults; changes aren't saved until you reload.`;
      return (currentConfig = { ...base, ...(readLocal() || {}) });
    }
    overlayKey = r.overlayKey;
    joinChannel();
    emit();
    const saved = r.config && Object.keys(r.config).length ? r.config : null;
    // First sign-in: keep what you set up while signed out.
    return (currentConfig = { ...base, ...(saved || readLocal() || {}) });
  }

  let saveTimer = null, savePending = null;
  async function saveConfig(cfg) {
    currentConfig = cfg;
    preview.postMessage({ type: 'config', config: cfg });
    if (!user() || loadError) { writeLocal(cfg); return { ok: true, local: true }; } // never overwrite what we couldn't read
    // Sliders and toggles save often: send at most one save per 600 ms.
    savePending = cfg;
    clearTimeout(saveTimer);
    return new Promise((resolve, reject) => {
      saveTimer = setTimeout(async () => {
        try { await rpc('voice_gif_save', { p_config: savePending }); resolve({ ok: true }); }
        catch (err) { reject(err); }
      }, 600);
    });
  }

  function sendState(state) {
    lastState = state;
    preview.postMessage({ type: 'state', state });
    if (channel) channel.send({ type: 'broadcast', event: 'state', payload: state });
  }
  // The preview iframe asks for the current picture when it (re)loads.
  preview.onmessage = (e) => {
    if (e.data?.type === 'hello') {
      if (currentConfig) preview.postMessage({ type: 'config', config: currentConfig });
      if (lastState) preview.postMessage({ type: 'state', state: lastState });
    }
  };

  // ---------- GIFs ----------
  async function listUploads() {
    await ready;
    if (!user()) return [];
    const { data, error } = await sb.storage.from(BUCKET).list(user().id, { limit: 500, sortBy: { column: 'created_at', order: 'desc' } });
    if (error) return [];
    return data.filter((f) => f.name && !f.name.startsWith('.'))
      .map((f) => ({ name: f.name, url: sb.storage.from(BUCKET).getPublicUrl(`${user().id}/${f.name}`).data.publicUrl }));
  }
  async function uploadGif(file) {
    await ready;
    if (!user()) throw httpError(401, 'Sign in to upload your own GIFs');
    if (file.size > 15 * 1024 * 1024) throw httpError(400, 'That file is over 15 MB');
    const clean = file.name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'gif';
    const name = `${Date.now().toString(36)}-${clean}`.slice(0, 120);
    const { error } = await sb.storage.from(BUCKET).upload(`${user().id}/${name}`, file, { contentType: file.type, upsert: false });
    if (error) throw httpError(400, error.message);
    return sb.storage.from(BUCKET).getPublicUrl(`${user().id}/${name}`).data.publicUrl;
  }
  async function deleteUpload(name) {
    await ready;
    const { error } = await sb.storage.from(BUCKET).remove([`${user().id}/${name}`]);
    if (error) throw httpError(400, error.message);
  }

  // GIF play length, read from the file (frame delays), so "full" triggers play one loop.
  const gifInfoCache = new Map();
  async function gifInfo(src) {
    if (gifInfoCache.has(src)) return gifInfoCache.get(src);
    let info = { width: 0, height: 0, frames: 1, durationMs: 0 };
    try {
      const r = await origFetch(new URL(src, location.href));
      if (r.ok) info = parseGif(new Uint8Array(await r.arrayBuffer())) || info;
    } catch {}
    gifInfoCache.set(src, info);
    return info;
  }
  function parseGif(b) {
    if (b.length < 13 || String.fromCharCode(b[0], b[1], b[2]) !== 'GIF') return null;
    const u16 = (i) => b[i] | (b[i + 1] << 8);
    const width = u16(6), height = u16(8);
    let i = 13, durationMs = 0, frames = 0;
    if (b[10] & 0x80) i += 3 * (1 << ((b[10] & 7) + 1));
    const skipBlocks = () => { while (i < b.length && b[i]) i += b[i] + 1; i++; };
    while (i < b.length) {
      const c = b[i];
      if (c === 0x21) {
        if (b[i + 1] === 0xf9) { const d = u16(i + 4); durationMs += (d < 2 ? 10 : d) * 10; }
        i += 2; skipBlocks();
      } else if (c === 0x2c) {
        frames++;
        const f = b[i + 9]; i += 10;
        if (f & 0x80) i += 3 * (1 << ((f & 7) + 1));
        i++; skipBlocks();
      } else break;
    }
    return { width, height, frames, durationMs: frames > 1 ? durationMs : 0 };
  }

  // ---------- server functions (need your sign-in) ----------
  async function callFunction(path, body) {
    await ready;
    if (!user()) return json({ error: 'Sign in first' }, 401);
    const { data } = await sb.auth.getSession(); // refreshed token
    return origFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${data.session?.access_token || ''}` },
      body: JSON.stringify(body),
    });
  }
  async function toBase64(body) {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  }

  const AI = {
    claude: { label: 'Claude', key: 'anthropic', defaultModel: 'claude-haiku-5-5', models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] },
    gemini: { label: 'Gemini', key: 'gemini', defaultModel: 'gemini-3.5-flash-lite', models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash'] },
    nvidia: { label: 'NVIDIA', key: 'nvidia', defaultModel: 'meta/llama-3.3-70b-instruct', models: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-8b-instruct'] },
  };

  // ---------- /api/* answered here ----------
  const ROUTES = {
    '/api/config': async (url, init) => (init.method === 'POST' ? saveConfig(JSON.parse(init.body)) : loadConfig()),
    '/api/state': async (url, init) => { sendState(JSON.parse(init.body)); return new Response(null, { status: 204 }); },
    '/api/library': () => origFetch(here('library.json')),
    '/api/gifs': async () => [...(await (await origFetch(here('app/gifs.json'))).json()), ...(await listUploads()).map((f) => f.url)],
    '/api/gifinfo': (url) => gifInfo(url.searchParams.get('src') || ''),

    '/api/ai/status': async () => {
      await ready;
      const out = {};
      for (const [id, p] of Object.entries(AI)) {
        const ready = !!secrets[p.key];
        out[id] = { label: p.label, defaultModel: p.defaultModel, models: p.models, hasKey: ready, ready,
          message: ready ? `${p.label} ready` : user() ? `add your ${p.label} key in Settings → Advanced` : 'sign in and add a key' };
      }
      return out;
    },
    '/api/ai/classify': async (url, init) => callFunction(`${API}/ai-classify`, JSON.parse(init.body)),

    '/api/stt/status': async () => {
      await ready;
      const ok = !!secrets.groq;
      return { ready: ok, models: ['whisper-large-v3', 'whisper-large-v3-turbo'], defaultModel: 'whisper-large-v3',
        message: ok ? 'ready' : 'no Groq key (optional): the browser model is used' };
    },
    '/api/stt': async (url, init) => {
      const q = url.searchParams;
      return callFunction(`${API}/stt`, { wav: await toBase64(init.body), model: q.get('model') || '', lang: q.get('lang') || '', prompt: q.get('prompt') || '' });
    },

    '/api/realm/status': async () => { await ready; return { ready: !!user(), missing: user() ? [] : ['sign-in'] }; },
    '/api/realm/catalog': () => origFetch(here('realm-catalog.json')),
    '/api/realm/command': async (url, init) => {
      const b = JSON.parse(init.body);
      try {
        return await rpc('voice_control_me', { p_target: b.target, p_action: b.action, p_arg: b.arg ?? null, p_value: b.value ?? null });
      } catch (err) {
        if (/voice_control_me/.test(err.message) && /not find|does not exist/i.test(err.message)) {
          throw httpError(400, 'Realm Explorer voice control is not set up yet (run its voice_control.sql)');
        }
        throw err;
      }
    },

    // Meme images come from the app's server function; nothing to manage here.
    // Searched with your own Tenor / GIPHY key (Settings → Advanced).
    '/api/meme-media': (url) => callFunction(`${API}/meme-media`, Object.fromEntries(url.searchParams)),
    '/api/meme-media/status': () => ({ providers: { imgflip: true, giphy: true, tenor: true }, rejected: {}, cached: 0, job: {} }),
    '/api/meme-media/prefetch': () => ({}),
    '/api/meme-media/stop': () => ({}),
  };

  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href);
    const route = url.origin === location.origin && ROUTES[url.pathname];
    if (!route) return origFetch(input, init);
    try {
      const out = await route(url, init);
      return out instanceof Response ? out : json(out ?? {});
    } catch (err) {
      return json({ error: err.message, retryAfter: err.retryAfter || 0 }, err.status || 500);
    }
  };

  // ---------- for the page (account, OBS link, uploads, keys) ----------
  window.VoiceGifApp = {
    ready,
    onChange: (fn) => changeHandlers.add(fn),
    user,
    loadError: () => loadError,
    hasOnline: () => !!sb,
    overlayUrl: () => (overlayKey ? here(`overlay.html?key=${overlayKey}`) : ''),
    // Inside Realm Explorer its own sign-in is used (same site, so the same session).
    signInUrl: ENV.signInUrl || '',
    async rotateOverlayKey() {
      const r = await rpc('voice_gif_load', { p_rotate: true });
      leaveChannel();
      overlayKey = r.overlayKey;
      joinChannel();
      emit();
      if (lastState) setTimeout(() => sendState(lastState), 800);
    },
    async signInWith(provider) {
      await ready;
      const { error } = await sb.auth.signInWithOAuth({ provider, options: { redirectTo: here('./') } });
      if (error) throw error;
    },
    async signInEmail(email, password, create = false) {
      await ready;
      const { data, error } = create
        ? await sb.auth.signUp({ email, password, options: { emailRedirectTo: here('./') } })
        : await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      return create && !data.session ? 'Check your email to confirm your account, then sign in.' : '';
    },
    async signOut() { await ready; await sb.auth.signOut(); },
    listUploads,
    uploadGif,
    deleteUpload,
    secrets: () => ({ ...secrets }),
    async setSecret(provider, key) {
      secrets = (await rpc('voice_gif_set_secret', { p_provider: provider, p_key: key || '' })) || {};
      emit();
      return secrets;
    },
  };
})();
