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

`dist/` — собранный `packages/collab-web` из omp (`bun run build`), 10 файлов, ~760 KB,
плюс локальный `dist/hub-cost.js` (подключён в `index.html`).

Скрипт `hub-cost.js` добавляет в шапку web-клиента чип `$…` с тратой сессии
(включая сабагентов) и
подставляет hub-alias в заголовок (`✎` рядом - переименование через
`/hub/api/alias-room`):
он берёт room id из fragment/path, запрашивает `GET /hub/api/cost?room=<roomId>`
(тот же origin, куки hub SSO) и раз в 5 секунд обновляет значение. На телефоне
чип закреплён под шапкой, на десктопе - в `.sh-header-right`. Если вкладка
открыта без логина в hub, запрос получает 403 и чип не показывается. Ключ
комнаты никуда не отправляется.

Тот же overlay добавляет в композер кнопки `🖼` и `📎`: картинки уходят
нативным `prompt.images` (через React-клиент страницы), а любые файлы —
`POST /hub/api/upload?room=…` в `<cwd>/files/` с вставкой строки
`Загрузил файл ./files/…` в поле ввода. Лимиты: 4 MB на картинку / 6 MB
суммарно, 25 MB на файл.

## Запуск

```bash
cd /home/omp/collab-relay
docker compose up -d --build relay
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

- Комнаты в памяти процесса: рестарт контейнера рвёт соединения. Host и guest переподключаются
  с backoff (и `autoStart`, и ручной `/collab`), комната пересоздаётся.
- reverse proxy nginx по умолчанию держит `proxy_read_timeout 90s`, а Bun.serve - `idleTimeout 120s`;
  без трафика idle WebSocket закрывался и guest переподключался/заново грузил сессию.
  Relay каждые 30s шлёт WebSocket ping хосту и всем гостям (`HEARTBEAT_MS`, default 30000,
  от 5000ms; `0` выключает), клиенты отвечают pong - оба таймаута сбрасываются. Сверено:
  idle-соединение через reverse proxy живёт >128s без close. Свёрнутая вкладка на телефоне
  по-прежнему может отвалиться, когда ОС усыпляет WebSocket, - это уже не таймаут прокси.
- Нет `/s` (share-блобы): `/share` в omp по-прежнему ходит на `my.omp.sh/s`.
- Лимиты: `MAX_ROOMS=128`, `MAX_GUESTS=64`, `MAX_FRAME_BYTES=8 MiB`; роль host не
  аутентифицирована отдельным секретом — доверенная LAN + reverse proxy, room ID является capability.
- Один процесс, один хост на комнату; горизонтального масштабирования нет.
- Статика отдаётся с `index.html`-fallback, поэтому неизвестные пути отвечают 200, а не 404.

## План

- [ ] `/s` для self-hosted `/share` (blob upload + viewer).
- [ ] Персистентность комнат/метрик, счётчики соединений.
- [x] Сессионный оркестратор: `~/collab-relay/hub` → `https://relay.example.com/hub/`
      (список сессий, control/view по клику; см. `~/repos/README.md`).
