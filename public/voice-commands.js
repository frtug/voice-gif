// Voice commands for Realm Explorer (dbd.cabon.in): turns a spoken sentence into
//   { target: 'map',    action: 'set',   arg: 'blood-lodge', label }
//   { target: 'chase',  action: 'start' | 'pause' | 'reset' | 'restart', label }
//   { target: 'streak', action: 'add' | 'set' | 'show' | 'reset_all', arg: 'cannibal', value, label }
//   { target: 'festive', action: 'play' | 'stop', arg: 'christmas', label }
// or null when the sentence isn't a command. Names are matched loosely, so a misheard
// "blood lounge" still finds Blood Lodge and "bubba" finds The Cannibal.
(function (root) {
  const NUM = { zero: 0, one: 1, won: 1, two: 2, to: 2, too: 2, three: 3, four: 4, for: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, a: 1, an: 1 };

  const norm = (s) => String(s || '').toLowerCase()
    .replace(/[’']/g, '').replace(/\+/g, ' plus ').replace(/(^|\s)-(?=\s*\d)/g, ' minus ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  const simple = (s) => norm(s).replace(/\bthe\b/g, '').replace(/\s+/g, '');

  // Similarity 0..1 from shared letter pairs (Dice coefficient): tolerant of small mishearings.
  function pairs(s) { const out = new Map(); for (let i = 0; i < s.length - 1; i++) { const p = s.slice(i, i + 2); out.set(p, (out.get(p) || 0) + 1); } return out; }
  function dice(a, b) {
    a = simple(a); b = simple(b);
    if (!a || !b) return 0;
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const pa = pairs(a), pb = pairs(b);
    let inter = 0; for (const [p, n] of pa) inter += Math.min(n, pb.get(p) || 0);
    return (2 * inter) / (a.length - 1 + b.length - 1);
  }
  function best(phrase, items, names) {
    let top = null;
    const p = simple(phrase);
    for (const it of items) for (const n of names(it)) {
      let s = dice(phrase, n);
      // A clear part of the name counts too ("midwich" → Midwich Elementary School)
      if (p.length >= 5 && simple(n).startsWith(p)) s = Math.max(s, 0.86);
      else if (p.length >= 6 && simple(n).includes(p)) s = Math.max(s, 0.8);
      if (!top || s > top.score) top = { item: it, score: s, name: n };
    }
    return top;
  }
  const num = (w) => (w == null ? null : /^\d+$/.test(w) ? Number(w) : NUM[w] ?? null);

  const MAP_MIN = 0.55, KILLER_MIN = 0.6, FESTIVE_MIN = 0.6;
  const FESTIVE_WORD = /\b(celebrat(e|es|ing|ion|ions)|festive|festival|festivals)\b/;
  // Spoken names → celebration id (the rest is found by fuzzy match on name, id and tags).
  const FESTIVE_NICKNAMES = { 'x mas': 'christmas', 'krismas': 'christmas', 'kristmas': 'christmas', 'crismas': 'christmas', 'christmas eve': 'christmas', 'xmas': 'christmas', 'santa': 'christmas', 'deepavali': 'diwali',
    'new years': 'newyear', 'new years eve': 'newyear', 'nye': 'newyear', 'eid mubarak': 'eid', 'ramadan': 'eid',
    'escaped': 'fog-escape', 'escape': 'fog-escape', 'i escaped': 'fog-escape', 'survived': 'night-survived',
    'victory royale': 'storm-victory', 'chicken dinner': 'airdrop', 'winner winner': 'airdrop', 'ace': 'clutch-ace',
    'mvp': 'match-mvp', 'goal': 'golazo', 'level up': 'level-up', 'boss': 'boss-down', 'boss defeated': 'boss-down',
    'high score': 'high-score', 'heist': 'heist-city', 'first place': 'finish-line' };
  // Names streamers actually say → the map's real name (matched before the fuzzy search).
  const MAP_NICKNAMES = {
    'rpd': 'Raccoon City Police Station East Wing', 'rpd east': 'Raccoon City Police Station East Wing',
    'rpd west': 'Raccoon City Police Station West Wing', 'east wing': 'Raccoon City Police Station East Wing',
    'west wing': 'Raccoon City Police Station West Wing', 'police station': 'Raccoon City Police Station East Wing',
    'midwich': 'Midwich Elementary School', 'school': 'Midwich Elementary School', 'silent hill': 'Midwich Elementary School',
    'lerys': 'Treatment Theatre', 'lery s': 'Treatment Theatre', 'hawkins': 'The Underground Complex', 'the lab': 'The Underground Complex',
    'saloon': 'Dead Dawg Saloon', 'dead dog': 'Dead Dawg Saloon', 'dead dog saloon': 'Dead Dawg Saloon', 'glenvale': 'Dead Dawg Saloon',
    'freddys': 'Freddy Fazbear\'s Pizza', 'freddy fazbear': 'Freddy Fazbear\'s Pizza', 'pizzeria': 'Freddy Fazbear\'s Pizza',
    'the mall': 'Hartshorne Mall', 'mall': 'Hartshorne Mall', 'preschool': 'Badham Preschool', 'badham': 'Badham Preschool',
    'cowshed': 'Fractured Cowshed', 'thompson house': 'The Thompson House', 'chapel': 'Father Campbell\'s Chapel',
    'gideon': 'The Game', 'gideons': 'The Game', 'nostromo': 'Nostromo Wreckage', 'garden of joy': 'Garden of Joy',
    'borgo': 'The Shattered Square', 'yamaoka': 'Family Residence', 'mothers dwelling': "Mother's Dwelling",
  };
  const CHASE_WORDS = { start: 'start', go: 'start', begin: 'start', resume: 'start', continue: 'start', on: 'start',
    stop: 'pause', pause: 'pause', hold: 'pause', off: 'pause', reset: 'reset', clear: 'reset', zero: 'reset', restart: 'restart' };

  // Cheap check used while you're still talking: does this look like the start of a command?
  // (Reactions are held back so "chase timer start" doesn't also fire a "chase" GIF.)
  function looksLikeCommand(text) {
    const t = norm(text);
    return /^(ok |okay |hey )?(map|maps|change map|change the map|switch map|switch the map|update map|set map|chase|start chase|stop chase|pause chase|reset chase|restart chase|killer streak|streak|celebration|celebrate|play celebration|start celebration|stop celebration|festival)\b/.test(t)
      || /\b(map (update|change|switch)|chase timer|killer streak|(start|stop|pause|reset|restart|resume)( the)? chase|(play|start|stop|show)( the| a)? celebration)\b/.test(t);
  }

  function parse(text, catalog) {
    const t = norm(text);
    if (!t) return null;

    // ---- chase timer ----
    let m = t.match(/\bchase(?: timer)? (start|go|begin|resume|continue|on|stop|pause|hold|off|reset|clear|zero|restart)\b/)
      || t.match(/\b(start|begin|resume|continue|stop|pause|hold|reset|clear|restart)(?: the)? chase(?: timer)?\b/);
    if (m) {
      const action = CHASE_WORDS[m[1]];
      return { target: 'chase', action, label: `Chase timer: ${action}` };
    }

    // ---- celebrations (/festive overlay) ----
    if (FESTIVE_WORD.test(t)) {
      const shows = catalog.festive || [];
      const rest = t.replace(FESTIVE_WORD, ' ')
        .replace(/\b(ok|okay|hey|play|start|show|run|do|launch|trigger|time|a|an|the|please|now|its|it s|lets|let s|happy|merry|animation|overlay)\b/g, ' ')
        .replace(/\s+/g, ' ').trim();
      if (!rest || /^(stop|end|off|cancel|clear|hide|enough|stop it)$/.test(rest)) {
        return /\b(stop|end|off|cancel|clear|hide|enough)\b/.test(t) ? { target: 'festive', action: 'stop', label: 'Celebration: stop' } : null;
      }
      const nick = FESTIVE_NICKNAMES[rest] && shows.find((x) => x.id === FESTIVE_NICKNAMES[rest]);
      let hit = nick ? { item: nick, score: 1 } : best(rest, shows, (x) => [x.name, x.id.replace(/-/g, ' '), ...(x.tags || []).filter((g) => g.length >= 4)]);
      // Misheard endings ("chrishms", "chrismas"): the same first 4 letters is a good sign.
      const r = simple(rest);
      if (!nick && r.length >= 5) for (const x of shows) {
        if (simple(x.name).slice(0, 4) === r.slice(0, 4) && (!hit || hit.score < 0.7)) hit = { item: x, score: 0.7 };
      }
      if (!hit || hit.score < FESTIVE_MIN) {
        // Only complain when the sentence was clearly a command ("celebration pizza"), not chat.
        const strong = /^(ok |okay |hey )?((play|start|show|run|trigger) )?(the |a )?(celebrat|festive|festival)/.test(t);
        return strong ? { error: `No celebration matches “${rest}”` } : null;
      }
      return { target: 'festive', action: 'play', arg: hit.item.id, label: `Celebration: ${hit.item.name}`, score: hit.score };
    }

    // ---- killer streak ----
    if (/\bstreaks?\b/.test(t)) {
      if (/\breset (all|every(one|thing)?)\b|\b(all|every) streaks? reset\b|\bclear all\b/.test(t)) {
        return { target: 'streak', action: 'reset_all', label: 'Killer streaks: reset all' };
      }
      const words = t.replace(/\b(ok|okay|hey|killer|killers|streaks?|for|the|please|update|count|counter)\b/g, ' ').replace(/\s+/g, ' ').trim();
      let action = null, value = null, who = words;
      const op = words.match(/\b(plus|add|added|up|increase|minus|subtract|remove|down|decrease|set to|set|equals|is|reset|show)\b(?: (\d+|zero|one|won|two|to|too|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|a|an)\b)?/);
      if (op) {
        const n = num(op[2]);
        const o = op[1];
        if (['plus', 'add', 'added', 'up', 'increase'].includes(o)) { action = 'add'; value = n ?? 1; }
        else if (['minus', 'subtract', 'remove', 'down', 'decrease'].includes(o)) { action = 'add'; value = -(n ?? 1); }
        else if (['set to', 'set', 'equals', 'is'].includes(o)) { if (n == null) return null; action = 'set'; value = n; }
        else if (o === 'reset') { action = 'set'; value = 0; }
        else if (o === 'show') { action = 'show'; }
        who = words.replace(op[0], ' ').replace(/\s+/g, ' ').trim();
      } else return null;
      who = who.replace(/\b(\d+|one|two|three|four|five)\b/g, ' ').trim();
      if (!who) return null;
      const k = best(who, catalog.killers || [], (x) => [x.name, x.name.replace(/^the /i, ''), x.id, ...(x.aliases || [])]);
      if (!k || k.score < KILLER_MIN) return { error: `No killer matches “${who}”` };
      const name = k.item.name.replace(/^The /, '');
      const label = action === 'add' ? `${name} streak ${value > 0 ? '+' : ''}${value}` : action === 'set' ? `${name} streak = ${value}` : `Show ${name} streak`;
      return { target: 'streak', action, arg: k.item.id, value, label, score: k.score };
    }

    // ---- map ----
    m = t.match(/^(?:ok |okay |hey )?maps? (?:update |change |switch |set )?(?:it )?(?:to|2|as) (.+)$/)
      || t.match(/\bmaps? (?:update|change|switch)(?: it)? (?:to |2 |as )?(.+)$/)
      || t.match(/\b(?:change|switch|update|set|put)(?: the)? maps? (?:to |2 |as )?(.+)$/)
      || t.match(/\b(?:next|new) map (?:is |to )?(.+)$/);
    if (m && m[1]) {
      const phrase = m[1].replace(/\b(please|now|thanks|thank you|ok|okay)\b/g, ' ').replace(/^(to|2|the)\s+/, '').trim();
      if (!phrase) return null;
      const nick = MAP_NICKNAMES[phrase] && (catalog.maps || []).find((x) => x.name === MAP_NICKNAMES[phrase]);
      if (nick) return { target: 'map', action: 'set', arg: nick.id, label: `Map: ${nick.name} (${nick.realm})`, score: 1 };
      const hit = best(phrase, catalog.maps || [], (x) => [x.name]);
      // a realm name ("Haddonfield", "The Game") counts when that realm has one map, or picks its first map
      const firstOfRealm = {}; for (const x of catalog.maps || []) firstOfRealm[x.realm] ||= x;
      const realmHit = best(phrase, Object.values(firstOfRealm), (x) => [x.realm]);
      const pick = hit && (!realmHit || hit.score >= realmHit.score) ? hit : realmHit;
      if (!pick || pick.score < MAP_MIN) return { error: `No map matches “${phrase}”` };
      return { target: 'map', action: 'set', arg: pick.item.id, label: `Map: ${pick.item.name} (${pick.item.realm})`, score: pick.score };
    }
    return null;
  }

  const api = { parse, looksLikeCommand, dice };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VoiceCommands = api;
})(typeof window !== 'undefined' ? window : globalThis);
