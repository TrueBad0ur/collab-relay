# collab

Self-hosted OMP Collab: the WebSocket relay and the phone-friendly session hub live
in this one repository and run as two services from one compose file.

## Screenshots

Demo data only — no personal sessions or projects.

![Active sessions](docs/screenshots/active.png)

![Projects](docs/screenshots/projects.png)

![Guest session](docs/screenshots/session.png)

## Layout

| Path | What |
|---|---|
| `relay/` | OMP Collab relay + static browser guest client (`relay/relay.ts`, `relay/dist/`) |
| `hub/` | Session dashboard/API (`hub/hub.ts`, `hub/page.html`) |
| `launcher/` | Host-side `omp` starter over a Unix socket (tmux; cron boot) |
| `docker-compose.yml` | Both services, ports, hardening, healthchecks |
| `data/aliases.json` | User-assigned session names (ignored by git) |
| `.env` | Hub gateway token + email allowlist (ignored by git) |

Service details: [`relay/README.md`](relay/README.md), [`hub/README.md`](hub/README.md),
[`launcher/README.md`](launcher/README.md).

## OMP client config

Example from `~/.omp/agent/config.yml` (the domain is a placeholder):

```yaml
modelRoles: { default: openrouter/deepseek/deepseek-v4.1-flash-1214 }
symbolPreset: unicode
composer:
  shape: borderless
theme:
  dark: titanium
update:
  auto: false
setupVersion: 3
hideThinkingBlock: true
display:
  toolActivity: concise
collab:
  relayUrl: wss://relay.example.com
  webUrl: https://relay.example.com
  autoStart: control
defaultThinkingLevel: auto
```

- `collab.relayUrl` and `collab.webUrl`: point both at your relay domain.
- `collab.autoStart: control`: publish every session automatically; `view` makes
  published sessions view-only, `off` disables automatic publishing.
- `update.auto: false`: OMP auto-updates are disabled.
- `hideThinkingBlock: true`: thinking blocks are hidden in the TUI.
- `defaultThinkingLevel: auto`: OMP resolves the level; the guest overlay shows
  the resolved value.

## Projects

The hub's **Projects** tab lists historical omp sessions (from
`~/.omp/agent/sessions`) and existing folders under `~/repos`. **Continue**
starts `omp --resume=<sessionId>`; **New session** starts
`omp --session-id=<uuid>`; creating a new folder is limited to `~/repos`.
The Projects tab is master-detail: a left list of projects (a horizontal
strip on phones), click a project to see its sessions on the right. The
"Temporary session (/tmp)" button creates a new session with working directory
`/tmp` in one click; its history stays under the `/tmp` project and can be
continued. Inactive sessions have a two-step "Delete" button which removes
the session JSONL, its artifact directory, locks, `history.db` rows and hub
alias; active sessions must be stopped first.

The hub UI defaults to English; the top-right `RU`/`EN` button switches it to
Russian and back (stored in `localStorage` under `hub-lang`). Session names and
transcripts are never translated. The guest overlay follows the same setting.

Inside a guest session, a small `$…` chip in the header (fixed under the header
on phones) shows live session spend, matching the `$` total in the OMP TUI. It
comes from `GET /hub/api/cost?room=<roomId>` (hub SSO required): `usage.cost.total`
of assistant messages plus `model_usage` summed over the session JSONL and every
subagent `*.jsonl` under its artifact directory. The same
response carries the hub alias: the guest header title shows the alias instead
of the old OMP session name, and a `✎` button next to it renames the session
from inside the chat via `POST /hub/api/alias-room` (empty value restores the
OMP name). Renames made in the hub are picked up within one 5s poll.

The guest composer has two upload buttons. `🖼` attaches png/jpeg/webp/gif images
natively through OMP's collab `prompt.images` field (<=4 MB each, <=6 MB total)
and sends them with the next prompt. `📎` uploads any file (<=25 MB) to
`./files/` in the session's working directory via `POST /hub/api/upload?room=…`
(hub SSO required) and inserts `Uploaded file ./files/<name>` (localized in
Russian mode) into the composer for you to add your question; the agent then
reads it from the repo.

Starting or continuing a session opens it in a new tab/window; the hub page
stays open. The launcher is asked over
`~/.omp/run/collab-launcher.sock`; omp runs in tmux, so it survives the
hub page and can be attached with `tmux attach -t collab-<prefix>`. If the
browser blocks the popup, the hub stays on its page and shows an
"Open session" link that opens the same fragment URL in a new tab.

**Stop** in the hub closes the OMP process with SIGTERM (no file deletion and no
SIGKILL); the session history is preserved, so after stopping you can run
`omp --continue` (or `omp --resume=<id>`) in the project folder on the computer.
While an OMP session is still alive it holds the session lock; use **Stop**
first or `tmux attach` to the hub-started session.

Continue/New Session pass explicit `--thinking=<defaultThinkingLevel>` from
`omp config get` because OMP resume otherwise restores the session's saved
thinking level and ignores the config default. OMP's `auto` is resolved to a
concrete level (TUI shows the auto icon; the web guest may still show `high`).

Boot persistence is via the user's crontab (`@reboot` + per-minute keepalive,
see `launcher/crontab.example`); lingering for the systemd user manager is not
permitted without root. Run the launcher from cron only: stopping a transient
`systemd-run --user` unit kills its cgroup, including tmux and all OMP sessions.
To reload launcher code kill only `collab-launcher.py`; `run-launcher.sh`
restarts it and tmux survives.

## Run

```bash
cd collab-relay
cp .env.example .env          # HUB_GATEWAY_TOKEN, ALLOWED_EMAILS
docker compose up -d --build
curl -s http://127.0.0.1:7466/healthz  # ok
curl -s http://127.0.0.1:7467/healthz  # ok
```

| Service | Local port | Public endpoint |
|---|---|---|
| `collab-relay` | `7466` | `wss://relay.example.com` (WebSocket) |
| `collab-hub` | `7467` | `https://relay.example.com/hub/` (auth) |

Both containers run as uid 1000, read-only rootfs, `cap_drop: ALL`,
`no-new-privileges`, with healthchecks. The relay has room/guest/frame caps.

## Links and keys

The hub returns control/view links as **fragment URLs** of the web client:
`https://relay.example.com/#<link>`. The room key therefore never appears in
the HTTP request path of the relay or reverse proxy; it remains in browser
history only. Raw `omp collab link` output is not rewritten outside the hub.

## Auth

`/hub/` is behind a reverse proxy `auth_request` -> an auth gateway (Google
allowlist). The proxy injects `X-Auth-Request-Email` and `X-Collab-Hub-Token`;
the hub checks both. Direct access to `:7467` without the gateway token gets
`403`. The relay itself is the public transport for room links; rooms are
capability based and payloads are end-to-end encrypted.
