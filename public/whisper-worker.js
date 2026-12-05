// Local Whisper: OpenAI's Whisper running fully in the browser (ONNX on WebAssembly, CPU only).
// No server, no GPU, no API key, no rate limit. The model downloads once and the browser caches it.
//   onnx-community/whisper-tiny.en   ~40 MB  fastest, English only (default)
//   onnx-community/whisper-base.en   ~80 MB  more accurate, ~2x slower, English only
//   onnx-community/whisper-tiny      ~40 MB  multilingual (Hindi, Hinglish…)
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';

env.allowLocalModels = false;
let asr = null, loadedModel = '';

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') {
      if (asr && loadedModel === data.model) return self.postMessage({ id, ok: true });
      asr = null;
      const files = {};
      asr = await pipeline('automatic-speech-recognition', data.model, {
        dtype: 'q8',      // 8-bit: small download, low RAM, runs on any machine
        device: 'wasm',   // CPU; works everywhere
        progress_callback: (p) => {
          if (p.status === 'progress' && p.total) {
            files[p.file] = [p.loaded, p.total];
            const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
            self.postMessage({ type: 'progress', pct: Math.round((100 * l) / t), mb: (t / 1e6).toFixed(0) });
          }
        },
      });
      await asr(new Float32Array(16000)); // warm-up: the first real phrase is fast
      loadedModel = data.model;
      self.postMessage({ id, ok: true });
    } else if (type === 'transcribe') {
      const t0 = performance.now();
      const multilingual = !/\.en$/.test(loadedModel);
      const opts = multilingual ? { task: 'transcribe', ...(data.language ? { language: data.language } : {}) } : {};
      const out = await asr(data.audio, opts);
      self.postMessage({ id, ok: true, text: (out.text || '').trim(), ms: performance.now() - t0 });
    }
  } catch (err) {
    self.postMessage({ id, ok: false, error: String(err?.message || err) });
  }
};
