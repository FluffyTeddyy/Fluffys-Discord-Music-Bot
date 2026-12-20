#!/usr/bin/env bash
# Updates the bot to the newest release on GitHub, then rebuilds and restarts it.
# Run it from this folder:   bash update.sh            (update now)
#                            bash update.sh --check    (only say whether there is a new version)
# install.sh also sets up a nightly run (bash update.sh --auto) that waits while music is playing
# and writes what it did to update.log. Turn that off with AUTO_UPDATE=false in .env.
# Your settings (.env), cookies.txt and the bot's data are never touched.
set -uo pipefail
cd "$(dirname "$0")"

auto=no
for a in "$@"; do [ "$a" = "--auto" ] && auto=yes; done
if [ "$auto" = yes ]; then
  # keep the log short, then write everything to it
  [ -f update.log ] && tail -n 400 update.log > update.log.tmp && mv update.log.tmp update.log
  exec >>update.log 2>&1
  echo "--- $(date '+%Y-%m-%d %H:%M')"
fi

if [ -d .git ]; then
  echo "This folder is a git checkout: update it with git pull instead."
  exit 0
fi

if docker info >/dev/null 2>&1; then SUDO=""; else SUDO="sudo"; [ "$auto" = yes ] && SUDO="sudo -n"; fi
if $SUDO docker compose version >/dev/null 2>&1; then
  COMPOSE="$SUDO docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="$SUDO docker-compose"
else
  echo "Docker Compose isn't working (or needs a password). Run this by hand: bash update.sh"
  exit 1
fi

# The updater is a Node script; it runs in a throwaway copy of the bot's container (the Pi itself
# doesn't need Node), as your user so the files it writes stay yours.
code=0
$COMPOSE run --rm --no-deps -T --name "music-bot-update-$$" --user "$(id -u):$(id -g)" \
  -v "$PWD:/install" bot node /install/scripts/self-update.js --root /install "$@" || code=$?

if [ "$code" -eq 10 ]; then
  echo "Rebuilding and restarting the bot..."
  if $COMPOSE up -d --build --remove-orphans; then
    # remove the previous version's image so it doesn't fill up the SD card
    $SUDO docker image prune -f --filter label=app=discord-music-bot >/dev/null 2>&1 || true
    echo "Done. The bot is running the new version."
    exit 0
  fi
  echo "The rebuild failed (see above). Try again with: bash install.sh"
  exit 1
fi
exit "$code"
