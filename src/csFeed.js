const cs = require('./cs');
const csUi = require('./csUi');
const relay = require('./relay');
const identity = require('./identity');

/**
 * Automatische Match-Meldungen auf Discord UND Fluxer.
 *
 * Beide Bots rufen `start()` beim Hochfahren auf; der Takt läuft trotzdem nur
 * einmal (cs.startPolling ist gegen Doppelstart geschützt), auch im Duo-Modus.
 * Verschickt wird zur Laufzeit über die Clients, die bei der Brücke angemeldet
 * sind – so kommt eine Meldung auf beiden Seiten an, egal welcher Bot den
 * Takt gestartet hat.
 */
const DISCORD_CHANNEL = process.env.CS_DISCORD_CHANNEL || '';
const FLUXER_CHANNEL = process.env.CS_FLUXER_CHANNEL || '';

async function send({ match, players }) {
  const view = csUi.buildMatchView(match, players);
  if (!view) return;

  const discord = relay.discordClient();
  if (DISCORD_CHANNEL && discord) {
    try {
      const channel = await discord.channels.fetch(DISCORD_CHANNEL);
      // Erwähnungen werden gezeigt, gepingt wird niemand.
      await channel.send({ ...view, allowedMentions: { parse: [] } });
    } catch (err) {
      console.warn(`CS-Meldung (Discord) fehlgeschlagen: ${err.message}`);
    }
  }

  const fluxer = relay.fluxerClient();
  if (FLUXER_CHANNEL && fluxer) {
    try {
      // Dieselbe Übersetzung wie alle Fluxer-Ansichten (Erwähnungen -> Namen).
      const { embed } = require('./fluxer/render').toMessage(view);
      await fluxer.channels.send(FLUXER_CHANNEL, { embeds: [embed], allowedMentions: { parse: [] } });
    } catch (err) {
      console.warn(`CS-Meldung (Fluxer) fehlgeschlagen: ${err.message}`);
    }
  }
}

/** Startet den Takt, sofern wenigstens ein Kanal eingetragen ist. */
function start() {
  if (!DISCORD_CHANNEL && !FLUXER_CHANNEL) return false;
  const started = cs.startPolling(identity.world(), send);
  if (started) {
    const where = [DISCORD_CHANNEL && `Discord ${DISCORD_CHANNEL}`, FLUXER_CHANNEL && `Fluxer ${FLUXER_CHANNEL}`]
      .filter(Boolean).join(' + ');
    console.log(`🎯 CS-Auswertungen: neue Matches gehen nach ${where} `
      + `(alle ${Math.round(cs.POLL_MS / 60000)} Min. geprüft).`);
  }
  return started;
}

module.exports = { start, send };
