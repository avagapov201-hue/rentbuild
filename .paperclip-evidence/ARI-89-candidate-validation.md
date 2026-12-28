# ARI-89 / ARI-87: локальный candidate и проверки

Итог: **PASS**. Gate пройден, исходный patch применён без правок, candidate проверен локально. Commit, push, PR, merge, publish и rollout не выполнялись.

## Идентичность

| Поле | Значение |
|---|---|
| Задача | ARI-89, `ARI-87: apply verified patch and validate local candidate` |
| Workspace | `E:\MCP\paperclip-cursor\workspaces\rentbuild-ari-87` |
| Shared/base checkout | `E:\MCP\paperclip-cursor\workspaces\rentbuild` (другой путь, ветка `ari-62-responsive-current-pick-ui`) |
| Ветка | `ari-87-cursor` |
| Base SHA | `9f8961d3c18f9cb01fcd6d42d77b4b389da8ca1e` |
| Head SHA | `9f8961d3c18f9cb01fcd6d42d77b4b389da8ca1e` (изменения не закоммичены) |
| Runtime | Cursor Auto: `cli-config.json` `modelId=default`, `displayModelId=auto`, `displayName=Auto` |
| Per-task model override | в payload create-task ключей `model` / `modelOverride` нет |
| Patch | `.paperclip-input\ari82-live-incremental.patch` |
| Attachment | `abb5edcc-0a22-4dee-9295-2c062faaff66` |
| SHA-256 | `0412ef7464e464536df7692883bae205db8d1136410dce9c997a34ec8aba4e56` |
| Размер | `43883` bytes |
| Push | не выполнялся |

## Gate

Все проверки выполнены до apply/test.

1. Workspace = `E:\MCP\paperclip-cursor\workspaces\rentbuild-ari-87`.
2. Linked worktree: `git-dir` = `E:/MCP/paperclip-cursor/workspaces/rentbuild/.git/worktrees/rentbuild-ari-87`.
3. Candidate path отличается от shared/base `E:\MCP\paperclip-cursor\workspaces\rentbuild`.
4. Ветка `ari-87-cursor`, не `main`/`master`.
5. До apply рабочее дерево было чистым.
6. HEAD = `9f8961d3c18f9cb01fcd6d42d77b4b389da8ca1e`.
7. Patch существует; SHA-256 и размер совпали; ровно 7 путей:
   - `apps/web/src/App.test.tsx`
   - `apps/web/src/App.tsx`
   - `apps/web/src/index.css`
   - `apps/web/src/CurrentPickFlow.test.tsx`
   - `apps/web/src/CurrentPickFlow.tsx`
   - `apps/web/src/current-pick.test.ts`
   - `apps/web/src/current-pick.ts`
8. Host `npm`/`npx` отсутствуют; использован `node:24-alpine`.
9. Disposable DB config: `127.0.0.1:55432` / `rentbuild_test`. `rentbuild:5432` не использовался.

`git apply --check` после совпадения hash/size/paths: exit `0`.

## Candidate

Команда:

```text
git apply --verbose .paperclip-input\ari82-live-incremental.patch
```

Exit: `0`. Все 7 hunks applied cleanly.

После apply:

- изменены только эти 7 путей;
- reverse-check исходного patch: exit `0`;
- blob hashes совпали с index patch: `bfb2836`, `a884b97`, `14bdd1c`, `b989dbf`, `c95cca3`, `4a3827c`, `8497317`;
- assembled incremental diff в порядке путей исходного patch: SHA-256 `0412ef7464e464536df7692883bae205db8d1136410dce9c997a34ec8aba4e56`, `43883` bytes, byte-identical исходному файлу;
- исходный patch не редактировался.

Полный candidate diff — только web UI/tests отбора. Миграций, config/env, API proxy и feature-flag изменений нет. `vite.config.ts`, `package.json`, compose и API не менялись.

## Команды и exit codes

Host `npm`/`npx` отсутствовали. Сборка и unit/API шли в `node:24-alpine`.

```text
docker run --rm -v "E:/MCP/paperclip-cursor/workspaces/rentbuild-ari-87:/work" -w /work node:24-alpine npm ci
```
Exit: `0`. Предупреждения npm про deprecated packages и `esbuild` install-scripts; production build после этого прошёл.

```text
docker run --rm -v "E:/MCP/paperclip-cursor/workspaces/rentbuild-ari-87:/work" -w /work node:24-alpine npm run build
```
Exit: `0`. API `tsc` и web `vite build` успешны.

Перед `npm test` внутри контейнера:

```text
PARSED_HOST=127.0.0.1
PARSED_PORT=55432
PARSED_DB=rentbuild_test
DB_TARGET_SAFE=yes
```

```text
docker run --rm --network host -v "E:/MCP/paperclip-cursor/workspaces/rentbuild-ari-87:/work" -w /work -e DATABASE_URL=<redacted loopback:55432/rentbuild_test> node:24-alpine sh -c "node .paperclip-evidence/assert-db-target.js && npm test"
```
Exit: `0`.

- API: 9 suites, 84 tests passed. Ожидаемые ERROR `rentbuild_test_fail_pick_sku2` принадлежат негативным integration cases.
- Web: 4 files, 12 tests passed.

