'use strict';
/*
 * example-plugin: the reference plugin for the RelayHall plugin host contract
 * v1 (docs/contracts/plugin-host-v1.md). Node built-ins only, no dependencies.
 *
 * What it shows, and nothing more:
 *   - every request except /health must carry the X-RelayHall-Assertion the
 *     core signed (HS256, issuer "relayhall", audience = this plugin, unexpired,
 *     this installation's own key); anything else is refused;
 *   - stored data is scoped by the assertion's `sub` (the Account), never by a
 *     request body; the acting principal is recorded from `actor`;
 *   - a write needs the capability its allow rule declares (`generate`); a view
 *     assertion never writes;
 *   - the plugin backend reads one Account's effective host settings with the
 *     assertion it received, never with a board credential (it holds none);
 *   - its data survives a restart and a removal from the installation file.
 *
 * Environment:
 *   PORT                         listening port (default 3020; 0 picks a free one)
 *   HOST                         bind address (default 0.0.0.0)
 *   DATA_DIR                     where notes.json is kept (default ./data)
 *   EXAMPLE_PLUGIN_ASSERTION_KEY this installation's assertion key (at least 32 bytes),
 *                                the same value the core's access.assertion_key_env names
 *   RELAYHALL_CORE_URL           optional: the core's internal origin for the effective
 *                                settings read; without it the schema defaults are used
 */
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PLUGIN_NAME = 'example-plugin';
const VERSION = '2.0.0';
const WRITE_CAPABILITY = 'generate';
const MAX_BODY_BYTES = 4096;
const MAX_NOTE_LENGTH = 500;
const CLOCK_SKEW_SECONDS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_SETTINGS = { greeting: 'Hello', 'note-limit': 20 };

const PORT = Number.parseInt(process.env.PORT ?? '3020', 10);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const STORE = path.join(DATA_DIR, 'notes.json');
const CORE_URL = (process.env.RELAYHALL_CORE_URL || '').replace(/\/+$/, '');

function assertionKey() {
  const key = process.env.EXAMPLE_PLUGIN_ASSERTION_KEY || '';
  return Buffer.byteLength(key) >= 32 ? key : null;
}

// ─────────────────────────── the store ───────────────────────────

/** { accounts: { <Account UUID>: [ { id, text, actor, createdAt } ] } } */
function loadStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object') return parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { accounts: {} };
}

const store = loadStore();

function saveStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const temporary = `${STORE}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(store));
  fs.renameSync(temporary, STORE);
}

function notesOf(account) {
  return Object.prototype.hasOwnProperty.call(store.accounts, account) ? store.accounts[account] : [];
}

// ─────────────────────────── the assertion ───────────────────────────

function base64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * The verified claims of the core's assertion, or null. HS256 only; the
 * signature is compared in constant time before any claim is trusted.
 */
function verifyAssertion(token) {
  const key = assertionKey();
  if (!key || typeof token !== 'string' || token.length > 4096) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  let header;
  let claims;
  try {
    header = base64urlJson(parts[0]);
    claims = base64urlJson(parts[1]);
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256') return null;
  const expected = crypto.createHmac('sha256', key).update(`${parts[0]}.${parts[1]}`).digest();
  const given = Buffer.from(parts[2], 'base64url');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  if (!claims || typeof claims !== 'object') return null;
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== 'relayhall') return null;
  if (claims.aud !== PLUGIN_NAME) return null;
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= now) return null;
  if (typeof claims.sub !== 'string' || !UUID.test(claims.sub)) return null;
  if (typeof claims.actor !== 'string' || !UUID.test(claims.actor)) return null;
  if (typeof claims.capability !== 'string') return null;
  return { account: claims.sub, actor: claims.actor, capability: claims.capability };
}

// ─────────────────────────── host settings ───────────────────────────

/** One Account's effective settings, read from the core with the assertion this request carried. */
async function effectiveSettings(assertion) {
  if (!CORE_URL) return { values: { ...DEFAULT_SETTINGS }, source: 'defaults' };
  try {
    const response = await fetch(`${CORE_URL}/plugin-host/${PLUGIN_NAME}/settings/effective`, {
      headers: { 'X-RelayHall-Assertion': assertion, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return { values: { ...DEFAULT_SETTINGS }, source: 'unavailable' };
    const body = await response.json();
    return { values: { ...DEFAULT_SETTINGS, ...(body && body.values) }, source: 'host' };
  } catch {
    return { values: { ...DEFAULT_SETTINGS }, source: 'unavailable' };
  }
}

// ─────────────────────────── HTTP ───────────────────────────

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { req.destroy(); resolve(undefined); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { resolve(undefined); }
    });
    req.on('error', () => resolve(undefined));
  });
}

const PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Example plugin</title>
<link rel="stylesheet" href="/api/plugins/theme.css">
<style>
  body { margin: 0; padding: var(--rh-space-4); font-family: var(--rh-font-body); color: var(--rh-text-primary); background: var(--rh-bg-app); }
  .panel { background: var(--rh-bg-surface); border: 1px solid var(--rh-border-default); border-radius: var(--rh-radius-md); padding: var(--rh-space-4); }
  .muted { color: var(--rh-text-secondary); }
  .error { color: var(--rh-text-error); }
  button { background: var(--rh-accent-color); color: var(--rh-text-on-fill); border: 0; border-radius: var(--rh-radius-sm); padding: var(--rh-space-2) var(--rh-space-4); }
</style>
</head>
<body>
<main class="panel">
  <h1 id="greeting">Example plugin</h1>
  <p class="muted" id="state">Loading</p>
  <ul id="notes"></ul>
  <form id="add" hidden>
    <label for="text">New note</label>
    <input id="text" name="text" maxlength="${MAX_NOTE_LENGTH}" required>
    <button type="submit">Add</button>
  </form>
  <p class="error" id="error" role="alert"></p>
</main>
<script>
(function () {
  var notesUrl = 'notes';
  function show(list) {
    var ul = document.getElementById('notes');
    ul.textContent = '';
    list.forEach(function (note) { var li = document.createElement('li'); li.textContent = note.text; ul.appendChild(li); });
  }
  function load() {
    fetch(notesUrl, { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (body) {
      document.getElementById('greeting').textContent = body.greeting || 'Example plugin';
      document.getElementById('state').textContent = body.notes.length + ' note(s) for this Account';
      show(body.notes);
    }).catch(function () { document.getElementById('error').textContent = 'The notes could not be read.'; });
  }
  // The host answers the ready message with the bridge payload; this page
  // accepts it only from its own parent at the board's origin.
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent || event.origin !== window.location.origin) return;
    var data = event.data || {};
    if (data.type !== 'relayhall-plugin-data' || data.version !== 1 || data.plugin !== '${PLUGIN_NAME}') return;
    var settings = data.payload && data.payload.settings && data.payload.settings.values;
    if (settings && typeof settings.greeting === 'string') document.getElementById('greeting').textContent = settings.greeting;
  });
  document.getElementById('add').addEventListener('submit', function (event) {
    event.preventDefault();
    var text = document.getElementById('text').value;
    fetch(notesUrl, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: text }) })
      .then(function (r) { if (!r.ok) throw new Error(String(r.status)); document.getElementById('text').value = ''; load(); })
      .catch(function () { document.getElementById('error').textContent = 'This Account cannot add notes here.'; });
  });
  // The form is offered only when the registry describes this Account as
  // write-capable; the proxy and this server still check every request.
  fetch('/api/plugins', { credentials: 'same-origin' }).then(function (r) { return r.json(); }).then(function (body) {
    var entry = (body.plugins || []).filter(function (p) { return p.name === '${PLUGIN_NAME}'; })[0];
    if (entry && entry.hostProxyAccess && entry.hostProxyAccess.writeCapable === true) document.getElementById('add').hidden = false;
  }).catch(function () {});
  if (window.parent !== window) window.parent.postMessage({ type: 'relayhall-plugin-ready', version: 1 }, window.location.origin);
  load();
})();
</script>
</body>
</html>
`;

