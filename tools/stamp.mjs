#!/usr/bin/env node
// Rewrites the VERSION and FILES lines in sw.js from the current files.
// VERSION is the first 16 hex characters of a SHA-256 over every precached file's path and content.
// FILES is the app shell plus the data files. The detailed map (basemap.pmtiles) is never listed.
import { createHash } from 'node:crypto';
import { readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SHELL_FILES = ['index.html', 'style.css', 'config.js', 'manifest.webmanifest', 'gate.json', 'icon.svg', 'icon-180.png', 'icon-192.png', 'icon-512.png'];
const SHELL_DIRS = ['src', 'engine', 'vendor'];
const DATA_FILES = ['data/graph.bin.gz', 'data/places.json.gz', 'data/meta.json', 'data/backdrop.pmtiles'];
const NEVER = /basemap\.pmtiles$|\.DS_Store$|^engine\/cli\.js$/;

async function exists(rel) {
  try {
    await stat(join(ROOT, rel));
    return true;
  } catch {
    return false;
  }
}

async function walk(dir) {
  let entries;
  try {
    entries = await readdir(join(ROOT, dir), { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const rel = dir + '/' + entry.name;
    if (entry.isDirectory()) out.push(...(await walk(rel)));
    else out.push(rel);
  }
  return out;
}

const warnings = [];
const listed = new Set();
for (const f of SHELL_FILES) {
  if (await exists(f)) listed.add(f);
  else warnings.push('missing app file: ' + f);
}
for (const d of SHELL_DIRS) for (const f of await walk(d)) listed.add(f);
for (const f of DATA_FILES) {
  if (await exists(f)) listed.add(f);
  else warnings.push('missing data file (run the pipeline first): ' + f);
}
const files = [...listed].filter((f) => !NEVER.test(f)).sort();

const outer = createHash('sha256');
let bytes = 0;
for (const f of files) {
  const buf = await readFile(join(ROOT, f));
  bytes += buf.length;
  outer.update(f + '\0').update(createHash('sha256').update(buf).digest());
}
const version = outer.digest('hex').slice(0, 16);

const swPath = join(ROOT, 'sw.js');
let sw = await readFile(swPath, 'utf8');
if (!/^const VERSION=.*$/m.test(sw) || !/^const FILES=.*$/m.test(sw)) {
  throw new Error('sw.js must contain "const VERSION=" and "const FILES=" lines');
}
sw = sw
  .replace(/^const VERSION=.*$/m, () => 'const VERSION="' + version + '";')
  .replace(/^const FILES=.*$/m, () => 'const FILES=' + JSON.stringify(files) + ';');
await writeFile(swPath, sw);

console.log('VERSION ' + version);
console.log('precached files: ' + files.length + ', ' + (bytes / 1048576).toFixed(2) + ' MB');
for (const w of warnings) console.warn('warning: ' + w);
