'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { fetchJson, pick, num, item } = require('./util');

const NAME = 'Cursor';
const HINT = 'Sign in to the Cursor IDE on this machine — the collector reads and decrypts its local session token automatically (the IDE keeps it fresh). Or set providers.cursor.mode to "cookie" and paste a fresh WorkosCursorSessionToken value into providers.cursor.cookie.';

const URL = 'https://cursor.com/api/usage-summary';
const SAFE_PREFIX = 'cursor-safe-storage:v1:';

// ─── Cursor IDE local session (preferred) ─────────────────────────────────────
//
// Cursor keeps its sign-in in `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
// (SQLite, ItemTable key `cursorAuth/accessToken`). Since Cursor 3.x the value
// is `cursor-safe-storage:v1:` + base64(Electron safeStorage blob). On Windows
// that blob is Chromium OSCrypt: "v10" + 12-byte nonce + AES-256-GCM ciphertext
// + 16-byte tag, with the 32-byte key stored DPAPI-protected in
// `%APPDATA%\Cursor\Local State` (os_crypt.encrypted_key). Older values are a
// plain JWT. The cookie is `<userId>%3A%3A<jwt>` where userId comes from the
// JWT `sub` claim (`auth0|user_...`).

function defaultDbPath() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || process.env.HOME || '', 'AppData', 'Roaming');
  return path.join(appData, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

function parseJwtClaims(token) {
  try {
    const parts = String(token).split('.');
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

/** Unwrap a DPAPI blob (CurrentUser scope) via PowerShell; returns Buffer. */
function dpapiUnprotect(b64) {
  const ps = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String($env:CURSOR_DPAPI_BLOB)',
    '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Convert]::ToBase64String($u)',
  ].join('; ');

  return new Promise((resolve, reject) => {
    execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      env: { ...process.env, CURSOR_DPAPI_BLOB: b64 },
      timeout: 15000,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error('DPAPI unprotect failed: ' + String(stderr || err.message).trim().split(/\r?\n/)[0]));
      const out = String(stdout).trim();
      if (!out) return reject(new Error('DPAPI unprotect returned nothing'));
      resolve(Buffer.from(out, 'base64'));
    });
  });
}

let cachedKey = null;

async function getSafeStorageKey(dbPath) {
  if (cachedKey) return cachedKey;
  const localStatePath = path.join(dbPath, '..', '..', '..', 'Local State'); // globalStorage → User → Cursor → Local State
  const ls = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
  const encKeyB64 = ls && ls.os_crypt && ls.os_crypt.encrypted_key;
  if (!encKeyB64) throw new Error('os_crypt.encrypted_key missing in Local State');
  const encKey = Buffer.from(encKeyB64, 'base64');
  const dpapiBlob = encKey.subarray(0, 5).toString('latin1') === 'DPAPI' ? encKey.subarray(5) : encKey;
  const key = await dpapiUnprotect(dpapiBlob.toString('base64'));
  if (!key || key.length !== 32) throw new Error('unexpected safe-storage key length ' + (key ? key.length : 0));
  cachedKey = key;
  return key;
}

function decryptSafeStorage(blobB64, key) {
  const blob = Buffer.from(blobB64, 'base64');
  const prefix = blob.subarray(0, 3).toString('latin1');
  if (prefix !== 'v10' && prefix !== 'v11') throw new Error('unexpected safe-storage prefix ' + JSON.stringify(prefix));
  const nonce = blob.subarray(3, 15);
  const data = blob.subarray(15);
  const tag = data.subarray(data.length - 16);
  const ct = data.subarray(0, data.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

/** Read (and if needed decrypt) the access token from Cursor's local state DB. */
async function readIdeSession(cfg) {
  const dbPath = (cfg && cfg.dbPath) || defaultDbPath();
  if (!fs.existsSync(dbPath)) {
    return { ok: false, error: `Cursor state database not found at ${dbPath} — is Cursor IDE installed for this user?` };
  }

  let raw;
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("SELECT value FROM ItemTable WHERE key = 'cursorAuth/accessToken'").get();
      if (!row || !row.value) {
        return { ok: false, error: 'No Cursor sign-in found in local state — open Cursor IDE and sign in.' };
      }
      raw = String(row.value).trim();
      if (raw.startsWith('"')) { try { raw = JSON.parse(raw); } catch { /* keep as is */ } }
    } finally {
      db.close();
    }
  } catch (e) {
    return { ok: false, error: `Could not read Cursor state database: ${e.message}` };
  }

  let token = raw;
  let encrypted = false;
  if (raw.startsWith(SAFE_PREFIX)) {
    encrypted = true;
    try {
      const key = await getSafeStorageKey(dbPath);
      const plain = decryptSafeStorage(raw.slice(SAFE_PREFIX.length).trim(), key);
      token = String(plain).trim();
      if (token.startsWith('"')) { try { token = JSON.parse(token); } catch { /* keep as is */ } }
    } catch (e) {
      cachedKey = null; // key may have rotated — re-read next time
      return { ok: false, error: `Could not decrypt Cursor IDE token: ${e.message}` };
    }
  }

  const claims = parseJwtClaims(token);
  if (!claims || typeof claims.sub !== 'string') {
    return { ok: false, error: 'Cursor IDE token is not a decodable session JWT' };
  }
  const userId = claims.sub.includes('|') ? claims.sub.split('|')[1] : claims.sub;
  if (!userId) return { ok: false, error: 'Cursor IDE token has an unexpected `sub` claim' };

  let expired = false;
  let expIso = null;
  if (typeof claims.exp === 'number') {
    expIso = new Date(claims.exp * 1000).toISOString();
    expired = claims.exp * 1000 < Date.now() + 30000;
  }
  if (expired) {
    return { ok: false, expired: true, expIso, error: `Cursor IDE session token expired at ${new Date(expIso).toLocaleString()} — open Cursor IDE so it refreshes its token.` };
  }

  return {
    ok: true,
    cookie: `${userId}%3A%3A${token}`,
    expired: false,
    encrypted,
    expIso,
    userId,
    email: claims.email || null,
  };
}

