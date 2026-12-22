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
| `GET /api/catalog` | Проекты + исторические сессии + активные instance |
| `GET /api/cost?room=<roomId>` | Трата сессии в USD для room (только с hub-авторизацией); `{ok,cost,tokens,updatedAt}` |
| `POST /api/start` | `{cwd}`, `{cwd,resume}`, `{create}` или `{temp:true}` → запуск omp, ждёт хост, отдаёт fragment URL |
| `POST /api/stop` | `{instanceId}` → SIGTERM OMP-процессу по pid из реестра; сессия не удаляется |
| `POST /api/delete` | `{sessionId, cwd?}` → удалить JSONL, артефакты, locks, строки `history.db`, hub alias; активная → 409 |
| `POST /api/upload?room=<roomId>` | raw body файла, `X-File-Name: <urlencoded>`; пишет в `<cwd сессии>/files/` через launcher (<=25 MB); возвращает `{ok,name,path,size}` |
| `GET /open/<instanceId>/control\|view` | 302 на свежую ссылку (web-client fragment URL) |
| `POST /api/link` | JSON `{instanceId, access}` → `{url}` (fragment URL, key не в path) |
| `POST /api/alias` | JSON `{instanceId, sessionId?, alias}` → переименовать/сбросить имя |
| `POST /api/alias-room` | JSON `{room, alias}` → то же по room id (для кнопки ✎ внутри web-сессии) |
| `GET /healthz` | `ok` |

`GET /api/hosts` отдаёт `alias` и `lastResponseAt` вместе с метаданными.
`GET /api/cost` также возвращает `alias` этой сессии; overlay на guest-странице
подставляет его в `.sh-title` и `document.title`, а кнопка `✎` рядом с именем
вызывает `/api/alias-room`. Всё это требует hub SSO; без него alias не
показывается и не меняется.

`GET /api/cost` сопоставляет room id с сессией: hub запоминает `roomId -> sessionId`
при каждой выдаче ссылки (`/open`, `/api/start`, `/api/link`), а для старой ссылки
один раз лениво находит комнату через активные хосты (room id стабилен на время
жизни хоста). Трата считается по JSONL сессии и всем вложенным `*.jsonl` её каталога
артефактов (сабагенты): суммы `usage.cost.total` у `message`/assistant и
`model_usage` (совпадает с `$` в статусной строке OMP TUI), каждый файл
кэшируется по size/mtime. Без SSO-куки hub endpoint отвечает 403; web-клиент relay
тогда просто не показывает чип.
## Имена сессий

Кнопка `✎` у названия сохраняет пользовательское имя в `data/aliases.json`
(корень репозитория; монтируется в `/data`, `read_only` rootfs не мешает). Ключ - `sessionId`
(fallback `instanceId`), поэтому имя переживает перезапуск hub и resume той же
omp-сессии. Пустое имя возвращает автоназвание из omp. Это только отображение в
hub: `sessionName` в самом omp не меняется.

## Запуск сессий

`GET /api/catalog` собирает исторические сессии из первого `title`/`session`
JSONL-заголовка (`cwd`, время) и каталоги `~/repos`; активные хосты добавляются
по `sessionId`. UI-вкладка «Проекты» - master-detail: слева список проектов
(на телефоне горизонтальная лента), справа сессии выбранного проекта;
«Продолжить» запускает `omp --resume=<sessionId>`, «Новая сессия» —
`omp --session-id=<uuid>`. Кнопка «Временная сессия (/tmp)» сразу создаёт
сессию с cwd `/tmp`; она остаётся в проекте `/tmp` и продолжается как любая
другая. Новую папку можно создать только в `~/repos`.

Сам `omp` стартует не в контейнере, а host-сервисом `launcher/` (uid 1000) по
Unix-сокету `~/.omp/run/collab-launcher.sock`; контейнер видит его через
read-only mount `~/.omp/run`. Launcher запускает `omp` в tmux-сессии
`collab-<id-prefix>` и проверяет, что процесс не умер на старте. `POST /api/start`
ждёт появления хоста (по `sessionId`) до 25 секунд, затем генерирует свежую
fragment-ссылку. UI открывает её в новой вкладке (окно создаётся синхронно в
обработчике клика, до fetch); текущая страница hub остаётся. Если popup
заблокирован, страница показывает ссылку «Открыть сессию» (`/open/...`, тоже
`target="_blank"`).

Launcher передаёт `--thinking=<defaultThinkingLevel>` из эффективного
`omp config get defaultThinkingLevel --json` для new и resume: OMP при resume
иначе восстанавливает сохранённый в сессии `high` и не применяет
`defaultThinkingLevel`. В TUI `auto` показывается иконкой (`⟳`), а web-guest
показывает разрешённый уровень (`thinking → high`); это не значит, что config
не прочитан. Уже запущенный OMP config не перечитывает — для него «Стоп» ->
«Продолжить».

Кнопка **«Стоп»** (в активных и в активных строках «Проектов») вызывает
`POST /api/stop`: launcher проверяет pid из registry (`omp`-процесс, uid 1000) и
шлёт только SIGTERM, без SIGKILL и без удаления файлов. Сессия остаётся в
истории; после остановки в папке можно выполнить `omp --continue` (или
`omp --resume=<id>`) и продолжить её. Пока OMP-сессия жива, она держит
session-lock (`session is currently in use`); поэтому перед запуском второго
OMP в консоли её нужно закрыть кнопкой «Стоп» (или подключиться к tmux
`tmux attach -t collab-<prefix>` для hub-запущенной).

Неактивную сессию можно удалить кнопкой **«Удалить»** (два нажатия: `Удалить`
-> `Точно?`): `POST /api/delete` просит launcher проверить отсутствие активной
сессии (registry + POSIX-lock `session-owners/<id>.lock`), затем удаляет JSONL,
каталог артефактов с тем же basename, lock-файлы, строки `history.db`
(`history`, `session_titles`, `session_recaps`, `composer_prediction_*`) и alias
в hub. Активная сессия отклоняется с 409 - сначала «Стоп».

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
| `OMP_SESSIONS_DIR` | каталог JSONL сессий (для `lastResponseAt` и каталога) |
| `ALIASES_FILE` | JSON с именами (по умолчанию `/data/aliases.json`) |
| `REPOS_DIR` | каталог новых проектов (по умолчанию `/home/omp/repos`) |
| `LAUNCHER_SOCKET` | Unix-сокет host-launcher |
| `START_WAIT_MS` | ожидание появления collab-хоста после старта (25000 ms) |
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
- Запуск сессий требует host-лаунчер и tmux; после перезагрузки его поднимает
  cron (`launcher/crontab.example`). Кнопка «Стоп» закрывает OMP-процесс
  (SIGTERM), не удаляя историю; `omp --continue`/`--resume` после этого работают.
- Новые папки разрешены только в `~/repos`; новые сессии в других местах — только
  там, где уже есть история.
