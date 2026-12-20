// One player per server: queue, voice connection, playback, fallbacks and autoplay.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import { config } from '../config.js';
import { logger } from '../log.js';
import { sleep } from '../util/proc.js';
import { spawnStream, resolveStream, ffmpegInputArgs, YtdlpError, friendlyReason } from '../sources/ytdlp.js';
import { matchMetadata, findAlternates, makeTrack, UserError } from '../sources/resolve.js';
import { getGuildSettings, setGuildSetting } from '../store.js';
import { Autoplay } from './autoplay.js';

const log = logger('player');

const HISTORY_MAX = 50;
const MAX_FAIL_STREAK = 5;
const MAX_STREAM_RESTARTS = 3;
const LOOP_MODES = ['off', 'track', 'queue'];

// Even loudness: about what YouTube and Spotify normalise to.
const LOUDNORM = 'loudnorm=I=-14:TP=-1.5:LRA=11';

// track -> Promise<{ mode: 'direct'|'pipe', url, stream }>
//   direct: ffmpeg reads stream.url (the site's audio link) itself
//   pipe:   yt-dlp fetches the page url and pipes the audio into ffmpeg (live streams etc.)
const prepared = new WeakMap();

const reasonOf = (err) =>
  err instanceof YtdlpError ? friendlyReason[err.kind] || err.message : err?.message || String(err);

/** YouTube hands out its audio links a few seconds before it accepts them. */
async function waitAvailable(prep) {
  const wait = prep.stream?.availableAt ? prep.stream.availableAt + 300 - Date.now() : 0;
  if (wait > 0) await sleep(Math.min(wait, 15_000));
}

/** Copy of a track for looping the queue (new id, same audio). */
const cloneTrack = (t) => ({ ...t, id: crypto.randomUUID(), addedAt: Date.now() });

export function publicTrack(t) {
  if (!t) return null;
  return {
    id: t.id,
    title: t.title,
    artist: t.artist,
    channel: t.channel,
    duration: t.duration,
    url: t.url,
    playUrl: t.playUrl || t.url,
    source: t.source,
    thumbnail: t.thumbnail,
    isLive: t.isLive,
    autoplay: t.autoplay,
    requestedBy: t.requestedBy?.name || null,
    substitute: t.substitute || null,
  };
}

export class GuildPlayer extends EventEmitter {
  constructor(guild) {
    super();
    this.guild = guild;
    this.guildId = guild.id;
    const s = getGuildSettings(guild.id);
    this.volume = s.volume;
    this.autoplay = Boolean(s.autoplay);
    this.loop = LOOP_MODES.includes(s.loop) ? s.loop : 'off';

    this.queue = [];
    this.current = null;
    this.history = [];
    this.connection = null;
    this.textChannelId = null;

    this.loading = false;
    this.pausedBy = null; // 'user' | 'alone' | null
    this.playToken = 0;
    this.procs = [];
    this.resource = null;
    this.playInfo = null;
    this.currentPrep = null;
    this.seekOffset = 0;
    this.failStreak = 0;
    this.streamRestarts = 0;
    this.prefetching = false;
    this.radio = new Autoplay();
    this.idleTimer = null;
    this.aloneTimer = null;

    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.player.on('stateChange', (o, n) => this.onPlayerState(o, n));
    this.player.on('error', (err) => {
      // A song we stopped on purpose (skip, seek, stop) ends with "Premature close": not worth a warning.
      const stale = err.resource?.metadata?.token !== this.playToken;
      (stale ? log.debug : log.warn)(`[${guild.name}] audio error: ${err.message}`);
    });
  }

  // ---------------------------------------------------------------- voice connection

  voiceChannelId() {
    return this.connection?.joinConfig.channelId || null;
  }

  voiceChannel() {
    const id = this.voiceChannelId();
    return id ? this.guild.channels.cache.get(id) || null : null;
  }

