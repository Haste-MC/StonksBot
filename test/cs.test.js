/**
 * Tests für die CS2-Auswertungen (leetify.js, cs.js, csUi.js).
 *
 * Leetify selbst wird nicht angefragt: ein eingesetzter fetch spielt die API.
 * Heikel ist wie beim Treppchen das Schweigen – nichts beim Verknüpfen,
 * nichts doppelt, gemeinsam Gespieltes in eine Meldung.
 *
 * Aufruf: node test/cs.test.js
 */
process.env.WORLD_ID = `CS_T${Date.now()}`;
process.env.LEETIFY_CACHE_MIN = '0';

const db = require('../src/db');
const identity = require('../src/identity');
const leetify = require('../src/leetify');
const cs = require('../src/cs');
const csUi = require('../src/csUi');

const W = identity.world();
let pass = 0, fail = 0;
const check = (label, ok, extra = '') => {
  if (ok) { pass++; console.log(`  ✅ ${label}`); }
  else { fail++; console.log(`  ❌ ${label} ${extra}`); }
};

const ANNA = '76561198000000001';
const BEN = '76561198000000002';
const FOE = '76561198000000009';

const player = (steam, name, team, over = {}) => ({
  steam64_id: steam, name, initial_team_number: team,
  total_kills: 20, total_deaths: 15, total_assists: 4, kd_ratio: 1.33, dpr: 88.4,
  total_hs_kills: 9, mvps: 3, multi4k: 0, multi5k: 0,
  flashbang_hit_foe: 5, flashbang_hit_friend: 1, flashbang_thrown: 8,
  he_thrown: 3, molotov_thrown: 2, smoke_thrown: 4, shots_hit_friend: 0,
  rounds_won: team === 2 ? 13 : 9, rounds_lost: team === 2 ? 9 : 13,
  leetify_rating: 0.01, ct_leetify_rating: 0.02, t_leetify_rating: 0.0,
  ...over,
});

const match = (id, stats) => ({
  id, map_name: 'de_mirage', data_source: 'premier', finished_at: '2026-12-11T19:00:00Z',
  team_scores: [{ team_number: 2, score: 13 }, { team_number: 3, score: 9 }], stats,
});

// Die gespielte API: Profile und Matches je nach Pfad.
const api = { profiles: {}, matches: {}, calls: [] };
leetify.setFetch(async (url) => {
  api.calls.push(url);
  const u = new URL(url);
  let body = null;
  if (u.pathname === '/v3/profile') body = api.profiles[u.searchParams.get('steam64_id')];
  else if (u.pathname.startsWith('/v2/matches/')) body = api.matches[decodeURIComponent(u.pathname.slice(12))];
  return body
    ? { ok: true, status: 200, json: async () => body }
    : { ok: false, status: 404, json: async () => ({}) };
});
const profile = (name, ...ids) => ({ name, recent_matches: ids.map((id) => ({ id, map_name: 'de_mirage', outcome: 'win', score: [13, 9], leetify_rating: 0.03 })) });

