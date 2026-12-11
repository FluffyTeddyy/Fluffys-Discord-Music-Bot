import { config } from './config.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const min = LEVELS[config.logLevel] ?? LEVELS.info;

function write(level, scope, args) {
  if (LEVELS[level] < min) return;
  const time = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(`${time} ${level.toUpperCase().padEnd(5)} [${scope}]`, ...args);
}

export function logger(scope) {
  return {
    debug: (...a) => write('debug', scope, a),
    info: (...a) => write('info', scope, a),
    warn: (...a) => write('warn', scope, a),
    error: (...a) => write('error', scope, a),
  };
}
