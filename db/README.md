# Reaction library (file database)

Every `*.json` file in `db/reactions/` is one category. The server reads them on every request. To change the library, edit or add a file and reload the control page. No restart is needed.

```jsonc
{
  "title": "Hype & wins",          // shown on the control page
  "icon": "🔥",
  "game": false,                   // true = game pack, switched by "Now playing" (one game at a time)
  "platform": "",                  // "twitch", "youtube", "tiktok", "kick", "meta": ticked under "Streaming on"
  "platformName": "",              // label for that tick box
  "short": false,                  // true = quick replies: fire only when that's ALL you said (≤4 words, finished phrase)
  "meme": false,                   // true = meme pack: image looked up by "search"/"imgflip", own cooldown
  "reactions": [
    {
      "id": "gg",                    // unique inside this file
      "caption": "GG",               // big meme-style text on stream (optional)
      "emoji": "🏆",                 // icon shown when there's no GIF
      "gif": "",                     // "gifs/my.gif" (put file in public/gifs/) or any https:// image URL
      "chat": "SPAM GG IN CHAT",     // optional call-to-action pill under the caption, to get viewers typing
      "keywords": ["gg", "good game"],          // fire instantly when heard (whole words, any case)
      "aliases": ["gigi", "g g"],               // common mis-hearings by speech recognition
      "examples": ["that was a really good match"], // sentences used for meaning-match (AI)
      "durationMs": 2500,            // optional; omit = 2.5s for emoji, one full loop for a GIF (max 6s), 4.5s for memes
      "name": "This Is Fine",        // memes only: the meme's name
      "search": "This Is Fine",      // memes only: GIF search text (GIPHY/Tenor)
      "imgflip": "This Is Fine"      // memes only, optional: exact Imgflip template name (free image)
    }
  ]
}
```

How it combines with your own triggers (control page → *States & triggers*):

* If a library reaction shares a keyword with one of your triggers, it is **merged into yours**. Your GIF wins, and your trigger gains the library's extra keywords, aliases, examples and caption. For example, your `gg` trigger also fires on "well played".
* When several keywords match the same sentence, the **longest phrase wins**. "Thanks for the follow" beats "follow".
* Library reactions share a global cooldown (`globalCooldownMs` in `config.json`), so normal talk can't spam the screen.
* Whole categories can be switched off on the control page.

Packs in this folder:

| Files | What | Switch |
|---|---|---|
| 1–6, 12 | greetings, hype, fails, memes, community, gameplay, fun | always on |
| 7 | horror (any game) | always on |
| 8–11 | Dead by Daylight, GTA, Resident Evil, magic | 🎮 Now playing |
| 13–17 | Twitch, YouTube, TikTok, Kick, Facebook/Instagram | 📺 Streaming on |
| 18 | stream talk: mic check, breaks, clips, chat, socials, sponsors, pets, holidays… | always on |
| 19 | chat slang and emotes: KEKW, copium, sheesh, no cap, aura, GOAT… | always on |
| 20 | quick replies: yes, no, wait, nice, bye… (only when said alone) | always on |
| 21 | feelings: proud, excited, tilted, cozy… | always on |
| 22–30 | 1,338 memes: classic, reactions, movies & TV, gaming, viral, anime, desi, sports & life, Dead by Daylight | category checkboxes |

Matching words are reduced to their stem, so `subscribe` also matches "subscribed" and "subscribing", and `lag` matches "lagging".
