'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { item } = require('./util');

const NAME = 'Antigravity';
const HINT = 'Quota is read via the Antigravity CLI (`agy usage`). Sign in with `agy login` or inside Antigravity IDE. If you use the classic Antigravity build instead, its language server must be running.';

// ─── Primary: Antigravity CLI (`agy usage --json`) ────────────────────────────

function findAgy(cfg) {
  const candidates = [];
  if (cfg && cfg.agyPath) candidates.push(cfg.agyPath);
  const home = process.env.USERPROFILE || process.env.HOME || '';
  candidates.push(path.join(home, '.gemini', 'bin', 'agy.exe'));
  candidates.push(path.join(home, '.gemini', 'bin', 'agy'));
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null; // not found; spawn 'agy' from PATH as last resort
}

function runProcess(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (result) => { if (!done) { done = true; clearTimeout(timer); resolve(result); } };

    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      return finish({ error: e.message });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish({ error: 'timeout' }); }, timeoutMs);

    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => finish({ error: e.message }));
    child.on('close', (code) => finish({ code, stdout, stderr }));
  });
}

async function collectViaAgy(cfg) {
  const agy = findAgy(cfg);
  const res = await runProcess(agy || 'agy', ['usage', '--json'], 25000);

  if (res.error) {
    return { ok: false, status: 'offline', error: `Could not run agy usage (${res.error})`, hint: HINT };
  }

  let json = null;
  try { json = JSON.parse(res.stdout.trim()); } catch { /* not json */ }
  if (!json) {
    return { ok: false, status: 'error', error: `agy usage returned no JSON${res.stderr ? ': ' + res.stderr.trim().slice(0, 200) : ''}`, hint: HINT };
  }

  const data = json.command && json.command.data;
  const items = [];
  for (const g of (data && data.groups) || []) {
    for (const b of g.buckets || []) {
      const rem = b.remaining_fraction;
      const usedPct = rem === null || rem === undefined ? null : (1 - rem) * 100;
      const win = b.window || String(b.name || '').replace(/\s*limit remaining$/i, '').toLowerCase();
      const label = [g.name, win].filter(Boolean).join(' · ');
      const detail = rem === null || rem === undefined ? null : `${Math.round(rem * 100)}% left`;
      items.push(item(label, usedPct, b.reset_time, detail));
    }
  }

  if (items.length === 0) {
    return { ok: false, status: 'error', error: 'agy usage returned no quota buckets', hint: HINT, raw: json };
  }

  return { ok: true, status: 'ok', plan: null, items, raw: json };
}

// ─── Fallback: classic Antigravity language server (GetUserStatus) ────────────

const FETCH_TIMEOUT = 3000;
const EXHAUSTION_THRESHOLD = 0.005;
const SERVER_CACHE_TTL = 15000;
const PORT_CACHE_TTL = 30000;
const STATUS_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';

let cachedServers = null;
let cachedServersAt = 0;
const portCache = new Map();

function runPowerShell(command) {
  return new Promise((resolve) => {
    const ps = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', command]);
    let stdout = '';
    ps.stdout.on('data', (d) => (stdout += d));
    ps.on('error', () => resolve(''));
    ps.on('close', () => resolve(stdout.trim()));
  });
}

async function findLanguageServers() {
  const now = Date.now();
  if (cachedServers && now - cachedServersAt < SERVER_CACHE_TTL) return cachedServers;

  const patterns = ['%language_server%', '%language_server_win%', '%codeium%', '%exa%'];
  const results = [];
  for (const pattern of patterns) {
    const stdout = await runPowerShell(
      `Get-CimInstance Win32_Process -Filter "name like '${pattern}'" | ` +
      `Select-Object ProcessId, CommandLine | ForEach-Object { "$($_.ProcessId)|$($_.CommandLine)" }`
    );
    for (const line of stdout.split(/\r?\n/)) {
      const sep = line.indexOf('|');
      if (sep === -1) continue;
      const pid = parseInt(line.substring(0, sep).trim(), 10);
      const cmd = line.substring(sep + 1).trim();
      if (isNaN(pid) || !cmd) continue;

      const cmdLower = cmd.toLowerCase();
      const isAntigravity = cmdLower.includes('antigravity') ||
        /--app_data_dir\s+["']?[^"'\s]*antigravity/i.test(cmd);
      if (!isAntigravity) continue;

      const csrf =
        cmd.match(/--csrf_token[=\s]+"([^"]+)"/) ||
        cmd.match(/--csrf_token[=\s]+'([^']+)'/) ||
        cmd.match(/--csrf_token[=\s]+(\S+)/);
      if (!csrf) continue;

      if (!results.some((r) => r.pid === pid)) results.push({ pid, csrfToken: csrf[1].trim() });
    }
  }

  cachedServers = results;
  cachedServersAt = now;
  return results;
}

