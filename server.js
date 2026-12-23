'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const CONFIG_FILE = path.join(ROOT, 'config.json');
const DATA_DIR = path.join(ROOT, 'data');
const HISTORY_FILE = path.join(DATA_DIR, 'history.json');
const LOG_FILE = path.join(DATA_DIR, 'server.log');

// Console + file logging (the server usually runs hidden via Task Scheduler,
// so data/server.log is where to look for startup errors). Rotates at 1 MB.
function log(...args) {
  const text = args.map((a) => (typeof a === 'string' ? a : a && a.stack ? a.stack : JSON.stringify(a))).join(' ');
  const line = `[${new Date().toISOString()}] ${text}`;
  console.log(line);
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    try { if (fs.statSync(LOG_FILE).size > 1024 * 1024) fs.renameSync(LOG_FILE, LOG_FILE + '.old'); } catch { /* no log yet */ }
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging must never take the server down */ }
}

// Keep the process alive on unexpected errors — log instead of dying.
process.on('uncaughtException', (e) => log('[uncaughtException]', e));
process.on('unhandledRejection', (e) => log('[unhandledRejection]', e));

const COLLECTORS = {
  tokenharbor: require('./collectors/tokenharbor'),
  codex: require('./collectors/codex'),
  cursor: require('./collectors/cursor'),
  antigravity: require('./collectors/antigravity'),
};

const DEFAULT_CONFIG = {
  port: 4747,
  host: '127.0.0.1',
  refreshSeconds: 300, // 5 minutes
  historyMaxEntries: 2880, // ~10 days of 5-min snapshots
  // Skip TLS certificate verification for outbound requests. Needed when a
  // TLS-inspecting proxy/antivirus breaks Node's certificate chain.
  allowInsecureTls: false,
  providers: {
    tokenharbor: { enabled: true, apiKey: '' },
    codex: { enabled: true, authJsonPath: '' },
    cursor: { enabled: true, mode: 'auto', cookie: '', dbPath: '' },
    antigravity: { enabled: true, agyPath: '' },
  },
};

function loadConfig() {
  const cfg = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  try {
    const user = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    Object.assign(cfg, user, { providers: { ...DEFAULT_CONFIG.providers, ...(user.providers || {}) } });
  } catch {
    // no config file yet — use defaults
  }
  return cfg;
}

// ─── History ───────────────────────────────────────────────────────────────────

let history = [];
try {
  history = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  if (!Array.isArray(history)) history = [];
} catch { /* first run */ }

function appendHistory(snapshot) {
  history.push(snapshot);
  if (history.length > (loadConfig().historyMaxEntries || 2880)) {
    history = history.slice(-history.length);
  }
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(history));
  } catch (e) {
    log('[history] write failed:', e.message);
  }
}

// ─── Collection ────────────────────────────────────────────────────────────────

let cache = { at: 0, data: null };
let inFlight = null;

async function collectAll(cfg) {
  const entries = await Promise.all(
    Object.entries(COLLECTORS).map(async ([id, mod]) => {
      const pcfg = (cfg.providers && cfg.providers[id]) || { enabled: true };
      if (pcfg.enabled === false) {
        return [id, { id, name: mod.NAME, ok: false, status: 'disabled', error: null, hint: null, items: [], fetchedAt: new Date().toISOString() }];
      }
      const started = Date.now();
      let result;
      try {
        result = await mod.collect(pcfg, { insecure: !!cfg.allowInsecureTls });
      } catch (e) {
        const cause = e && e.cause && e.cause.message ? ` (${e.cause.message})` : '';
        result = { ok: false, status: 'error', error: (e.message || String(e)) + cause, hint: null };
      }
      return [id, {
        id,
        name: mod.NAME,
        ok: !!result.ok,
        status: result.status || (result.ok ? 'ok' : 'error'),
        plan: result.plan || null,
        email: result.email || null,
        items: result.items || [],
        error: result.error || null,
        hint: result.hint || null,
        source: result.source || null,
        raw: result.raw || null,
        fetchedAt: new Date().toISOString(),
        tookMs: Date.now() - started,
      }];
    })
  );

  const providers = Object.fromEntries(entries);
  const snapshot = { at: new Date().toISOString(), providers: {} };
  for (const [id, p] of entries) {
    const pcts = p.items.map((it) => it.usedPct).filter((v) => v !== null && v !== undefined);
    snapshot.providers[id] = pcts.length ? Math.max(...pcts) : null;
  }
  appendHistory(snapshot);

  return { updatedAt: snapshot.at, refreshSeconds: cfg.refreshSeconds, providers };
}

async function getUsage() {
  const cfg = loadConfig();
  const ttl = (cfg.refreshSeconds || 300) * 1000;
  if (cache.data && Date.now() - cache.at < ttl) return cache.data;
  if (inFlight) return inFlight;

  inFlight = collectAll(cfg)
    .then((data) => { cache = { at: Date.now(), data }; return data; })
    .finally(() => { inFlight = null; });
  return inFlight;
}

// ─── HTTP server ───────────────────────────────────────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(ROOT, 'public', rel));
  if (!file.startsWith(path.join(ROOT, 'public'))) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/usage') {
      sendJson(res, 200, await getUsage());
    } else if (url.pathname === '/api/history') {
      sendJson(res, 200, { history });
    } else if (url.pathname === '/api/refresh') {
      cache = { at: 0, data: null };
      sendJson(res, 200, await getUsage());
    } else if (url.pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: 'unknown endpoint' });
    } else {
      serveStatic(res, url.pathname);
    }
  } catch (e) {
    log('[server]', e);
    sendJson(res, 500, { error: e.message || String(e) });
  }
});

const cfg = loadConfig();
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    log(`Port ${cfg.port} is already in use — another dashboard instance is probably running. Exiting.`);
    process.exit(0); // clean exit: nothing to restart
  }
  log('[server error]', e);
  process.exit(1);
});
server.listen(cfg.port, cfg.host, () => {
  log(`AI usage dashboard -> http://${cfg.host}:${cfg.port}`);
  log('Collectors: tokenharbor, codex, cursor, antigravity');
});
