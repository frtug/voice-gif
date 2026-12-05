// Runs the sentence-embedding model in a background thread, so building the meaning index
// (thousands of sentences) never freezes speech recognition or keyword matching.
const TRANSFORMERS_URL = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2';
const MODEL = 'Xenova/all-MiniLM-L6-v2';
let extractor = null;

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') {
      const { pipeline, env } = await import(TRANSFORMERS_URL);
      env.allowLocalModels = false;
      const files = {};
      extractor = await pipeline('feature-extraction', MODEL, {
        dtype: 'q8',
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = [p.loaded, p.total];
            const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
            self.postMessage({ type: 'progress', pct: Math.round((l / t) * 100) });
          }
        },
      });
      self.postMessage({ id, ok: true });
    } else if (type === 'embed') {
      const out = await extractor(data.texts, { pooling: 'mean', normalize: true });
      const flat = new Float32Array(out.data); // own copy, safe to transfer
      self.postMessage({ id, ok: true, flat, dim: out.dims[out.dims.length - 1] }, [flat.buffer]);
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
