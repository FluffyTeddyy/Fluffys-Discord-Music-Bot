# Discord music bot (self-hosted)

A private music bot for one or a few servers. Play songs from YouTube, Spotify links, SoundCloud and
most other sites. You control it with slash commands, the buttons under "Now playing", or a web dashboard.

What it does that most bots don't:
- **When a song won't play, it doesn't just skip.** If the video is blocked, age-restricted,
  region-locked or deleted, the bot looks for another upload of the same song (then tries SoundCloud)
  and tells you what it used instead.
- **No waiting between songs.** It downloads the next song while the current one plays.
- **Spotify links work** (tracks, albums, playlists) without a Spotify account.
- **Autoplay / radio:** when the queue runs out, it keeps playing related songs.
- **Even loudness**, so a quiet song after a loud one sounds about as loud.
- **It keeps itself working:** yt-dlp, the part that talks to YouTube, updates itself every day.

---

## Setting it up on a Raspberry Pi

You need:
- A Raspberry Pi 3B+, 4 or 5 (2 GB RAM or more is best, 1 GB works) running **Raspberry Pi OS (64-bit)**.
  Lite is fine. A 32-bit OS does not work; the installer will tell you if that's what the Pi has.
- The Pi connected to the internet, and a way to type commands on it (SSH or keyboard + screen).
- This package: `discord-music-bot-<version>.tar.gz`.

### 1. Create the bot in Discord (5 minutes)

Whoever looks after the bot should do this; the token you get is the bot's password.

1. Go to <https://discord.com/developers/applications> → **New Application**, give it a name.
2. Optional: **Installation** → set *Install Link* to **None**. Then **Bot** → turn off **Public Bot**,
   so only you can add the bot to servers.
3. **Bot** → **Reset Token** → **Copy**. Keep it secret: anyone with the token controls the bot.
   If you have to send it to someone, use a private DM, and use Reset Token again if it ever leaks.
   No "Privileged Gateway Intents" are needed.

### 2. Copy the package to the Pi

From a Windows PC, in PowerShell, in the folder where the file is (replace `pi` with the Pi's user name):

```
scp .\discord-music-bot-1.0.0.tar.gz pi@raspberrypi.local:~
ssh pi@raspberrypi.local
```

(A USB stick or downloading it on the Pi works just as well.)

### 3. Install

On the Pi:

```
tar xzf discord-music-bot-1.0.0.tar.gz
cd discord-music-bot
bash install.sh
```

The installer:
1. installs Docker if the Pi doesn't have it yet (it may ask for your password),
2. asks for the **bot token** and, optionally, your **server ID(s)**, so the commands show up straight away,
3. builds and starts the bot (the first time takes 5–15 minutes on a Pi),
4. checks that it can find and download songs from your network,
5. prints the **invite link**. Open it to add the bot to your server.

The bot then runs in the background and starts by itself when the Pi reboots.

### Updating

When you get a newer package, unpack it in the same place and run the installer again. Your settings
and the song cache are kept.

```
tar xzf discord-music-bot-1.0.1.tar.gz
cd discord-music-bot
bash install.sh
```

---

## Using it

Join a voice channel and type `/play` followed by a song name or a link.

| Command | What it does |
|---|---|
| `/play <song or link>` | Play or add to the queue (YouTube, Spotify, SoundCloud, …). Suggestions appear as you type. `next: True` puts it at the front of the queue. |
| `/search <song>` | Pick from the top results |
| `/skip [to]`, `/back` | Next song (or jump to a queue position) / previous song, or restart the current one |
| `/pause` | Pause or resume |
| `/stop` | Stop, clear the queue and leave |
| `/queue`, `/nowplaying` | Show the queue / the current song |
| `/remove`, `/move`, `/shuffle`, `/clear` | Edit the queue |
| `/loop` | Off → repeat song → repeat queue |
| `/volume <0-200>`, `/seek <1:30 or +30>` | Volume / jump within the song |
| `/autoplay` | Turn radio mode on or off |
| `/dashboard` | Get your personal link to the web dashboard |
| `/botstatus` | Health info (uptime, yt-dlp version, cache, memory) |

The **web dashboard** shows what's playing and the queue. You can search, add, drag to reorder, skip and so on.
Get your link with `/dashboard`. It only opens on the same network as the Pi (e.g. home Wi-Fi).

Who can control it: everyone in the bot's voice channel, unless you set `DJ_ROLE` (see Settings).
People with *Manage Server* can always control it.

---

## Settings

Settings are in the `.env` file in the bot's folder. Edit it with `nano .env` (Ctrl+O, Enter, Ctrl+X to save and quit),
then apply with `docker compose up -d`. Every setting is explained inside the file. The ones you might want:

- `GUILD_IDS`: your server ID(s), so commands update instantly
- `DJ_ROLE`: only people with this role may control the bot
- `DEFAULT_VOLUME`, `NORMALIZE_AUDIO`: volume and loudness levelling
- `IDLE_TIMEOUT_SECONDS`, `ALONE_TIMEOUT_SECONDS`: when the bot leaves the channel
- `DASHBOARD_URL`: the address `/dashboard` links to (the installer sets it to the Pi's address)

## Handy commands

Run these in the bot's folder (`cd ~/discord-music-bot`):

```
docker compose logs -f bot                          # what the bot is doing (Ctrl+C to stop watching)
docker compose restart bot                          # restart
docker compose down                                 # stop
docker compose up -d                                # start again / apply .env changes
docker compose exec bot node scripts/selftest.js    # check YouTube, ffmpeg and voice libraries
```

## Troubleshooting

- **Commands don't show up:** put your server ID in `GUILD_IDS`, run `docker compose up -d`, then restart Discord (Ctrl+R).
- **"Sign in to confirm you're not a bot" / many songs fail:** YouTube is blocking the Pi's internet address.
  Try these in order:
  1. Wait a day. yt-dlp updates itself, and the block is often temporary.
  2. Turn on the token helper: in `.env` set `POT_PROVIDER_URL=http://bgutil:4416`, then run
     `docker compose --profile pot up -d`.
  3. Use cookies from a **throwaway** Google account: export `cookies.txt` with a browser extension such as
     "Get cookies.txt LOCALLY", put it in the bot folder, uncomment the `cookies.txt` line in
     `docker-compose.yml`, set `YTDLP_COOKIES=/cookies.txt` in `.env`, then `docker compose up -d`.
- **Age-restricted songs:** the bot plays another upload of the song if it finds one. Cookies (above) fix the rest.
- **The bot joins but there's no sound:** check `docker compose logs bot` and run the self-test.
- **Dashboard link doesn't open:** you have to be on the same network as the Pi, and `DASHBOARD_URL` must be the Pi's address.

---

## For developers

Node.js ≥ 22.12, plain ES modules, no build step. Running it without Docker needs `ffmpeg` and
`yt-dlp` (`pip install "yt-dlp[default]"`); see the Paths section of `.env.example`.

```
npm install
npm test            # unit tests
npm run selftest    # real search + download check
npm start
npm run package     # builds dist/discord-music-bot-<version>.tar.gz to send to whoever hosts it
```

Layout: `src/sources` (yt-dlp, Spotify, search matching), `src/player` (queue, playback, cache, autoplay),
`src/discord` (commands and messages), `src/dashboard` + `public` (web dashboard), `install.sh` (Pi installer).
