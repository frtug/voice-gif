// Speech-to-text through Groq's hosted Whisper (whisper-large-v3).
// The browser sends one short WAV per spoken phrase; we forward it to Groq and return clean text.
// The key stays on this server (.env), never in the browser.

const BASE = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const DEFAULT_MODEL = 'whisper-large-v3';
const MODELS = ['whisper-large-v3', 'whisper-large-v3-turbo'];

const key = () => process.env.GROQ_WHISPER_API_KEY || process.env.GROQ_API_KEY || '';

// Whisper "hears" these in silence, fan noise or music. On a stream they would fire
// "thanks"/"subscribe" reactions you never said, so they're dropped when they are the whole segment and the audio looks like noise.
const HALLUCINATIONS = new Set([
  'thank you', 'thank you very much', 'thanks for watching', 'thank you for watching',
  'thanks for watching and see you next time', 'please subscribe', 'subscribe to my channel',
  'like and subscribe', 'you', 'so', 'okay', 'oh', 'hmm', 'uh', 'um',
  'subtitles by the amara org community', 'transcribed by', 'music', 'applause', 'silence',
]);
const norm = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

function status() {
  const hasKey = !!key();
  return {
    ready: hasKey, models: MODELS, defaultModel: DEFAULT_MODEL,
    message: hasKey ? 'ready' : 'no key: add GROQ_WHISPER_API_KEY to .env and restart',
  };
}

// wav: Buffer (16 kHz mono 16-bit WAV). Returns { text, ms, dropped?, audioSec }.
// apiKey: a user's own Groq key (hosted app); falls back to .env.
async function transcribe(wav, { model, language, prompt, apiKey } = {}) {
  const k = apiKey || key();
  if (!k) {
    const e = new Error('Groq key missing: add GROQ_WHISPER_API_KEY to .env and restart npm start');
    e.status = 401; throw e;
  }
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'speech.wav');
  form.append('model', model || DEFAULT_MODEL);
  form.append('response_format', 'verbose_json'); // per-segment confidence, used to drop noise
  form.append('temperature', '0');
  if (language) form.append('language', language);       // "en", "hi"… skips auto-detect: faster + no wrong-language output
  if (prompt) form.append('prompt', prompt.slice(0, 800)); // spelling hints: game words, names

  const t0 = Date.now();
  const res = await fetch(`${BASE}/audio/transcriptions`, {
    method: 'POST', headers: { Authorization: `Bearer ${k}` }, body: form,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try { msg = JSON.parse(body).error?.message || body; } catch {}
    const e = new Error(`Groq ${res.status}: ${msg.slice(0, 300)}`);
    e.status = res.status;
    e.retryAfter = Number(res.headers.get('retry-after')) || 0;
    throw e;
  }
  const j = await res.json();
  const ms = Date.now() - t0;
  const audioSec = j.duration || 0;

  // Keep only segments Whisper is fairly sure contain speech.
  const segs = Array.isArray(j.segments) ? j.segments : null;
  let text = segs
    ? segs.filter((s) => !(s.no_speech_prob > 0.6 && s.avg_logprob < -0.7) && s.avg_logprob > -1.2)
        .map((s) => s.text).join(' ')
    : j.text || '';
  text = text.replace(/\[[^\]]*\]|\([^)]*\)|[♪♫]/g, '').replace(/\s+/g, ' ').trim();
  // A real "thank you" to a donor is kept; the phantom one comes with a high no-speech score.
  const noSpeech = segs ? Math.max(0, ...segs.map((s) => s.no_speech_prob || 0)) : 0;
  const dropped = !text || (HALLUCINATIONS.has(norm(text)) && (noSpeech > 0.2 || audioSec < 1.2));
  return { text: dropped ? '' : text, raw: (j.text || '').trim(), dropped, ms, audioSec, model: model || DEFAULT_MODEL };
}

module.exports = { transcribe, status, DEFAULT_MODEL };
