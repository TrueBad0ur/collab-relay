# collab

Self-hosted OMP Collab: the WebSocket relay and the phone-friendly session hub live
in this one repository and run as two services from one compose file.

## Layout

| Path | What |
|---|---|
| `relay/` | OMP Collab relay + static browser guest client (`relay/relay.ts`, `relay/dist/`) |
| `hub/` | Session dashboard/API (`hub/hub.ts`, `hub/page.html`) |
| `docker-compose.yml` | Both services, ports, hardening, healthchecks |
| `data/aliases.json` | User-assigned session names (ignored by git) |
| `.env` | Hub gateway token + email allowlist (ignored by git) |

Service details: [`relay/README.md`](relay/README.md), [`hub/README.md`](hub/README.md).

## Run

```bash
cd /home/omp/collab-relay
cp .env.example .env          # HUB_GATEWAY_TOKEN, ALLOWED_EMAILS
docker compose up -d --build
curl -s http://127.0.0.1:7466/healthz  # ok
curl -s http://127.0.0.1:7467/healthz  # ok
```

| Service | LAN port | reverse proxy |
|---|---|---|
| `collab-relay` | `7466` | `relay.example.com` (id 16, ws) |
| `collab-hub` | `7467` | `https://relay.example.com/hub/` (auth) |

Both containers run as uid 1000, read-only rootfs, `cap_drop: ALL`,
`no-new-privileges`, with healthchecks. The relay has room/guest/frame caps.

## Links and keys

The hub returns control/view links as **fragment URLs** of the web client:
`https://relay.example.com/#<link>`. The room key therefore never appears in
the HTTP request path of the relay or reverse proxy; it remains in browser history only.
Raw `omp collab link` output is not rewritten outside the hub.

## Auth

`/hub/` is behind reverse proxy `auth_request` -> the shared `auth-gateway` (Google
allowlist). reverse proxy injects `X-Auth-Request-Email` and `X-Collab-Hub-Token`; the hub
checks both. Direct access to `:7467` without the gateway token gets `403`.
The relay itself is the public transport for room links; rooms are capability
based and payloads are end-to-end encrypted.
