# Quickstart — DB-backed multi-account credentials

Руководство проверки; детали реализации — в [tasks.md](./tasks.md).

## Предусловия

- БД ebay_messaging доступна, `accounts`/`platforms`/`ebay_tokens` заполнены.
- Пользователь БД для MCP-сервера имеет право только SELECT на эти три таблицы.
- `ebay_messaging` запущен и сам обновляет access-токены: MCP-сервер их не выпускает.
- Node >= 24, `pnpm install` выполнен в `E:/source/ebay-mcp-depotop`.

## 1. Базовая проверка без БД (фолбэк не сломан)

```bash
pnpm typecheck
pnpm test
```

Ожидаемо: зелёные. Это доказывает, что `.env`-режим и существующие тесты не тронуты.

## 2. Юнит-проверка нового слоя

```bash
pnpm vitest run tests/unit/accounts
```

Ожидаемо:
- второй вызов берёт токен из памяти, не читая БД;
- ни одного вызова `fetch` (в DB-режиме MCP не ходит в token-эндпоинт eBay);
- у тестового стор-объекта нет методов записи — только чтение;
- просроченный токен → ошибка `reauth` (409) с текстом про ebay_messaging;
- `EBAY_UK` → `EBAY_GB`.

## 3. Старт в DB-режиме (без обращений к eBay)

```bash
DB_HOST=... DB_NAME=ebay_messaging DB_USER=... DB_PASSWORD=... pnpm dev
```

В логе:
- `Account DB mode: N account(s) loaded` (5, если БД полная);
- список слагов и `needsReauth` по каждому;
- предупреждение, если Redis не задан.

Без `DB_HOST`/`DB_NAME` — `.env`-режим.

## 4. Проверка тулзов (MCP Inspector или Claude)

| Шаг | Ожидаемо |
|---|---|
| `ebay_list_accounts` | 5 аккаунтов, `defaultAccount: null` (если env не задан) |
| read-only тул без `account` при 5 аккаунтах | ошибка 400 «укажи account» |
| `ebay_use_account {"account":"depotop-de"}` | `defaultAccount: depotop-de` |
| read-only тул без `account` | выполняется против `depotop-de` |
| тот же тул с `account:"depotop-it"` | выполняется против IT, сессия не меняется |
| `ebay_account_status {"account":"depotop-uk"}` | `valid:true`, `source` ∈ `memory/redis/db` |
| вызов с `account:"nope"` | ошибка 404 со списком slug |

## 5. Live read-only прогон по всем аккаунтам

Один дешёвый read-тул (например, `ebay_get_inventory_items` с `limit:1`) по каждому:

```text
depotop, depotop-fr, depotop-de, depotop-it, depotop-uk
```

Ожидаемо: все 5 успешны; в логах запросов `X-EBAY-C-MARKETPLACE-ID` соответствует платформе,
для DE/IT/UK Trading-вызовы несут свой `X-EBAY-API-SITEID`.

## 6. Проверка отсутствия валидного токена

На тестовом аккаунте (только в согласовании с владельцем БД) дождаться истечения токена
или использовать аккаунт, у которого `access_token` пуст:

```sql
SELECT slug, access_token IS NOT NULL AS has_token, expires_at, reauth_failed
  FROM accounts a JOIN ebay_tokens t ON t.account_id = a.id;
```

Ожидаемо:
- вызов → ошибка 409 «нет валидного access-токена … обновление выполняет ebay_messaging»;
- `ebay_account_status` → `needsReauth: true`;
- в логе нет токен-материала.

MCP-сервер **не** исправляет это сам: токен обновляет ebay_messaging.

## 7. Проверка отсутствия записи в `.env` и БД

- `git diff .env` (или контрольная сумма до/после) — без изменений.
- `SELECT MAX(updated_at) FROM ebay_tokens;` до и после прогона — не меняется.
- `SELECT COUNT(*) FROM oauth_relay_callbacks WHERE processed_at IS NOT NULL;` — не растёт.

## 8. HTTP-транспорт

```bash
MCP_PORT=3000 pnpm start:http   # или build/serverHttp.js
```

- `initialize` с `X-Ebay-Account: depotop-de` → последующий вызов без `account` идёт на DE.
- `initialize` с `X-Ebay-Account: nope` → 400 `unknown_account`.
- Вторая сессия с `X-Ebay-Account: depotop-it` не влияет на первую.
