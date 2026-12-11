// Web dashboard: a small static site plus a WebSocket for live state and controls.
// Access is by personal links from /dashboard (HMAC-signed, 30 days), no Discord OAuth needed.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { WebSocketServer } from 'ws';
import { ROOT, config } from '../config.js';
import { logger } from '../log.js';
import { resolve, makeTrack, UserError } from '../sources/resolve.js';
import { search, YtdlpError, friendlyReason } from '../sources/ytdlp.js';
import { isDj } from '../discord/commands.js';

const log = logger('dashboard');
const PUBLIC_DIR = path.join(ROOT, 'public');
const TOKEN_DAYS = 30;
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: data:; connect-src 'self'; " +
    "frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cache-Control': 'no-cache',
};

// ------------------------------------------------------------------ tokens

const b64 = (buf) => Buffer.from(buf).toString('base64url');
const sign = (data, secret) => crypto.createHmac('sha256', secret).update(data).digest('base64url');

export function makeToken(guildId, userId, secret = config.dashboardSecret, days = TOKEN_DAYS) {
  const payload = b64(JSON.stringify({ g: guildId, u: userId, e: Date.now() + days * 86_400_000 }));
  return `${payload}.${sign(payload, secret)}`;
}

/** Returns { guildId, userId, expires } or null. */
export function verifyToken(token, secret = config.dashboardSecret) {
  if (typeof token !== 'string' || token.length > 500) return null;
  const [payload, mac] = token.split('.');
  if (!payload || !mac) return null;
  const expected = Buffer.from(sign(payload, secret));
  const given = Buffer.from(mac);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const { g, u, e } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof g !== 'string' || typeof u !== 'string' || !(e > Date.now())) return null;
    return { guildId: g, userId: u, expires: e };
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ server

