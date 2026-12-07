// POST /api/meme-media { id, q, imgflip } → { url, source }
// Imgflip first (free), then the signed-in user's own GIPHY / Tenor key (Settings → Advanced).
const memes = require('../memes');
const { send, requireUser, userKey, jsonBody, httpError } = require('./_lib');

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') throw httpError(405, 'POST only');
    const user = await requireUser(req);
    const body = await jsonBody(req);
    const id = String(body.id || '');
    if (!id || id.length > 200) throw httpError(400, 'id required');
    const meme = { id, search: String(body.q || '').slice(0, 120), imgflip: String(body.imgflip || '').slice(0, 120) };
    const [giphy, tenor] = await Promise.all([userKey(user.id, 'giphy'), userKey(user.id, 'tenor')]);
    if (!giphy && !tenor && !meme.imgflip) throw httpError(401, 'Memes need your own Tenor or GIPHY key: add one in Settings → Advanced');
    return send(res, 200, await memes.resolve(meme, { giphy, tenor }));
  } catch (err) {
    return send(res, err.status && err.status < 600 ? err.status : 500, { url: '', error: err.message });
  }
};
