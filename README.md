# AI Usage Dashboard

One page showing AI usage for all four of your free-plan accounts:

| Provider | Source | Needs |
|---|---|---|
| **Antigravity** | Runs the Antigravity CLI: `agy usage --json` (falls back to the classic IDE's local language server `GetUserStatus` if `agy` isn't found) | Signed in with `agy login` / Antigravity IDE |
| **Codex (ChatGPT)** | `chatgpt.com/backend-api/wham/usage` — the same call the Codex CLI makes | Nothing — reads `~/.codex/auth.json` |
| **Cursor** | `cursor.com/api/usage-summary` using the **Cursor IDE's own session token**, read & decrypted from its local `state.vscdb` | Cursor IDE signed in on this machine — nothing to paste |
| **Token Harbor** | `tokenharbor.ai/api/cli/free-tier` (official, [docs](https://tokenharbor.ai/docs/api/allowance)) | API key in `config.json` |

Zero npm dependencies — Node 18+ built-ins only.

## Run

```powershell
node server.js
```

Open http://127.0.0.1:4747

### Auto-start at Windows login

A Task Scheduler task named **AI Usage Dashboard** is registered for the current
user: it starts 10 s after logon and runs `start-hidden.vbs`, which launches
`node server.js` with no console window and **restarts it within ~5 s if it
crashes** (a clean exit, e.g. port already in use, ends the supervisor instead
of spawning duplicates). The task has no 72-hour limit and also runs on battery.

```powershell
cd F:\projects\ai_dashboard
.\dashboard status      # task state, node pid, API health
.\dashboard start       # start now (runs the scheduled task)
.\dashboard stop        # stop server + supervisor
.\dashboard restart     # restart (e.g. after editing config.json or code)
Get-Content data\server.log -Tail 20                 # logs (rotates at 1 MB)

# remove auto-start entirely
Unregister-ScheduledTask -TaskName 'AI Usage Dashboard' -Confirm:$false
```

Note: `Stop-ScheduledTask` on its own only ends the VBS supervisor and can leave
node running — `.\dashboard stop` handles both. Without Task Scheduler you can
also run `wscript start-hidden.vbs` (hidden, supervised) or `node server.js`
(visible console) by hand.

## Configuration

Only **Token Harbor** needs anything in `config.json`: copy your API key
(`thk_live_…`) from https://tokenharbor.ai/dashboard/api-keys into
`providers.tokenharbor.apiKey`.

**Cursor** needs nothing — in the default `"mode": "auto"` the collector reads
Cursor IDE's sign-in from `%APPDATA%\Cursor\User\globalStorage\state.vscdb`
(SQLite, via Node's built-in `node:sqlite`) and, when the value is sealed
(`cursor-safe-storage:v1:…`), decrypts it with the DPAPI-protected key from
`%APPDATA%\Cursor\Local State` (AES-256-GCM, same scheme as Chromium). That
token is long-lived (~2 months) and Cursor IDE refreshes it whenever it runs,
so no more hourly cookie expiry. If you ever prefer a manual cookie, set
`"mode": "cookie"` and paste a fresh `WorkosCursorSessionToken` value into
`providers.cursor.cookie` (it's also used automatically as a fallback if the
IDE session is unavailable). If the card says Cursor rejected the session,
open Cursor IDE once so it refreshes its token.

**Antigravity** needs nothing — it reads `%USERPROFILE%\.gemini\bin\agy.exe usage --json`.
If you have the CLI somewhere else, set `providers.antigravity.agyPath`.
**Codex** needs nothing either; if its token expires, the server refreshes it
automatically using the refresh token in `auth.json`.

## Files

```
server.js               HTTP server: serves the UI, /api/usage, /api/history, /api/refresh
collectors/             one isolated module per provider (unofficial endpoints change → fix in one place)
public/index.html       the dashboard UI (cards + history chart, no frameworks)
config.json             your credentials — gitignored
data/history.json       usage snapshots (used by the history chart)
```

## Notes

- `allowInsecureTls` (default `false`): set to `true` if collectors report `self-signed certificate in certificate chain` — that means a TLS-inspecting proxy/antivirus on your network. It is already `true` in the generated `config.json` because this machine needs it for cursor.com.

- `/api/usage` is cached for `refreshSeconds` (default 300 = 5 minutes); the page polls at the same interval (change `refreshSeconds` in `config.json`, then `.\dashboard restart`). The **Refresh** button forces an immediate fetch.
- History keeps the last `historyMaxEntries` (default 2880 ≈ 10 days at 5-min refresh). Delete `data/history.json` to reset.
- All unofficial endpoints (Codex, Cursor, Antigravity's local language server) may change without notice; each collector reports its raw response in the UI (click "raw response" on a card) to make diagnosing easy.
- Keep the server bound to `127.0.0.1` (default) — config.json holds live credentials.
