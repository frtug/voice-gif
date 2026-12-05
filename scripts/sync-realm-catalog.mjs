// Copies the map and killer names from the Realm Explorer project into db/realm-catalog.json,
// so voice commands ("map update to Blood Lodge", "killer streak Bubba plus one",
// "celebration christmas") can find them.
// Run again whenever Realm Explorer adds maps or killers:
//   node scripts/sync-realm-catalog.mjs [path/to/realm-explorer]
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] || process.env.REALM_EXPLORER_DIR || '../server_dbd_map/realm-explorer');
const mapsTs = fs.readFileSync(path.join(root, 'src/constants/maps.ts'), 'utf8');
const killersTs = fs.readFileSync(path.join(root, 'src/data/killers.ts'), 'utf8');
const festiveTs = fs.readFileSync(path.join(root, 'src/data/festive.ts'), 'utf8');

const str = (s) => s.replace(/\\(.)/g, '$1');

// Maps: every realm block, then the files inside it.
const maps = [];
const realmRe = /\{\s*id:\s*"([^"]+)",\s*category:\s*"realm",\s*title:\s*"([^"]+)"[\s\S]*?files:\s*\[([\s\S]*?)\]\s*,?\s*\}/g;
for (const m of mapsTs.matchAll(realmRe)) {
  const realm = str(m[2]);
  for (const f of m[3].matchAll(/\{\s*id:\s*"([^"]+)",\s*title:\s*"([^"]+)"/g)) {
    maps.push({ id: f[1], name: str(f[2]).replace(/\.(webp|png|jpe?g)$/i, ''), realm });
  }
}

// Killers: id, name and aliases.
const killers = [];
const killerRe = /\{\s*id:\s*"([^"]+)",\s*name:\s*"([^"]+)"(?:,\s*aliases:\s*\[([^\]]*)\])?/g;
for (const k of killersTs.matchAll(killerRe)) {
  const aliases = k[3] ? [...k[3].matchAll(/"([^"]+)"/g)].map((a) => str(a[1])) : [];
  killers.push({ id: k[1], name: str(k[2]), aliases });
}

// Celebrations (/festive): id, name, category and tags, for "celebration christmas".
const festive = [];
for (const block of festiveTs.split(/\n  \{\n/).slice(1)) {
  const id = block.match(/\bid:\s*"([^"]+)"/)?.[1];
  const name = block.match(/\bname:\s*"([^"]+)"/)?.[1];
  if (!id || !name) continue;
  const category = block.match(/\bcategory:\s*"([^"]+)"/)?.[1] || '';
  const tagsRaw = block.match(/\btags:\s*\[([^\]]*)\]/)?.[1] || '';
  festive.push({ id, name: str(name), category, tags: [...tagsRaw.matchAll(/"([^"]+)"/g)].map((t) => str(t[1])) });
}

if (!maps.length || !killers.length || !festive.length) {
  console.error(`Found ${maps.length} maps, ${killers.length} killers and ${festive.length} celebrations in ${root}: the file format may have changed.`);
  process.exit(1);
}
const out = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'db', 'realm-catalog.json');
fs.writeFileSync(out, JSON.stringify({ source: root, syncedAt: new Date().toISOString(), maps, killers, festive }, null, 1));
console.log(`Saved ${maps.length} maps, ${killers.length} killers and ${festive.length} celebrations to ${path.relative(process.cwd(), out)}`);
