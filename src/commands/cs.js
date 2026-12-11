const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const csUi = require('../csUi');

/**
 * /cs – CS2-Auswertungen über Leetify. Die Logik steht in csUi.handle und
 * gilt genauso für `!cs` auf Fluxer (src/fluxer/commands.js).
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
    const target = interaction.options.getUser?.('spieler') ?? null;
    // Verknüpfen und Trennen sind privat, Auswertungen dürfen alle sehen.
    const privat = sub === 'verknuepfen' || sub === 'trennen';
    await interaction.deferReply(privat ? { flags: MessageFlags.Ephemeral } : {});

    const result = await csUi.handle({
      sub,
      guildId: interaction.guildId,
      userId: interaction.user.id,
      input: interaction.options.getString('steam') ?? '',
      target: target?.id ?? null,
      targetName: target?.username ?? null,
    });
    if (result.view) return interaction.editReply({ ...result.view, allowedMentions: { parse: [] } });
    return interaction.editReply({ content: result.text, allowedMentions: { parse: [] } });
  },
};
