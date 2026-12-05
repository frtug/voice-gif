// Shared helpers for the hosted app's server functions (Vercel). Files starting with "_" are not routes.
//
// Env (Vercel → Settings → Environment Variables):
//   SUPABASE_URL, SUPABASE_ANON_KEY       same project as Realm Explorer (public values)
//   SUPABASE_SERVICE_ROLE_KEY             server only: reads users' saved AI keys
//   GIPHY_API_KEY, TENOR_API_KEY          the app's meme image keys, shared by everyone

const env = (k) => (process.env[k] || '').trim();
const SUPABASE_URL = () => env('SUPABASE_URL').replace(/\/$/, '');

function send(res, code, data, headers = {}) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(data));
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// The signed-in user from "Authorization: Bearer <supabase access token>", checked with Supabase.
async function requireUser(req) {
  const auth = req.headers.authorization || '';
  if (!/^Bearer\s+\S+/.test(auth)) throw httpError(401, 'Sign in first');
  const r = await fetch(`${SUPABASE_URL()}/auth/v1/user`, {
    headers: { apikey: env('SUPABASE_ANON_KEY'), Authorization: auth },
    signal: AbortSignal.timeout(6000),
  });
  if (!r.ok) throw httpError(401, 'Your sign-in expired: sign in again');
  const user = await r.json();
  if (!user?.id) throw httpError(401, 'Sign in first');
  return user;
}

// A user's own saved key for a provider ('groq' | 'anthropic' | 'gemini' | 'nvidia'), or ''.
async function userKey(userId, provider) {
  const service = env('SUPABASE_SERVICE_ROLE_KEY');
  if (!service) throw httpError(500, 'Server is missing SUPABASE_SERVICE_ROLE_KEY');
  const u = `${SUPABASE_URL()}/rest/v1/voice_gif_secrets?select=api_key&user_id=eq.${encodeURIComponent(userId)}&provider=eq.${encodeURIComponent(provider)}`;
  const r = await fetch(u, { headers: { apikey: service, Authorization: `Bearer ${service}` }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw httpError(500, 'Could not read your saved key');
  const rows = await r.json();
  return rows[0]?.api_key || '';
}

// JSON body (Vercel parses it already; fall back to reading the stream).
async function jsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

module.exports = { send, httpError, requireUser, userKey, jsonBody, env };
