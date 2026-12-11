const { EmbedBuilder } = require('discord.js');
const cs = require('./cs');
const leetify = require('./leetify');
const db = require('./db');
const identity = require('./identity');

/**
 * Ansichten für die CS2-Auswertungen. Jede trägt den Quellenhinweis, den
 * Leetify verlangt: „Data Provided by Leetify" und einen Link „View on Leetify".
 */

const COLOR = { win: 0x2ecc71, loss: 0xe74c3c, tie: 0x95a5a6, profile: 0xf7a21b };
const OUTCOME = { win: 'Sieg', loss: 'Niederlage', tie: 'Unentschieden' };
const FOOTER = { text: 'Data Provided by Leetify · leetify.com' };

/** de_mirage -> Mirage */
function mapName(raw) {
  const name = String(raw ?? '?').replace(/^(de|cs|ar)_/, '');
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const SOURCES = {
  matchmaking: 'Matchmaking', premier: 'Premier', faceit: 'FACEIT',
  wingman: 'Wingman', renown: 'Renown', matchmaking_wingman: 'Wingman',
};
const sourceName = (raw) => SOURCES[raw] ?? String(raw ?? '');

const num = (v, digits = 2) => (v == null ? '–' : Number(v).toFixed(digits));
// Discord-Konten als echte Erwähnung, Fluxer-Konten mit Namen (identity.mention).
const mention = (userId) => (userId ? ` (${identity.mention(userId)})` : '');

/** Der Block eines Spielers in der Match-Meldung. */
function playerBlock(r, userId, random) {
  const lines = [
    `**${r.name}**${mention(userId)} · ${OUTCOME[r.outcome]} ${r.won}:${r.lost}`,
    `Leetify Rating **${cs.formatRating(r.rating)}** (CT ${cs.formatRating(r.ctRating)} · T ${cs.formatRating(r.tRating)})`,
    `K/D/A **${r.kills}/${r.deaths}/${r.assists}** · K/D ${num(r.kd)} · DPR ${num(r.dpr, 1)} · HS-Kills ${r.hsKills}`,
    `Platz ${r.teamRank}/${r.teamSize} im Team · ${r.lobbyRank}/${r.lobbySize} in der Lobby`,
  ];
  const quip = cs.comment(r, random);
  if (quip) lines.push(quip.split('\n').map((l) => `> ${l}`).join('\n'));
  return lines.join('\n');
}

/** Kurzfassung für einen Mitspieler: eine Zeile Werte, ein Spruch. */
function mateBlock(r, random) {
  return [
    `**${r.name}** · Rating **${cs.formatRating(r.rating)}** · `
      + `K/D/A ${r.kills}/${r.deaths}/${r.assists} · DPR ${num(r.dpr, 1)}`,
    `> ${cs.comment(r, random, 1)}`,
  ].join('\n');
}

/** Discord erlaubt 4096 Zeichen; Mitspieler fallen zuerst weg, der Link nie. */
const DESCRIPTION_MAX = 4000;
function fitDescription(main, mates, link) {
  const build = (m) => [
    main.join('\n\n'),
    m.length ? `**👥 Mitspieler**\n${m.join('\n')}` : '',
    link,
  ].filter(Boolean).join('\n\n');
  let shown = mates.slice();
  let text = build(shown);
  while (text.length > DESCRIPTION_MAX && shown.length) {
    shown = shown.slice(0, -1);
    text = build(shown);
  }
  return text.length > DESCRIPTION_MAX ? `${text.slice(0, DESCRIPTION_MAX - link.length - 3)}…\n\n${link}` : text;
}

/**
 * Die Match-Meldung, für einen oder mehrere Verknüpfte im selben Match.
 *
 * @param players Array<{steamId, userId}>
 * @returns {{embeds:EmbedBuilder[]}|null}  null, wenn niemand im Match steht
 */
function buildMatchView(match, players, random = Math.random) {
  const reviews = players
    .map((p) => ({ ...p, review: cs.review(match, p.steamId) }))
    .filter((p) => p.review);
  if (!reviews.length) return null;

  // Mitspieler ohne Verknüpfung (und oft ohne Leetify-Konto) kommen kürzer dazu.
  const mates = cs.teammatesOf(match, reviews.map((p) => p.steamId))
    .map((steamId) => cs.review(match, steamId))
    .filter(Boolean);

  const scores = (match.team_scores ?? []).map((t) => t.score);
  const outcome = reviews[0].review.outcome;
  const finished = match.finished_at ? new Date(match.finished_at) : null;

  const embed = new EmbedBuilder()
    .setColor(COLOR[outcome])
    .setTitle(`🎯 ${mapName(match.map_name)}${scores.length === 2 ? ` · ${scores[0]}:${scores[1]}` : ''}`
      + (match.data_source ? ` · ${sourceName(match.data_source)}` : ''))
    .setURL(leetify.matchUrl(match.id))
    .setDescription(fitDescription(
      reviews.map((p) => playerBlock(p.review, p.userId, random)),
      mates.map((r) => mateBlock(r, random)),
      `[View on Leetify](${leetify.matchUrl(match.id)})`,
    ))
    .setFooter(FOOTER);
  if (finished && !Number.isNaN(finished.getTime())) embed.setTimestamp(finished);
  return { embeds: [embed] };
}

/** Profilübersicht: Ränge, Leetify-Ratings, letzte Matches. */
function buildProfileView(profile, steamId) {
  const ranks = profile.ranks ?? {};
  const rating = profile.rating ?? {};
  const rankLines = [
    ranks.premier != null && `Premier **${ranks.premier}**`,
    ranks.faceit != null && `FACEIT Level **${ranks.faceit}**${ranks.faceit_elo != null ? ` (${ranks.faceit_elo} Elo)` : ''}`,
    ranks.leetify != null && `Leetify Rating **${cs.formatRating(ranks.leetify)}**`,
    ranks.wingman != null && `Wingman **${ranks.wingman}**`,
  ].filter(Boolean);

  const recent = (profile.recent_matches ?? []).slice(0, 5).map((m) => {
    const score = Array.isArray(m.score) ? ` ${m.score[0]}:${m.score[1]}` : '';
    const icon = m.outcome === 'win' ? '🟢' : m.outcome === 'loss' ? '🔴' : '⚪';
    return `${icon} ${mapName(m.map_name)}${score} · ${cs.formatRating(m.leetify_rating)}`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLOR.profile)
    .setTitle(`📊 ${profile.name ?? 'CS2-Profil'}`)
    .setURL(leetify.profileUrl(steamId))
    .addFields(
      { name: 'Ränge', value: rankLines.join('\n') || '–', inline: true },
      { name: 'Bilanz',
        value: `${profile.total_matches ?? 0} Matches · ${num((profile.winrate ?? 0) * 100, 0)} % Siege`,
        inline: true },
      { name: 'Leetify Ratings',
        value: `Aim **${num(rating.aim, 1)}** · Positioning **${num(rating.positioning, 1)}** · Utility **${num(rating.utility, 1)}**\n`
          + `Clutch ${cs.formatRating(rating.clutch)} · Opening ${cs.formatRating(rating.opening)} · `
          + `CT ${cs.formatRating(rating.ct_leetify)} · T ${cs.formatRating(rating.t_leetify)}` },
      { name: 'Letzte Matches', value: recent.join('\n') || 'Noch keine Matches bei Leetify.' },
      { name: '​', value: `[View on Leetify](${leetify.profileUrl(steamId)})` },
    )
    .setFooter(FOOTER);
  return { embeds: [embed] };
}

/** Warum etwas nicht geklappt hat – in Worten. */
function errorText(reason) {
  switch (reason) {
    case 'vanity':
      return '❌ Kurz-Links (`steamcommunity.com/id/…`) kann ich nicht auflösen. Nimm deine '
        + '17-stellige Steam64-ID oder den Link `steamcommunity.com/profiles/7656…` '
        + '(zu finden z.B. auf steamid.io).';
    case 'invalid':
      return '❌ Das sieht nicht nach einer Steam64-ID aus. Gib die 17-stellige Zahl '
        + '(beginnt mit 7656119…) oder deinen Steam- bzw. Leetify-Profil-Link an.';
    case 'not_found':
      return '❌ Leetify kennt dieses Profil nicht. Die API liefert nur Daten für Spieler, '
        + 'die sich einmal auf leetify.com mit Steam angemeldet haben.';
    case 'rate_limited':
      return '⏳ Leetify bremst gerade – versuch es in ein paar Minuten nochmal.';
    case 'not_linked':
      return '❌ Noch keine Steam-ID verknüpft. Mach das mit `/cs verknuepfen` (Fluxer: `!cs verknuepfen`).';
    default:
      return '❌ Leetify ist gerade nicht erreichbar.';
  }
}

/**
 * Die Unterbefehle von /cs (Discord) bzw. !cs (Fluxer) an EINER Stelle.
 *
 * @param sub     'verknuepfen' | 'letztes' | 'profil' | 'trennen'
 * @param target  Konto, um das es geht (Standard: der Aufrufer)
 * @returns {Promise<{view}|{text, error?:boolean}>}
 */
async function handle({ sub, guildId, userId, input = '', target = null, targetName = null }) {
  if (sub === 'verknuepfen') {
    const result = await cs.link(guildId, userId, input);
    if (!result.ok) return { text: errorText(result.reason), error: true };
    return {
      text: `✅ Verknüpft mit **${result.profile?.name ?? result.steamId}**. `
        + 'Neue Matches tauchen ab jetzt automatisch auf (sofern ein CS-Kanal eingerichtet ist); '
        + `das letzte zeigt dir der Befehl „letztes" sofort.\n${leetify.profileUrl(result.steamId)}`,
    };
  }
  if (sub === 'trennen') {
    const removed = db.clearCsLink(guildId, userId);
    return removed ? { text: '✅ Verknüpfung gelöst.' } : { text: errorText('not_linked'), error: true };
  }

  const who = target ?? userId;
  const row = db.csLinkOf(guildId, who);
  if (!row) {
    return {
      text: target ? `❌ ${targetName ?? identity.mention(target)} hat noch keine Steam-ID verknüpft.`
        : errorText('not_linked'),
      error: true,
    };
  }
  try {
    if (sub === 'profil') {
      return { view: buildProfileView(await leetify.getProfile(row.steam_id), row.steam_id) };
    }
    const { match } = await cs.latestOf(row.steam_id);
    const view = match && buildMatchView(match, [{ steamId: row.steam_id, userId: who }]);
    return view ? { view } : { text: 'Bei Leetify ist noch kein Match ausgewertet.' };
  } catch (err) {
    if (!err.reason) throw err;
    return { text: errorText(err.reason), error: true };
  }
}

module.exports = { buildMatchView, buildProfileView, errorText, mapName, handle };
