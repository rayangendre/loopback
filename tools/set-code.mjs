#!/usr/bin/env node
// Sets the site access code by writing gate.json: a random salt, the iteration count and the PBKDF2-SHA-256 hash.
// The code itself is never written anywhere.
//   node tools/set-code.mjs                  prompts (input hidden in a terminal)
//   printf '%s\n' "$CODE" | node tools/set-code.mjs
//   LOOPBACK_CODE="$CODE" node tools/set-code.mjs
import { pbkdf2Sync, randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ITERATIONS = 600000;
const OUT = fileURLToPath(new URL('../gate.json', import.meta.url));

function normalise(value) {
  return String(value).trim().toLowerCase();
}

function promptHidden(question) {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let buffer = '';
    const finish = (err, value) => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\x04') return finish(null, buffer);
        if (ch === '\x03') return finish(new Error('Cancelled.'), '');
        if (ch === '\x7f' || ch === '\b') buffer = buffer.slice(0, -1);
        else buffer += ch;
      }
    };
    process.stdout.write(question);
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

async function readCode() {
  if (process.env.LOOPBACK_CODE !== undefined) return process.env.LOOPBACK_CODE;
  if (process.stdin.isTTY) return promptHidden('Access code: ');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  return input.split(/\r?\n/)[0] ?? '';
}

async function main() {
  const code = normalise(await readCode());
  if (!code) {
    console.error('No code given. Nothing was written.');
    process.exitCode = 1;
    return;
  }
  const salt = randomBytes(16);
  const hash = pbkdf2Sync(code, salt, ITERATIONS, 32, 'sha256');
  const cfg = { salt: salt.toString('base64'), iterations: ITERATIONS, hash: hash.toString('base64') };
  writeFileSync(OUT, JSON.stringify(cfg, null, 2) + '\n');
  console.log('Wrote ' + OUT + ' (' + ITERATIONS + ' iterations). The code itself is not stored.');
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
