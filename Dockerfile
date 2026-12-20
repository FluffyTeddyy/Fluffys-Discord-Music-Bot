# Music bot image. Works on a Raspberry Pi with a 64-bit OS (arm64) and on normal PCs (amd64).
FROM node:24-bookworm-slim
# update.sh removes old images by this label after an update
LABEL app=discord-music-bot

ENV NODE_ENV=production \
    DATA_DIR=/data \
    YTDLP_PATH=/opt/ytdlp/bin/yt-dlp \
    FFMPEG_PATH=ffmpeg \
    YTDLP_UPDATE_CMD="/opt/ytdlp/bin/pip install --no-cache-dir --disable-pip-version-check -q -U --pre yt-dlp[default] bgutil-ytdlp-pot-provider" \
    PIP_ROOT_USER_ACTION=ignore

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 python3-venv ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

# yt-dlp lives in its own venv that the bot user owns, so the bot can keep it up to date by itself.
# Node (already in this image) is the JavaScript runtime yt-dlp needs for YouTube.
RUN python3 -m venv /opt/ytdlp \
 && /opt/ytdlp/bin/pip install --no-cache-dir --disable-pip-version-check -U --pre "yt-dlp[default]" bgutil-ytdlp-pot-provider \
 && chown -R node:node /opt/ytdlp

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
COPY public ./public
COPY scripts ./scripts

RUN mkdir -p /data && chown node:node /data
VOLUME /data
USER node
EXPOSE 8080

HEALTHCHECK --interval=60s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.DASHBOARD_PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(process.env.DASHBOARD_ENABLED==='false'?0:1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/index.js"]
