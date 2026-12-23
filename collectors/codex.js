'use strict';

const fs = require('fs');
const path = require('path');
const { fetchJson, pick, num, toIso, item } = require('./util');

const NAME = 'Codex (ChatGPT)';
const HINT = 'Run `codex login` once — the collector reads the OAuth token from %USERPROFILE%\\.codex\\auth.json automatically.';

const USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
// Public client_id of the OpenAI Codex CLI (same one the CLI uses to refresh).
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';

function authJsonPath(cfg) {
  if (cfg && cfg.authJsonPath) return cfg.authJsonPath;
  return path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex', 'auth.json');
}

function readAuth(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(raw);
    const tokens = j.tokens || j;
    return {
      accessToken: tokens.access_token || null,
      refreshToken: tokens.refresh_token || null,
      accountId: tokens.account_id || null,
    };
  } catch {
    return { accessToken: null, refreshToken: null, accountId: null };
  }
}

/** Refresh the OAuth token via the refresh_token and write auth.json back (with backup). */
async function refreshAccessToken(file, refreshToken, insecure) {
  const res = await fetchJson(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
    }),
    insecure: !!insecure,
  }, 15000);

  const j = res.json;
  if (!res.ok || !j || !j.access_token) return null;

  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    try { fs.copyFileSync(file, file + '.bak'); } catch { /* best effort */ }
    current.tokens = current.tokens || {};
    current.tokens.access_token = j.access_token;
    if (j.id_token) current.tokens.id_token = j.id_token;
    if (j.refresh_token) current.tokens.refresh_token = j.refresh_token;
    current.last_refresh = new Date().toISOString();
    fs.writeFileSync(file, JSON.stringify(current, null, 2));
  } catch {
    // auth.json unwritable — token still usable in-memory for this request
  }

  return j;
}

async function callUsage(accessToken, accountId, insecure) {
  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'Accept': 'application/json',
    'User-Agent': 'codex_cli_rs',
  };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  return fetchJson(USAGE_URL, { headers, insecure: !!insecure });
}

async function collect(cfg, env = {}) {
  const file = authJsonPath(cfg);
  if (!fs.existsSync(file)) {
    return { ok: false, status: 'unconfigured', error: 'auth.json not found', hint: HINT };
  }

  let auth = readAuth(file);
  if (!auth.accessToken) {
    return { ok: false, status: 'unconfigured', error: 'No access_token in auth.json', hint: HINT };
  }

  let res = await callUsage(auth.accessToken, auth.accountId, env.insecure);

  // Access token expired — try one refresh, then retry.
  if (res.status === 401 && auth.refreshToken) {
    const refreshed = await refreshAccessToken(file, auth.refreshToken, env.insecure);
    if (refreshed && refreshed.access_token) {
      auth = {
        accessToken: refreshed.access_token,
        refreshToken: refreshed.refresh_token || auth.refreshToken,
        accountId: auth.accountId,
      };
      res = await callUsage(auth.accessToken, auth.accountId, env.insecure);
    }
  }

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: 'error', error: `Auth failed (HTTP ${res.status}) — run \`codex login\``, hint: HINT };
  }
  if (!res.ok || !res.json) {
    return { ok: false, status: 'error', error: `HTTP ${res.status} from wham/usage`, hint: null };
  }

  return parseUsage(res.json);
}

/**
 * Parse the wham/usage response: primary (e.g. 5h) and secondary (e.g. weekly)
 * rate-limit windows with used_percent and reset info.
 */
function parseUsage(data) {
  const plan = String(pick(data, ['plan_type', 'planType', 'plan']) || 'ChatGPT');
  const rl = data.rate_limits || data.rateLimits || data.rate_limit || data;

  const items = [];
  for (const key of ['primary', 'secondary']) {
    const w = rl[key] || rl[`${key}_window`] || {};
    const used = num(pick(w, ['used_percent', 'usedPercent', 'percent_used', 'usage_percent']));
    if (used === null) continue;

    let resetsAt = toIso(pick(w, ['reset_at', 'resets_at', 'window_reset_at', 'resetTime']));
    if (!resetsAt) {
      const secs = num(pick(w, ['resets_in_seconds', 'reset_after_seconds', 'resets_in', 'reset_in_seconds']));
      if (secs !== null) resetsAt = new Date(Date.now() + secs * 1000).toISOString();
    }

    let windowLabel = null;
    const windowMin = num(pick(w, ['window_minutes', 'window_minutes_duration', 'window_minutes_count']));
    const windowSec = num(pick(w, ['limit_window_seconds', 'window_seconds']));
    if (windowMin !== null) windowLabel = formatWindow(windowMin);
    else if (windowSec !== null) windowLabel = formatWindow(windowSec / 60);
    items.push(item([key === 'primary' ? 'Primary' : 'Secondary', windowLabel].filter(Boolean).join(' · '), used, resetsAt));
  }

  if (items.length === 0) {
    return { ok: false, status: 'error', error: 'No rate-limit fields found in response', hint: null, raw: data };
  }

  return { ok: true, status: 'ok', plan, items, raw: data };
}

function formatWindow(minutes) {
  if (minutes >= 1440) return `${Math.round(minutes / 1440)}d`;
  if (minutes >= 60) return `${Math.round(minutes / 60)}h`;
  return `${minutes}m`;
}

module.exports = { NAME, HINT, collect };
