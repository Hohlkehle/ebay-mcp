# Quickstart — DB-backed multi-account credentials

Руководство проверки; детали реализации — в [tasks.md](./tasks.md).

## Предусловия

- БД ebay_messaging доступна, `accounts`/`platforms`/`ebay_tokens` заполнены.
- У владельца получен `SECRETS_MASTER_KEY` (тот же, что у ebay_messaging).
- Node >= 24, `pnpm install` выполнен в `E:/source/ebay-mcp-depotop`.
- Для live-проверки нужен рабочий eBay developer app (client_id/secret).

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
- расшифровка фикстурного конверта совпадает с исходным plaintext;
- неверный ключ → ошибка без конверта в тексте;
- каскад: второй вызов не делает refresh, пока токен жив;
- параллельные вызовы → ровно один HTTP-запрос refresh;
- `invalid_grant` → `reauth_failed` и ошибка `reauth`;
- `EBAY_UK` → `EBAY_GB`.

## 3. Старт в DB-режиме (без обращений к eBay)

```bash
DB_HOST=... DB_NAME=ebay_messaging SECRETS_MASTER_KEY=... \
EBAY_CLIENT_ID=... EBAY_CLIENT_SECRET=... EBAY_ENVIRONMENT=production \
pnpm dev
```

В логе:
- `DB mode: N accounts loaded` (5, если БД полная);
- список слагов и `needsReauth` по каждому;
- предупреждение, если Redis не задан.

Без `SECRETS_MASTER_KEY` старт завершается ошибкой `missingKey`.
Без `DB_HOST` — предупреждение и `.env`-режим.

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

## 6. Проверка переавторизации

В временной строке (или на тестовом аккаунте) заменить `refresh_token` на конверт с заведомо неверным содержимым, с верным ключом:

```sql
UPDATE ebay_tokens SET refresh_token = 'v1:<...>' WHERE account_id = <test>;
```

Ожидаемо:
- вызов → ошибка 409 «требуется переавторизация»;
- `ebay_account_status` → `needsReauth: true`;
- в логе `ebay_tokens` нет токен-материала;
- после рестарта статус сохраняется.

Восстановить строку из резервной копии.

## 7. Проверка отсутствия записи в `.env` и relay

- `git diff .env` (или контрольная сумма до/после) — без изменений.
- `SELECT COUNT(*) FROM oauth_relay_callbacks WHERE processed_at IS NOT NULL;` — не растёт после наших refresh.

## 8. HTTP-транспорт

```bash
MCP_PORT=3000 pnpm start:http   # или build/serverHttp.js
```

- `initialize` с `X-Ebay-Account: depotop-de` → последующий вызов без `account` идёт на DE.
- `initialize` с `X-Ebay-Account: nope` → 400 `unknown_account`.
- Вторая сессия с `X-Ebay-Account: depotop-it` не влияет на первую.
