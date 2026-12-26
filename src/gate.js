/**
 * Access screen. Runs first. Checks the code against ./gate.json (PBKDF2-SHA-256) and only then
 * imports ./app.js. No app code, map or data is fetched before unlock.
 * @module gate
 */

const STORE_KEY = 'loopback:gate';
const encoder = new TextEncoder();

/**
 * Trim and lower-case, so the code is not case- or space-sensitive.
 * @param {unknown} value
 * @returns {string}
 */
export function normaliseCode(value) {
  return String(value).trim().toLowerCase();
}

/** @param {string} b64 @returns {Uint8Array} */
export function fromBase64(b64) {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** @param {ArrayBuffer | Uint8Array} bytes @returns {string} */
export function toBase64(bytes) {
  let s = '';
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s);
}

/**
 * @param {string} code
 * @param {{salt:string, iterations:number}} cfg
 * @returns {Promise<string>} base64 PBKDF2 output (32 bytes)
 */
export async function deriveHash(code, { salt, iterations }) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(normaliseCode(code)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: fromBase64(salt), iterations, hash: 'SHA-256' },
    key,
    256,
  );
  return toBase64(bits);
}

/**
 * Constant-time string comparison.
 * @param {unknown} a @param {unknown} b @returns {boolean}
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * @param {URL | string} [url]
 * @returns {Promise<{salt:string, iterations:number, hash:string}>}
 */
export async function loadGateConfig(url = new URL('../gate.json', import.meta.url)) {
  const res = await fetch(url, { cache: 'no-cache' });
  if (!res.ok) throw new Error('gate.json not found');
  const cfg = await res.json();
  if (
    !cfg ||
    typeof cfg.salt !== 'string' ||
    typeof cfg.hash !== 'string' ||
    !Number.isInteger(cfg.iterations) ||
    cfg.iterations < 1
  ) {
    throw new Error('gate.json is malformed');
  }
  return cfg;
}

function rememberedMatch(cfg) {
  try {
    return safeEqual(localStorage.getItem(STORE_KEY), cfg.hash);
  } catch {
    return false;
  }
}

function remember(hash) {
  try {
    localStorage.setItem(STORE_KEY, hash);
  } catch {
    // Storage blocked (private mode, say): the code is asked again next visit.
  }
}

async function unlock() {
  // The app is laid out behind this screen (the map needs a real size) and shown only once its buttons work.
  const gate = document.getElementById('gate');
  const app = document.getElementById('app');
  gate.classList.add('opening');
  app.hidden = false;
  try {
    await import('./app.js');
  } catch (err) {
    app.hidden = true;
    gate.classList.remove('opening');
    throw err;
  }
  gate.hidden = true;
}

/** Wire up the access form and unlock if this device already holds a matching hash. */
export function start() {
  const gate = document.getElementById('gate');
  const form = gate.querySelector('form');
  const input = document.getElementById('code');
  const error = document.getElementById('gate-error');
  const button = form.querySelector('button');
  const idleLabel = button.textContent;
  const configReady = loadGateConfig().catch(() => null);

  configReady.then((cfg) => {
    if (!cfg) {
      error.textContent = "The access check can't load right now. Refresh the page to try again.";
      button.disabled = true;
    } else if (rememberedMatch(cfg)) {
      unlock().catch(() => {
        error.textContent = 'The app could not start. Refresh the page to try again.';
      });
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const cfg = await configReady;
    error.textContent = '';
    if (!cfg) {
      error.textContent = "The access check can't load right now. Refresh the page to try again.";
      return;
    }
    if (!normaliseCode(input.value)) {
      error.textContent = 'Type the access code to continue.';
      input.focus();
      return;
    }
    button.disabled = true;
    button.textContent = 'Checking…';
    form.setAttribute('aria-busy', 'true');
    try {
      const hash = await deriveHash(input.value, cfg);
      if (safeEqual(hash, cfg.hash)) {
        remember(hash);
        await unlock();
        return;
      }
      error.textContent = "That code didn't match. Check it and try again.";
      input.select();
    } catch {
      error.textContent = 'Something went wrong checking the code. Try again.';
    } finally {
      button.disabled = false;
      button.textContent = idleLabel;
      form.removeAttribute('aria-busy');
    }
  });
}

if (typeof document !== 'undefined' && document.getElementById('gate')) start();
