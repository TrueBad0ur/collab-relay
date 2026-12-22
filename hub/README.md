# collab-hub

Dashboard for active omp Collab sessions on `host`. It lists sessions and, on
click, generates a fresh relay link (control or view). It does not cache links
or write them to logs.

URL: `https://relay.example.com/hub/` (behind auth-gateway; see reverse proxy).
The UI defaults to English; the top-right `RU`/`EN` button switches to Russian
and back (`localStorage["hub-lang"]`). Session names and transcripts are not
translated. The guest overlay follows the same setting.

## How it reads sessions

`~/.omp/run/collab-hosts/*.json` is the metadata for every interactive `omp`
that started a collab host (`collab.autoStart=control|view` or `/collab`). The
metadata contains the Unix socket path and token. The hub connects to the socket
and sends:

```json
{"v":1,"token":"...","op":"snapshot"}
{"v":1,"token":"...","op":"link","access":"control","generation":7}
```

The response is one JSON line. The omp protocol is `v=1`; omp version is
currently 19.4.11. The hub does not create sessions or start agents: it only
reads already published hosts.

The container runs as uid 1000 and mounts `~/.omp/run` and
`~/.omp/agent/sessions` read-only at the same absolute path
(`/home/omp/.omp/run`), because the socket in the metadata is an absolute path.

The "last response" time is read from the tail of the session JSONL
(`~/.omp/agent/sessions/<cwd>/<timestamp>_<sessionId>.jsonl`), which is also
mounted read-only. It looks for the last `message` entry with
`role=assistant`; if there is no file, it shows the host start time.

## Routes

| Path | Purpose |
|---|---|
| `GET /` | HTML session list |
| `GET /api/hosts` | JSON with statuses, without links |
| `GET /api/catalog` | Projects + historical sessions + active instances |
| `GET /api/cost?room=<roomId>` | Session spend in USD for a room (hub auth required); `{ok,cost,tokens,updatedAt}` |
| `POST /api/start` | `{cwd}`, `{cwd,resume}`, `{create}` or `{temp:true}` → start omp, wait for the host, return the fragment URL |
| `POST /api/stop` | `{instanceId}` → SIGTERM the OMP process using the pid from the registry; the session is not deleted |
| `POST /api/delete` | `{sessionId, cwd?}` → delete JSONL, artifacts, locks, `history.db` rows, hub alias; active → 409 |
| `POST /api/upload?room=<roomId>` | Raw file body, `X-File-Name: <urlencoded>`; writes to `<session cwd>/files/` via the launcher (<=25 MB); returns `{ok,name,path,size}` |
| `GET /open/<instanceId>/control\|view` | 302 to a fresh link (web-client fragment URL) |
| `POST /api/link` | JSON `{instanceId, access}` → `{url}` (fragment URL, key not in the path) |
| `POST /api/alias` | JSON `{instanceId, sessionId?, alias}` → rename/reset the name |
| `POST /api/alias-room` | JSON `{room, alias}` → same, by room id (for the `✎` button inside the web session) |
| `GET /healthz` | `ok` |

`GET /api/hosts` returns `alias` and `lastResponseAt` together with the
metadata. `GET /api/cost` also returns the session's `alias`; the guest-page
overlay puts it into `.sh-title` and `document.title`, and the `✎` button next
to the name calls `/api/alias-room`. All of this requires hub SSO; without it
the alias is neither shown nor changed.

`GET /api/cost` maps a room id to a session: the hub remembers
`roomId -> sessionId` whenever it issues a link (`/open`, `/api/start`,
`/api/link`), and for an old link it lazily resolves the room through active
hosts once (the room id is stable for the lifetime of the host). Spend is
computed from the session JSONL and every nested `*.jsonl` in its artifact
directory (subagents): sums of `usage.cost.total` in `message`/assistant and
`model_usage` entries (matching the `$` in the OMP TUI status line); each file
is cached by size/mtime. Without the SSO cookie the hub endpoint returns 403;
the relay web client then simply hides the chip.

## Session names

The `✎` button next to the title stores the custom name in
`data/aliases.json` (repository root; mounted at `/data`, so the read-only root
filesystem is not an obstacle). The key is `sessionId` (fallback `instanceId`),
so the name survives a hub restart and a resume of the same omp session. An
empty name restores the automatic name from omp. This is only the hub
display: `sessionName` inside omp itself is not changed.

## Starting sessions

`GET /api/catalog` collects historical sessions from the first `title`/`session`
JSONL header (`cwd`, time) and the `~/repos` directories; active hosts are added
by `sessionId`. The **Projects** tab is master-detail: a project list on the
left (a horizontal strip on phones) and the selected project's sessions on the
right; **Continue** starts `omp --resume=<sessionId>`, **New session** starts
`omp --session-id=<uuid>`. The **Temporary session (/tmp)** button immediately
creates a session with cwd `/tmp`; it stays in the `/tmp` project and can be
continued like any other. New folders can only be created under `~/repos`.

