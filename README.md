# RentBuild

Функциональный срез WMS: тестовая входящая поставка → приёмка → размещение в ячейку → просмотр остатка и журнала операций → открытие синтетического FBS-заказа → резерв доступного остатка.

Web — React-клиент в браузере, пригодный для Android-браузера. Installable/offline PWA нет.

В срезе нет пополнения, отбора, упаковки, этикеток, отгрузки, боевой интеграции Ozon/1С, полноценной авторизации и нескольких складов.

## Требования

- Node.js 20+ и npm
- Docker (локальный PostgreSQL и disposable БД для тестов)

На хосте без npm можно выполнить те же команды в контейнере `node:24-alpine`.

## Синтетические данные

При старте API создаёт только фиктивные записи:

- склад `WH-TEST`
- клиент `CLIENT-TEST`
- оператор `OP-TEST`
- SKU `SKU-TEST-001`
- локации `LOC-RECEIVING` (приёмка), `LOC-STORAGE-A` (хранение) и `LOC-HOLD` (HOLD)
- поставка `INB-TEST-001` с ожидаемым количеством `10`
- FBS-заказ `FBS-TEST-001` со строкой `SKU-TEST-001` и запрошенным количеством `4`

Внешние идентификаторы Ozon не используются. Не подставляйте production-данные и настоящие секреты.

## Установка

```bash
npm ci
```

Корневой `package-lock.json` фиксирует зависимости npm workspaces (`apps/api`, `apps/web`).

## Локальные переменные окружения

1. Скопируйте `.env.example` в `.env`, если нужно переопределить local-dev placeholders PostgreSQL для Compose.
2. Docker Compose читает `.env` из корня проекта. Если `.env` нет, используются placeholders из `docker-compose.yml`.
3. Команды `npm run build`, `npm test`, `npm run dev:api` и `npm run dev:web` файл `.env` не читают. Перед запуском API задайте `DATABASE_URL` в окружении процесса.
4. API слушает `PORT`, если переменная уже задана; иначе используется `3000`.

Значения `rentbuild` / `rentbuild` — статические local-dev placeholders.

Пример `DATABASE_URL` для локальной БД:

```text
postgresql://rentbuild:rentbuild@127.0.0.1:5432/rentbuild
```

## PostgreSQL для разработки

Локальная БД публикуется только на loopback `127.0.0.1:5432`.

```bash
docker compose up -d postgres
docker compose exec postgres pg_isready -U rentbuild -d rentbuild
```

Сброс локальной тестовой БД разработки:

```bash
docker compose down
docker compose up -d postgres
```

После следующего старта API схема и синтетические данные создаются заново.

Остановка без удаления volume Compose по умолчанию сохраняет данные контейнера, пока контейнер не пересоздан. Для полного сброса удалите контейнер и создайте его снова командами выше.

## Запуск

Задайте `DATABASE_URL`, затем:

```bash
npm run build
npm run dev:api
npm run dev:web
```

- API: http://127.0.0.1:3000/health
- Web: адрес Vite (обычно http://127.0.0.1:5173)

В Android-браузере откройте адрес Vite в той же сети. Vite проксирует `/api` на API. Если web запускается в Docker, задайте `API_PROXY_TARGET`, например `http://host.docker.internal:3000`.

Поток оператора:

1. Открыть подготовленную поставку `INB-TEST-001`.
2. Ввести фактическое количество `10` и подтвердить приёмку.
3. Переместить товар из `LOC-RECEIVING` в `LOC-STORAGE-A`.
4. Проверить остаток по локациям и журнал подтверждённых операций.
5. Открыть тестовый заказ `FBS-TEST-001` и зарезервировать запрошенные `4` шт. `SKU-TEST-001`.
6. Проверить результат резерва и оставшийся доступный остаток.

Если фактическое количество не совпадает с ожидаемым, подтверждение отклоняется, учёт не меняется. Нулевое и отрицательное количество тоже отклоняются. Повтор той же команды не увеличивает остаток повторно.

Для резерва доступно только годное размещённое количество за вычетом действующих резервов. Товар на приёмке или в HOLD резервировать нельзя. Если доступного остатка меньше запрошенного, резерв отклоняется без изменения учёта. Повтор той же команды резерва не создаёт второй резерв.

Состояние хранится в PostgreSQL и сохраняется после перезапуска API.

## Сборка и тесты

Интеграционные тесты API работают только при явном disposable `DATABASE_URL`: loopback-хост, порт `55432`, база `rentbuild_test`. Любой другой адрес, включая локальную БД `5432` и `host.docker.internal`, отклоняется до подключения и до `TRUNCATE`. Не запускайте их на существующей локальной БД и не используйте production-базу.

```bash
docker compose -f docker-compose.test.yml up -d
```

Дождитесь healthy-статуса контейнера `rentbuild-postgres-test`, затем:

```bash
npm ci
npm run build
```

Задайте тестовый `DATABASE_URL`:

```text
postgresql://rentbuild:rentbuild@127.0.0.1:55432/rentbuild_test
```

После этого:

```bash
npm test
```

Сброс disposable БД:

```bash
docker compose -f docker-compose.test.yml down
docker compose -f docker-compose.test.yml up -d
```

Остановка disposable контейнера:

```bash
docker compose -f docker-compose.test.yml down
```

## Docker-вариант команд

Если npm на хосте недоступен, команды можно выполнить в `node:24-alpine`. Для `npm test` процесс должен видеть disposable PostgreSQL как loopback `:55432`, потому что другие хосты guard отклоняет до подключения.

```bash
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm ci
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm run build
```

На хосте с npm:

```bash
set DATABASE_URL=postgresql://rentbuild:rentbuild@127.0.0.1:55432/rentbuild_test
npm test
```

Если тесты запускаются внутри контейнера, сначала пробросьте тот же loopback-порт внутрь процесса, затем задайте loopback URL. `host.docker.internal` для тестов не подходит.
