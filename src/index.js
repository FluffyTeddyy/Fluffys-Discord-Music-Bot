// Entry point: Discord client, slash-command registration, dashboard, updater.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client, EmbedBuilder, Events, GatewayIntentBits, version as djsVersion } from 'discord.js';
import { generateDependencyReport } from '@discordjs/voice';
import { config } from './config.js';
import { logger } from './log.js';
import { PlayerManager } from './player/GuildPlayer.js';
import { NowPlayingMessages, COLOR, fmtTime } from './discord/ui.js';
import { commandData, createInteractionHandler } from './discord/commands.js';
import { createDashboard } from './dashboard/server.js';
import { startUpdater, stopUpdater, updaterStatus } from './updater.js';
import { version as ytdlpVersion } from './sources/ytdlp.js';

const log = logger('bot');

if (!config.token) {
  log.error('DISCORD_TOKEN is not set. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// 3230720 = View Channel, Send Messages, Embed Links, Read Message History, Connect, Speak
const INVITE_PERMISSIONS = '3230720';
const startedAt = Date.now();

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const manager = new PlayerManager();

// Older versions downloaded every song into data/cache before playing it. Songs stream now,
// so free that space on the SD card.
const oldCache = path.join(config.dataDir, 'cache');
if (fs.existsSync(oldCache)) {
  fs.rm(oldCache, { recursive: true, force: true }, (err) => {
    if (err) log.warn(`Could not remove the old song cache ${oldCache}: ${err.message}`);
    else log.info('Removed the old song cache (songs stream now instead of downloading first).');
  });
}
const np = new NowPlayingMessages(client, manager);

// The nightly updater (update.sh) reads this to wait until no music is playing.
const activityFile = path.join(config.dataDir, 'activity.json');
let lastActivity = { playing: -1, at: 0 };
function writeActivity() {
  const playing = manager.all().filter((p) => p.current).length;
  if (playing === lastActivity.playing && Date.now() - lastActivity.at < 5 * 60_000) return;
  lastActivity = { playing, at: Date.now() };
  fs.writeFile(activityFile, JSON.stringify(lastActivity), (err) => {
    if (err) log.debug(`Could not write ${activityFile}: ${err.message}`);
  });
}
setInterval(writeActivity, 15_000).unref();

let cachedYtdlpVersion = null;
async function getYtdlpVersion() {
  if (!cachedYtdlpVersion || Date.now() - cachedYtdlpVersion.at > 10 * 60_000) {
    const v = await ytdlpVersion().catch((err) => `not working (${err.message})`);
    cachedYtdlpVersion = { v, at: Date.now() };
  }
  return cachedYtdlpVersion.v;
}

const mb = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;

async function status() {
  const players = manager.all();
  const playing = players.filter((p) => p.current).length;
  const up = updaterStatus();
  let updateLine = 'off (set YTDLP_UPDATE_CMD)';
  if (up.enabled) {
    if (!up.lastResult) updateLine = up.lastRun ? 'running…' : 'pending';
    else if (up.lastResult.ok) updateLine = `ok <t:${Math.floor(up.lastResult.at / 1000)}:R>`;
    else updateLine = `failed <t:${Math.floor(up.lastResult.at / 1000)}:R>: ${String(up.lastResult.error).slice(0, 150)}`;
  }
  return new EmbedBuilder()
    .setColor(COLOR)
    .setTitle('Bot status')
    .addFields(
      { name: 'Uptime', value: fmtTime((Date.now() - startedAt) / 1000), inline: true },
      { name: 'Gateway ping', value: `${client.ws.ping} ms`, inline: true },
      { name: 'Playing in', value: `${playing} of ${client.guilds.cache.size} servers`, inline: true },
      { name: 'yt-dlp', value: await getYtdlpVersion(), inline: true },
      { name: 'Auto-update', value: updateLine, inline: true },
      {
        name: 'Memory',
        value: `${mb(process.memoryUsage().rss)} used, ${mb(os.freemem())} free`,
        inline: true,
      },
      { name: 'Load', value: os.loadavg().map((n) => n.toFixed(2)).join(' / '), inline: true },
      { name: 'Versions', value: `Node ${process.versions.node}, discord.js ${djsVersion}`, inline: true },
    )
    .setTimestamp();
}

const dashboard = config.dashboardEnabled ? createDashboard({ client, manager, status }) : null;
const onInteraction = createInteractionHandler({ client, manager, np, dashboard, status });

client.on(Events.InteractionCreate, onInteraction);

client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const player = manager.peek(newState.guild.id);
  if (!player) return;
  const botChannel = player.voiceChannelId();
  if (!botChannel) return;
  if (oldState.channelId === botChannel || newState.channelId === botChannel) player.checkAlone();
  if (newState.id === client.user.id) player.emitUpdate();
});

client.on(Events.GuildDelete, (guild) => {
  manager.peek(guild.id)?.stop();
});

client.on(Events.Error, (err) => log.error('Client error:', err.message));
client.on(Events.Warn, (msg) => log.warn(msg));

async function registerCommands() {
  const body = commandData.map((c) => (typeof c.toJSON === 'function' ? c.toJSON() : c));
  if (config.guildIds.length) {
    // Server commands show up instantly; remove any old global copies so they don't appear twice.
    for (const id of config.guildIds) {
      try {
        const guild = await client.guilds.fetch(id);
        await guild.commands.set(body);
        log.info(`Registered ${body.length} commands in ${guild.name}`);
      } catch (err) {
        log.error(`Could not register commands in server ${id} (is the bot in that server?): ${err.message}`);
      }
    }
    const globals = await client.application.commands.fetch().catch(() => null);
    if (globals?.size) await client.application.commands.set([]).catch(() => {});
  } else {
    await client.application.commands.set(body);
    log.info(`Registered ${body.length} global commands (can take a minute to appear).`);
  }
}

client.once(Events.ClientReady, async (c) => {
  log.info(`Logged in as ${c.user.tag} in ${c.guilds.cache.size} server(s).`);
  log.info(
    `Invite link: https://discord.com/oauth2/authorize?client_id=${c.user.id}&scope=bot+applications.commands&permissions=${INVITE_PERMISSIONS}`,
  );
  try {
    await registerCommands();
  } catch (err) {
    log.error('Registering commands failed:', err.message);
  }
  if (dashboard) {
    try {
      await dashboard.listen();
    } catch (err) {
      log.error(`Dashboard could not start on port ${config.dashboardPort}: ${err.message}`);
    }
  }
  startUpdater();
});

log.debug(generateDependencyReport());
getYtdlpVersion().then((v) => log.info(`yt-dlp ${v}`));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`${signal} received, shutting down…`);
  stopUpdater();
  try {
    fs.writeFileSync(activityFile, JSON.stringify({ playing: 0, at: Date.now() }));
  } catch {}
  for (const p of manager.all()) {
    try {
      p.stop();
    } catch {}
  }
  // give the now-playing messages a moment to show "stopped"
  await new Promise((r) => setTimeout(r, 1500));
  try {
    dashboard?.close();
  } catch {}
  await client.destroy().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => log.error('Unhandled rejection:', err?.stack || err));
process.on('uncaughtException', (err) => log.error('Uncaught exception:', err?.stack || err));

client.login(config.token).catch((err) => {
  log.error(`Login failed: ${err.message}. Check DISCORD_TOKEN.`);
  process.exit(1);
});
