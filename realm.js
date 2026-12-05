// Realm Explorer (dbd.cabon.in) voice control: sends map / chase timer / killer streak / celebration commands
// to its Supabase function voice_control() with your private control key.
// The key lives only in .env on this computer; the browser never sees it.
//
// .env:
//   REALM_SUPABASE_URL=https://xxxx.supabase.co       (same as Realm Explorer's VITE_SUPABASE_URL)
//   REALM_SUPABASE_ANON_KEY=...                         (Realm Explorer's public/publishable key)
//   REALM_CONTROL_KEY=...                               (Realm Explorer → Voice control → Copy)
const fs = require('fs');
const path = require('path');

const CATALOG = path.join(__dirname, 'db', 'realm-catalog.json');
const env = (k) => (process.env[k] || '').trim();

function status() {
  const missing = ['REALM_SUPABASE_URL', 'REALM_SUPABASE_ANON_KEY', 'REALM_CONTROL_KEY'].filter((k) => !env(k));
  let catalog = { maps: 0, killers: 0 };
  try { const c = JSON.parse(fs.readFileSync(CATALOG, 'utf8')); catalog = { maps: c.maps.length, killers: c.killers.length }; } catch {}
  return { ready: !missing.length, missing, catalog };
}

function catalog() {
  try { return JSON.parse(fs.readFileSync(CATALOG, 'utf8')); } catch { return { maps: [], killers: [] }; }
}

const ACTIONS = {
  map: ['set'],
  chase: ['start', 'pause', 'reset', 'restart'],
  streak: ['add', 'set', 'show', 'reset_all'],
  festive: ['play', 'stop'],
};

async function command({ target, action, arg = null, value = null }) {
  const st = status();
  if (!st.ready) {
    const e = new Error(`Realm Explorer not connected: add ${st.missing.join(', ')} to .env and restart`);
    e.status = 400; throw e;
  }
  if (!ACTIONS[target]?.includes(action)) { const e = new Error(`Unknown command ${target}/${action}`); e.status = 400; throw e; }
  const res = await fetch(`${env('REALM_SUPABASE_URL').replace(/\/$/, '')}/rest/v1/rpc/voice_control`, {
    method: 'POST',
    headers: {
      apikey: env('REALM_SUPABASE_ANON_KEY'),
      Authorization: `Bearer ${env('REALM_SUPABASE_ANON_KEY')}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ p_key: env('REALM_CONTROL_KEY'), p_target: target, p_action: action, p_arg: arg, p_value: value }),
    signal: AbortSignal.timeout(8000),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = { message: text }; }
  if (!res.ok) {
    let msg = body.message || body.error || `HTTP ${res.status}`;
    if (/voice_control/.test(msg) && /not find|does not exist/i.test(msg)) msg = 'voice_control() is missing: run supabase/voice_control.sql in Realm Explorer\'s Supabase';
    if (/Unknown control key/.test(msg)) msg = 'Control key rejected: copy it again from Realm Explorer → Voice control';
    const e = new Error(msg); e.status = res.status; throw e;
  }
  return body;
}

module.exports = { status, catalog, command };
