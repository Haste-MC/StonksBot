const fs = require('node:fs');
const path = require('node:path');
const { Client, Collection, GatewayIntentBits, MessageFlags } = require('discord.js');
const { discordToken } = require('./config');
const { buttons, modals, parseId } = require('./buttons');
const nudges = require('./nudges');
const bridge = require('./bridge');
const identity = require('./identity');
const relay = require('./relay');

// Nachrichten mitlesen braucht das privilegierte Message-Content-Intent.
// Nur anfordern, wenn eines der Features es wirklich benötigt – ohne
// Freischaltung im Developer Portal würde der Bot sonst gar nicht starten.
const perks = require('./perks');
const topEcho = require('./topEcho');
const needsMessages =
  nudges.enabled || relay.enabled || perks.enabled || topEcho.needsIntent;
const intents = [GatewayIntentBits.Guilds];
if (needsMessages) {
  intents.push(GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent);
}

const client = new Client({ intents });

// Alle Commands aus src/commands laden.
client.commands = new Collection();
const commandsDir = path.join(__dirname, 'commands');
for (const file of fs.readdirSync(commandsDir).filter((f) => f.endsWith('.js'))) {
  const command = require(path.join(commandsDir, file));
  if (command?.data && command?.execute) {
    client.commands.set(command.data.name, command);
  } else {
    console.warn(`⚠️  ${file} hat kein data/execute und wird übersprungen.`);
  }
}

client.once('clientReady', (c) => {
  console.log(`✅ Eingeloggt als ${c.user.tag} – ${client.commands.size} Commands geladen.`);
  if (nudges.enabled) console.log('📣 Nudges aktiv (reagieren auf !work & Co.).');
  if (topEcho.enabled && needsMessages) {
    console.log(`🏆 Eigene Rangliste antwortet auf \`${topEcho.PREFIX}top\``
      + (topEcho.replacing() ? ' und löscht die von UnbelievaBoat.' : '.'));
  }

  // Neue Ausrüstung aus einem Update in den Shop nachtragen (nur additiv).
  require('./seed').syncCatalogs(identity.world());

  // Börsenticker: Kurse bewegen sich auch, wenn niemand zusieht (der einzige
  // Taktgeber im Bot – warum, steht in wallstreet.js).
  require('./wallstreet').startTicker(identity.world());

  // CS2-Auswertungen: neue Leetify-Matches verknüpfter Spieler melden.
  // Ohne Kanal bleibt der Takt aus (siehe cs.js).
  const csChannel = process.env.CS_DISCORD_CHANNEL;
  if (csChannel) {
    const cs = require('./cs');
    const csUi = require('./csUi');
    cs.startPolling(identity.world(), async ({ match, players }) => {
      const view = csUi.buildMatchView(match, players);
      if (!view) return;
      const channel = await client.channels.fetch(csChannel);
      // Erwähnungen werden gezeigt, gepingt wird niemand.
      await channel.send({ ...view, allowedMentions: { parse: [] } });
    });
    console.log(`🎯 CS-Auswertungen: neue Matches gehen in Kanal ${csChannel} `
      + `(alle ${Math.round(cs.POLL_MS / 60000)} Min. geprüft).`);
  }

  relay.register('discord', client);
  if (relay.enabled) {
    console.log('🔗 Kanal-Brücke: Discord-Seite bereit.');
    relay.announce();
  }

  // Durchsagen: je Sorte eine Zeile, damit man sieht, wo was landet.
  for (const line of relay.announceOverview()) console.log(line);

  // Fehlende Anzeigenamen nachtragen, damit nirgends eine rohe ID steht.
  // Verzögert, damit beide Seiten angemeldet sind; Fehler sind egal.
  setTimeout(() => {
    require('./names').warm({
      discord: relay.discordClient(), fluxer: relay.fluxerClient(),
    }).catch(() => {});
  }, 5000).unref();

});

