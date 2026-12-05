// Runs Whisper (tiny) fully in the browser via ONNX/WASM — no server, no GPU needed.
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.5.1';

env.allowLocalModels = false; // model files are fetched once from Hugging Face, then cached by the browser

let asr = null;

self.onmessage = async (e) => {
  const msg = e.data;

  if (msg.type === 'load') {
    try {
      asr = await pipeline('automatic-speech-recognition', msg.model, {
        dtype: msg.dtype || 'q8', // 8-bit quantized by default: small download, low RAM
        device: 'wasm',   // CPU — works on any machine with a modern browser
        progress_callback: (p) => self.postMessage({ type: 'progress', ...p }),
      });
      await asr(new Float32Array(16000)); // warm-up so the first real request is fast
      self.postMessage({ type: 'ready' });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === 'transcribe') {
    const t0 = performance.now();
    try {
      // Multilingual models: force the chosen language (e.g. 'hindi'), or let Whisper auto-detect.
      const opts = msg.multilingual ? { task: 'transcribe' } : {};
      if (msg.multilingual && msg.language) opts.language = msg.language;
      const out = await asr(msg.audio, opts);
      self.postMessage({
        type: 'result',
        final: msg.final,
        text: (out.text || '').trim(),
        audioSec: msg.audio.length / 16000,
        ms: performance.now() - t0,
      });
    } catch (err) {
      self.postMessage({ type: 'error', message: String(err?.message || err) });
    }
  }
};
