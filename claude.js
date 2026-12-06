// Claude layer: understands what a spoken sentence MEANS and picks the best reaction.
//
// Runs on the server so your API key never reaches the browser. Credentials come from
// ANTHROPIC_API_KEY (put it in a .env file next to server.js; see .env.example).
//
// The control page calls this only when the local checks (keywords + in-browser AI) are
// unsure, or for every sentence if you choose that mode. Claude gets:
//   - a fixed catalogue of your reactions (cached between calls, so repeat calls are cheap)
//   - the last couple of sentences for context + the new sentence
// and must answer with JSON: { "reaction": <one id or "none">, "confidence": "high"|"medium"|"low" }
// (structured outputs guarantee the answer is one of your reaction ids).

const DEFAULT_MODEL = 'claude-opus-5-5';

let Anthropic = null;
let client = null;
let loadError = null;

const keyedClients = new Map(); // apiKey -> client (hosted app: each user's own key)
async function getClient(apiKey) {
  if (apiKey && keyedClients.has(apiKey)) return keyedClients.get(apiKey);
  if (!apiKey && client) return client;
  if (!Anthropic) {
    try {
      Anthropic = (await import('@anthropic-ai/sdk')).default;
    } catch {
      loadError = 'Anthropic SDK not installed. Run: npm install';
      throw new Error(loadError);
    }
  }
  if (apiKey) {
    const c = new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000 });
    if (keyedClients.size > 200) keyedClients.clear();
    keyedClients.set(apiKey, c);
    return c;
  }
  client = new Anthropic({ maxRetries: 1, timeout: 15_000 });
  return client;
}

function status() {
  const hasKey = !!(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
  let sdk = true;
  try { require.resolve('@anthropic-ai/sdk'); } catch { sdk = false; }
  return {
    sdk,
    hasKey,
    ready: sdk && hasKey,
    message: !sdk ? 'Run npm install to add the Anthropic SDK'
      : !hasKey ? 'No API key: add ANTHROPIC_API_KEY to .env and restart npm start'
        : 'Claude ready',
  };
}

// System prompt = instructions + catalogue. Kept byte-identical between calls (same catalogue
// → same text) so prompt caching can reuse it.
function buildSystem(catalog) {
  const lines = catalog.map((t) => {
    const parts = [`id: ${t.id}`];
    if (t.caption) parts.push(`shows: "${t.caption}"`);
    if (t.keywords?.length) parts.push(`keywords: ${t.keywords.join(', ')}`);
    if (t.examples?.length) parts.push(`examples: ${t.examples.map((e) => `"${e}"`).join('; ')}`);
    return '- ' + parts.join(' | ');
  });
  return [
    'You pick on-screen reactions for a live streamer. Each sentence the streamer says arrives as speech-to-text, which often mishears words (e.g. "gigi" for "GG", "pug champ" for "PogChamp"). Read for what the streamer meant.',
    '',
    'Choose the ONE reaction whose meaning clearly matches the latest sentence, so viewers instantly get what the streamer is expressing. Answer "none" when the sentence is ordinary talk (explaining, describing gameplay, small talk) or nothing fits well; showing a wrong reaction is worse than showing nothing.',
    'confidence: "high" = the streamer is plainly expressing this; "medium" = likely; "low" = a stretch.',
    '',
    'Reactions:',
    ...lines,
  ].join('\n');
}

async function classify({ text, context = [], catalog = [], model, apiKey }) {
  if (!text || !catalog.length) return { reaction: 'none', confidence: 'low' };
  if (!apiKey && !status().hasKey) {
    const e = new Error('No API key: add ANTHROPIC_API_KEY to .env and restart npm start');
    e.friendly = 401;
    throw e;
  }
  const c = await getClient(apiKey);
  const ids = [...new Set(catalog.map((t) => t.id))];
  const t0 = Date.now();

  const recent = context.slice(-2).filter(Boolean);
  const userText = (recent.length ? `Earlier: ${recent.map((s) => `"${s}"`).join(' ')}\n` : '') + `Latest sentence: "${text}"`;

  const useModel = model || DEFAULT_MODEL;
  const response = await c.beta.messages.create({
    model: useModel,
    max_tokens: 2048,
    // Refusal fallback: if a safety classifier declines, the API re-runs on a fallback model.
    // Offered on Opus / Sonnet 5.5 (and Fable), not on Haiku.
    ...(/^claude-(opus|sonnet|fable)/.test(useModel) ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}),
    output_config: {
      effort: 'low', // a quick classification; keeps latency and cost down
      format: {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: {
            reaction: { type: 'string', enum: [...ids, 'none'] },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          },
          required: ['reaction', 'confidence'],
          additionalProperties: false,
        },
      },
    },
    system: [{ type: 'text', text: buildSystem(catalog), cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: userText }],
  });

  const ms = Date.now() - t0;
  const usage = {
    input: response.usage.input_tokens,
    cacheRead: response.usage.cache_read_input_tokens || 0,
    cacheWrite: response.usage.cache_creation_input_tokens || 0,
    output: response.usage.output_tokens,
  };
  if (response.stop_reason === 'refusal') {
    return { reaction: 'none', confidence: 'low', refusal: true, ms, model: response.model, usage };
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  let parsed = { reaction: 'none', confidence: 'low' };
  try { parsed = JSON.parse(textBlock?.text || '{}'); } catch {}
  if (!ids.includes(parsed.reaction)) parsed.reaction = 'none';
  return { ...parsed, ms, model: response.model, usage };
}

// Turn SDK errors into a short message for the control page (most specific first).
function describeError(err) {
  if (err.friendly) return { status: err.friendly, error: err.message };
  if (!Anthropic) return { status: 503, error: loadError || String(err.message || err) };
  if (err instanceof Anthropic.AuthenticationError) return { status: 401, error: 'Invalid API key (check ANTHROPIC_API_KEY in .env)' };
  if (err instanceof Anthropic.PermissionDeniedError) return { status: 403, error: 'This API key is not allowed to use that model' };
  if (err instanceof Anthropic.NotFoundError) return { status: 404, error: 'Model not found: check the model name' };
  if (err instanceof Anthropic.RateLimitError) return { status: 429, error: 'Rate limited / spend cap reached; try again shortly' };
  if (err instanceof Anthropic.BadRequestError) return { status: 400, error: `Bad request: ${err.message}` };
  if (err instanceof Anthropic.APIConnectionError) return { status: 502, error: 'Cannot reach the Claude API (offline?)' };
  if (err instanceof Anthropic.APIError) return { status: err.status || 500, error: `Claude API error ${err.status}: ${err.message}` };
  return { status: 500, error: String(err.message || err) };
}

module.exports = { classify, status, describeError, buildSystem, DEFAULT_MODEL };
