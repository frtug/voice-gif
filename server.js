// Voice GIF relay: zero-dependency Node server.
// - Serves the control page (/) and the OBS overlay (/overlay)
// - Control page POSTs display state -> broadcast to overlays via Server-Sent Events
// - Reads/writes config.json so trigger edits persist
const http = require('http');
const fs = require('fs');
const path = require('path');
const ai = require('./providers');
const stt = require('./stt');
const memes = require('./memes');
const realm = require('./realm');

const PORT = Number(process.env.PORT) || 3210;
const PUBLIC = path.join(__dirname, 'public');
const GIFS = path.join(PUBLIC, 'gifs');
const CONFIG = path.join(__dirname, 'config.json');
const DB = path.join(__dirname, 'db', 'reactions');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.gif': 'image/gif', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.webm': 'video/webm', '.mp4': 'video/mp4', '.svg': 'image/svg+xml',
};

const clients = new Set();
let lastState = { mode: 'idle' };

function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) res.write(msg);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 1e6) req.destroy(); });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

// ---- GIF info: width, height, total play length (ms) ----
// Lets the control page play a trigger for exactly one full loop of its GIF.
const gifInfoCache = new Map();

function parseGif(buf) {
  if (buf.length < 13 || buf.toString('latin1', 0, 3) !== 'GIF') return null;
  const width = buf.readUInt16LE(6), height = buf.readUInt16LE(8);
  let i = 13, durationMs = 0, frames = 0;
  if (buf[10] & 0x80) i += 3 * (1 << ((buf[10] & 7) + 1));
  const skipBlocks = () => { while (i < buf.length && buf[i]) i += buf[i] + 1; i++; };
  while (i < buf.length) {
    const b = buf[i];
    if (b === 0x21) {                       // extension
      if (buf[i + 1] === 0xf9) {            // graphic control: frame delay in 1/100 s
        const d = buf.readUInt16LE(i + 4);
        durationMs += (d < 2 ? 10 : d) * 10; // browsers treat 0/1 as 100ms
      }
      i += 2; skipBlocks();
    } else if (b === 0x2c) {                // image frame
      frames++;
      const f = buf[i + 9]; i += 10;
      if (f & 0x80) i += 3 * (1 << ((f & 7) + 1));
      i++; skipBlocks();
    } else break;                           // 0x3b trailer or junk
  }
  return { width, height, frames, durationMs: frames > 1 ? durationMs : 0 };
}

async function gifInfo(src) {
  if (gifInfoCache.has(src)) return gifInfoCache.get(src);
  let buf;
  if (/^https?:\/\//i.test(src)) {
    const r = await fetch(src);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    buf = Buffer.from(await r.arrayBuffer());
  } else {
    const file = path.normalize(path.join(PUBLIC, src.split('#')[0]));
    if (!file.startsWith(PUBLIC)) throw new Error('bad path');
    buf = fs.readFileSync(file);
  }
  const info = parseGif(buf) || { width: 0, height: 0, frames: 1, durationMs: 0 };
  gifInfoCache.set(src, info);
  return info;
}