async function handle(req, res) {
  const url = new URL(req.url, 'http://plugin.invalid');
  const route = url.pathname.replace(/\/+$/, '') || '/';

  if (req.method === 'GET' && route === '/health') {
    send(res, 200, { status: 'ok', plugin: PLUGIN_NAME, version: VERSION });
    return;
  }

  // Everything else needs the core's assertion. The core drops any client
  // copy of this header and signs its own; a board credential never arrives.
  const assertion = req.headers['x-relayhall-assertion'];
  const caller = verifyAssertion(assertion);
  if (!caller) { send(res, 401, { code: 'ASSERTION_REQUIRED' }); return; }

  if (['GET', 'HEAD'].includes(req.method) && (route === '/' || route === '/ui')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'private, no-store' });
    res.end(req.method === 'HEAD' ? undefined : PAGE);
    return;
  }

  if (req.method === 'GET' && route === '/notes') {
    const settings = await effectiveSettings(assertion);
    const limit = Number.isInteger(settings.values['note-limit']) ? settings.values['note-limit'] : DEFAULT_SETTINGS['note-limit'];
    send(res, 200, {
      account: caller.account,
      greeting: String(settings.values.greeting),
      settingsSource: settings.source,
      notes: notesOf(caller.account).slice(-limit),
    });
    return;
  }

  const one = /^\/notes\/([0-9a-f-]{36})$/i.exec(route);
  if (req.method === 'GET' && one) {
    const note = notesOf(caller.account).find((candidate) => candidate.id === one[1]);
    if (!note) { send(res, 404, { code: 'NOTE_NOT_FOUND' }); return; }
    send(res, 200, note);
    return;
  }

  if (req.method === 'POST' && route === '/notes') {
    // The allow rule for this path declares `generate`; a view assertion never writes.
    if (caller.capability !== WRITE_CAPABILITY) { send(res, 403, { code: 'CAPABILITY_REQUIRED' }); return; }
    const body = await readJson(req);
    const text = body && typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > MAX_NOTE_LENGTH) { send(res, 400, { code: 'NOTE_INVALID' }); return; }
    // The owner is the assertion's Account; an owner field in the body is ignored.
    const note = { id: crypto.randomUUID(), text, actor: caller.actor, createdAt: new Date().toISOString() };
    store.accounts[caller.account] = [...notesOf(caller.account), note];
    saveStore();
    send(res, 201, note);
    return;
  }

  send(res, 404, { code: 'NOT_FOUND' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(() => { if (!res.headersSent) send(res, 500, { code: 'PLUGIN_ERROR' }); else res.destroy(); });
});

server.listen(PORT, HOST, () => {
  console.log(`${PLUGIN_NAME} ${VERSION} listening on port ${server.address().port}`);
});

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => server.close(() => process.exit(0)));