`omp` itself is not started in the container; it is started by the host
service `launcher/` (uid 1000) over the Unix socket
`~/.omp/run/collab-launcher.sock`; the container sees it through the read-only
`~/.omp/run` mount. The launcher starts `omp` in a tmux session
`collab-<id-prefix>` and verifies that the process did not die during startup.
`POST /api/start` waits up to 25 seconds for the host to appear (by
`sessionId`), then generates a fresh fragment link. The UI opens it in a new
tab (the window is created synchronously in the click handler, before the
fetch); the current hub page stays open. If the popup is blocked, the page
shows the **Open session** link (`/open/...`, also `target="_blank"`).

The launcher passes `--thinking=<defaultThinkingLevel>` from the effective
`omp config get defaultThinkingLevel --json` for both new and resumed
sessions: on resume OMP otherwise restores the saved `high` in the session and
does not apply `defaultThinkingLevel`. In the TUI, `auto` is shown with an icon
(`⟳`), while the web guest shows the resolved level (`thinking → high`); that
does not mean the config was not read. A running OMP does not reread config —
use **Stop** -> **Continue** for it.

The **Stop** button (in the active list and in active rows of **Projects**)
calls `POST /api/stop`: the launcher verifies the pid from the registry (an
`omp` process, uid 1000) and sends only SIGTERM, without SIGKILL and without
deleting files. The session remains in history; after stopping, you can run
`omp --continue` (or `omp --resume=<id>`) in the folder and continue it. While
an OMP session is alive it holds the session lock (`session is currently in
use`); therefore before starting a second OMP in the console, close it with
**Stop** (or attach to tmux with `tmux attach -t collab-<prefix>` for a
hub-started session).

An inactive session can be deleted with the **Delete** button (two clicks:
`Delete` -> `Really?`): `POST /api/delete` asks the launcher to verify that no
session is active (registry + POSIX lock `session-owners/<id>.lock`), then
deletes the JSONL, the artifact directory with the same basename, lock files,
`history.db` rows (`history`, `session_titles`, `session_recaps`,
`composer_prediction_*`) and the hub alias. An active session is rejected with
409 — use **Stop** first.

## Authorization

reverse proxy (`relay.example.com`) routes `/hub/` to this service and
performs `auth_request` against the shared `auth-gateway` of the auth stack
(`127.0.0.1:8080`). The auth stack has an override: port 8080 on LAN and an
`authenticated-emails-file` allowlist (`EMAIL_DOMAINS` disabled — otherwise
`*` would bypass the file). reverse proxy adds these headers:

- `X-Auth-Request-Email` — email from the Google session;
- `X-Collab-Hub-Token` — shared gateway token (from `.env`).

The hub accepts a request only if both headers are valid and the email is in
`ALLOWED_EMAILS`. Direct access to `127.0.0.1:7467` without the gateway token
gets `403`. `/healthz` is open for healthchecks.

## Run

```bash
cd /home/omp/collab-relay
cp .env.example .env      # HUB_GATEWAY_TOKEN, ALLOWED_EMAILS
docker compose up -d --build hub
curl -s http://127.0.0.1:7467/healthz   # ok
```

The port listens only on `127.0.0.1:7467`; there is no public access.

## Env

| Variable | Purpose |
|---|---|
| `HUB_GATEWAY_TOKEN` | required; reverse proxy adds it to every request |
| `ALLOWED_EMAILS` | required comma-separated list of emails |
| `ALLOWED_LINK_HOSTS` | hostnames allowed in returned links (`relay.example.com`) |
| `OMP_REGISTRY_DIR` | registry directory (default `~/.omp/run/collab-hosts`) |
| `OMP_SESSIONS_DIR` | session JSONL directory (for `lastResponseAt` and the catalog) |
| `ALIASES_FILE` | JSON with names (default `/data/aliases.json`) |
| `REPOS_DIR` | directory for new projects (default `/home/omp/repos`) |
| `LAUNCHER_SOCKET` | host launcher Unix socket |
| `START_WAIT_MS` | wait for the collab host to appear after start (25000 ms) |
| `REGISTRY_TIMEOUT_MS` | timeout for one socket (1500 ms) |
| `SNAPSHOT_CACHE_MS` | list cache (750 ms) |

## Limitations

- Single host: the registry is local; sessions on other machines are not visible.
- The list contains metadata, not live transcripts. Opening a session is a separate
  tab with the relay web client.
- A control link gives full access to the agent. The hub returns it as a web-client
  fragment URL, so the key does not appear in the HTTP path/access logs of reverse proxy/relay;
  it remains in browser history. Revocation is ending the session or changing the
  generation.
- The registry protocol is internal (`v=1`); check compatibility when updating omp.
- The last response is read from the local JSONL; sessions without a file show the
  start time. The name in the hub is not written into omp.
- Starting sessions requires the host launcher and tmux; after a reboot it is started
  by cron (`launcher/crontab.example`). The **Stop** button closes the OMP process
  (SIGTERM) without deleting history; `omp --continue`/`--resume` work afterward.
- New folders are allowed only under `~/repos`; new sessions elsewhere are allowed only
  where history already exists.