function readBinary(req, max = 8e6) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > max) { req.destroy(); reject(new Error('audio too large')); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readLibrary() {
  const files = fs.existsSync(DB) ? fs.readdirSync(DB).filter((f) => f.endsWith('.json'))
    .sort((a, b) => (parseInt(a, 10) || 999) - (parseInt(b, 10) || 999) || a.localeCompare(b)) : [];
  return files.map((f) => {
    const category = f.replace(/\.json$/, '').replace(/^\d+-/, '');
    try {
      const j = JSON.parse(fs.readFileSync(path.join(DB, f), 'utf8'));
      let reactions = j.reactions || [];
      // Memes: fill in images already found earlier (db/meme-media.json)
      if (j.meme) reactions = reactions.map((r) => (r.gif ? r : { ...r, gif: memes.cached(`${category}.${r.id}`) }));
      return { category, file: f, title: j.title || category, icon: j.icon || '', game: !!j.game, short: !!j.short,
        meme: !!j.meme, platform: j.platform || '', platformName: j.platformName || '', reactions };
    } catch (e) {
      return { category, file: f, title: f, icon: '⚠️', error: `Invalid JSON: ${e.message}`, reactions: [] };
    }
  });
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  try {
    if (p === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive',
      });
      res.write('retry: 1000\n\n');
      res.write(`event: state\ndata: ${JSON.stringify(lastState)}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (p === '/api/state' && req.method === 'POST') {
      lastState = JSON.parse(await readBody(req));
      broadcast('state', lastState);
      res.writeHead(204); res.end();
      return;
    }

    if (p === '/api/config') {
      if (req.method === 'POST') {
        const cfg = JSON.parse(await readBody(req));
        fs.writeFileSync(CONFIG, JSON.stringify(cfg, null, 2));
        broadcast('config', cfg);
        return json(res, 200, { ok: true });
      }
      return json(res, 200, JSON.parse(fs.readFileSync(CONFIG, 'utf8')));
    }

    // Cloud AI layer: Claude, Gemini, NVIDIA or any OpenAI-compatible server (providers.js)
    if (p === '/api/ai/status') return json(res, 200, ai.providerInfo());

    if (p === '/api/ai/classify' && req.method === 'POST') {
      let body = {};
      try {
        body = JSON.parse(await readBody(req));
        return json(res, 200, await ai.classify(body));
      } catch (err) {
        const e = ai.describeError(err, body.provider);
        console.error(`[${body.provider || 'ai'}]`, e.error);
        return json(res, e.status, { error: e.error });
      }
    }

    // Speech-to-text: Groq Whisper (stt.js). Body = WAV bytes; options in the query string.
    if (p === '/api/stt/status') return json(res, 200, stt.status());

    if (p === '/api/stt' && req.method === 'POST') {
      try {
        const wav = await readBinary(req);
        const q = url.searchParams;
        return json(res, 200, await stt.transcribe(wav, {
          model: q.get('model') || '', language: q.get('lang') || '', prompt: q.get('prompt') || '',
        }));
      } catch (err) {
        console.error('[whisper]', err.message);
        return json(res, err.status || 500, { error: err.message, retryAfter: err.retryAfter || 0 });
      }
    }

    // Realm Explorer voice commands (realm.js): map, chase timer, killer streak
    if (p === '/api/realm/status') return json(res, 200, realm.status());
    if (p === '/api/realm/catalog') return json(res, 200, realm.catalog());
    if (p === '/api/realm/command' && req.method === 'POST') {
      try {
        return json(res, 200, await realm.command(JSON.parse(await readBody(req))));
      } catch (err) {
        console.error('[realm]', err.message);
        return json(res, err.status && err.status < 600 ? err.status : 500, { error: err.message });
      }
    }

    // File database: every db/reactions/*.json is one category. Read fresh each time,
    // so editing a file + reloading the control page is enough.
    if (p === '/api/library') return json(res, 200, readLibrary());

    // Meme images (memes.js): looked up once, then cached in db/meme-media.json
    if (p === '/api/meme-media/status') return json(res, 200, memes.status());
    if (p === '/api/meme-media/prefetch' && req.method === 'POST') {
      const list = readLibrary().filter((c) => c.meme).flatMap((c) => c.reactions
        .filter((r) => !r.gif).map((r) => ({ id: `${c.category}.${r.id}`, search: r.search || r.name, imgflip: r.imgflip })));
      return json(res, 200, memes.prefetch(list));
    }
    if (p === '/api/meme-media/stop' && req.method === 'POST') return json(res, 200, memes.stopPrefetch());
    if (p === '/api/meme-media') {
      const q = url.searchParams;
      try {
        return json(res, 200, await memes.resolve({ id: q.get('id'), search: q.get('q'), imgflip: q.get('imgflip') }));
      } catch (err) {
        console.error('[memes]', err.message);
        return json(res, err.status || 500, { url: '', error: err.message });
      }
    }

    if (p === '/api/gifinfo') {
      return json(res, 200, await gifInfo(url.searchParams.get('src') || ''));
    }

    if (p === '/api/gifs') {
      const files = fs.readdirSync(GIFS).filter((f) => /\.(gif|png|jpe?g|webp|webm|mp4)$/i.test(f));
      return json(res, 200, files.map((f) => `gifs/${f}`));
    }

    // Static files
    let rel = p === '/' ? '/control.html' : p === '/overlay' ? '/overlay.html' : p;
    const file = path.normalize(path.join(PUBLIC, decodeURIComponent(rel)));
    if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  } catch (err) {
    json(res, 400, { error: String(err.message || err) });
  }
});

// Keep SSE connections alive through proxies / OBS
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 15000);

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is already in use — Voice GIF is probably already running.`);
    console.error(`  Open http://localhost:${PORT}/ or stop the other copy:  kill $(lsof -t -iTCP:${PORT} -sTCP:LISTEN)`);
    console.error(`  Or use another port:  PORT=3211 npm start   (then update the OBS URL)\n`);
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  Voice GIF running\n`);
  console.log(`  Control (open in Chrome):   http://localhost:${PORT}/`);
  console.log(`  OBS Browser Source URL:     http://localhost:${PORT}/overlay\n`);
});
