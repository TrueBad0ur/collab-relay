# collab-relay

Self-hosted relay for OMP Collab (`wss://relay.example.com`), plus the static browser
guest client (`collab-web`) served from the same origin.

Moved on 2026-12-11 from the reverse proxy host (`127.0.0.1`, `/home/omp/collab-relay`). It now
lives here on `host` (`127.0.0.1`); only reverse proxy itself remains on the reverse proxy host.

## What it is

One Bun process:

| Path | Purpose |
|---|---|
| `GET /r/<roomId>?role=host\|guest` | WebSocket upgrade; host/guest of one room |
| `GET /healthz` | `ok` |
| `GET /*` | static files from `dist/` with `index.html` fallback (SPA) |

Frame routing: the first 4 bytes are the peer id (big-endian uint32), `0` = broadcast to
all guests. The host can close the room (`4009` — a second host for the same room); when the
host disconnects, guests receive `room-closed` and `4001`.

`dist/` is the built `packages/collab-web` from omp (`bun run build`), 10 files, ~760 KB,
plus the local `dist/hub-cost.js` (loaded from `index.html`).

The `hub-cost.js` script adds a `$…` session-spend chip to the web-client header
(including subagents) and substitutes the hub alias into the title (the adjacent `✎`
renames via `/hub/api/alias-room`). It takes the room id from the fragment/path, requests
`GET /hub/api/cost?room=<roomId>` (same origin, hub SSO cookies), and refreshes every 5
seconds. On phones the chip is pinned below the header; on desktop it is in
`.sh-header-right`. If the tab is opened without a hub login, the request gets 403 and
the chip is hidden. The room key is never sent anywhere.

The same overlay adds `🖼` and `📎` buttons to the composer: images go through the native
`prompt.images` field (via the page's React client), while any files go through
`POST /hub/api/upload?room=…` into `<cwd>/files/` and insert a localized upload notice
(`Uploaded file ./files/…`, or Russian in RU mode) into the input. Limits: 4 MB per image
/ 6 MB total, 25 MB per file. Overlay labels follow `localStorage["hub-lang"]` (default
English), set by the hub's top-right `RU`/`EN` toggle; transcripts are never translated.

## Run

```bash
cd /home/omp/collab-relay
docker compose up -d --build relay
curl -s http://127.0.0.1:7466/healthz   # ok
```

The port is published only on the LAN address `127.0.0.1:7466`; it is not exposed
publicly. TLS and public access are through reverse proxy.

## Routing (reverse proxy, `127.0.0.1`)

| Field | Value |
|---|---|
| Proxy host | `relay.example.com` (id 16) |
| Forward host | `127.0.0.1` |
| Forward port | `7466` |
| Websockets | enabled (verified: `101 Switching Protocols`) |

reverse proxy holds nothing else: no container, no sources.

## Client config (omp)

```yaml
collab:
  relayUrl: wss://relay.example.com
  webUrl: https://relay.example.com
  autoStart: off      # view | control — publish every session automatically
  displayName: ai
```

## Limitations (important when changing this)

- Rooms live in process memory: restarting the container drops connections. Host and guest
  reconnect with backoff (both `autoStart` and manual `/collab`); the room is recreated.
- reverse proxy nginx defaults to `proxy_read_timeout 90s`, and Bun.serve has `idleTimeout 120s`;
  without traffic an idle WebSocket was closed and the guest reconnected/reloaded the
  session. The relay sends a WebSocket ping every 30s to the host and all guests
  (`HEARTBEAT_MS`, default 30000, minimum 5000 ms; `0` disables it); clients reply with
  pong, resetting both timeouts. Verified: an idle connection through reverse proxy stays alive for
  >128s without a close. A backgrounded tab on a phone can still drop when the OS suspends
  the WebSocket — that is no longer a proxy timeout.
- No `/s` (share blobs): `/share` in omp still goes to `my.omp.sh/s`.
- Limits: `MAX_ROOMS=128`, `MAX_GUESTS=64`, `MAX_FRAME_BYTES=8 MiB`; the host role is not
  authenticated by a separate secret — trusted LAN + reverse proxy, the room ID is the capability.
- One process, one host per room; no horizontal scaling.
- Static files are served with an `index.html` fallback, so unknown paths return 200, not
  404.

## Plan

- [ ] `/s` for self-hosted `/share` (blob upload + viewer).
- [ ] Room/metric persistence, connection counters.
- [x] Session orchestrator: `~/collab-relay/hub` → `https://relay.example.com/hub/`
      (session list, control/view on click; see `~/repos/README.md`).
