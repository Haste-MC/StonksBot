const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const db = require('../db');
const cs = require('../cs');
const csUi = require('../csUi');
const leetify = require('../leetify');

/**
 * /cs – CS2-Auswertungen über Leetify (Logik in cs.js, Ansichten in csUi.js).
 */
module.exports = {
  data: new SlashCommandBuilder()
    .setName('cs')
    .setDescription('CS2-Auswertungen von Leetify – mit Kommentar vom Bot.')
    .addSubcommand((sub) => sub
      .setName('verknuepfen')
      .setDescription('Verknüpft deine Steam-ID, damit der Bot deine Matches findet.')
      .addStringOption((o) => o
        .setName('steam')
        .setDescription('Steam64-ID oder Profil-Link (Steam oder Leetify)')
        .setRequired(true)))
    .addSubcommand((sub) => sub
      .setName('letztes')
      .setDescription('Das letzte Match mit Leetify-Rating und Kommentar.')
      .addUserOption((o) => o.setName('spieler').setDescription('Wessen Match (Standard: deins)')))
    .addSubcommand((sub) => sub
      .setName('profil')
      .setDescription('Ränge, Leetify-Ratings und die letzten Matches.')
      .addUserOption((o) => o.setName('spieler').setDescription('Wessen Profil (Standard: deins)')))
    .addSubcommand((sub) => sub
      .setName('trennen')
      .setDescription('Löst die Verknüpfung mit deiner Steam-ID.')),

  async execute(interaction) {
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;

    if (sub === 'verknuepfen') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const result = await cs.link(guildId, interaction.user.id, interaction.options.getString('steam'));
      if (!result.ok) return interaction.editReply(csUi.errorText(result.reason));
      return interaction.editReply(
        `✅ Verknüpft mit **${result.profile?.name ?? result.steamId}**. `
        + 'Neue Matches tauchen ab jetzt automatisch auf (sofern ein CS-Kanal eingerichtet ist); '
        + `\`/cs letztes\` zeigt dein letztes sofort.\n${leetify.profileUrl(result.steamId)}`);
    }

    if (sub === 'trennen') {
      const removed = db.clearCsLink(guildId, interaction.user.id);
      return interaction.reply({
        content: removed ? '✅ Verknüpfung gelöst.' : csUi.errorText('not_linked'),
        flags: MessageFlags.Ephemeral,
      });
    }

    const target = interaction.options.getUser('spieler');
    const userId = target?.id ?? interaction.user.id;
    const row = db.csLinkOf(guildId, userId);
    if (!row) {
      return interaction.reply({
        content: target
          ? `❌ ${target.username} hat noch keine Steam-ID verknüpft.`
          : csUi.errorText('not_linked'),
        flags: MessageFlags.Ephemeral,
      });
    }

    await interaction.deferReply();
    try {
      if (sub === 'profil') {
        const profile = await leetify.getProfile(row.steam_id);
        return interaction.editReply({
          ...csUi.buildProfileView(profile, row.steam_id), allowedMentions: { parse: [] },
        });
      }
      const { match } = await cs.latestOf(row.steam_id);
      const view = match && csUi.buildMatchView(match, [{ steamId: row.steam_id, userId }]);
      if (!view) return interaction.editReply('Bei Leetify ist noch kein Match ausgewertet.');
      return interaction.editReply({ ...view, allowedMentions: { parse: [] } });
    } catch (err) {
      if (!err.reason) throw err;
      return interaction.editReply(csUi.errorText(err.reason));
    }
  },
};
