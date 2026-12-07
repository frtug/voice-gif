# Voice GIF

> **Branch `prod` = the web version** (Vercel + Supabase, runs in any Chrome/Edge, no install).
> Branch `main` = the desktop version (`npm start`, everything on your computer).

## Web version (prod)

- **Speech runs in the browser:** Chrome's speech recognition plus a Whisper model (40–80 MB, downloaded once and cached). A Groq key is optional.
- **Sign-in** uses the same Supabase project as Realm Explorer (Google, Twitch, email). Signed in, you get:
  - settings saved to your account
  - your own uploaded GIFs
  - a private OBS link
  - Realm Explorer voice commands (map, chase timer, killer streak, celebrations) with no control key
- **Signed out,** the app still works, with settings kept in this browser.
- **What your voice controls** (Settings → General): new accounts start with **map updates only**. Chase timer, killer streak, celebration animations, emoji reactions and memes are switches.
- **Memes** need the user's own **Tenor or GIPHY key** (Settings → Advanced); the Memes switch unlocks once one is saved.
- **Personal Groq / Claude / Gemini / NVIDIA keys** are optional. They're saved per account and only the server can read them (Settings → Advanced).

| Piece | Where |
|---|---|
| Control page | `public/control.html`, `public/control.js` (logic), `public/app/backend.js` (Supabase + functions), `public/app/settings.js` (pop-up, account, OBS link, uploads, keys) |
| OBS overlay | `public/overlay.html?key=<your overlay key>`: Supabase Realtime channel `voice-gif:<key>` |
| Server functions | `api/meme-media.js`, `api/stt.js`, `api/ai-classify.js` (reuse `memes.js`, `stt.js`, `providers.js`, `claude.js`) |
| Database | `supabase/voice_gif.sql` (settings, overlay key, private keys, GIF storage). Realm Explorer's `supabase/voice_control.sql` adds `voice_control_me()` |
| Build | `npm run build` → `public/library.json`, `realm-catalog.json`, `app/default-config.json`, `app/gifs.json`, `app/env.js` |

**Run it locally:** `npm run dev:web` → http://localhost:3220. It reads `SUPABASE_*` or `REALM_SUPABASE_*` from `.env`.

### Inside Realm Explorer (dbd.cabon.in/voice/) — the main way to run it
Realm Explorer serves this app at `/voice/` (🎙️ **Voice** in its header). It's the same site, so the same sign-in: there's no separate login, and **Sign in** opens Realm Explorer's own sign-in, then comes back.

1. `node scripts/export-realm.mjs` builds this app and copies `public/` into `realm-explorer/public/voice/`. Run it after every change here, then commit in Realm Explorer.
2. Realm Explorer runs the server functions itself (`src/server/voice-gif.ts`, `src/routes/api/voice/*`): `/api/voice/env`, `meme-media`, `stt`, `ai-classify`.
3. **Supabase SQL editor:** run Realm Explorer's `supabase/voice_control.sql`, then this repo's `supabase/voice_gif.sql`.
4. **Realm Explorer's Vercel project → Environment Variables:** `SUPABASE_SERVICE_ROLE_KEY` (server only: reads each user's saved keys). The Supabase URL and anon key are Realm Explorer's own. No meme keys: each user adds their own.

