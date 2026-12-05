// GET /api/meme-media?id=&q=&imgflip= → { url, source }
// Finds a meme's image with the app's GIPHY/Tenor keys (memes.js). Answers are cached on
// Vercel's CDN for 30 days, so each meme is searched about once for everyone.
const memes = require('../memes');
const { send } = require('./_lib');

module.exports = async (req, res) => {
  const q = new URL(req.url, 'http://x').searchParams;
  const id = q.get('id') || '';
  if (!id || id.length > 200) return send(res, 400, { url: '', error: 'id required' });
  try {
    const r = await memes.resolve({ id, search: (q.get('q') || '').slice(0, 120), imgflip: (q.get('imgflip') || '').slice(0, 120) });
    const cache = r.url ? 'public, max-age=86400, s-maxage=2592000' : 'public, s-maxage=3600';
    return send(res, 200, r, { 'Cache-Control': cache, 'CDN-Cache-Control': cache });
  } catch (err) {
    return send(res, err.status && err.status < 600 ? err.status : 500, { url: '', error: err.message });
  }
};
