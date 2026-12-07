**Title:** Voice GIF at /voice/ with the site's own sign-in

## What
- **Voice GIF app:** served at `/voice/` (`public/voice`, exported from the voice-gif repo with `node scripts/export-realm.mjs`).
- **Header button:** a new 🎙️ **Voice** link.
- **Shared sign-in:** same site, so the same Supabase session.
  - Voice GIF's **Sign in** opens `/?signin=voice`.
  - After sign-in (including the Google/Twitch round trip) you go back to `/voice/`.
- **Server routes:**
  - `/api/voice/env`: public Supabase settings
  - `/api/voice/meme-media`: Imgflip / GIPHY / Tenor, CDN-cached
  - `/api/voice/stt`: Groq Whisper with the user's saved key
  - `/api/voice/ai-classify`: Claude via `@anthropic-ai/sdk`, Gemini, NVIDIA, with the user's saved key
- **Includes** `voice_control_me()` from `voice-signed-in`.

## Before merging / deploying
1. Supabase SQL editor: run `supabase/voice_control.sql` (this branch), then voice-gif's `supabase/voice_gif.sql`.
2. Vercel env vars:
   - `SUPABASE_SERVICE_ROLE_KEY` (server only)
   - `GIPHY_API_KEY` and/or `TENOR_API_KEY`

## Tested
- **Local dev server, signed out:** the page, overlay preview, browser Whisper, meme images, and AI refusing without sign-in all work.
- **Sign-in hand-off:** opens the sign-in box.
- **Production build:** `npm run build` passes, and `/voice` is in the static output.
- **Not yet tested:** signed-in flows, which need the SQL above.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
