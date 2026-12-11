// Embeds, buttons and the "now playing" message that follows the music.
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { logger } from '../log.js';

const log = logger('ui');

export const COLOR = 0x5865f2;
export const COLOR_WARN = 0xf0b232;
export const COLOR_ERROR = 0xda373c;

export function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  sec = Math.floor(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** "1:30", "90", "1:02:03", "2m10s", "45s" -> seconds. Returns null when it can't be read. */
export function parseTime(str) {
  const s = String(str || '').trim().toLowerCase();
  if (!s) return null;
  if (/^\d+(:\d{1,2}){0,2}$/.test(s)) return s.split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
  const m = s.match(/^(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?$/);
  if (m && (m[1] || m[2] || m[3])) return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return null;
}

const escape = (s) => String(s || '').replace(/([\\*_~`|[\]()<>#-])/g, '\\$1');
const cut = (s, n) => (String(s).length > n ? `${String(s).slice(0, n - 1)}…` : String(s));

export function trackDuration(t) {
  if (t.isLive) return 'LIVE';
  return t.duration ? fmtTime(t.duration) : '?:??';
}

/** One-line description of a track, with a link. */
export function trackLine(t, { link = true, max = 70 } = {}) {
  const title = escape(cut(t.title, max));
  const url = t.playUrl || t.url;
  const name = link && url ? `[${title}](<${url}>)` : `**${title}**`;
  return `${name} · ${trackDuration(t)}`;
}

export function progressBar(pos, dur, width = 16) {
  if (!dur) return '';
  const filled = Math.round(Math.min(1, pos / dur) * width);
  return `${'▬'.repeat(filled)}🔘${'▬'.repeat(Math.max(0, width - filled))}`;
}

const LOOP_LABEL = { off: 'Loop off', track: 'Loop song', queue: 'Loop queue' };

export function nowPlayingPayload(player, { ended = false } = {}) {
  const s = player.snapshot();
  const t = s.current;
  const embed = new EmbedBuilder().setColor(COLOR);
  if (!t || ended) {
    embed.setDescription(s.status === 'loading' ? 'Finding something to play…' : 'Nothing is playing. Use `/play` to start.');
    return { embeds: [embed], components: [] };
  }
  const head = { loading: '⏳ Loading', paused: s.pausedBy === 'alone' ? '⏸ Paused (everyone left)' : '⏸ Paused', playing: '▶ Now playing' }[s.status] || '▶ Now playing';
  embed.setAuthor({ name: t.autoplay ? `${head} · autoplay` : head });
  embed.setTitle(cut(t.title, 250));
  const url = t.playUrl || t.url;
  if (/^https?:\/\//.test(url)) embed.setURL(url);
  if (t.thumbnail) embed.setThumbnail(t.thumbnail);
  const lines = [];
  const who = t.artist || t.channel;
  if (who) lines.push(escape(who));
  if (t.isLive) lines.push('🔴 Live');
  else if (t.duration) lines.push(`${progressBar(t.position, t.duration)} \`${fmtTime(t.position)} / ${fmtTime(t.duration)}\``);
  if (t.substitute) lines.push(`-# Playing a different upload: ${escape(cut(t.substitute.title, 80))}${t.substitute.source === 'soundcloud' ? ' (SoundCloud)' : ''}`);
  if (t.requestedBy) lines.push(`-# Requested by ${escape(t.requestedBy)}`);
  const next = s.queue[0];
  if (next) lines.push(`**Up next:** ${trackLine(next, { max: 60 })}${next.autoplay ? ' · autoplay' : ''}`);
  embed.setDescription(lines.join('\n'));
  const queued = s.queue.filter((q) => !q.autoplay).length;
  embed.setFooter({
    text: [`Volume ${s.volume}%`, LOOP_LABEL[s.loop], `Autoplay ${s.autoplay ? 'on' : 'off'}`, `${queued} in queue`].join(' · '),
  });
  return { embeds: [embed], components: controlRows(s) };
}

export function controlRows(s) {
  const paused = s.status === 'paused';
  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('mb:back').setEmoji('⏮️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId('mb:pause')
      .setEmoji(paused ? '▶️' : '⏸️')
      .setStyle(paused ? ButtonStyle.Success : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:skip').setEmoji('⏭️').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:stop').setEmoji('⏹️').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('mb:queue').setEmoji('📜').setStyle(ButtonStyle.Secondary),
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId('mb:loop')
      .setEmoji(s.loop === 'track' ? '🔂' : '🔁')
      .setStyle(s.loop === 'off' ? ButtonStyle.Secondary : ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId('mb:autoplay')
      .setEmoji('📻')
      .setLabel('Autoplay')
      .setStyle(s.autoplay ? ButtonStyle.Primary : ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:shuffle').setEmoji('🔀').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:voldown').setEmoji('🔉').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('mb:volup').setEmoji('🔊').setStyle(ButtonStyle.Secondary),
  );
  return [row1, row2];
}

export const PAGE_SIZE = 10;

export function queuePayload(player, page = 0) {
  const s = player.snapshot();
  const pages = Math.max(1, Math.ceil(s.queue.length / PAGE_SIZE));
  page = Math.max(0, Math.min(pages - 1, page));
  const embed = new EmbedBuilder().setColor(COLOR).setTitle('Queue');
  const lines = [];
  if (s.current) lines.push(`**Now:** ${trackLine(s.current)}`, '');
  if (!s.queue.length) lines.push(s.autoplay ? '_Empty. Autoplay will pick something similar._' : '_Empty. Add songs with `/play`._');
  s.queue.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE).forEach((t, i) => {
    const n = page * PAGE_SIZE + i + 1;
    lines.push(`\`${String(n).padStart(2)}.\` ${trackLine(t, { max: 55 })}${t.autoplay ? ' · _autoplay_' : t.requestedBy ? ` · ${escape(t.requestedBy)}` : ''}`);
  });
  embed.setDescription(lines.join('\n').slice(0, 4000));
  const total = s.queue.reduce((a, t) => a + (t.duration || 0), 0);
  embed.setFooter({ text: `${s.queue.length} songs · ${fmtTime(total)} · page ${page + 1}/${pages}` });
  const components =
    pages > 1
      ? [
          new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`mbq:${page - 1}`).setEmoji('◀️').setStyle(ButtonStyle.Secondary).setDisabled(page === 0),
            new ButtonBuilder().setCustomId(`mbq:${page + 1}`).setEmoji('▶️').setStyle(ButtonStyle.Secondary).setDisabled(page >= pages - 1),
          ),
        ]
      : [];
  return { embeds: [embed], components };
}

export const infoEmbed = (text, color = COLOR) => new EmbedBuilder().setColor(color).setDescription(text);

/**
 * Posts a "now playing" message in the channel where music was requested, keeps it updated,
 * and replaces it (deleting the old one) when the next song starts so it never gets buried.
 */
export class NowPlayingMessages {
  constructor(client, manager) {
    this.client = client;
    this.messages = new Map(); // guildId -> Message
    this.timers = new Map();

    manager.on('trackStart', (guildId, player) => this.repost(guildId, player));
    manager.on('update', (guildId, player) => this.scheduleEdit(guildId, player));
    manager.on('stopped', (guildId, player) => this.finish(guildId, player));
    manager.on('queueEnd', (guildId, player) => this.finish(guildId, player));
    manager.on('notice', (guildId, player, n) => this.notice(player, n));
  }

  channelFor(player) {
    const id = player.textChannelId;
    return id ? this.client.channels.cache.get(id) || null : null;
  }

  async repost(guildId, player) {
    const channel = this.channelFor(player);
    if (!channel?.isTextBased()) return;
    const old = this.messages.get(guildId);
    this.messages.delete(guildId);
    clearTimeout(this.timers.get(guildId));
    // If the old message is still the last one in the channel, just edit it (less noise).
    if (old && old.channelId === channel.id && channel.lastMessageId === old.id) {
      this.messages.set(guildId, old);
      return old.edit(nowPlayingPayload(player)).catch(() => {});
    }
    old?.delete().catch(() => {});
    try {
      const msg = await channel.send(nowPlayingPayload(player));
      this.messages.set(guildId, msg);
    } catch (err) {
      log.warn(`can't post in #${channel.name}: ${err.message}`);
    }
  }

  scheduleEdit(guildId, player) {
    if (!this.messages.has(guildId) || this.timers.has(guildId)) return;
    this.timers.set(
      guildId,
      setTimeout(() => {
        this.timers.delete(guildId);
        const msg = this.messages.get(guildId);
        if (msg && player.current) msg.edit(nowPlayingPayload(player)).catch(() => this.messages.delete(guildId));
      }, 1500),
    );
  }

  /** Remember a message (e.g. a button reply) as the current now-playing message. */
  adopt(guildId, msg) {
    if (msg) this.messages.set(guildId, msg);
  }

  isCurrent(guildId, msgId) {
    return this.messages.get(guildId)?.id === msgId;
  }

  finish(guildId, player) {
    const msg = this.messages.get(guildId);
    this.messages.delete(guildId);
    clearTimeout(this.timers.get(guildId));
    this.timers.delete(guildId);
    if (!msg) return;
    const last = player.history.at(-1);
    const text = last ? `Finished. Last song: ${trackLine(last)}` : 'Finished.';
    msg.edit({ embeds: [infoEmbed(text)], components: [] }).catch(() => {});
  }

  async notice(player, n) {
    const channel = this.channelFor(player);
    if (!channel?.isTextBased()) return;
    const color = n.type === 'error' ? COLOR_ERROR : n.type === 'warn' ? COLOR_WARN : COLOR;
    try {
      const msg = await channel.send({ embeds: [infoEmbed(n.text, color)] });
      // Info and warnings tidy themselves up; errors stay so people can see what went wrong.
      if (n.type !== 'error') setTimeout(() => msg.delete().catch(() => {}), 120_000);
    } catch {}
  }
}