function normalizeManualCookie(value) {
  let s = String(value || '').trim().replace(/^Cookie:\s*/i, '');
  const m = s.match(/WorkosCursorSessionToken=([^;]+)/i);
  if (m) s = m[1];
  return s.replace(/^["']|["']$/g, '').trim();
}

// ─── Usage fetch ───────────────────────────────────────────────────────────────

async function collect(cfg, env = {}) {
  cfg = cfg || {};
  const mode = String(cfg.mode || 'auto').toLowerCase();
  const manual = normalizeManualCookie(cfg.cookie);

  let cookie = null;
  let source = null;
  let ideIssue = null;

  if (mode !== 'cookie') {
    const ide = await readIdeSession(cfg);
    if (ide.ok) { cookie = ide.cookie; source = 'Cursor IDE session'; }
    else ideIssue = ide.error;
  }
  if (!cookie && manual) { cookie = manual; source = 'config.json cookie'; }

  if (!cookie) {
    return {
      ok: false,
      status: 'unconfigured',
      error: ideIssue || 'No Cursor session available',
      hint: HINT,
    };
  }

  const res = await fetchJson(URL, {
    headers: {
      'Cookie': `WorkosCursorSessionToken=${cookie}`,
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    },
    insecure: !!env.insecure,
  });

  if (res.status === 401 || res.status === 403) {
    const error = source === 'Cursor IDE session'
      ? `Cursor rejected the local IDE session (HTTP ${res.status}) — open Cursor IDE so it refreshes its token`
      : `Cookie expired or invalid (HTTP ${res.status}) — re-copy it from cursor.com, or switch mode to "auto"`;
    return { ok: false, status: 'error', error, hint: HINT };
  }
  if (!res.ok || !res.json) {
    return { ok: false, status: 'error', error: `HTTP ${res.status} from usage-summary`, hint: null };
  }

  const parsed = parseUsage(res.json);
  parsed.source = source;
  if (ideIssue && source === 'config.json cookie') parsed.source += ' (IDE session unavailable: ' + ideIssue + ')';
  return parsed;
}

/**
 * Current shape (verified):
 * {
 *   billingCycleStart, billingCycleEnd, membershipType: "free",
 *   individualUsage: { plan: { enabled, used, limit, remaining,
 *       autoPercentUsed, apiPercentUsed, totalPercentUsed }, onDemand: {...} },
 *   teamUsage: {}
 * }
 * Older/other shapes (e.g. gaugeSummary) are handled by a generic fallback walk.
 */
function parseUsage(data) {
  const rawPlan = String(pick(data, ['membershipType', 'planType', 'plan', 'tier']) || 'Free');
  const plan = rawPlan.charAt(0).toUpperCase() + rawPlan.slice(1);
  const resetsAt = pick(data, ['billingCycleEnd', 'billingCycleStart']);

  const items = [];
  const iu = data.individualUsage && data.individualUsage.plan;
  if (iu && typeof iu === 'object') {
    const used = num(iu.used);
    const limit = num(iu.limit);
    const totalPct = num(iu.totalPercentUsed) ?? (used !== null && limit ? (used / limit) * 100 : null);
    const detail = used !== null && limit ? `${used} / ${limit} used` : null;
    items.push(item('Included usage', totalPct, resetsAt, detail));

    const auto = num(iu.autoPercentUsed);
    const api = num(iu.apiPercentUsed);
    if (auto !== null && api !== null && auto !== api) {
      items.push(item('Auto model', auto, resetsAt, null));
      items.push(item('API usage', api, resetsAt, null));
    }
  }

  if (items.length === 0) fallbackWalk(data, items, resetsAt);

  if (items.length === 0) {
    return { ok: false, status: 'error', error: 'No usage fields found in response (shape may have changed)', hint: null, raw: data };
  }

  return { ok: true, status: 'ok', plan, items, raw: data };
}

function fallbackWalk(data, items, resetsAt) {
  walk(data, (obj) => {
    if (items.length > 20) return;
    const used = firstNum(obj, ['usedQuantity', 'used', 'current', 'usage', 'count']);
    const limit = firstNum(obj, ['totalQuantity', 'limit', 'max', 'allowance', 'quota', 'total']);
    if (used === null || limit === null || limit <= 0) return;
    const label = String(pick(obj, ['name', 'model', 'modelName', 'type', 'title', 'scope']) || 'Usage');
    if (items.some((it) => it.label === label)) return;
    items.push(item(label, (used / limit) * 100, pick(obj, ['resetsAt', 'resetAt', 'nextResetAt', 'resetDate']) || resetsAt, `${used} / ${limit}`));
  });
}

function firstNum(obj, keys) {
  for (const k of keys) {
    const n = num(obj[k]);
    if (n !== null) return n;
  }
  return null;
}

function walk(value, visit) {
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit);
    return;
  }
  if (value && typeof value === 'object') {
    visit(value);
    for (const v of Object.values(value)) walk(v, visit);
  }
}

module.exports = { NAME, HINT, collect, readIdeSession, parseUsage, parseJwtClaims };
