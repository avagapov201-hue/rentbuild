# RentBuild

Минимальный запускаемый каркас: React + TypeScript (web), NestJS + TypeScript (API), PostgreSQL как целевая БД.

Складская модель WMS, Ozon и 1С:WMS не входят в этот каркас.

## Требования

- Node.js 20+ и npm
- Docker (для локального PostgreSQL)

На хосте без npm можно выполнить те же команды в контейнере `node:24-alpine`.

## Установка

```bash
npm install
```

Скопируйте `.env.example` в `.env` и задайте локальные значения. Не используйте production-секреты.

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

Локальная БД (placeholder-учётка только для разработки):

```bash
docker compose up -d postgres
docker compose exec postgres pg_isready -U rentbuild -d rentbuild
```

Остановка:

```bash
docker compose down
```

API в этом каркасе к PostgreSQL ещё не подключается: БД подготовлена как целевое окружение.

## Docker-вариант команд

```bash
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm install
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm run build
docker run --rm -v "%CD%:/work" -w /work node:24-alpine npm test
```
