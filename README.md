# RentBuild

Минимальный запускаемый каркас: React + TypeScript (web), NestJS + TypeScript (API), PostgreSQL как целевая БД.

Сейчас web — это простая React web shell в браузере. Installable/offline PWA в этом каркасе нет.

Складская модель WMS, Ozon и 1С:WMS не входят в этот каркас.

## Требования

- Node.js 20+ и npm
- Docker (для локального PostgreSQL)

На хосте без npm можно выполнить те же команды в контейнере `node:24-alpine`.

## Установка

```bash
npm install
```

## Локальные переменные окружения

Схема для локальной разработки. Значения ниже — очевидно локальные dev placeholders, не для production. Не подставляйте реальные секреты.

1. Скопируйте `.env.example` в `.env`, если нужно переопределить локальные placeholder-значения PostgreSQL.
2. Docker Compose читает `.env` из корня проекта и подставляет `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB` и `POSTGRES_PORT`. Если `.env` нет, Compose использует те же local-dev placeholders из `docker-compose.yml`.
3. Команды `npm run build`, `npm test`, `npm run dev:api` и `npm run dev:web` файл `.env` не читают.
4. API слушает `PORT` только если переменная уже задана в окружении процесса; иначе используется `3000`. Локальный API явно слушает только loopback `127.0.0.1`.
5. `DATABASE_URL` в `.env.example` сейчас не используется.

Значения `rentbuild` / `rentbuild` — статические local-dev placeholders, не для production.

API в этом каркасе к PostgreSQL ещё не подключается: БД подготовлена как целевое окружение.

## Сборка и тесты

```bash
npm run build
npm test
```

## Запуск

```bash
npm run dev:api
npm run dev:web
```

- API: http://127.0.0.1:3000/health
- Web: адрес, который покажет Vite (обычно http://127.0.0.1:5173)

## PostgreSQL

Локальная БД публикуется только на loopback `127.0.0.1:5432`. Учётка `rentbuild` / `rentbuild` — local-dev placeholders, не для production.

```bash
docker compose up -d postgres
docker compose exec postgres pg_isready -U rentbuild -d rentbuild
```

Остановка:

```bash
docker compose down
```

## Docker-вариант команд

```bash
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm install
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm run build
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm test
```
