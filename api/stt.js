// POST /api/stt  { wav: base64, model, lang, prompt } → { text, ... }
// Groq Whisper with the signed-in user's own Groq key (saved in Settings → Advanced).
// Without a key the app uses the free Whisper model that runs in the browser instead.
const stt = require('../stt');
const { send, requireUser, userKey, jsonBody, httpError } = require('./_lib');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') throw httpError(405, 'POST only');
    const user = await requireUser(req);
    const apiKey = await userKey(user.id, 'groq');
    if (!apiKey) throw httpError(401, 'No Groq key saved: add one in Settings → Advanced, or use the browser model');
    const body = await jsonBody(req);
    const wav = Buffer.from(String(body.wav || ''), 'base64');
    if (wav.length < 100 || wav.length > 3e6) throw httpError(400, 'Audio missing or too long');
    return send(res, 200, await stt.transcribe(wav, {
      model: body.model || '', language: body.lang || '', prompt: body.prompt || '', apiKey,
    }));
  } catch (err) {
    return send(res, err.status && err.status < 600 ? err.status : 500, { error: err.message, retryAfter: err.retryAfter || 0 });
  }
};
