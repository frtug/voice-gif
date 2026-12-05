// Cloud AI providers for the "understand what I meant" layer.
//
//   claude  → Anthropic SDK (claude.js): structured output guarantees a valid reaction id
//   gemini  → Google's OpenAI-compatible endpoint (beta on Google's side)
//   nvidia  → NVIDIA NIM hosted API (OpenAI-compatible)
//   custom  → any OpenAI-compatible server: Groq, OpenRouter, Together, local Ollama / LM Studio…
//
// Keys live in .env (see .env.example) and never reach the browser.

const claude = require('./claude');

const PRESETS = {
  gemini: {
    label: 'Gemini',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    baseURLEnv: 'GEMINI_BASE_URL', // optional override (proxy)
    keyEnv: 'GEMINI_API_KEY',
    defaultModel: 'gemini-3.5-flash-lite',
    models: ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-4-hydrogen'],
  },
  nvidia: {
    label: 'NVIDIA',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    baseURLEnv: 'NVIDIA_BASE_URL', // optional override (self-hosted NIM)
    keyEnv: 'NVIDIA_API_KEY',
    defaultModel: 'meta/llama-3.3-70b-instruct',
    models: ['meta/llama-3.3-70b-instruct', 'meta/llama-3.1-8b-instruct', 'nvidia/nemotron-3-nano-30b-a3b', 'openai/gpt-oss-20b'],
  },
  custom: {
    label: 'Custom',
    baseURLEnv: 'CUSTOM_AI_BASE_URL', // e.g. http://localhost:11434/v1 for Ollama
    keyEnv: 'CUSTOM_AI_API_KEY',      // optional for local servers
    keyOptional: true,
    defaultModel: '',
    models: [],
  },
};

function providerInfo() {
  const out = {
    claude: {
      label: 'Claude', defaultModel: claude.DEFAULT_MODEL,
      models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
      ...claude.status(),
    },
  };
  for (const [id, p] of Object.entries(PRESETS)) {
    const baseURL = process.env[p.baseURLEnv] || p.baseURL || '';
    const hasKey = !!process.env[p.keyEnv];
    const ready = !!baseURL && (hasKey || p.keyOptional);
    out[id] = {
      label: p.label, defaultModel: p.defaultModel, models: p.models, hasKey, ready,
      message: ready ? `${p.label} ready`
        : !baseURL ? `Set ${p.baseURLEnv} in .env and restart`
          : `No key: add ${p.keyEnv} to .env and restart`,
    };
  }
  return out;
}

// Same instructions as the Claude layer, plus an explicit JSON reply format (these
// endpoints don't all support enforced schemas, so we ask for JSON and validate it).
function systemPrompt(catalog) {
  return claude.buildSystem(catalog) + '\n\nReply with ONLY a JSON object, no other text: ' +
    '{"reaction": "<one id from the list, or none>", "confidence": "high" | "medium" | "low"}';
}

function extractJSON(text) {
  const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/g, ''); // reasoning models
  const matches = cleaned.match(/\{[^{}]*\}/g) || [];
  for (const m of matches.reverse()) { try { return JSON.parse(m); } catch {} }
  return null;
}

async function classifyOpenAICompat(providerId, { text, context = [], catalog = [], model, apiKey }) {
  const p = PRESETS[providerId];
  const baseURL = (process.env[p.baseURLEnv] || p.baseURL || '').replace(/\/+$/, '');
  const key = apiKey || process.env[p.keyEnv];
  const useModel = model || p.defaultModel;
  if (!baseURL) throw httpError(400, `Set ${p.baseURLEnv} in .env`);
  if (!useModel) throw httpError(400, `Choose a model for ${p.label}`);
  if (!key && !p.keyOptional) throw httpError(401, `No key: add ${p.keyEnv} to .env`);

  const ids = [...new Set(catalog.map((t) => t.id))];
  const recent = context.slice(-2).filter(Boolean);
  const userText = (recent.length ? `Earlier: ${recent.map((s) => `"${s}"`).join(' ')}\n` : '') + `Latest sentence: "${text}"`;
  const t0 = Date.now();

  let res;
  try {
    res = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify({
        model: useModel,
        temperature: 0,
        max_tokens: 400,
        messages: [
          { role: 'system', content: systemPrompt(catalog) },
          { role: 'user', content: userText },
        ],
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw httpError(502, err.name === 'TimeoutError' ? `${p.label} timed out` : `Cannot reach ${p.label} (${baseURL})`);
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || body?.detail || body?.message || res.statusText;
    if (res.status === 401 || res.status === 403) throw httpError(401, `${p.label}: invalid API key (${p.keyEnv})`);
    if (res.status === 404) throw httpError(404, `${p.label}: model "${useModel}" not found`);
    if (res.status === 429) throw httpError(429, `${p.label}: rate limited, try again shortly`);
    throw httpError(res.status, `${p.label} error ${res.status}: ${msg}`);
  }

  const content = body.choices?.[0]?.message?.content;
  const parsed = extractJSON(Array.isArray(content) ? content.map((c) => c.text || '').join('') : content) || {};
  const reaction = ids.includes(parsed.reaction) ? parsed.reaction : 'none';
  const confidence = ['high', 'medium', 'low'].includes(parsed.confidence) ? parsed.confidence : 'low';
  return {
    reaction, confidence, ms: Date.now() - t0, model: body.model || useModel,
    usage: { input: body.usage?.prompt_tokens || 0, cacheRead: 0, cacheWrite: 0, output: body.usage?.completion_tokens || 0 },
  };
}

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

async function classify(req) {
  const provider = req.provider || 'claude';
  if (provider === 'claude') return claude.classify(req);
  if (!PRESETS[provider]) throw httpError(400, `Unknown provider: ${provider}`);
  return classifyOpenAICompat(provider, req);
}

function describeError(err, provider) {
  if (provider === 'claude' || !provider) return claude.describeError(err);
  return { status: err.status || 500, error: err.message };
}

module.exports = { classify, describeError, providerInfo };
