# collab-relay

Self-hosted relay for OMP Collab (`wss://relay.example.com`), plus the static browser
guest client (`collab-web`) served from the same origin.

Перенесён 2026-12-11 с reverse proxy-хоста (`127.0.0.1`, `/home/omp/collab-relay`). Теперь живёт
здесь, на `host` (`127.0.0.1`); на reverse proxy остаётся только сам reverse proxy.

## Что это

Один процесс на Bun:

| Путь | Что делает |
|---|---|
| `GET /r/<roomId>?role=host\|guest` | WebSocket-апгрейд; host/guest одной комнаты |
| `GET /healthz` | `ok` |
| `GET /*` | статика из `dist/` с fallback на `index.html` (SPA) |

Маршрутизация кадров: первые 4 байта — peer id (big-endian uint32), `0` = broadcast всем
гостям. Хост может закрыть комнату (`4009` — второй хост на ту же комнату), при отключении
хоста гости получают `room-closed` и `4001`.

`dist/` — собранный `packages/collab-web` из omp (`bun run build`), 10 файлов, ~760 KB.

## Запуск

```bash
cd /home/omp/collab-relay
docker compose up -d --build
curl -s http://127.0.0.1:7466/healthz   # ok
```

Порт публикуется только на LAN-адрес `127.0.0.1:7466`, наружу не смотрит: TLS и
публичный вход — через reverse proxy.

## Роутинг (reverse proxy, `127.0.0.1`)

| Поле | Значение |
|---|---|
| Proxy host | `relay.example.com` (id 16) |
| Forward host | `127.0.0.1` |
| Forward port | `7466` |
| Websockets | включены (проверено: `101 Switching Protocols`) |

reverse proxy больше ничего не держит: ни контейнера, ни исходников.

## Конфиг клиента (omp)

```yaml
collab:
  relayUrl: wss://relay.example.com
  webUrl: https://relay.example.com
  autoStart: off      # view | control — публиковать каждую сессию автоматически
  displayName: ai
```

## Ограничения (важно при доработке)

- Комнаты в памяти процесса: рестарт контейнера рвёт живые сессии. `collab.autoStart`
  пересоздаёт комнату с backoff, ручные `/collab` — нет.
- Нет `/s` (share-блобы): `/share` в omp по-прежнему ходит на `my.omp.sh/s`.
- Нет лимитов, аутентификации и учёта соединений — доверенная LAN + reverse proxy.
- Один процесс, один хост на комнату; горизонтального масштабирования нет.
- Статика отдаётся с `index.html`-fallback, поэтому неизвестные пути отвечают 200, а не 404.

## План

- [ ] `/s` для self-hosted `/share` (blob upload + viewer).
- [ ] Персистентность комнат/метрик, счётчики соединений.
- [ ] Сессионный оркестратор: `omp collab list --json` + `omp collab link` → телефонный
      дашборд со списком всех сессий (см. `~/repos/README.md`).
