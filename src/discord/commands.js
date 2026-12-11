// Slash commands, buttons, select menus and autocomplete.
import {
  ActionRowBuilder,
  ChannelType,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} from 'discord.js';
import { config } from '../config.js';
import { logger } from '../log.js';
import { resolve, makeTrack, UserError } from '../sources/resolve.js';
import { search, YtdlpError, friendlyReason } from '../sources/ytdlp.js';
import { suggest } from '../sources/suggest.js';
import {
  COLOR,
  COLOR_ERROR,
  fmtTime,
  infoEmbed,
  nowPlayingPayload,
  parseTime,
  queuePayload,
  trackDuration,
  trackLine,
} from './ui.js';

const log = logger('commands');

export const commandData = [
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a song or playlist (name, YouTube/Spotify/SoundCloud link)')
    .addStringOption((o) =>
      o.setName('query').setDescription('Song name or link').setRequired(true).setAutocomplete(true).setMaxLength(500),
    )
    .addBooleanOption((o) => o.setName('next').setDescription('Play it after the current song instead of at the end')),
  new SlashCommandBuilder()
    .setName('search')
    .setDescription('Search YouTube and pick the right result')
    .addStringOption((o) => o.setName('query').setDescription('What to search for').setRequired(true).setMaxLength(200)),
  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the current song')
    .addIntegerOption((o) => o.setName('to').setDescription('Skip straight to this queue position').setMinValue(1)),
  new SlashCommandBuilder().setName('back').setDescription('Restart the song, or go to the previous one'),
  new SlashCommandBuilder().setName('pause').setDescription('Pause or resume'),
  new SlashCommandBuilder().setName('stop').setDescription('Stop, clear the queue and leave'),
  new SlashCommandBuilder()
    .setName('queue')
    .setDescription('Show the queue')
    .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
  new SlashCommandBuilder().setName('nowplaying').setDescription('Show the current song with controls'),
  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a song from the queue')
    .addIntegerOption((o) => o.setName('position').setDescription('Queue position').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder()
    .setName('move')
    .setDescription('Move a song in the queue')
    .addIntegerOption((o) => o.setName('from').setDescription('Current position').setRequired(true).setMinValue(1))
    .addIntegerOption((o) => o.setName('to').setDescription('New position').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder().setName('shuffle').setDescription('Shuffle the queue'),
  new SlashCommandBuilder().setName('clear').setDescription('Remove every song from the queue (keeps the current one)'),
  new SlashCommandBuilder()
    .setName('loop')
    .setDescription('Loop the song or the queue')
    .addStringOption((o) =>
      o
        .setName('mode')
        .setDescription('Leave empty to cycle')
        .addChoices({ name: 'off', value: 'off' }, { name: 'song', value: 'track' }, { name: 'queue', value: 'queue' }),
    ),
  new SlashCommandBuilder()
    .setName('volume')
    .setDescription('Show or set the volume')
    .addIntegerOption((o) => o.setName('level').setDescription('0–200 (100 = normal)').setMinValue(0).setMaxValue(200)),
  new SlashCommandBuilder()
    .setName('seek')
    .setDescription('Jump to a time in the song')
    .addStringOption((o) => o.setName('time').setDescription('e.g. 1:30, 90, +15, -10').setRequired(true)),
  new SlashCommandBuilder()
    .setName('autoplay')
    .setDescription('When the queue ends, keep playing similar songs')
    .addBooleanOption((o) => o.setName('enabled').setDescription('Leave empty to toggle')),
  new SlashCommandBuilder().setName('dashboard').setDescription('Get your private link to the web dashboard'),
  new SlashCommandBuilder().setName('botstatus').setDescription('Health check: yt-dlp, cache, recent errors'),
].map((c) => c.setContexts(InteractionContextType.Guild).toJSON());

// Commands anyone can use without being in the bot's voice channel.
const OPEN_COMMANDS = new Set(['play', 'search', 'queue', 'nowplaying', 'dashboard', 'botstatus']);

const reply = (interaction, text, { error = false, ephemeral = error } = {}) => {
  const payload = {
    embeds: [infoEmbed(text, error ? COLOR_ERROR : COLOR)],
    flags: ephemeral ? MessageFlags.Ephemeral : undefined,
  };
  if (interaction.deferred || interaction.replied) return interaction.editReply({ embeds: payload.embeds });
  return interaction.reply(payload);
};

function explain(err) {
  if (err instanceof UserError) return err.message;
  if (err instanceof YtdlpError) return `That didn't work: ${friendlyReason[err.kind] || err.message}.`;
  log.error(err);
  return `Something went wrong: ${err.message || err}`;
}

export function isDj(member) {
  if (!member) return false;
  if (member.permissions?.has(PermissionFlagsBits.ManageGuild)) return true;
  if (!config.djRole) return true;
  const roles = member.roles?.cache;
  return Boolean(roles?.some((r) => r.id === config.djRole || r.name.toLowerCase() === config.djRole.toLowerCase()));
}

/**
 * Can this member control playback? They must be in the bot's voice channel (admins excepted),
 * and hold DJ_ROLE when one is configured.
 */
export function controlError(member, player) {
  if (!isDj(member)) return `Only members with the **${config.djRole}** role can control the music.`;
  if (member.permissions?.has(PermissionFlagsBits.ManageGuild)) return null;
  const botChannel = player?.voiceChannelId();
  if (botChannel && member.voice?.channelId !== botChannel) return `Join <#${botChannel}> to control the music.`;
  return null;
}

export function createInteractionHandler({ client, manager, np, dashboard, status }) {
  const searches = new Map(); // id -> { results, userId, expires }

  async function ensureVoice(interaction, player) {
    const channel = interaction.member?.voice?.channel;
    if (!channel) throw new UserError('Join a voice channel first.');
    if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) {
      throw new UserError('That is not a voice channel I can play in.');
    }
    const botChannel = player.voiceChannel();
    if (botChannel && botChannel.id !== channel.id) {
      const listeners = botChannel.members.filter((m) => !m.user.bot).size;
      if (player.current && listeners > 0) throw new UserError(`I'm already playing in <#${botChannel.id}>. Join that channel.`);
    }
    const me = interaction.guild.members.me;
    const perms = channel.permissionsFor(me);
    if (!perms?.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
      throw new UserError(`I need the **Connect** and **Speak** permissions in <#${channel.id}>.`);
    }
    await player.join(channel);
    if (channel.type === ChannelType.GuildStageVoice) {
      await me.voice.setSuppressed(false).catch(() => {});
    }
  }

  function addedText(result, tracks, playlistName, player, wasIdle) {
    if (tracks.length === 1) {
      const t = tracks[0];
      if (wasIdle) return `Starting ${trackLine(t)}…`;
      return `Added ${trackLine(t)} at position **${result.position}**.`;
    }
    let text = `Added **${result.added}** songs${playlistName ? ` from **${playlistName}**` : ''}.`;
    if (result.truncated) text += ` (${result.truncated} skipped: the queue is full.)`;
    if (tracks.some((t) => t.source === 'spotify')) text += '\n-# Spotify songs are matched to YouTube uploads as they come up.';
    return text;
  }

  async function play(interaction) {
    const query = interaction.options.getString('query', true);
    const next = interaction.options.getBoolean('next') ?? false;
    const player = manager.get(interaction.guild);
    await interaction.deferReply();
    await ensureVoice(interaction, player);
    const requestedBy = { id: interaction.user.id, name: interaction.member?.displayName || interaction.user.username };
    const { tracks, playlistName } = await resolve(query, requestedBy);
    player.textChannelId = interaction.channelId;
    const wasIdle = !player.current && !player.loading;
    const result = player.add(tracks, { next });
    await interaction.editReply({ embeds: [infoEmbed(addedText(result, tracks, playlistName, player, wasIdle))] });
  }

  async function searchCmd(interaction) {
    const query = interaction.options.getString('query', true);
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const results = (await search(query, 10, 'yt')).slice(0, 10);
    if (!results.length) throw new UserError(`Nothing found for **${query}**.`);
    const id = interaction.id;
    searches.set(id, { results, userId: interaction.user.id, expires: Date.now() + 10 * 60_000 });
    for (const [k, v] of searches) if (v.expires < Date.now()) searches.delete(k);
    const menu = new StringSelectMenuBuilder()
      .setCustomId(`mbsearch:${id}`)
      .setPlaceholder('Pick a song to add')
      .addOptions(
        results.map((r, i) => ({
          label: r.title.slice(0, 100),
          description: `${r.channel || r.artist || ''} · ${trackDuration(r)}`.slice(0, 100),
          value: String(i),
        })),
      );
    await interaction.editReply({
      embeds: [infoEmbed(`Results for **${query}**:`)],
      components: [new ActionRowBuilder().addComponents(menu)],
    });
  }

  async function onSearchPick(interaction) {
    const id = interaction.customId.split(':')[1];
    const entry = searches.get(id);
    if (!entry) return reply(interaction, 'This search expired. Run `/search` again.', { error: true });
    const r = entry.results[Number(interaction.values[0])];
    const player = manager.get(interaction.guild);
    await interaction.deferUpdate();
    await ensureVoice(interaction, player);
    player.textChannelId = interaction.channelId;
    const requestedBy = { id: interaction.user.id, name: interaction.member?.displayName || interaction.user.username };
    const track = makeTrack(r, requestedBy);
    const wasIdle = !player.current && !player.loading;
    const result = player.add([track]);
    await interaction.editReply({ embeds: [infoEmbed(addedText(result, [track], null, player, wasIdle))], components: [] });
    if (!wasIdle) {
      // The search menu is private; tell the channel too.
      interaction.channel?.send({ embeds: [infoEmbed(`${requestedBy.name} added ${trackLine(track)}.`)] }).catch(() => {});
    }
  }

  const needCurrent = (player) => {
    if (!player?.current) throw new UserError('Nothing is playing.');
    return player;
  };

  async function slash(interaction) {
    const name = interaction.commandName;
    const player = manager.peek(interaction.guildId);
    if (!OPEN_COMMANDS.has(name)) {
      const err = controlError(interaction.member, player);
      if (err) return reply(interaction, err, { error: true });
    }
    switch (name) {
      case 'play':
        return play(interaction);
      case 'search':
        return searchCmd(interaction);
      case 'skip': {
        needCurrent(player);
        const to = interaction.options.getInteger('to');
        const title = player.current.title;
        if (to) {
          const target = player.queue[to - 1];
          player.skipTo(to - 1);
          return reply(interaction, `Skipped to ${trackLine(target)}.`);
        }
        player.skip();
        return reply(interaction, `Skipped **${title}**.`);
      }
      case 'back': {
        if (!player) throw new UserError('Nothing has played yet.');
        const r = player.back();
        if (!r) throw new UserError('There is no previous song.');
        return reply(interaction, r === 'restart' ? 'Restarted the song.' : 'Playing the previous song.');
      }
      case 'pause': {
        needCurrent(player);
        if (player.isPaused()) {
          player.resume();
          return reply(interaction, '▶ Resumed.');
        }
        player.pause();
        return reply(interaction, '⏸ Paused. Use `/pause` again to resume.');
      }
      case 'stop': {
        if (!player?.connection && !player?.current) throw new UserError("I'm not playing anything.");
        player.stop();
        return reply(interaction, '⏹ Stopped and left the channel.');
      }
      case 'queue': {
        if (!player) throw new UserError('The queue is empty.');
        const page = (interaction.options.getInteger('page') || 1) - 1;
        return interaction.reply(queuePayload(player, page));
      }
      case 'nowplaying': {
        needCurrent(player);
        await interaction.reply(nowPlayingPayload(player));
        np.adopt(interaction.guildId, await interaction.fetchReply());
        return;
      }
      case 'remove': {
        if (!player) throw new UserError('The queue is empty.');
        const t = player.remove(interaction.options.getInteger('position', true) - 1);
        return reply(interaction, `Removed ${trackLine(t)}.`);
      }
      case 'move': {
        if (!player) throw new UserError('The queue is empty.');
        const to = interaction.options.getInteger('to', true);
        const t = player.move(interaction.options.getInteger('from', true) - 1, to - 1);
        return reply(interaction, `Moved ${trackLine(t)} to position **${Math.min(to, player.queue.length)}**.`);
      }
      case 'shuffle': {
        if (!player?.queue.length) throw new UserError('The queue is empty.');
        player.shuffle();
        return reply(interaction, `🔀 Shuffled ${player.queue.length} songs.`);
      }
      case 'clear': {
        if (!player) throw new UserError('The queue is empty.');
        const n = player.clear();
        return reply(interaction, `Removed ${n} songs from the queue.`);
      }
      case 'loop': {
        const p = manager.get(interaction.guild);
        const mode = p.setLoop(interaction.options.getString('mode'));
        return reply(interaction, { off: '➡️ Loop is off.', track: '🔂 Looping this song.', queue: '🔁 Looping the queue.' }[mode]);
      }
      case 'volume': {
        const p = manager.get(interaction.guild);
        const level = interaction.options.getInteger('level');
        if (level === null) return reply(interaction, `🔊 Volume is **${p.volume}%**.`);
        return reply(interaction, `🔊 Volume set to **${p.setVolume(level)}%**.`);
      }
      case 'seek': {
        needCurrent(player);
        const raw = interaction.options.getString('time', true).trim();
        let target;
        const rel = raw.match(/^([+-])\s*(.+)$/);
        if (rel) {
          const d = parseTime(rel[2]);
          if (d === null) throw new UserError('Use a time like `1:30`, `90`, `+15` or `-10`.');
          target = player.position() + (rel[1] === '+' ? d : -d);
        } else {
          target = parseTime(raw);
          if (target === null) throw new UserError('Use a time like `1:30`, `90`, `+15` or `-10`.');
        }
        const s = player.seek(target);
        return reply(interaction, `⏩ Jumped to **${fmtTime(s)}**.`);
      }
      case 'autoplay': {
        const p = manager.get(interaction.guild);
        const on = p.setAutoplay(interaction.options.getBoolean('enabled') ?? undefined);
        return reply(
          interaction,
          on
            ? '📻 Autoplay is **on**: when the queue ends I keep playing songs similar to what you asked for.'
            : '📻 Autoplay is **off**.',
        );
      }
      case 'dashboard': {
        if (!dashboard) throw new UserError('The web dashboard is turned off (`DASHBOARD_ENABLED=false`).');
        const url = dashboard.linkFor(interaction.guildId, interaction.user.id);
        const embed = new EmbedBuilder()
          .setColor(COLOR)
          .setTitle('Your dashboard link')
          .setURL(url.startsWith('http') ? url : null)
          .setDescription(
            `${url}\n\nThis link is **yours** and works for 30 days. Don't share it: anyone with it can control the music here.` +
              (config.dashboardUrl ? '' : '\n-# Set `DASHBOARD_URL` to the address people should use (for example `http://192.168.1.50:8080`).'),
          );
        return interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }
      case 'botstatus':
        return interaction.reply({ embeds: [await status()], flags: MessageFlags.Ephemeral });
      default:
        return reply(interaction, 'Unknown command.', { error: true });
    }
  }

  async function button(interaction) {
    const [prefix, action] = interaction.customId.split(':');
    if (prefix === 'mbq') {
      const player = manager.peek(interaction.guildId);
      if (!player) return interaction.update({ components: [] });
      return interaction.update(queuePayload(player, Number(action) || 0));
    }
    const player = manager.peek(interaction.guildId);
    if (action === 'queue') {
      if (!player) return reply(interaction, 'The queue is empty.', { error: true });
      return interaction.reply({ ...queuePayload(player, 0), flags: MessageFlags.Ephemeral });
    }
    if (!player || (!player.current && action !== 'autoplay' && action !== 'loop')) {
      return interaction.update({ components: [] }).catch(() => {});
    }
    const err = controlError(interaction.member, player);
    if (err) return reply(interaction, err, { error: true });
    switch (action) {
      case 'pause':
        player.isPaused() ? player.resume() : player.pause();
        break;
      case 'skip':
        player.skip();
        break;
      case 'back':
        player.back();
        break;
      case 'stop':
        player.stop();
        return interaction.update({ embeds: [infoEmbed(`Stopped by ${interaction.member?.displayName || interaction.user.username}.`)], components: [] });
      case 'loop':
        player.setLoop();
        break;
      case 'autoplay':
        player.setAutoplay();
        break;
      case 'shuffle':
        player.shuffle();
        break;
      case 'voldown':
        player.setVolume(player.volume - 10);
        break;
      case 'volup':
        player.setVolume(player.volume + 10);
        break;
      default:
        return interaction.deferUpdate();
    }
    if (player.current) {
      await interaction.update(nowPlayingPayload(player));
      if (!np.isCurrent(interaction.guildId, interaction.message.id)) np.adopt(interaction.guildId, interaction.message);
    } else {
      await interaction.deferUpdate();
    }
  }

  async function autocomplete(interaction) {
    const focused = interaction.options.getFocused();
    const q = String(focused || '').trim();
    if (!q || /^https?:\/\//i.test(q) || /^spotify:/i.test(q)) {
      return interaction.respond(q ? [{ name: q.slice(0, 100), value: q.slice(0, 100) }] : []).catch(() => {});
    }
    let options = [];
    if (config.searchSuggestions) options = await suggest(q).catch(() => []);
    const list = [q, ...options.filter((o) => o.toLowerCase() !== q.toLowerCase())].slice(0, 10);
    return interaction.respond(list.map((s) => ({ name: s.slice(0, 100), value: s.slice(0, 100) }))).catch(() => {});
  }

  return async function onInteraction(interaction) {
    if (!interaction.inGuild()) return;
    try {
      if (interaction.isAutocomplete()) return await autocomplete(interaction);
      if (interaction.isChatInputCommand()) return await slash(interaction);
      if (interaction.isButton() && /^mbq?:/.test(interaction.customId)) return await button(interaction);
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith('mbsearch:')) return await onSearchPick(interaction);
    } catch (err) {
      try {
        await reply(interaction, explain(err), { error: true });
      } catch (e) {
        log.warn(`could not report error: ${e.message}`);
      }
    }
  };
}
