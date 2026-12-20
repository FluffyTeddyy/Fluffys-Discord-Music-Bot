#!/usr/bin/env bash
# Installs (or updates) the music bot on a Raspberry Pi with a 64-bit OS, or any Linux machine.
# Run it from this folder:   bash install.sh
# Running it again later is safe: it keeps your settings (.env) and the bot's data.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\n\033[1;36m%s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m%s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31m%s\033[0m\n' "$*" >&2; exit 1; }
set_env() { sed -i "s|^$1=.*|$1=$2|" .env; }

# --- 1. The Pi must run a 64-bit OS ----------------------------------------
arch=$(dpkg --print-architecture 2>/dev/null || uname -m)
case "$arch" in
  arm64|aarch64|amd64|x86_64) ;;
  armhf|armel|armv7l|armv6l)
    die "This Pi runs a 32-bit OS ($arch). Re-flash the SD card with \"Raspberry Pi OS (64-bit)\" (Lite is fine) using Raspberry Pi Imager, then run this again." ;;
  *) warn "Untested system type ($arch). Trying anyway." ;;
esac
mem_mb=$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
if [ "$mem_mb" -gt 0 ] && [ "$mem_mb" -lt 900 ]; then
  warn "This machine has only ${mem_mb} MB of RAM. The bot needs about 300 MB; it should work, but the first build will be slow."
fi

# --- 2. Docker --------------------------------------------------------------
added_group=no
if ! command -v docker >/dev/null 2>&1; then
  say "Installing Docker (it may ask for your password)..."
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker "$USER" && added_group=yes
fi
if docker info >/dev/null 2>&1; then SUDO=""; else SUDO="sudo"; fi
if $SUDO docker compose version >/dev/null 2>&1; then
  COMPOSE="$SUDO docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="$SUDO docker-compose"
else
  die "Docker Compose is missing. Install it with:  sudo apt install -y docker-compose-plugin   then run this again."
fi

# --- 3. Settings (.env) -----------------------------------------------------
if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
  ip=$(hostname -I 2>/dev/null | awk '{print $1}' || true)
  [ -n "${ip:-}" ] && set_env DASHBOARD_URL "http://$ip:8080"
  created_env=yes
else
  created_env=no
  say "Keeping your existing settings in .env"
fi

if ! grep -qE '^DISCORD_TOKEN=.+' .env; then
  say "Discord bot token"
  echo "Paste the bot token (discord.com/developers/applications -> your app -> Bot -> Reset Token)."
  echo "Nothing shows while you paste; that's normal. Press Enter afterwards."
  while :; do
    read -rsp "Token: " token; echo
    token=$(printf '%s' "$token" | tr -d '[:space:]')
    [[ "$token" =~ ^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ ]] && break
    warn "That doesn't look like a bot token (three parts separated by dots). Try again."
  done
  set_env DISCORD_TOKEN "$token"
fi

if [ "$created_env" = yes ]; then
  say "Server IDs (optional)"
  echo "With your server ID(s) the slash commands show up instantly. Get one by right-clicking the"
  echo "server icon -> Copy Server ID (needs Settings -> Advanced -> Developer Mode). Enter skips this."
  read -rp "Server ID(s), comma separated: " gids || gids=""
  gids=$(printf '%s' "$gids" | tr -d '[:space:]')
  if [[ -n "$gids" && ! "$gids" =~ ^[0-9]+(,[0-9]+)*$ ]]; then
    warn "Skipping: server IDs are long numbers."
    gids=""
  fi
  set_env GUILD_IDS "$gids"
fi

# --- 4. Build and start -----------------------------------------------------
say "Building and starting the bot (the first time takes 5-15 minutes on a Pi)..."
$COMPOSE up -d --build --remove-orphans

say "Waiting for the bot to log in to Discord..."
logs=""
for _ in $(seq 1 60); do
  logs=$($COMPOSE logs --no-color bot 2>&1 || true)
  if grep -q "Invite link:" <<<"$logs"; then break; fi
  if grep -qE "Login failed|DISCORD_TOKEN is not set" <<<"$logs"; then
    $COMPOSE stop bot >/dev/null 2>&1 || true
    die "Discord refused the token. Put the right one in .env (nano .env, line DISCORD_TOKEN=...), then run: bash install.sh"
  fi
  sleep 2
done
invite=$(grep -oE 'https://discord\.com/oauth2/authorize[^[:space:]]*' <<<"$logs" | tail -n1 || true)
[ -n "$invite" ] || warn "The bot hasn't logged in yet. Check what it says with:  $COMPOSE logs -f bot"

# --- 5. Check that YouTube works from here ----------------------------------
say "Checking that songs can be found and played from this network..."
$COMPOSE exec -T bot node scripts/selftest.js || warn "Some checks failed (see above). The README's Troubleshooting section explains what to do."

# --- 6. Nightly self-update -------------------------------------------------
# Every night (around 4 AM) update.sh checks GitHub for a new version and installs it once no
# music is playing. AUTO_UPDATE=false in .env turns it off. Developer copies (with .git) are left alone.
if [ ! -d .git ]; then
  if command -v crontab >/dev/null 2>&1; then
    tag="# discord-music-bot auto-update"
    line="$((RANDOM % 60)) 4 * * * cd \"$PWD\" && bash update.sh --auto $tag"
    { crontab -l 2>/dev/null | grep -vF "$tag" || true; echo "$line"; } | crontab - \
      && say "Nightly updates are on (see update.log; AUTO_UPDATE=false in .env turns them off)." \
      || warn "Couldn't set up nightly updates. You can still update by hand with: bash update.sh"
  else
    warn "cron isn't installed, so the bot can't update itself at night. Update by hand with: bash update.sh"
  fi
fi

# --- Done -------------------------------------------------------------------
say "Done! The bot is running and starts by itself after a reboot."
[ -n "$invite" ] && printf '\nAdd it to a server (open this link):\n  %s\n' "$invite"
dash=$(grep -E '^DASHBOARD_URL=' .env | cut -d= -f2- || true)
[ -n "$dash" ] && printf '\nWeb dashboard: type /dashboard in Discord to get your personal link (it opens %s).\nIt works on the same network as this Pi.\n' "$dash"
cat <<EOF

Handy commands (run them in this folder):
  $COMPOSE logs -f bot      watch what the bot is doing (Ctrl+C to stop watching)
  $COMPOSE restart bot      restart it
  $COMPOSE down             stop it
  nano .env                 change settings, then: $COMPOSE up -d
  bash update.sh            install a new version now (it also does this by itself at night)
EOF
if [ "$added_group" = yes ]; then
  echo
  warn "Log out and back in once so you can use 'docker' without sudo."
fi