export function createDashboard({ client, manager, status }) {
  const base = config.dashboardUrl || `http://localhost:${config.dashboardPort}`;
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS).end();
      return;
    }
    if (url.pathname === '/health') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end(client.isReady() ? 'ok' : 'starting');
      return;
    }
    const entry = STATIC[url.pathname];
    if (!entry) {
      res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain' }).end('Not found');
      return;
    }
    fs.readFile(path.join(PUBLIC_DIR, entry[0]), (err, body) => {
      if (err) {
        res.writeHead(500, SECURITY_HEADERS).end();
        return;
      }
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': entry[1] });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    // Browsers always send Origin; refuse pages from other sites talking to the socket.
    const origin = req.headers.origin;
    let sameOrigin = false;
    try {
      sameOrigin = origin && new URL(origin).host === req.headers.host;
    } catch {}
    if (url.pathname !== '/ws' || !sameOrigin) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  function send(ws, msg) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  function idleState(guild) {
    return {
      guildId: guild.id,
      guildName: guild.name,
      guildIcon: guild.iconURL?.({ size: 64 }) || null,
      voiceChannel: null,
      status: 'idle',
      current: null,
      queue: [],
      history: [],
      loop: 'off',
      autoplay: false,
      volume: config.defaultVolume,
      at: Date.now(),
    };
  }

  function stateFor(guild) {
    const p = manager.peek(guild.id);
    return p ? p.snapshot() : idleState(guild);
  }

  async function getMember(ctx, force = false) {
    if (!force && ctx.member && Date.now() - ctx.memberAt < 60_000) return ctx.member;
    const guild = client.guilds.cache.get(ctx.guildId);
    if (!guild) throw new UserError('The bot is no longer in that server.');
    const member = await guild.members.fetch({ user: ctx.userId, force: true }).catch(() => null);
    if (!member) throw new UserError('You are no longer a member of that server.');
    ctx.member = member;
    ctx.memberAt = Date.now();
    return member;
  }

  async function ensureVoice(ctx, guild, player) {
    if (player.connection) return;
    const member = await getMember(ctx, true);
    const channel = member.voice?.channel;
    if (!channel) throw new UserError("I'm not in a voice channel. Join one in Discord first, then add a song.");
    if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type)) {
      throw new UserError('That is not a voice channel I can play in.');
    }
    const perms = channel.permissionsFor(guild.members.me);
    if (!perms?.has(PermissionFlagsBits.Connect) || !perms.has(PermissionFlagsBits.Speak)) {
      throw new UserError(`I need the Connect and Speak permissions in #${channel.name}.`);
    }
    await player.join(channel);
    if (channel.type === ChannelType.GuildStageVoice) await guild.members.me.voice.setSuppressed(false).catch(() => {});
  }

  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isFinite(n)) throw new UserError(`Bad ${name}.`);
    return n;
  };
  const str = (v, name, max = 500) => {
    if (typeof v !== 'string' || !v.trim()) throw new UserError(`Missing ${name}.`);
    return v.trim().slice(0, max);
  };

  async function handleOp(ctx, msg) {
    const guild = client.guilds.cache.get(ctx.guildId);
    if (!guild) throw new UserError('The bot is no longer in that server.');
    const member = await getMember(ctx);
    if (!isDj(member)) throw new UserError(`Only members with the ${config.djRole} role can control the music.`);
    const requestedBy = { id: member.id, name: `${member.displayName} (web)` };
    const peek = manager.peek(guild.id);
    const need = () => {
      if (!peek?.current) throw new UserError('Nothing is playing.');
      return peek;
    };

    switch (msg.op) {
      case 'pause':
        return void need().pause();
      case 'resume':
        return void need().resume();
      case 'toggle': {
        const p = need();
        return void (p.isPaused() ? p.resume() : p.pause());
      }
      case 'skip':
        return void need().skip();
      case 'back': {
        if (!peek || !peek.back()) throw new UserError('There is no previous song.');
        return;
      }
      case 'stop':
        return void peek?.stop();
      case 'seek':
        return void need().seek(num(msg.seconds, 'time'));
      case 'volume':
        return void manager.get(guild).setVolume(num(msg.volume, 'volume'));
      case 'loop':
        return void manager.get(guild).setLoop(msg.mode);
      case 'autoplay':
        return void manager.get(guild).setAutoplay(typeof msg.enabled === 'boolean' ? msg.enabled : undefined);
      case 'shuffle':
        return void peek?.shuffle();
      case 'clear':
        return void peek?.clear();
      case 'remove':
        return void peek?.removeById(str(msg.id, 'id', 64));
      case 'move':
        return void peek?.moveById(str(msg.id, 'id', 64), num(msg.to, 'position'));
      case 'playnext': {
        if (peek) peek.moveById(str(msg.id, 'id', 64), 0);
        return;
      }
      case 'jump': {
        if (!peek?.jumpTo(str(msg.id, 'id', 64))) throw new UserError('That song is no longer in the queue.');
        return;
      }
      case 'search': {
        const q = str(msg.query, 'search', 200);
        const results = await search(q, 10, 'yt');
        return {
          results: results.slice(0, 10).map((r) => ({
            title: r.title,
            channel: r.channel || r.artist || '',
            duration: r.duration,
            url: r.url,
            thumbnail: r.thumbnail,
            isLive: r.isLive,
          })),
        };
      }
      case 'add': {
        const player = manager.get(guild);
        await ensureVoice(ctx, guild, player);
        let tracks;
        let playlistName = null;
        if (msg.result && typeof msg.result === 'object') {
          // A pick from the dashboard's own search results: no second lookup needed.
          const r = msg.result;
          const url = str(r.url, 'url');
          if (!/^https:\/\/(www\.)?youtube\.com\/watch\?v=[\w-]{11}$/.test(url)) throw new UserError('Bad search result.');
          tracks = [
            makeTrack(
              {
                title: String(r.title || url).slice(0, 300),
                channel: String(r.channel || '').slice(0, 200),
                artist: null,
                duration: Number(r.duration) || 0,
                url,
                source: 'youtube',
                videoId: url.slice(-11),
                thumbnail: typeof r.thumbnail === 'string' && r.thumbnail.startsWith('https://') ? r.thumbnail : null,
                isLive: Boolean(r.isLive),
              },
              requestedBy,
            ),
          ];
        } else {
          ({ tracks, playlistName } = await resolve(str(msg.query, 'song'), requestedBy));
        }
        const result = player.add(tracks, { next: Boolean(msg.next) });
        const text =
          tracks.length === 1
            ? `Added “${tracks[0].title}”.`
            : `Added ${result.added} songs${playlistName ? ` from “${playlistName}”` : ''}.`;
        return { text };
      }
      default:
        throw new UserError('Unknown action.');
    }
  }

  function onConnection(ws) {
    const ctx = { ws, guildId: null, userId: null, member: null, memberAt: 0, ops: [], authed: false };
    const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 10_000);

    ws.on('message', async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (!ctx.authed) {
        if (msg.op !== 'auth') return;
        const t = verifyToken(msg.token);
        const guild = t && client.guilds.cache.get(t.guildId);
        if (!t || !guild) {
          send(ws, { type: 'auth', ok: false, error: t ? 'The bot is no longer in that server.' : 'This link is invalid or has expired. Run /dashboard in Discord for a new one.' });
          ws.close(4003, 'bad token');
          return;
        }
        try {
          ctx.guildId = t.guildId;
          ctx.userId = t.userId;
          await getMember(ctx, true);
        } catch (err) {
          send(ws, { type: 'auth', ok: false, error: err.message });
          ws.close(4003, 'not a member');
          return;
        }
        clearTimeout(authTimer);
        ctx.authed = true;
        sockets.add(ctx);
        send(ws, {
          type: 'auth',
          ok: true,
          user: { id: ctx.member.id, name: ctx.member.displayName, avatar: ctx.member.displayAvatarURL({ size: 64 }) },
          expires: t.expires,
        });
        send(ws, { type: 'state', state: stateFor(guild) });
        return;
      }

      // Simple flood guard: 20 actions per 10 s.
      const now = Date.now();
      ctx.ops = ctx.ops.filter((t) => now - t < 10_000);
      const rid = msg.rid;
      if (ctx.ops.length >= 20) {
        send(ws, { type: 'result', rid, ok: false, error: 'Slow down a little.' });
        return;
      }
      ctx.ops.push(now);
      try {
        const data = await handleOp(ctx, msg);
        send(ws, { type: 'result', rid, ok: true, data });
      } catch (err) {
        let error;
        if (err instanceof UserError) error = err.message;
        else if (err instanceof YtdlpError) error = `That didn't work: ${friendlyReason[err.kind] || err.message}.`;
        else {
          log.error(`op ${msg.op} failed`, err);
          error = `Something went wrong: ${err.message || err}`;
        }
        send(ws, { type: 'result', rid, ok: false, error });
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      sockets.delete(ctx);
    });
    ws.on('error', () => {});
  }

  // Push state on changes, at most every 250 ms per server.
  const pending = new Map();
  manager.on('update', (guildId) => {
    if (pending.has(guildId)) return;
    pending.set(
      guildId,
      setTimeout(() => {
        pending.delete(guildId);
        const guild = client.guilds.cache.get(guildId);
        if (!guild) return;
        let state;
        for (const ctx of sockets) {
          if (ctx.guildId !== guildId) continue;
          state ??= stateFor(guild);
          send(ctx.ws, { type: 'state', state });
        }
      }, 250),
    );
  });
  manager.on('notice', (guildId, _p, n) => {
    for (const ctx of sockets) if (ctx.guildId === guildId) send(ctx.ws, { type: 'notice', notice: n });
  });

  // Keep connections alive through proxies, drop dead ones.
  const ping = setInterval(() => {
    for (const ctx of sockets) {
      if (ctx.ws.isAlive === false) {
        ctx.ws.terminate();
        continue;
      }
      ctx.ws.isAlive = false;
      ctx.ws.ping();
    }
  }, 30_000);
  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    onConnection(ws);
  });

  return {
    linkFor(guildId, userId) {
      return `${base}/#t=${makeToken(guildId, userId)}`;
    },
    listen() {
      return new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(config.dashboardPort, config.dashboardHost, () => {
          server.off('error', reject);
          log.info(`dashboard on http://${config.dashboardHost}:${config.dashboardPort} (links use ${base})`);
          resolveListen();
        });
      });
    },
    close() {
      clearInterval(ping);
      for (const ctx of sockets) ctx.ws.close(1001, 'shutting down');
      wss.close();
      server.close();
    },
  };
}
