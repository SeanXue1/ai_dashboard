'use strict';

const http = require('http');
const https = require('https');

function requestOnce(urlStr, { method = 'GET', headers = {}, body = null, insecure = false } = {}, timeoutMs) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const mod = url.protocol === 'http:' ? http : https;
    const req = mod.request(url, {
      method,
      headers: { 'User-Agent': 'ai-usage-dashboard/1.0', ...headers },
      rejectUnauthorized: !insecure,
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
    });
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/**
 * JSON request with timeout. Returns { status, ok, json, text }.
 * options: { method, headers, body, insecure } — insecure skips TLS cert
 * verification (needed behind TLS-inspecting proxies/antivirus).
 */
async function fetchJson(urlStr, options = {}, timeoutMs = 10000) {
  let current = urlStr;
  for (let hop = 0; hop < 4; hop++) {
    const res = await requestOnce(current, options, timeoutMs);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* not json */ }
    return { status: res.status, ok: res.status >= 200 && res.status < 300, json, text: res.text };
  }
  throw new Error('Too many redirects');
}

/** first defined value among keys in obj */
function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  for (const k of keys) {
    if (obj[k] !== undefined && obj[k] !== null) return obj[k];
  }
  return undefined;
}

function toIso(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    const ms = value < 1e12 ? value * 1000 : value; // epoch seconds vs ms
    const d = new Date(ms);
    return isNaN(d) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) return toIso(Number(value));
    const d = new Date(value);
    return isNaN(d) ? null : d.toISOString();
  }
  return null;
}

function num(value) {
  const n = typeof value === 'string' ? parseFloat(value) : value;
  return typeof n === 'number' && isFinite(n) ? n : null;
}

/** normalize one usage entry */
function item(label, usedPct, resetsAt, detail = null) {
  const pct = num(usedPct);
  return {
    label: String(label || 'Usage'),
    usedPct: pct === null ? null : Math.max(0, Math.min(100, Math.round(pct * 10) / 10)),
    resetsAt: toIso(resetsAt),
    detail: detail || null,
  };
}

module.exports = { fetchJson, pick, toIso, num, item };
