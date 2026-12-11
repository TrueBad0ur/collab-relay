# collab-hub

Дашборд активных omp Collab-сессий на `host`. Отдаёт список сессий и по клику
генерирует свежую ссылку на relay (control или view). Сам ссылки не кэширует и не
пишет их в логи.

URL: `https://relay.example.com/hub/` (за auth-gateway, см. reverse proxy).

## Как читает сессии

`~/.omp/run/collab-hosts/*.json` — meta каждого интерактивного `omp`, который
запустил collab-хост (`collab.autoStart=control|view` или `/collab`). В meta лежит
путь к Unix-сокету и токен. Hub подключается к сокету и говорит:

```json
{"v":1,"token":"...","op":"snapshot"}
{"v":1,"token":"...","op":"link","access":"control","generation":7}
```

Ответ — одна JSON-строка. Протокол omp `v=1`, версия omp сейчас 19.4.11. Hub не
создаёт сессии и не запускает агентов: он только читает уже опубликованные.

Контейнер работает от uid 1000 и монтирует `~/.omp/run` и `~/.omp/agent/sessions` только на чтение в тот же
абсолютный путь (`/home/omp/.omp/run`), потому что сокет в meta указан абсолютным
путём.

Время «последний ответ» hub берёт из хвоста JSONL сессии
(`~/.omp/agent/sessions/<cwd>/<timestamp>_<sessionId>.jsonl`), который тоже
монтируется только на чтение. Ищется последняя запись `message` с
`role=assistant`; если файла нет - показывается время старта хоста.

## Маршруты

| Путь | Что |
|---|---|
| `GET /` | HTML-список |
| `GET /api/hosts` | JSON со статусами, без ссылок |
| `GET /open/<instanceId>/control\|view` | 302 на свежую ссылку (web-client fragment URL) |
| `POST /api/link` | JSON `{instanceId, access}` → `{url}` (fragment URL, key не в path) |
| `POST /api/alias` | JSON `{instanceId, sessionId?, alias}` → переименовать/сбросить имя |
| `GET /healthz` | `ok` |

`GET /api/hosts` отдаёт `alias` и `lastResponseAt` вместе с метаданными.

## Имена сессий

Кнопка `✎` у названия сохраняет пользовательское имя в `data/aliases.json`
(корень репозитория; монтируется в `/data`, `read_only` rootfs не мешает). Ключ - `sessionId`
(fallback `instanceId`), поэтому имя переживает перезапуск hub и resume той же
omp-сессии. Пустое имя возвращает автоназвание из omp. Это только отображение в
hub: `sessionName` в самом omp не меняется.

## Авторизация

reverse proxy (`relay.example.com`) отдаёт `/hub/` этому сервису и делает `auth_request`
к общему `auth-gateway` music-стека (`127.0.0.1:8080`). В music-стек добавлен override:
порт 8080 на LAN и `authenticated-emails-file` с allowlist (`EMAIL_DOMAINS` отключён — иначе
`*` обходил бы файл). reverse proxy добавляет заголовки:

- `X-Auth-Request-Email` — email из сессии Google;
- `X-Collab-Hub-Token` — общий gateway-токен (из `.env`).

Hub принимает запрос только если оба заголовка валидны и email в `ALLOWED_EMAILS`.
Прямой доступ на `127.0.0.1:7467` без gateway-токена получает `403`.
`/healthz` открыт для healthcheck.

## Запуск

```bash
cd /home/omp/collab-relay
cp .env.example .env      # HUB_GATEWAY_TOKEN, ALLOWED_EMAILS
docker compose up -d --build hub
curl -s http://127.0.0.1:7467/healthz   # ok
```

Порт слушает только `127.0.0.1:7467`, публичного доступа нет.

## Env

| Переменная | Назначение |
|---|---|
| `HUB_GATEWAY_TOKEN` | обязательный; reverse proxy добавляет его в каждый запрос |
| `ALLOWED_EMAILS` | обязательный список email через запятую |
| `ALLOWED_LINK_HOSTS` | hostname, который разрешено вернуть в ссылке (`relay.example.com`) |
| `OMP_REGISTRY_DIR` | каталог реестра (по умолчанию `~/.omp/run/collab-hosts`) |
| `OMP_SESSIONS_DIR` | каталог JSONL сессий (для `lastResponseAt`) |
| `ALIASES_FILE` | JSON с именами (по умолчанию `/data/aliases.json`) |
| `REGISTRY_TIMEOUT_MS` | таймаут одного сокета (1500 ms) |
| `SNAPSHOT_CACHE_MS` | кэш списка (750 ms) |

## Ограничения

- Один хост: реестр локальный, сессии других машин не видны.
- Список — метаданные, не живые транскрипты. Открытие сессии — отдельная вкладка
  с web-клиентом relay.
- Control-ссылка — полный доступ к агенту. Hub отдаёт её как fragment URL web-клиента,
  поэтому ключ не попадает в HTTP path/access-логи reverse proxy/relay; в истории браузера остаётся.
  Отзыв — завершение сессии или смена поколения.
- Протокол реестра внутренний (`v=1`); при обновлении omp проверить совместимость.
- Последний ответ читается из локального JSONL; для сессий без файла показывается
  время старта. Имя в hub не записывается в omp.