async function findListeningPorts(pid) {
  const out1 = await runPowerShell(
    `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort`
  );
  const ports = out1.split(/\r?\n/).map((l) => parseInt(l.trim(), 10)).filter((p) => !isNaN(p) && p > 0);
  if (ports.length) return [...new Set(ports)];

  const out2 = await runPowerShell(`netstat -ano -p tcp | findstr "${pid}"`);
  const fallback = [];
  for (const line of out2.split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue;
    const addr = (line.trim().split(/\s+/)[1]) || '';
    const colon = addr.lastIndexOf(':');
    if (colon !== -1) {
      const port = parseInt(addr.substring(colon + 1), 10);
      if (!isNaN(port) && port > 0) fallback.push(port);
    }
  }
  return [...new Set(fallback)];
}

function post(hostname, port, useTls, headers, body) {
  return new Promise((resolve, reject) => {
    const mod = useTls ? https : http;
    const req = mod.request({
      hostname,
      port,
      path: STATUS_PATH,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      rejectUnauthorized: false,
      timeout: FETCH_TIMEOUT,
    }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(data)); } catch { reject(new Error('Invalid JSON')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    req.write(JSON.stringify(body));
    req.end();
  });
}

async function fetchUserStatus(port, csrfToken) {
  const headers = { 'X-Codeium-Csrf-Token': csrfToken, 'Connect-Protocol-Version': '1' };
  const body = { metadata: { ideName: 'antigravity', extensionName: 'antigravity', ideVersion: 'unknown', locale: 'en' } };
  try {
    return await post('127.0.0.1', port, true, headers, body);
  } catch {
    return post('127.0.0.1', port, false, headers, body);
  }
}

async function getUserStatus(pid, csrfToken) {
  const cached = portCache.get(pid);
  if (cached && cached.csrfToken === csrfToken && Date.now() - cached.at < PORT_CACHE_TTL) {
    try { return await fetchUserStatus(cached.port, csrfToken); } catch { portCache.delete(pid); }
  }
  const ports = await findListeningPorts(pid);
  for (const port of ports) {
    try {
      const raw = await fetchUserStatus(port, csrfToken);
      portCache.set(pid, { port, csrfToken, at: Date.now() });
      return raw;
    } catch { /* try next port */ }
  }
  return null;
}

function parseUserStatus(raw) {
  const u = raw && raw.userStatus;
  if (!u) return null;

  const plan = String((u.userTier && u.userTier.name) || u.planName || 'Free');
  const models = ((u.cascadeModelConfigData && u.cascadeModelConfigData.clientModelConfigs) || [])
    .filter((m) => m.quotaInfo && m.quotaInfo.resetTime)
    .map((m) => {
      const remaining = m.quotaInfo.remainingFraction;
      const remainingNorm = remaining === null || remaining === undefined
        ? null
        : (remaining <= EXHAUSTION_THRESHOLD ? 0 : remaining);
      const usedPct = remainingNorm === null ? 100 : (1 - remainingNorm) * 100;
      return item(m.label || 'Unknown', usedPct, m.quotaInfo.resetTime,
        remainingNorm === null ? 'exhausted' : `${Math.round(remainingNorm * 100)}% left`);
    });

  return { email: u.accountEmail || u.email || '', plan, items: models };
}

async function collectLegacy() {
  const servers = await findLanguageServers();
  if (servers.length === 0) {
    return { ok: false, status: 'offline', error: 'Antigravity quota unavailable (agy CLI failed and no classic language server is running)', hint: HINT };
  }
  for (const s of servers) {
    const raw = await getUserStatus(s.pid, s.csrfToken);
    const parsed = parseUserStatus(raw);
    if (parsed && parsed.items.length > 0) {
      return { ok: true, status: 'ok', plan: parsed.plan, items: parsed.items, email: parsed.email, raw };
    }
  }
  return { ok: false, status: 'error', error: 'Found language server(s) but no quota data returned', hint: HINT };
}

// ─── Entry point ───────────────────────────────────────────────────────────────

async function collect(cfg) {
  const viaAgy = await collectViaAgy(cfg);
  // If agy exists and answered (ok or a real quota/auth error), use it.
  if (viaAgy.ok || viaAgy.status === 'error') return viaAgy;
  // agy missing or failed to run → try the classic language server.
  return collectLegacy();
}

module.exports = { NAME, HINT, collect };