### Deploy on its own (optional)
1. **Supabase** (Realm Explorer's project) → SQL editor: run Realm Explorer's latest `supabase/voice_control.sql`, then this repo's `supabase/voice_gif.sql`. Both are safe to re-run.
2. **Supabase → Authentication → URL Configuration:** add `https://<your-project>.vercel.app/**` to Redirect URLs, so Google/Twitch sign-in returns to the app.
3. **Vercel → Add New → Project:** import this GitHub repo.
   - Framework: **Other**. The build settings come from `vercel.json`.
   - Settings → Git → **Production Branch: `prod`**.
   - Environment variables:
     - `SUPABASE_URL`, `SUPABASE_ANON_KEY`: Realm Explorer's public values
     - `SUPABASE_SERVICE_ROLE_KEY`: server only; reads users' saved AI keys
4. Open the `*.vercel.app` URL, sign in, press **Copy** under the overlay, and paste the link into an OBS Browser Source (1920 × 1080).


Talk normally → shows your **talking** GIF. Silent → **idle** GIF. Say a keyword ("death", "hello", "let's go"…) → that keyword's GIF plays for a few seconds, then it goes back to talking/idle.

## Run

```bash
npm start
```

1. Open **http://localhost:3210/** in **Chrome or Edge** → click **Start listening** → allow the mic.
2. In OBS: **Sources → + → Browser** → URL `http://localhost:3210/overlay`, size e.g. 600×600.
3. Keep the Chrome control tab open while streaming. It can sit in the background (don't minimize the window, or Chrome may throttle it).

No `npm install` needed. The project has no dependencies and needs only Node 18+.

## How it works

```
 Mic ──► Chrome control page ──POST /api/state──► Node server ──SSE /events──► OBS overlay
         ├ Web Audio volume  → idle / talking    (instant, ~16 ms)
         ├ Web Speech API    → keyword triggers  (~200–500 ms, interim results)
         └ Groq Whisper      → accurate text per phrase (~0.3 s after you pause) via POST /api/stt
```

* **Why two pages?** OBS's built-in browser can't reliably use the mic or Chrome's speech service. So recognition runs in real Chrome, and OBS only shows the result.
* **Talking detection** uses mic volume, not speech recognition, so it reacts right away.
* **Keywords** are matched on *interim* results (word by word, before the sentence ends). Each utterance fires a keyword only once, and each trigger has a cooldown.
* All GIFs are preloaded in the overlay, so switching never waits on a download.

Choose your platforms under **📺 Streaming on** (tick all you multistream to) and your game under **🎮 Now playing**. Quick replies ("yes", "wait", "nice") only fire when that's all you said, never inside a sentence.

## Realm Explorer voice commands (dbd.cabon.in)

Say these and Realm Explorer updates live, its OBS overlays included:

| Say | Does |
|---|---|
| "map update to Blood Lodge", "change the map to Haddonfield", "next map is Midwich", "map to RPD" | sets your current map (loose matching: "blood lounge" still finds Blood Lodge; common nicknames like RPD, Lery's, the mall, Freddy's work) |
| "chase timer start / stop / pause / resume / reset / restart", "start chase", "pause the chase" | controls the chase timer |
| "killer streak Bubba plus one", "streak Nurse minus 1", "killer streak Wraith set to 5", "streak Hillbilly reset", "killer streak show Nurse", "reset all streaks" | killer streaks (killer names and aliases from Realm Explorer: Bubba → The Cannibal) |
| "celebration Christmas", "celebrate Diwali", "play celebration New Year", "Holi celebration", "celebration level up", "stop celebration" | plays that celebration on the /festive overlay once (festivals and gaming shows; needs the overlay link copied while signed in) |

Commands are checked before reactions, so they never trigger a GIF. When Chrome and Whisper hear the same command it runs once. Every command shows under **🗺️ Realm Explorer voice commands** on the control page, with a box to test commands by typing.

Setup (once):
1. In Realm Explorer's Supabase: **SQL editor → run `supabase/voice_control.sql`** (from the realm-explorer project).
2. Deploy Realm Explorer, sign in, scroll to **Voice control**, click **Copy**.
3. In this project's `.env`: `REALM_CONTROL_KEY=<the key>` (`REALM_SUPABASE_URL` and `REALM_SUPABASE_ANON_KEY` are Realm Explorer's public values; already filled in here). Restart `npm start`.
4. For celebrations: open **/festive** on Realm Explorer while signed in, keep **Let voice commands play celebrations** ticked and copy the overlay link into OBS again (it now carries a private `live=` key). If you already ran `voice_control.sql` before celebrations were added, run it again (it's safe to re-run).

The control key stays in `.env` on this computer: the server sends commands, the browser never sees it. Reset it in Realm Explorer any time; the old one stops working. If Realm Explorer gets new maps or killers: `node scripts/sync-realm-catalog.mjs`.

## Accuracy (fewer, surer reactions)

**🎯 Accuracy** on the control page sets how sure the app must be before anything shows:

| | Precise (default) | Balanced | Lively |
|---|---|---|---|
| Meaning match needs | 0.65 (memes 0.75) | 0.58 (memes 0.68) | your Strictness slider |
| Chrome's 2nd/3rd guesses | finished phrases, multi-word only | same | always |
| Half-heard word while talking | must stay in Chrome's guess 2 updates in a row | same | fires at once |
| Gap between any two reactions | 3 s | 2 s | 1.5 s (library only) |
| Cloud AI answers shown | "high" confidence only, and only asked when the sentence is close to a reaction | high + medium | high + medium |
| Chrome + Whisper on one phrase | one reaction per phrase | same | both may react |

Tested on typed lines: Precise caught 9/10 real stream moments and fired on 1/12 ordinary sentences (Lively: 8/12). When a cloud AI says it's rate-limited, it rests for 60 s instead of being asked again every sentence.

## Memes (1,282) + icons

`db/reactions/22-…` to `29-memes-….json` hold 1,282 popular memes: classic templates, reaction phrases, movies & TV, gaming, viral/TikTok, anime, desi & Bollywood (Hinglish + Devanagari), sports, music and everyday life. Each one has the phrases people say, an example sentence for meaning-match, a caption and an emoji.

* **Image:** the first time a meme fires, its emoji and caption show instantly and the meme image replaces the emoji as soon as it loads. About 100 famous templates come free from Imgflip; add `GIPHY_API_KEY` (or `TENOR_API_KEY`) to `.env` for GIFs on every meme. Each image is looked up once and saved in `db/meme-media.json`. **Find all meme images** on the control page fetches them in the background (slowly, to respect GIPHY's free limit of ~100/hour).
* **Icon + meme together:** the emoji sits as a badge in the corner while the meme plays (toggle **Emoji badge on memes/GIFs**).
* **Not a meme wall:** at most one meme every 8 s by default (slider on the control page). Your own triggers and normal reactions aren't limited by it.
* **Stream-safe:** no crude, sexual, political, religious or tragedy memes; GIF search uses a PG-13 filter (`MEME_RATING`). Very common single words never trigger a meme on their own.
* Turn whole packs on/off with the category checkboxes in the library.

## Speech engine: Chrome and/or Groq Whisper

Pick it on the control page under **Speech engine**:

| Engine | How fast | Accuracy | Notes |
|---|---|---|---|
| **Chrome + Groq Whisper** (default) | keywords instant, Whisper ~1 s after you pause | best | Chrome fires keywords as you speak. Whisper re-reads each phrase, fires what Chrome missed (never the same reaction twice) and feeds the meaning match with accurate sentences |
| **Groq Whisper only** | ~1 s after you pause | best | Works in any browser, no Google speech service |
| **Chrome only** | instant | ok | Free, no key |

Setup: put your Groq key in `.env` as `GROQ_WHISPER_API_KEY` (or `GROQ_API_KEY`) and restart `npm start`. The header pill shows `whisper: ready`. Model: `whisper-large-v3` (most accurate); `whisper-large-v3-turbo` is cheaper and a bit faster.

How it works: the volume meter cuts your speech into phrases. A phrase starts when you cross the talking threshold, with 0.4 s kept from before so the first word isn't clipped. It ends after a 0.65 s pause, or at 10 s. Each phrase goes to the local server as a 16 kHz WAV, and the server forwards it to Groq. Only one request runs at a time; phrases spoken meanwhile are joined into the next one. The language comes from the **Language** box (`en-US` → `en`, `hi-IN` → `hi`). Your game packs and your own trigger words are sent as spelling hints.

In **Whisper only** mode a phrase is sent after a 0.5 s pause (or every 4.5 s if you keep talking), so reactions stay quick without Chrome's instant keywords. **Chrome + Whisper** is still the fastest: keywords fire while you speak.

### Groq limits and local Whisper

Groq's Whisper allows about **20 requests per minute** (and bills each request as at least 10 s of audio, ~7,200 audio-seconds per hour). Every spoken phrase is one request, so talking steadily used to hit the limit within a minute. Now:

* **Whisper runs on → Auto** (default): Groq is used for up to 18 phrases a minute. Anything beyond that, and any time Groq rate-limits you, goes to **local Whisper** in your browser instantly, so there's no cooldown.
* **This computer only**: OpenAI Whisper running inside Chrome (ONNX/WebAssembly, CPU). Free, offline, no key, no limits. Works on any PC that runs Chrome; ~200 MB RAM.
* **Groq cloud only**: most accurate; phrases wait (and merge) when the minute's limit is reached.

| Local model | Download (once) | Time per 4.5 s phrase* | Notes |
|---|---|---|---|
| tiny.en (default) | ~40 MB | ~1.0 s | fastest; English |
| base.en | ~80 MB | ~2.1 s | a bit more accurate; English |
| tiny | ~40 MB | ~1.2 s | multilingual: picked automatically when Language is Hindi etc. |

\*measured on this Mac; slower CPUs take longer. Groq large-v3 takes ~0.3 s and is the most accurate, so Auto keeps using it whenever it has room.

Whisper "hears" words like "thank you" or "you" in silence and noise. Those are dropped when Groq's no-speech score says the clip was noise. If Groq rate-limits you (HTTP 429), Whisper pauses and Chrome's recognizer takes over until it's back.

## Reaction library + meaning match

* `db/reactions/*.json` holds about 300 stream reactions (platform words for Twitch, YouTube, TikTok, Kick and Facebook/Instagram; stream talk; chat slang; quick replies; feelings; horror and game packs), each with keywords, mis-hearing aliases, example sentences, an emoji icon and a meme caption. See [db/README.md](db/README.md) for the format. Add a `gif` to any of them to replace the emoji.
* Matching happens in three layers:
  1. **Keywords** match word stems ("subscribed" matches "subscribe") in Chrome's **top 3 guesses**, so one misheard word is less likely to miss. This fires within about 200–500 ms. When several match, the longest phrase wins.
  2. **Aliases** cover common mis-hearings, e.g. "gigi" for gg and "press ef" for press F.
  3. **Meaning match (AI):** when a sentence ends with no keyword, a small model running in the browser (all-MiniLM-L6-v2 via transformers.js, about 23 MB, downloaded once) compares its meaning to the examples. It takes about 10–25 ms per sentence. It runs in a background worker, so it never slows down speech or keywords, and its results are saved in the browser: the first load takes ~30 s in the background, later loads under 1 s. Tune it with the **Strictness** slider; the score of each match is shown under "Try a sentence".

### Optional: cloud AI layer (Claude, Gemini, NVIDIA or custom)

When the in-browser AI isn't sure (score between 0.35 and your strictness threshold), the sentence plus the previous two go to a cloud model, along with the in-browser AI's 30 best guesses. The model picks the best reaction or "none".

| Provider | Key in `.env` | Default model | Notes |
|---|---|---|---|
| Claude | `ANTHROPIC_API_KEY` | `claude-opus-5-5` (low effort) | Official SDK; structured output guarantees a valid reaction id; prompt caching |
| Gemini | `GEMINI_API_KEY` | `gemini-3.5-flash-lite` | Google's OpenAI-compatible endpoint (beta on Google's side) |
| NVIDIA | `NVIDIA_API_KEY` | `meta/llama-3.3-70b-instruct` | NVIDIA NIM hosted API |
| Custom | `CUSTOM_AI_BASE_URL` (+ `CUSTOM_AI_API_KEY`) | you choose | Any OpenAI-compatible server: Groq, OpenRouter, Together, local Ollama / LM Studio |

1. Copy `.env.example` to `.env` and fill in the key for one provider.
2. Run `npm install` once, then `npm start`.
3. On the control page pick the provider under **Cloud AI**, set **Use** to *only when unsure*, and optionally change the model.

For Gemini, NVIDIA and custom servers, the answer is requested as JSON and checked against your reaction ids, so a made-up id is ignored. Answers that arrive more than 5 s after the sentence are dropped. Keys stay on the server and are never sent to the browser.

## Customize

* Put GIFs/PNGs/WebPs in `public/gifs/`. They show up in the GIF dropdown on the control page.
* Edit triggers on the control page and click **Save config**, or edit `config.json` directly.
* The emoji column is a fallback shown when the GIF field is empty or the file is missing.
* **Language:** `en-US`, `en-IN`, `hi-IN`, etc. Use `hi-IN` if you speak Hindi or Hinglish; you can write keywords in Devanagari.
* **Mic sensitivity:** move the slider until the green bar crosses the yellow mark only when you talk.

Overlay URL options: `?bg=00ff00` (chroma key background), `?fit=cover`, `?debug=1`.

## Known limits of this pilot

* Web Speech API in Chrome sends audio to Google's servers. It needs internet and only works in Chrome or Edge. Groq Whisper sends each phrase to Groq.
* Groq bills each request as at least 10 s of audio, and free accounts have per-minute and per-hour limits. Check your limits in the Groq console if you stream for hours.
* Accuracy on names, slang and game words varies. Add several spellings as keywords (e.g. `gg, g g, good game`).
* Upgrade paths: **Vosk (WASM)** with a fixed grammar for offline keyword spotting, which is lower latency and works without Google. **Picovoice Porcupine** for custom wake words that are very accurate and fire in under 100 ms. **Local Whisper (whisper.cpp / faster-whisper)** to avoid sending audio out.