E2E: Microsoft Edge headless + `playwright-core`, Vite `http://127.0.0.1:5174`, API `http://127.0.0.1:3001`. Из-за Docker Desktop на Windows API-контейнер публиковал `3001`, а disposable Postgres пробрасывался внутрь контейнера на `127.0.0.1:55432`. Target каждый раз проверялся без печати credentials. Live proof: `SELECT current_database()` = `rentbuild_test`.

Для `FBS-PICK-001` в disposable DB добавлялся только синтетический pick-stock (`SKU-TEST-001`/`6` и `SKU-TEST-002`/`4` в `LOC-PICK-A`) — seed API сам эти остатки не создаёт.

| Сценарий | Exit | Результат |
|---|---|---|
| `s1-full-pick` | `0` | open → reserved → full pick → `ready_to_pack` |
| `s2-shortage-moved-false` | `0` | `status=exception`, `exceptionCode=pick_shortage`, `moved=false` |
| `s3-shortage-moved-true` | `0` | `status=exception`, `exceptionCode=pick_shortage`, `moved=true` |

Локальные серверы `ari87-api` и `ari87-web` остановлены. Disposable Postgres на `55432` оставлен healthy. `5432` не трогался.

## E2E evidence

### S1 full pick

- Raw confirm HTTP `201`: `status=ready_to_pack`, `moved=true`, `exceptionCode=null`.
- UI: «Полный отбор подтверждён сервером. Заказ готов к упаковке в PACK-01.»
- Postconditions: `PACK-01` SKU-TEST-001=`4`, SKU-TEST-002=`2`; pick ops=`2`; order `ready_to_pack`.
- Артефакты: `.paperclip-evidence/e2e/s1-full-pick.json`, `s1-before-final-confirm.png`, `s1-ready-390.png`, `s1-ready-1440.png`.

### S2 shortage `moved=false`

Ввод: `3 из 4` и `1 из 2`.

- Raw confirm HTTP `201`: `status=exception`, `exceptionCode=pick_shortage`, `moved=false`.
- UI: «Недобор сообщён: 3 из 4; 1 из 2; движение проблемной строки не проведено; резерв активен; задание в исключении.»
- Postconditions: order `reserved`, task `exception`, PACK оба `0`, pick stock `6`/`4`, pick ops `0`, резерв `4`/`2` сохранён.
- Reload: «Детали недобора и история строк недоступны после обновления.» Кнопки недобора нет, `ready_to_pack` нет.

### S3 shortage `moved=true`

Ввод: SKU-TEST-001 полностью `4`, SKU-TEST-002 `1 из 2`.

- Raw confirm HTTP `201`: `status=exception`, `exceptionCode=pick_shortage`, `moved=true`.
- Movements: только SKU-TEST-001 `4` шт. в `PACK-01`.
- UI: «Ранее целые строки проведены сервером. Движение проблемной строки не проведено.»
- Postconditions: order `reserved`, PACK-01 SKU-TEST-001=`4`, SKU-TEST-002=`0`, pick ops=`1`, резерв SKU-TEST-002 активен.
- Reload сохраняет exception и скрывает shortage details.

### Responsive

- `390x844`: `scrollWidth=390`, `overflowX=false`, `.pick-flow` одна колонка `324px`.
- `1440x900`: `scrollWidth=1440`, `overflowX=false`, две колонки `509.516px 560.484px`.
- Проверено на open/ready S1 и reload shortage S2/S3.

## Two-confirmation UX

Наблюдение, patch не менялся.

Конкретные UI-доказательства:

1. Шаги «Подтвердить шаг» / «Подтвердить количество шага» только идентифицируют allocation. После них журнал операций пуст, остаток `LOC-PICK-A` не меняется, в drafts текст «Движение: не проведено.»
2. Складское движение проводится только второй кнопкой: «Подтвердить полный отбор» или «Сообщить о недоборе…».
3. До второй кнопки UI пишет: «Все allocation текущей задачи идентифицированы локально. Складское движение ещё не проведено.»
4. На desktop после локальных шагов левая колонка ещё показывает последний шаг количества, правая уже показывает второе подтверждение.

Вывод: two-confirmation поведение подтверждено. Первое подтверждение локальное и не меняет учёт; второе отправляет confirm на сервер. Это соответствует принятому patch. Отдельный UX-дефект, блокирующий candidate, не зафиксирован. Наблюдение по двухколоночному состоянию после последнего локального шага записано без правки кода.

Дополнительно: при двух shortage-строках кнопка общая «Сообщить о недоборе», абзацы показывают точные `3 из 4` и `1 из 2`. При одной shortage-строке кнопка повторяет «Сообщить о недоборе: 1 из 2».

## Gaps

- Host `npm`/`npx` отсутствуют; проверки шли через Docker, как разрешено задачей.
- На Docker Desktop Windows `--network host` не публикует API на Windows loopback, поэтому E2E использовал published ports и loopback-proxy только на `55432`.
- `git diff` без сохранения порядка путей исходного patch даёт другой SHA при том же размере; byte-identical reproduction получена сборкой diff в порядке путей исходного patch.
- После shortage `GET /picks/current` вернул `pickable=true` при `task.status=exception`; UI при этом не предлагает новое подтверждение. Patch не менялся.
- Seed API не кладёт pick-stock для `FBS-PICK-001`; E2E добавлял синтетические остатки только в `rentbuild_test`.

## Что не делалось

Исходный patch не редактировался. Commit, push, PR, merge, publish, release upload, deploy и rollout не выполнялись. База `rentbuild` на `5432` не открывалась и не изменялась.
