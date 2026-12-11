// Small per-server settings that survive restarts (volume, autoplay, loop).
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

const file = path.join(config.dataDir, 'guilds.json');
let data = {};
try {
  data = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch {}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
    fs.renameSync(tmp, file);
  }, 500);
}

export function getGuildSettings(guildId) {
  return { volume: config.defaultVolume, autoplay: false, loop: 'off', ...(data[guildId] || {}) };
}

export function setGuildSetting(guildId, key, value) {
  data[guildId] = { ...(data[guildId] || {}), [key]: value };
  save();
}