(async () => {
  console.log('--- Steam-IDs lesen ---');
  check('nackte ID', leetify.parseSteamId(ANNA).steamId === ANNA);
  check('Steam-Profil-Link', leetify.parseSteamId(`https://steamcommunity.com/profiles/${ANNA}/`).steamId === ANNA);
  check('Leetify-Link', leetify.parseSteamId(`https://leetify.com/app/profile/${ANNA}`).steamId === ANNA);
  check('Kurz-Link wird erkannt', leetify.parseSteamId('https://steamcommunity.com/id/anna').vanity === true);
  check('Unsinn wird abgelehnt', !leetify.parseSteamId('hallo').steamId);

  console.log('--- Rating wie auf leetify.com ---');
  check('0.0321 -> +3.21', cs.formatRating(0.0321) === '+3.21', cs.formatRating(0.0321));
  check('-0.054 -> -5.40', cs.formatRating(-0.054) === '-5.40', cs.formatRating(-0.054));
  check('schon skaliert bleibt', cs.formatRating(3.21) === '+3.21');
  check('fehlt -> Strich', cs.formatRating(null) === '–');

  console.log('--- Auswertung ---');
  const m1 = match('m1', [
    player(ANNA, 'Anna', 2, { leetify_rating: 0.07, multi5k: 1 }),
    player(BEN, 'Ben', 2, { leetify_rating: -0.01 }),
    player(FOE, 'Gegner', 3, { leetify_rating: 0.09 }),
  ]);
  const r = cs.review(m1, ANNA);
  check('Sieg erkannt', r.outcome === 'win' && r.won === 13 && r.lost === 9);
  check('Beste im Team', r.teamRank === 1 && r.teamSize === 2);
  check('Zweite in der Lobby', r.lobbyRank === 2 && r.lobbySize === 3);
  check('unbekannter Spieler -> null', cs.review(m1, '76561198999999999') === null);

  const quip = cs.comment(r, () => 0);
  check('Carry-Spruch bei +7', quip.includes(cs.TIERS[0].lines[0].replace('{name}', 'Anna')), quip);
  check('ACE wird erwähnt', quip.includes('ACE'), quip);
  const noUtil = cs.comment({ ...cs.review(m1, BEN), utilityThrown: 0 }, () => 0);
  check('keine Granaten wird kommentiert', noUtil.includes('Null Granaten'), noUtil);
  check('höchstens drei Zeilen', cs.comment({ ...r, deaths: 0, multi4k: 1, utilityThrown: 0 }, () => 0).split('\n').length <= 3);

  const view = csUi.buildMatchView(m1, [{ steamId: ANNA, userId: '111' }, { steamId: BEN, userId: 'fx:ben' }], () => 0);
  const json = view.embeds[0].toJSON();
  check('Quellenhinweis im Footer', json.footer.text.includes('Data Provided by Leetify'));
  check('Link "View on Leetify"', json.description.includes('[View on Leetify](https://leetify.com/app/match-details/m1)'));
  check('beide Spieler in einer Meldung', json.description.includes('Anna') && json.description.includes('Ben'));
  check('Discord-Erwähnung, keine für Fluxer', json.description.includes('<@111>') && !json.description.includes('<@fx:'));
  check('Gegner kommen nicht mit', !json.description.includes('Gegner'));

  console.log('--- Mitspieler ohne Leetify ---');
  const MATE = '76561198000000005';
  const m2 = match('m2', [
    player(ANNA, 'Anna', 2, { leetify_rating: 0.03 }),
    player(MATE, 'Kollege', 2, { leetify_rating: -0.06 }),
    player(BEN, 'Ben', 2, { leetify_rating: null }),
    player(FOE, 'Gegner', 3),
  ]);
  check('Mitspieler gefunden, Gegner nicht',
    cs.teammatesOf(m2, [ANNA]).join() === [MATE, BEN].join(), cs.teammatesOf(m2, [ANNA]).join());
  const mv = csUi.buildMatchView(m2, [{ steamId: ANNA, userId: '111' }], () => 0).embeds[0].toJSON();
  check('Abschnitt Mitspieler', mv.description.includes('👥 Mitspieler'));
  check('Kollege mit Rating und Spruch', mv.description.includes('**Kollege** · Rating **-6.00**')
    && mv.description.includes(cs.TIERS[4].lines[0].replace('{name}', 'Kollege')), mv.description);
  check('fehlendes Rating bricht nichts', mv.description.includes('**Ben** · Rating **–**'));
  check('Link bleibt am Ende', mv.description.endsWith('(https://leetify.com/app/match-details/m2)'));
  process.env.CS_SHOW_TEAM = 'false';
  check('abschaltbar', !csUi.buildMatchView(m2, [{ steamId: ANNA, userId: '111' }]).embeds[0].toJSON()
    .description.includes('Mitspieler'));
  delete process.env.CS_SHOW_TEAM;
  check('Kartenname hübsch', json.title.includes('Mirage') && json.title.includes('13:9'), json.title);

  console.log('--- Verknüpfen ---');
  api.profiles[ANNA] = profile('Anna', 'm0');
  api.profiles[BEN] = profile('Ben', 'm0');
  check('Kurz-Link -> Grund vanity', (await cs.link(W, 'u-anna', 'https://steamcommunity.com/id/anna')).reason === 'vanity');
  check('Unbekannt bei Leetify -> not_found',
    (await cs.link(W, 'u-x', '76561198999999999')).reason === 'not_found');
  const ok = await cs.link(W, 'u-anna', ANNA);
  check('Verknüpfung klappt', ok.ok && db.csLinkOf(W, 'u-anna').steam_id === ANNA);
  check('letztes Match ist gleich gemerkt', db.csLinkOf(W, 'u-anna').last_match === 'm0');
  await cs.link(W, 'u-ben', BEN);

  console.log('--- Neue Matches ---');
  check('nichts Neues -> keine Meldung', (await cs.checkNew(W)).length === 0);

  api.profiles[ANNA] = profile('Anna', 'm1', 'm0');
  api.profiles[BEN] = profile('Ben', 'm1', 'm0');
  api.matches.m1 = m1;
  const posts = await cs.checkNew(W);
  check('gemeinsames Match -> eine Meldung', posts.length === 1, String(posts.length));
  check('mit beiden Spielern', posts[0]?.players.length === 2);
  check('nicht doppelt', (await cs.checkNew(W)).length === 0);

  api.profiles[ANNA] = profile('Anna', 'm3', 'm2', 'm1');
  api.matches.m3 = match('m3', [player(ANNA, 'Anna', 2)]);
  const only = await cs.checkNew(W);
  check('mehrere verpasst -> nur das neueste', only.length === 1 && only[0].match.id === 'm3');

  db.setCsLink(W, 'u-cem', '76561198000000003', null);
  api.profiles['76561198000000003'] = profile('Cem', 'm9');
  check('ohne Merker wird erst gemerkt', (await cs.checkNew(W)).length === 0
    && db.csLinkOf(W, 'u-cem').last_match === 'm9');

  check('trennen', db.clearCsLink(W, 'u-cem') && db.csLinkOf(W, 'u-cem') === null);

  console.log('--- Ein Weg für Discord und Fluxer (csUi.handle) ---');
  api.profiles[ANNA] = profile('Anna', 'm1');
  const h1 = await csUi.handle({ sub: 'letztes', guildId: W, userId: 'u-anna' });
  check('letztes liefert eine Ansicht', !!h1.view, JSON.stringify(h1));
  const h2 = await csUi.handle({ sub: 'profil', guildId: W, userId: 'u-nobody' });
  check('unverknüpft -> Hinweis', h2.error && h2.text.includes('verknuepfen'));
  const h3 = await csUi.handle({ sub: 'verknuepfen', guildId: W, userId: 'fx:zoe', input: BEN });
  check('Fluxer-Konto kann verknüpfen', !h3.error && db.csLinkOf(W, 'fx:zoe')?.steam_id === BEN, h3.text);

  console.log('--- Fluxer ---');
  const fxCommands = require('../src/fluxer/commands');
  const fxCs = fxCommands.find('cs');
  check('!cs ist registriert', !!fxCs && fxCommands.find('leetify') === fxCs);
  const fxRes = await fxCs.run({ guildId: W, userId: 'fx:zoe', args: ['letztes'], prefix: '!' });
  check('!cs letztes liefert eine Ansicht', !!fxRes.view, JSON.stringify(fxRes).slice(0, 200));
  const fxBad = await fxCs.run({ guildId: W, userId: 'fx:zoe', args: ['quatsch'], prefix: '!' });
  check('unbekannter Unterbefehl -> Hilfe', fxBad.text?.includes('!cs verknuepfen'));
  const render = require('../src/fluxer/render');
  const fxView = csUi.buildMatchView(m1, [{ steamId: BEN, userId: 'fx:zoe' }]);
  const fxEmbed = render.toMessage(fxView).embed;
  check('Fluxer-Embed ohne rohe Erwähnung', !fxEmbed.description.includes('<@'), fxEmbed.description.slice(0, 120));
  check('Fluxer-Embed mit Quellenhinweis', fxEmbed.footer.text.includes('Leetify'));

  console.log('--- Meldung an beide Seiten ---');
  const relay = require('../src/relay');
  const sentTo = [];
  relay.register('discord', { channels: { fetch: async (id) => ({ send: async (m) => sentTo.push(['discord', id, m]) }) } });
  relay.register('fluxer', { channels: { send: async (id, m) => sentTo.push(['fluxer', id, m]) } });
  process.env.CS_DISCORD_CHANNEL = 'd-1';
  process.env.CS_FLUXER_CHANNEL = 'f-1';
  delete require.cache[require.resolve('../src/csFeed')];
  await require('../src/csFeed').send({ match: m1, players: [{ steamId: ANNA, userId: 'u-anna' }] });
  check('Discord bekommt die Meldung', sentTo.some(([p, id, m]) => p === 'discord' && id === 'd-1' && m.embeds?.length));
  check('Fluxer bekommt die Meldung', sentTo.some(([p, id, m]) => p === 'fluxer' && id === 'f-1' && m.embeds?.[0]?.description));
  check('niemand wird gepingt', sentTo.every(([, , m]) => m.allowedMentions?.parse?.length === 0));

  console.log(`\n${pass} bestanden, ${fail} fehlgeschlagen`);
  process.exit(fail ? 1 : 0);
})().catch((err) => { console.error(err); process.exit(1); });
