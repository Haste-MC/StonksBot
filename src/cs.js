const db = require('./db');
const leetify = require('./leetify');

/**
 * ===========================================================================
 *  CS2-AUSWERTUNGEN – Leetify-Werte plus ein Spruch vom Bot
 * ===========================================================================
 *
 * Spieler verknüpfen ihre Steam-ID (`/cs verknuepfen`). Danach holt der Bot
 * ihre Matches bei Leetify ab und kommentiert sie: auf Abruf mit
 * `/cs letztes`, und – wenn CS_DISCORD_CHANNEL gesetzt ist – von selbst, sobald
 * ein neues Match auftaucht.
 *
 * Warum hier ein Taktgeber läuft, obwohl der Bot sonst faul abrechnet (§4):
 * Ein CS-Match passiert außerhalb des Bots. Niemand interagiert, wenn es
 * vorbei ist – „beim nächsten Aufruf nachholen" hieße hier „nie". Der Takt
 * fragt nur ab und bucht nichts; ohne Kanal läuft er gar nicht.
 *
 * Die Regeln gegen Spam sind dieselben wie beim Treppchen (podium.js):
 *
 *   1. **Nichts beim ersten Mal.** Wer neu verknüpft, bekommt sein letztes
 *      Match nur gemerkt, nicht gemeldet.
 *   2. **Nur das neueste Match.** Wer fünf Matches am Stück spielt, während
 *      der Bot schläft, bekommt eine Meldung, nicht fünf.
 *   3. **Gemeinsam gespielt = eine Meldung.** Stehen mehrere Verknüpfte im
 *      selben Match, kommen sie in eine Nachricht.
 *   4. **Merker vor dem Versand** (§7), damit zwei Takte nicht doppelt melden.
 */

/** Wie oft nach neuen Matches gesehen wird (Minuten). */
const POLL_MS = Math.max(5, Number(process.env.CS_POLL_MIN || '15')) * 60 * 1000;

// ---------------------------------------------------------------------------
//  Zahlen, wie Leetify sie zeigt
// ---------------------------------------------------------------------------

/**
 * Das Match-Rating zeigt leetify.com als „+3.21" – die API liefert es als
 * 0.0321. Liegt der Wert schon im Anzeigeformat vor (|r| > 1), bleibt er so.
 */
function ratingPoints(r) {
  if (r == null || Number.isNaN(Number(r))) return null;
  const n = Number(r);
  return Math.abs(n) > 1 ? n : n * 100;
}

function formatRating(r) {
  const p = ratingPoints(r);
  if (p == null) return '–';
  return `${p >= 0 ? '+' : ''}${p.toFixed(2)}`;
}

// ---------------------------------------------------------------------------
//  Ein Spieler in einem Match
// ---------------------------------------------------------------------------

/** Die Zeile eines Spielers aus den Match-Details (oder null). */
function playerIn(match, steamId) {
  return (match?.stats ?? []).find((s) => String(s.steam64_id) === String(steamId)) ?? null;
}

/**
 * Was über einen Spieler in einem Match zu sagen ist – reine Logik, ohne
 * Discord. Die Werte kommen unverändert von Leetify.
 */
function review(match, steamId) {
  const me = playerIn(match, steamId);
  if (!me) return null;

  const all = match.stats ?? [];
  const team = all.filter((s) => s.initial_team_number === me.initial_team_number);
  const byRating = (a, b) => (b.leetify_rating ?? -Infinity) - (a.leetify_rating ?? -Infinity);
  const teamRank = [...team].sort(byRating).findIndex((s) => s === me) + 1;
  const lobbyRank = [...all].sort(byRating).findIndex((s) => s === me) + 1;

  const won = me.rounds_won ?? 0;
  const lost = me.rounds_lost ?? 0;
  const outcome = won > lost ? 'win' : won < lost ? 'loss' : 'tie';

  const utilityThrown = (me.he_thrown ?? 0) + (me.molotov_thrown ?? 0)
    + (me.smoke_thrown ?? 0) + (me.flashbang_thrown ?? 0);

  return {
    steamId: String(steamId),
    name: me.name,
    map: match.map_name,
    outcome, won, lost,
    rating: me.leetify_rating ?? null,
    ctRating: me.ct_leetify_rating ?? null,
    tRating: me.t_leetify_rating ?? null,
    kills: me.total_kills ?? 0,
    deaths: me.total_deaths ?? 0,
    assists: me.total_assists ?? 0,
    kd: me.kd_ratio ?? null,
    dpr: me.dpr ?? null,
    hsKills: me.total_hs_kills ?? 0,
    mvps: me.mvps ?? 0,
    multi4k: me.multi4k ?? 0,
    multi5k: me.multi5k ?? 0,
    flashFoe: me.flashbang_hit_foe ?? 0,
    flashFriend: me.flashbang_hit_friend ?? 0,
    flashThrown: me.flashbang_thrown ?? 0,
    teamDamageShots: me.shots_hit_friend ?? 0,
    utilityThrown,
    teamRank, teamSize: team.length,
    lobbyRank, lobbySize: all.length,
  };
}

