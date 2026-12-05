// Runs the hosted (Vercel) version on this computer: static public/ + the api/ functions,
// with the same rewrites as vercel.json. Usage: npm run dev:web  (port 3220, or PORT=…)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const PUBLIC = path.join(root, 'public');
const PORT = Number(process.env.PORT) || 3220;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.gif': 'image/gif', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.webm': 'video/webm', '.mp4': 'video/mp4', '.svg': 'image/svg+xml' };

// The api functions read SUPABASE_* from the environment; fall back to the desktop app's REALM_* values.
process.env.SUPABASE_URL ||= process.env.REALM_SUPABASE_URL || '';
process.env.SUPABASE_ANON_KEY ||= process.env.REALM_SUPABASE_ANON_KEY || '';

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;
  const fn = p.match(/^\/api\/([a-z0-9-]+)$/);
  if (fn && fs.existsSync(path.join(root, 'api', `${fn[1]}.js`))) {
    try { return await require(path.join(root, 'api', `${fn[1]}.js`))(req, res); }
    catch (err) { res.statusCode = 500; return res.end(String(err.message)); }
  }
  if (p === '/') p = '/control.html';
  if (p === '/overlay') p = '/overlay.html';
  const file = path.normalize(path.join(PUBLIC, decodeURIComponent(p)));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('Not found'); }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}).listen(PORT, '127.0.0.1', () => console.log(`\n  Voice GIF (web version) on http://localhost:${PORT}/\n`));
