// POST /api/ai-classify  { provider, model, text, context, catalog } → { reaction, confidence, ... }
// Cloud meaning match with the signed-in user's own key (Claude, Gemini or NVIDIA).
const ai = require('../providers');
const { send, requireUser, userKey, jsonBody, httpError } = require('./_lib');

const KEY_FOR = { claude: 'anthropic', gemini: 'gemini', nvidia: 'nvidia' };

module.exports = async (req, res) => {
  let body = {};
  try {
    if (req.method !== 'POST') throw httpError(405, 'POST only');
    const user = await requireUser(req);
    body = await jsonBody(req);
    const provider = KEY_FOR[body.provider] ? body.provider : 'claude';
    const apiKey = await userKey(user.id, KEY_FOR[provider]);
    if (!apiKey) throw httpError(401, `No ${provider} key saved: add one in Settings → Advanced`);
    const catalog = Array.isArray(body.catalog) ? body.catalog.slice(0, 60) : [];
    const context = Array.isArray(body.context) ? body.context.slice(-3).map(String) : [];
    return send(res, 200, await ai.classify({
      provider, model: String(body.model || ''), text: String(body.text || '').slice(0, 500), context, catalog, apiKey,
    }));
  } catch (err) {
    if (err.status) return send(res, err.status < 600 ? err.status : 500, { error: err.message });
    const e = ai.describeError(err, body.provider);
    return send(res, e.status, { error: e.error });
  }
};