// ---------------------------------------------------------------------------
//  Der Spruch dazu (regelbasiert)
// ---------------------------------------------------------------------------

const TIERS = [
  { min: 5, lines: [
    '{name} hat heute nicht mitgespielt, sondern das Match gehostet. 🐐',
    'Carry-Alarm: {name} hat das Team auf dem Rücken nach Hause getragen. 🎒',
    'Jemand sollte {name} auf Cheats prüfen. Oder einfach respektieren. 🫡',
  ] },
  { min: 2, lines: [
    'Solide Vorstellung von {name}. Kann man so abgeben. 👍',
    '{name} war heute klar über dem Durchschnitt – weiter so. 📈',
    'Gutes Spiel, {name}. Der Stammplatz ist sicher. ✅',
  ] },
  { min: -2, lines: [
    '{name}: Durchschnitt. Nicht gut, nicht schlecht, einfach da. 😐',
    'Ein Match wie lauwarmer Kaffee, {name}. Trinkbar. ☕',
    '{name} hat existiert. Mehr sagen die Zahlen nicht. 🤷',
  ] },
  { min: -5, lines: [
    'Uff, {name}. Morgen ist ein neuer Tag. 📉',
    '{name} war heute eher Zuschauer mit Waffe. 🍿',
    'Das Aim von {name} war wohl noch im Warmup. 🎯❌',
  ] },
  { min: -Infinity, lines: [
    '{name}, das war kein Match, das war eine Spende ans Gegnerteam. 🎁',
    'Bitte ein Gedenkmoment für das Rating von {name}. 🪦',
    '{name} sollte vielleicht mal die Maus einstecken. 🖱️',
  ] },
];

/** Besonderheiten – höchstens zwei kommen dazu, die wichtigsten zuerst. */
const SPECIALS = [
  { when: (r) => r.multi5k > 0, line: 'ACE! {name} hat eine Runde allein gewonnen. 🃏' },
  { when: (r) => r.deaths === 0 && r.kills > 0, line: '{name} ist kein einziges Mal gestorben. Unsterblich. 👻' },
  { when: (r) => r.outcome === 'loss' && r.teamRank === 1 && r.teamSize > 1,
    line: '{name} war der Beste im Team – hat leider nicht gereicht. Die anderen wissen, wer gemeint ist. 👀' },
  { when: (r) => r.outcome === 'win' && r.teamRank === r.teamSize && r.teamSize > 1,
    line: 'Gewonnen – aber {name} war Letzter im Team. Danke fürs Mitfahren. 🚌' },
  { when: (r) => r.multi4k > 0, line: '{name} hatte einen 4k drin. 🔥' },
  { when: (r) => r.flashFriend > r.flashFoe && r.flashFriend >= 3,
    line: '{name} hat mehr Mitspieler geblendet als Gegner. Sonnenbrillen für alle. 😎' },
  { when: (r) => r.teamDamageShots >= 5, line: '{name} hat auffällig oft das eigene Team getroffen. Friendly Fire ist kein Feature. 🔫' },
  { when: (r) => r.utilityThrown === 0, line: 'Null Granaten geworfen, {name}. Utility kostet extra? 💸' },
  { when: (r) => r.kd != null && r.kd < 0.5 && r.deaths >= 10, line: '{name} hatte mehr Tode als ein Horrorfilm. 💀' },
];

const pick = (list, random) => list[Math.floor(random() * list.length) % list.length];
const fill = (line, r) => line.replaceAll('{name}', r.name ?? 'Jemand');

/** Ein bis `max` Zeilen Kommentar zu einem Match. */
function comment(r, random = Math.random, max = 3) {
  if (!r) return '';
  const points = ratingPoints(r.rating) ?? 0;
  const tier = TIERS.find((t) => points >= t.min);
  const lines = [fill(pick(tier.lines, random), r)];
  for (const s of SPECIALS) {
    if (lines.length >= max) break;
    if (s.when(r)) lines.push(fill(s.line, r));
  }
  return lines.join('\n');
}

/**
 * Die Mitspieler der Verknüpften, die selbst nicht verknüpft sind – sie
 * bekommen ihre Auswertung mit, auch ohne Leetify-Konto. Leetify wertet das
 * Match für alle zehn Spieler aus, sobald EINER es hochgeladen hat.
 *
 * Nur das eigene Team: Die Gegner gehören nicht zur Runde der Freunde.
 * Abschaltbar mit CS_SHOW_TEAM=false.
 */