  async join(channel) {
    if (this.connection && this.voiceChannelId() === channel.id &&
        this.connection.state.status !== VoiceConnectionStatus.Destroyed) return;
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
    });
    this.attach(connection);
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
    } catch {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw new UserError("I couldn't connect to that voice channel. Check that I can **Connect** and **Speak** there.");
    }
  }

  attach(connection) {
    if (this.connection === connection) return;
    this.connection = connection;
    connection.subscribe(this.player);
    connection.on('stateChange', async (_old, state) => {
      if (state.status === VoiceConnectionStatus.Disconnected) {
        // Moved to another channel or a voice server change: it reconnects by itself within seconds.
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ]);
        } catch {
          if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
        }
      } else if (state.status === VoiceConnectionStatus.Destroyed) {
        if (this.connection === connection) {
          this.connection = null;
          this.stop({ leave: false });
        }
      }
    });
    connection.on('error', (err) => log.warn(`[${this.guild.name}] voice error: ${err.message}`));
  }

  // ---------------------------------------------------------------- queue

  /** Add tracks. `next`: put them right after the current song. Returns the queue position of the first. */
  add(tracks, { next = false } = {}) {
    const room = config.maxQueue - this.queue.length;
    if (room <= 0) throw new UserError(`The queue is full (${config.maxQueue} songs).`);
    const list = tracks.slice(0, room);
    // A queued radio suggestion was picked from an older song: drop it, the radio re-picks later.
    this.queue = this.queue.filter((t) => !t.autoplay);
    let position;
    if (next) {
      this.queue.unshift(...list);
      position = 1;
    } else {
      position = this.queue.length + 1;
      this.queue.push(...list);
    }
    if (!this.current && !this.loading) this.advance('start');
    else this.prefetch();
    this.emitUpdate();
    return { added: list.length, position, truncated: tracks.length - list.length };
  }

  remove(index) {
    if (index < 0 || index >= this.queue.length) throw new UserError('There is no song at that position.');
    const [t] = this.queue.splice(index, 1);
    if (index === 0) this.prefetch();
    this.emitUpdate();
    return t;
  }

  removeById(id) {
    const i = this.queue.findIndex((t) => t.id === id);
    return i === -1 ? null : this.remove(i);
  }

  move(from, to) {
    if (from < 0 || from >= this.queue.length) throw new UserError('There is no song at that position.');
    to = Math.max(0, Math.min(this.queue.length - 1, to));
    const [t] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, t);
    if (from === 0 || to === 0) this.prefetch();
    this.emitUpdate();
    return t;
  }

  moveById(id, to) {
    const i = this.queue.findIndex((t) => t.id === id);
    return i === -1 ? null : this.move(i, to);
  }

  shuffle() {
    const q = this.queue;
    for (let i = q.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [q[i], q[j]] = [q[j], q[i]];
    }
    this.prefetch();
    this.emitUpdate();
  }

  clear() {
    const n = this.queue.length;
    this.queue = [];
    this.emitUpdate();
    return n;
  }

  /** Play the song at queue index `index` now (skipping the ones before it). */
  skipTo(index) {
    if (index < 0 || index >= this.queue.length) throw new UserError('There is no song at that position.');
    const skipped = this.queue.splice(0, index);
    if (this.loop === 'queue') this.queue.push(...skipped.map(cloneTrack));
    return this.skip();
  }

  /** Play a queued song now, keeping the others. */
  jumpTo(id) {
    const i = this.queue.findIndex((t) => t.id === id);
    if (i === -1) return false;
    const [t] = this.queue.splice(i, 1);
    this.queue.unshift(t);
    this.skip();
    return true;
  }

  // ---------------------------------------------------------------- transport

  skip() {
    if (!this.current && !this.loading) return false;
    this.advance('skip');
    return true;
  }

  back() {
    if (this.current && (this.position() > 5 || !this.history.length)) {
      this.seek(0);
      return 'restart';
    }
    const prev = this.history.pop();
    if (!prev) return false;
    if (this.current) this.queue.unshift(this.current);
    this.current = null;
    this.startTrack(prev);
    return 'previous';
  }

  pause(by = 'user') {
    if (!this.current || this.loading) return false;
    this.player.pause();
    this.pausedBy = by;
    this.emitUpdate();
    return true;
  }

  resume() {
    if (!this.current) return false;
    this.player.unpause();
    this.pausedBy = null;
    this.emitUpdate();
    return true;
  }

  isPaused() {
    return this.pausedBy !== null;
  }

  seek(seconds) {
    const t = this.current;
    if (!t || !this.currentPrep || this.loading) throw new UserError('Nothing is playing.');
    if (!this.canSeek()) throw new UserError("You can't seek in a live stream.");
    const max = t.duration ? Math.max(0, t.duration - 1) : seconds;
    const s = Math.max(0, Math.min(max, Math.floor(seconds)));
    this.play(t, this.currentPrep, s, ++this.playToken);
    return s;
  }

  canSeek() {
    const t = this.current;
    if (!t || !this.currentPrep || t.isLive) return false;
    // ffmpeg can jump around in a direct link; a yt-dlp pipe needs to know where the song ends.
    return this.currentPrep.mode === 'direct' || Boolean(t.duration);
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(200, Math.round(v)));
    this.resource?.volume?.setVolumeLogarithmic(this.volume / 100);
    setGuildSetting(this.guildId, 'volume', this.volume);
    this.emitUpdate();
    return this.volume;
  }

  setLoop(mode) {
    if (!LOOP_MODES.includes(mode)) mode = LOOP_MODES[(LOOP_MODES.indexOf(this.loop) + 1) % LOOP_MODES.length];
    this.loop = mode;
    setGuildSetting(this.guildId, 'loop', mode);
    this.emitUpdate();
    return mode;
  }

  setAutoplay(on) {
    this.autoplay = typeof on === 'boolean' ? on : !this.autoplay;
    setGuildSetting(this.guildId, 'autoplay', this.autoplay);
    if (this.autoplay) this.prefetch();
    else this.queue = this.queue.filter((t) => !t.autoplay);
    this.emitUpdate();
    return this.autoplay;
  }

  /** Clear everything and leave the voice channel. */
  stop({ leave = true } = {}) {
    this.playToken++;
    this.queue = [];
    if (this.current) this.pushHistory(this.current);
    this.current = null;
    this.loading = false;
    this.pausedBy = null;
    this.killPlayback();
    this.player.stop(true);
    this.radio.reset();
    this.failStreak = 0;
    clearTimeout(this.idleTimer);
    clearTimeout(this.aloneTimer);
    this.idleTimer = this.aloneTimer = null;
    if (leave && this.connection) {
      const c = this.connection;
      this.connection = null;
      if (c.state.status !== VoiceConnectionStatus.Destroyed) c.destroy();
    }
    this.emit('stopped');
    this.emitUpdate();
  }

  /** Seconds into the current song. */
  position() {
    if (!this.current) return 0;
    if (this.loading || !this.resource) return this.seekOffset;
    return this.seekOffset + this.resource.playbackDuration / 1000;
  }

  // ---------------------------------------------------------------- playback internals

  pushHistory(t) {
    if (this.history.at(-1) === t) return;
    this.history.push(t);
    if (this.history.length > HISTORY_MAX) this.history.shift();
  }

  /** Move on to the next song. reason: 'start' | 'ended' | 'skip' | 'failed' */
  async advance(reason) {
    const token = ++this.playToken;
    const prev = this.current;
    if (prev) {
      if (reason === 'ended' && this.loop === 'track') return this.startTrack(prev);
      if (reason !== 'failed') this.pushHistory(prev);
      if (this.loop === 'queue' && reason !== 'failed') this.queue.push(cloneTrack(prev));
      if (reason === 'skip' && prev.autoplay && this.position() < 30) this.radio.noteSkip(prev);
    }
    this.current = null;
    this.killPlayback();

    let next = this.queue.shift();
    if (!next && this.autoplay && (prev || this.history.length)) {
      this.loading = true;
      this.emitUpdate();
      const pick = await this.pickAutoplay().catch((err) => {
        log.warn(`autoplay failed: ${err.message}`);
        return null;
      });
      if (token !== this.playToken) return;
      next = this.queue.shift() || pick; // someone queued a song meanwhile: that wins
    }
    if (!next) {
      this.loading = false;
      this.player.stop(true);
      this.emitUpdate();
      this.emit('queueEnd');
      this.startIdleTimer();
      return;
    }
    return this.startTrack(next);
  }

  async startTrack(track) {
    const token = ++this.playToken;
    this.killPlayback();
    this.current = track;
    this.loading = true;
    this.seekOffset = 0;
    this.streamRestarts = 0;
    if (this.pausedBy === 'user') {
      this.pausedBy = null; // skipping or picking a new song means "play"
      this.player.unpause();
    }
    clearTimeout(this.idleTimer);
    this.emitUpdate();

    let prep;
    try {
      prep = await this.ready(track, await this.prepare(track));
    } catch (err) {
      // A prefetch that failed on a hiccup gets one fresh try.
      if (token === this.playToken && ['network', 'unknown'].includes(err?.kind) && !track._retried) {
        track._retried = true;
        prepared.delete(track);
        try {
          prep = await this.ready(track, await this.prepare(track));
        } catch (err2) {
          err = err2;
        }
      }
      if (!prep) {
        if (token !== this.playToken) return;
        return this.onTrackFailed(track, err);
      }
    }
    if (token !== this.playToken) return;
    this.failStreak = 0;
    this.play(track, prep, 0, token);
    this.emit('trackStart', track);
    if (track.substitute && !track.substitute.announced) {
      track.substitute.announced = true;
      const s = track.substitute;
      this.emit('notice', {
        type: 'warn',
        text: `**${track.title}**: the original ${s.reason}, so I'm playing **${s.title}**${s.channel ? ` by ${s.channel}` : ''}${s.source === 'soundcloud' ? ' from SoundCloud' : ''} instead.`,
      });
    }
  }

  onTrackFailed(track, err) {
    this.failStreak++;
    prepared.delete(track);
    log.warn(`[${this.guild.name}] failed: ${track.title}: ${err?.message || err}`);
    this.emit('notice', { type: 'error', text: `Couldn't play **${track.title}**: ${reasonOf(err)}. Skipping.` });
    if (this.failStreak >= MAX_FAIL_STREAK) {
      this.emit('notice', {
        type: 'error',
        text: `${MAX_FAIL_STREAK} songs in a row failed, so I stopped. YouTube may be blocking this server; \`/botstatus\` has details.`,
      });
      this.stop();
      return;
    }
    return this.advance('failed');
  }

  prepare(track) {
    let p = prepared.get(track);
    if (!p) {
      p = this.doPrepare(track);
      p.catch(() => {});
      prepared.set(track, p);
    }
    return p;
  }

  async doPrepare(track) {
    let firstErr = null;
    if (!track.playUrl) {
      if (track.match) {
        // Spotify (or other metadata-only) track: find the YouTube upload now.
        try {
          const m = await matchMetadata(track.match);
          track.playUrl = m.url;
          track.videoId = m.videoId;
          if (!track.thumbnail) track.thumbnail = m.thumbnail;
          if (!track.duration) track.duration = m.duration;
        } catch (err) {
          firstErr = err;
        }
      } else {
        track.playUrl = track.url;
      }
    }

    const original = track.playUrl;
    const tried = new Set();
    const queue = original ? [{ url: original }] : [];
    let alternatesLoaded = false;
    let lastErr = firstErr;
    let networkRetry = false;
    const canSubstitute = ['youtube', 'spotify', 'soundcloud'].includes(track.source);

    for (let attempt = 0; attempt < 6; attempt++) {
      let cand = queue.shift();
      if (!cand) {
        if (alternatesLoaded || !canSubstitute) break;
        alternatesLoaded = true;
        queue.push(...(await findAlternates(track, tried)));
        cand = queue.shift();
        if (!cand) break;
      }
      tried.add(cand.url);
      try {
        const prep = await this.fetchAudio(track, cand.url);
        if (cand.url !== original) {
          track.substitute = {
            title: cand.title,
            channel: cand.channel,
            source: cand.source,
            reason: original ? friendlyReason[firstErr?.kind] || 'upload could not be played' : 'song was not found on YouTube',
          };
          track.playUrl = cand.url;
          track.videoId = cand.videoId;
        }
        return prep;
      } catch (err) {
        lastErr = err;
        if (!firstErr) firstErr = err;
        log.info(`[${this.guild.name}] ${cand.url}: ${err.kind || 'error'}: ${err.message}`);
        if (err.kind === 'network' && !networkRetry) {
          networkRetry = true;
          queue.unshift(cand);
        }
      }
    }
    throw firstErr || lastErr || new YtdlpError('nothing playable was found', 'unavailable');
  }

  /** Look up the song's audio stream (nothing is downloaded; it plays straight from the site). */
  async fetchAudio(track, url) {
    const stream = await resolveStream(url);
    if (stream.duration) track.duration = stream.duration;
    if (stream.isLive) track.isLive = true;
    if (!track.thumbnail && stream.thumbnail) track.thumbnail = stream.thumbnail;
    return { mode: stream.direct ? 'direct' : 'pipe', url, stream };
  }

  /** Last checks before a prepared song starts: refresh an old link, wait until YouTube accepts it. */
  async ready(track, prep) {
    if (prep.mode !== 'direct') return prep;
    if (prep.stream.expiresAt && prep.stream.expiresAt - Date.now() < 10 * 60_000) {
      prepared.delete(track);
      prep = await this.prepare(track);
    }
    await waitAvailable(prep);
    return prep;
  }

  play(track, prep, seek, token) {
    this.killProcs();
    const args = ['-hide_banner', '-loglevel', 'error'];
    let yt = null;
    if (prep.mode === 'direct') {
      args.push('-nostdin', ...ffmpegInputArgs(prep.stream));
      if (seek > 0) args.push('-ss', String(seek)); // before -i: jumps there instantly
      args.push('-i', prep.stream.url);
    } else {
      yt = spawnStream(prep.url);
      if (seek > 0) args.push('-ss', String(seek));
      args.push('-i', 'pipe:0');
    }
    args.push('-vn');
    if (config.normalizeAudio) args.push('-af', LOUDNORM);
    args.push('-ac', '2', '-ar', '48000', '-f', 's16le', 'pipe:1');

    const ff = spawn(config.ffmpegPath, args, {
      stdio: [yt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const info = { token, prep, ffExit: null, ytExit: null, ffErr: '', yt };
    ff.stderr.on('data', (d) => (info.ffErr = (info.ffErr + d).slice(-4000)));
    ff.on('error', (err) => {
      info.ffErr += err.message;
      log.error(`ffmpeg could not start (${config.ffmpegPath}): ${err.message}`);
    });
    ff.on('close', (code) => (info.ffExit = code ?? -1));
    if (yt) {
      yt.stdout.on('error', () => {});
      ff.stdin.on('error', () => {});
      yt.stdout.pipe(ff.stdin);
      yt.on('error', (err) => log.error(`yt-dlp could not start: ${err.message}`));
      yt.on('close', (code) => (info.ytExit = code ?? -1));
    }
    this.procs = [ff, yt].filter(Boolean);
    this.playInfo = info;

    const resource = createAudioResource(ff.stdout, {
      inputType: StreamType.Raw,
      inlineVolume: true,
      metadata: { token },
    });
    resource.volume.setVolumeLogarithmic(this.volume / 100);
    this.resource = resource;
    this.currentPrep = prep;
    this.seekOffset = seek;
    this.player.play(resource);
    if (this.pausedBy) this.player.pause();
    this.loading = false;
    this.emitUpdate();
    this.prefetch();
  }

  onPlayerState(oldState, newState) {
    if (newState.status === AudioPlayerStatus.Idle && oldState.status !== AudioPlayerStatus.Idle) {
      const meta = oldState.resource?.metadata;
      if (meta && meta.token === this.playToken) this.onResourceEnd(meta.token);
    }
    if (oldState.status !== newState.status) this.emitUpdate();
  }

  async onResourceEnd(token) {
    const track = this.current;
    const info = this.playInfo;
    const pos = this.position();
    if (!track || !info) return this.advance('ended');
    // Exit codes arrive a moment after the audio stream ends.
    for (let i = 0; i < 10 && (info.ffExit === null || (info.yt && info.ytExit === null)); i++) await sleep(100);
    if (token !== this.playToken) return;

    const played = pos - this.seekOffset; // seconds since this ffmpeg started
    const endedEarly = track.isLive || !track.duration || pos < track.duration - 10;
    const crashed =
      (info.ffExit !== 0 && info.ffExit !== null) ||
      (info.yt && info.ytExit !== 0) ||
      (info.prep.mode === 'direct' && track.duration > 0); // a direct link that ends early was cut off
    if (endedEarly && crashed) {
      const why = (info.ffErr.trim() || info.yt?.getStderr?.().trim() || '').split(/\r?\n/).at(-1);
      log.info(`[${this.guild.name}] ${info.prep.mode} stream stopped at ${pos.toFixed(0)}s: ${why || 'no error text'}`);
      const at = track.isLive || !track.duration ? 0 : Math.floor(pos);
      if (played < 5 && info.prep.mode === 'direct') {
        // The site refused its own link (expired, or it wants cookies): let yt-dlp fetch it instead.
        return this.play(track, { ...info.prep, mode: 'pipe' }, at, ++this.playToken);
      }
      if (played < 5 && this.streamRestarts === 0) {
        return this.onTrackFailed(track, info.yt?.getError?.() || new Error('the audio stream could not be opened'));
      }
      if (this.streamRestarts < MAX_STREAM_RESTARTS) {
        this.streamRestarts++;
        return this.reconnect(track, info.prep, at, ++this.playToken);
      }
    }
    return this.advance('ended');
  }

  /** Carry on at `at` seconds after the connection dropped mid-song. */
  async reconnect(track, prep, at, token) {
    log.info(`[${this.guild.name}] reconnecting at ${at}s`);
    if (prep.mode === 'direct' && prep.stream.expiresAt && prep.stream.expiresAt < Date.now() + 60_000) {
      this.loading = true;
      this.emitUpdate();
      try {
        prep = await this.fetchAudio(track, track.playUrl);
        prepared.set(track, Promise.resolve(prep));
        await waitAvailable(prep);
      } catch {
        prep = { ...prep, mode: 'pipe' };
      }
      if (token !== this.playToken) return;
    }
    this.play(track, prep, at, token);
  }

  killProcs() {
    for (const p of this.procs) {
      try {
        p.stdout?.destroy();
        p.kill('SIGKILL');
      } catch {}
    }
    this.procs = [];
  }

  killPlayback() {
    this.killProcs();
    this.resource = null;
    this.currentPrep = null;
    this.playInfo = null;
  }

  /** Look up the next song's stream while this one plays, so it starts without a pause. */
  async prefetch() {
    let next = this.queue[0];
    if (!next && this.autoplay && this.current && this.loop !== 'track' && !this.prefetching) {
      this.prefetching = true;
      try {
        const pick = await this.pickAutoplay();
        if (pick && !this.queue.length && this.current && this.autoplay) {
          this.queue.push(pick);
          this.emitUpdate();
        }
      } catch (err) {
        log.warn(`autoplay failed: ${err.message}`);
      } finally {
        this.prefetching = false;
      }
      next = this.queue[0];
    }
    if (next) this.prepare(next);
  }

  async pickAutoplay() {
    const recent = [this.current, ...this.history.slice().reverse(), ...this.queue].filter(Boolean);
    const base = await this.radio.next(recent);
    return base ? makeTrack({ ...base, autoplay: true }, null) : null;
  }

  startIdleTimer() {
    clearTimeout(this.idleTimer);
    if (!config.idleTimeout) return;
    this.idleTimer = setTimeout(() => {
      if (!this.current && this.connection) {
        this.emit('notice', { type: 'info', text: 'Nothing to play, so I left the voice channel.' });
        this.stop();
      }
    }, config.idleTimeout * 1000);
  }

  /** Called on voice state changes: pause when everyone leaves, leave if nobody comes back. */
  checkAlone() {
    const channel = this.voiceChannel();
    if (!channel) return;
    const humans = channel.members.filter((m) => !m.user.bot).size;
    if (humans === 0) {
      if (this.aloneTimer) return;
      if (this.current && !this.pausedBy) this.pause('alone');
      this.aloneTimer = setTimeout(() => {
        this.aloneTimer = null;
        this.emit('notice', { type: 'info', text: 'Everyone left the voice channel, so I stopped.' });
        this.stop();
      }, config.aloneTimeout * 1000);
    } else if (this.aloneTimer) {
      clearTimeout(this.aloneTimer);
      this.aloneTimer = null;
      if (this.pausedBy === 'alone') this.resume();
    }
  }

  emitUpdate() {
    this.emit('update');
  }

  snapshot() {
    const ch = this.voiceChannel();
    let status = 'idle';
    if (this.loading) status = 'loading';
    else if (this.current) status = this.pausedBy ? 'paused' : 'playing';
    return {
      guildId: this.guildId,
      guildName: this.guild.name,
      guildIcon: this.guild.iconURL?.({ size: 64 }) || null,
      voiceChannel: ch ? { id: ch.id, name: ch.name } : null,
      status,
      pausedBy: this.pausedBy,
      current: this.current
        ? {
            ...publicTrack(this.current),
            position: this.position(),
            seekable: !this.loading && this.canSeek(),
          }
        : null,
      queue: this.queue.map(publicTrack),
      history: this.history.slice(-20).reverse().map(publicTrack),
      loop: this.loop,
      autoplay: this.autoplay,
      volume: this.volume,
      at: Date.now(),
    };
  }
}

/** Keeps one GuildPlayer per server and re-emits their events with the guild id. */
export class PlayerManager extends EventEmitter {
  constructor() {
    super();
    this.players = new Map();
  }

  get(guild) {
    let p = this.players.get(guild.id);
    if (!p) {
      p = new GuildPlayer(guild);
      p.on('update', () => this.emit('update', guild.id, p));
      p.on('notice', (n) => this.emit('notice', guild.id, p, n));
      p.on('trackStart', (t) => this.emit('trackStart', guild.id, p, t));
      p.on('queueEnd', () => this.emit('queueEnd', guild.id, p));
      p.on('stopped', () => this.emit('stopped', guild.id, p));
      this.players.set(guild.id, p);
    }
    return p;
  }

  peek(guildId) {
    return this.players.get(guildId) || null;
  }

  all() {
    return [...this.players.values()];
  }
}
