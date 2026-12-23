'use strict';

const { fetchJson, pick, num, item } = require('./util');

const NAME = 'Token Harbor';
const HINT = 'Create/copy an API key at https://tokenharbor.ai/dashboard/api-keys and put it in config.json under providers.tokenharbor.apiKey.';

/**
 * Official, documented endpoint (see https://tokenharbor.ai/docs/api/allowance):
 *   GET https://tokenharbor.ai/api/cli/free-tier
 * Returns the allowance of the account that owns the API key: which Pass it
 * holds, how much has been used, and when it resets.
 */
async function collect(cfg, env = {}) {
  const apiKey = (cfg && cfg.apiKey || '').trim();
  if (!apiKey) {
    return { ok: false, status: 'unconfigured', error: 'No API key configured', hint: HINT };
  }

  const res = await fetchJson('https://tokenharbor.ai/api/cli/free-tier', {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Accept': 'application/json',
    },
    insecure: !!env.insecure,
  });

  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: 'error', error: `Auth failed (HTTP ${res.status}) — check the API key`, hint: HINT };
  }
  if (!res.ok) {
    return { ok: false, status: 'error', error: `HTTP ${res.status} from /api/cli/free-tier`, hint: null };
  }

  const data = res.json;
  if (!data || typeof data !== 'object') {
    return { ok: false, status: 'error', error: 'Unexpected (non-JSON) response', hint: null, raw: res.text.slice(0, 2000) };
  }

  const plan = String(pick(data, ['plan_name', 'planName', 'pass_name', 'pass', 'plan', 'tier']) || 'Free');
  const usedPct = num(pick(data, ['used_pct', 'usedPct', 'plan_used_pct']));
  const reqUsed = num(pick(data, ['req_used', 'requests_used', 'spent', 'used']));
  const resetsAt = pick(data, ['reset_at', 'period_ends_at', 'resets_at', 'resetAt']);
  const exhausted = data.exhausted === true;

  let detail = null;
  if (reqUsed !== null) detail = `${reqUsed} request${reqUsed === 1 ? '' : 's'} used this period`;
  if (exhausted) detail = (detail ? detail + ' · ' : '') + 'exhausted';

  const items = [item(`${plan} allowance`, usedPct, resetsAt, detail)];
  return { ok: true, status: 'ok', plan, items, raw: data };
}

module.exports = { NAME, HINT, collect };
