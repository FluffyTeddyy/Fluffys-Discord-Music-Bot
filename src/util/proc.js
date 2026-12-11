import { spawn } from 'node:child_process';

/**
 * Run a program and collect its output. Rejects on spawn failure or timeout;
 * resolves with { code, stdout, stderr } otherwise (non-zero exit is not an error here).
 */
export function run(cmd, args, { timeoutMs = 60_000, signal, input } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, signal });
    } catch (err) {
      reject(err);
      return;
    }
    const out = [];
    const errChunks = [];
    let errLen = 0;
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      const e = new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)} s`);
      e.code = 'ETIMEDOUT';
      reject(e);
    }, timeoutMs);
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => {
      // keep only the last ~64 KB of stderr
      errChunks.push(d);
      errLen += d.length;
      while (errLen > 65536 && errChunks.length > 1) errLen -= errChunks.shift().length;
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