function teammatesOf(match, linkedSteamIds) {
  if (String(process.env.CS_SHOW_TEAM ?? 'true').toLowerCase() === 'false') return [];
  const linked = new Set(linkedSteamIds.map(String));
  const teams = new Set((match?.stats ?? [])
    .filter((s) => linked.has(String(s.steam64_id)))
    .map((s) => s.initial_team_number));
  return (match?.stats ?? [])
    .filter((s) => teams.has(s.initial_team_number) && !linked.has(String(s.steam64_id)))
    .sort((a, b) => (b.leetify_rating ?? -Infinity) - (a.leetify_rating ?? -Infinity))
    .map((s) => String(s.steam64_id));
}

// ---------------------------------------------------------------------------
//  Verknüpfen
// ---------------------------------------------------------------------------

/**
 * Verknüpft eine Steam-ID, sofern Leetify sie kennt. Das letzte Match wird
 * gleich gemerkt (Regel 1), damit der nächste Takt nicht Altes meldet.
 *
 * @returns {{ok:true, profile} | {ok:false, reason}}
 */
async function link(guildId, userId, input) {
  const parsed = leetify.parseSteamId(input);
  if (parsed.vanity) return { ok: false, reason: 'vanity' };
  if (!parsed.steamId) return { ok: false, reason: 'invalid' };

  let profile;
  try {
    profile = await leetify.getProfile(parsed.steamId);
  } catch (err) {
    return { ok: false, reason: err.reason ?? 'unavailable' };
  }
  const latest = profile?.recent_matches?.[0]?.id ?? null;
  db.setCsLink(guildId, userId, parsed.steamId, latest);
  return { ok: true, steamId: parsed.steamId, profile };
}

/** Das letzte Match eines Spielers mit Auswertung. */
async function latestOf(steamId) {
  const profile = await leetify.getProfile(steamId);
  const recent = profile?.recent_matches?.[0];
  if (!recent) return { profile, match: null };
  const match = await leetify.getMatch(recent.id);
  return { profile, match };
}

// ---------------------------------------------------------------------------
//  Neue Matches finden (der Takt)
// ---------------------------------------------------------------------------

/**
 * Sieht für alle Verknüpften nach, ob ein neues Match da ist.
 *
 * @returns {Promise<Array<{match, players:Array<{userId, steamId}>}>>}
 *   je Match eine Meldung, mit allen Verknüpften, die darin standen
 */
async function checkNew(guildId) {
  const found = new Map();   // matchId -> [{userId, steamId}]
  for (const row of db.csLinks(guildId)) {
    let profile;
    try {
      profile = await leetify.getProfile(row.steam_id);
    } catch (err) {
      if (err.reason === 'rate_limited') break;   // später weiter
      continue;
    }
    const latest = profile?.recent_matches?.[0]?.id;
    if (!latest || latest === row.last_match) continue;

    // Regel 1: Ohne Merker nur merken (kommt nur vor, wenn das Verknüpfen
    // kein Match fand oder Leetify damals nicht antwortete).
    const first = row.last_match == null;
    db.setCsLastMatch(guildId, row.user_id, latest);   // Regel 4
    if (first) continue;

    if (!found.has(latest)) found.set(latest, []);
    found.get(latest).push({ userId: row.user_id, steamId: row.steam_id });
  }

  const posts = [];
  for (const [matchId, players] of found) {
    try {
      const match = await leetify.getMatch(matchId);
      posts.push({ match, players });
    } catch (err) {
      console.warn(`CS: Match ${matchId} nicht abrufbar: ${err.message}`);
    }
  }
  return posts;
}

let ticker = null;

/**
 * Startet den Takt. `send(post)` verschickt eine Meldung; ohne Kanal wird
 * gar nicht erst gestartet.
 */
function startPolling(guildId, send, { intervalMs = POLL_MS } = {}) {
  if (ticker) return false;
  const run = async () => {
    try {
      for (const post of await checkNew(guildId)) await send(post);
    } catch (err) {
      // Ein Fehler im Takt darf den Bot nicht mitreißen.
      console.warn(`CS-Takt: ${err.message}`);
    }
  };
  ticker = setInterval(run, intervalMs);
  ticker.unref?.();
  setTimeout(run, 30_000).unref?.();
  return true;
}

function stopPolling() {
  if (ticker) clearInterval(ticker);
  ticker = null;
}

module.exports = {
  POLL_MS, TIERS, SPECIALS,
  ratingPoints, formatRating, playerIn, review, comment, teammatesOf,
  link, latestOf, checkNew, startPolling, stopPolling,
};