// Nachrichten im Kanal: Werbe-Nudges und die Brücke nach Fluxer.
if (needsMessages) {
  client.on('messageCreate', (message) => {
    if (nudges.enabled) nudges.handleMessage(message).catch(() => {});
    if (perks.enabled) workBonus(message).catch(() => {});
    // Ruft jemand !top, kommt unsere Rangliste dazu (siehe topEcho.js) –
    // und mit TOP_ECHO_REPLACE räumen wir die von UnbelievaBoat weg.
    if (topEcho.enabled) {
      topEcho.handleMessage(message).catch(() => {});
      topEcho.catchReply(message).catch(() => {});
    }
    relay.fromDiscord(message).catch((err) =>
      console.error('Brücke Discord→Fluxer:', err.message));
  });
}

/**
 * Level-Zuschlag auf UnbelievaBoats Auszahlungen: mitlesen, aufschlagen,
 * kurz Bescheid geben. Warum das so umständlich sein muss, steht in perks.js.
 */
async function workBonus(message) {
  const unb = require('./unb');
  const result = await perks.handleMessage(message, (accountId, amount, reason) =>
    unb.changeCash(identity.world(), accountId, amount, reason));
  if (!result) return;

  const { money } = require('./ui');
  const symbol = await require('./currency').getSymbol(identity.world());
  await message.channel.send({
    content: `🏆 <@${result.userId}> Level ${result.level}: ` +
      `**+${money(symbol, result.amount)}** Zuschlag auf deine Auszahlung.`,
    allowedMentions: { users: [result.userId] },
  }).catch(() => {});
}

client.on('interactionCreate', async (rawInteraction) => {
  // Ab hier arbeitet alles mit Welt und Konto statt mit Server und Discord-ID
  // – das ist die Grundlage der Cross-Progression (siehe bridge.js).
  const interaction = bridge.wrap(rawInteraction, 'discord');

  if (interaction.isButton()) return handleButton(interaction);
  if (interaction.isModalSubmit()) return handleModal(interaction);
  if (!interaction.isChatInputCommand()) return;

  const command = client.commands.get(interaction.commandName);
  if (!command) return;

  try {
    await command.execute(interaction);
  } catch (err) {
    console.error(`Fehler in /${interaction.commandName}:`, err);
    const msg = { content: '❌ Da ist etwas schiefgelaufen.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(msg).catch(() => {});
    } else {
      await interaction.reply(msg).catch(() => {});
    }
  }
});

async function handleButton(interaction) {
  if (interaction.customId === 'noop') return interaction.deferUpdate();

  const { action, parts } = parseId(interaction.customId);
  // Letzter Teil ist immer die ID dessen, der den Befehl ausgelöst hat.
  const ownerId = parts[parts.length - 1];

  if (ownerId !== interaction.user.id) {
    return interaction.reply({
      content: '❌ Das ist nicht dein Menü – ruf `/shop` selbst auf.',
      flags: MessageFlags.Ephemeral,
    });
  }

  try {
    await buttons[action]?.(interaction, parts);
  } catch (err) {
    console.error(`Fehler bei Button "${interaction.customId}":`, err);
    const msg = { content: '❌ Da ist etwas schiefgelaufen.', flags: MessageFlags.Ephemeral };
    if (interaction.deferred || interaction.replied) {
      await interaction.followUp(msg).catch(() => {});
    } else {
      await interaction.reply(msg).catch(() => {});
    }
  }
}

async function handleModal(interaction) {
  const { action, parts } = parseId(interaction.customId);
  const ownerId = parts[parts.length - 1];
  if (ownerId !== interaction.user.id) {
    return interaction.reply({
      content: '❌ Das ist nicht dein Formular.', flags: MessageFlags.Ephemeral,
    });
  }
  try {
    await modals[action]?.(interaction, parts);
  } catch (err) {
    console.error(`Fehler bei Modal "${interaction.customId}":`, err);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({
        content: '❌ Da ist etwas schiefgelaufen.', flags: MessageFlags.Ephemeral,
      }).catch(() => {});
    }
  }
}

client.login(discordToken);
