# Contracts — DB-backed multi-account credentials

## C1. Маршрутизация: аргумент `account` в каждом eBay-тулзе

Добавляется централизованно в `registerTool`, схема тулза не меняется:

```json
{
  "account": {
    "type": "string",
    "description": "Account slug (e.g. 'depotop-de'). Defaults to the session default; see ebay_list_accounts."
  }
}
```

**Поведение:**

| Вход | Результат |
|---|---|
| `account` задан и существует | вызов против этого аккаунта |
| `account` задан, не существует | ошибка `unknownAccount`, список доступных slug |
| `account` не задан, есть сессионный дефолт | дефолт |
| `account` не задан, есть `EBAY_MCP_DEFAULT_ACCOUNT` | этот аккаунт |
| `account` не задан, в БД ровно один аккаунт | он |
| `account` не задан, аккаунтов несколько и нет дефолта | ошибка «укажи account», список slug |
| БД не сконфигурирована (`.env`-режим) | `account` игнорируется, вызов идёт на `.env`-конфиг |

`account` вырезается из args до `defineTool`-валидации и до `formatResult`/`ui.map`.

## C2. Новые MCP-тулзы (семья `token-management`)

### `ebay_list_accounts`

Вход: `{}`.

Выход:

```json
{
  "accounts": [
    {
      "slug": "depotop-de",
      "label": "Depotop DE",
      "status": "ACTIVE",
      "domain": "ebay.de",
      "marketplaceId": "EBAY_DE",
      "connected": true,
      "needsReauth": false
    }
  ],
  "defaultAccount": "depotop"
}
```

### `ebay_account_status`

Вход: `{ "account": "depotop-de" }` (опционально, иначе дефолт).

Выход (`AccountTokenStatus`, без токен-материала):

```json
{
  "slug": "depotop-de",
  "valid": true,
  "needsReauth": false,
  "accessExpiresAt": "2026-12-04T14:22:11.000Z",
  "source": "redis"
}
```

### `ebay_use_account`

Вход: `{ "account": "depotop-it" }`.

Выход: `{ "defaultAccount": "depotop-it" }`.

Сессия: HTTP — на MCP-сессию; stdio — на процесс.

## C3. Удалённые тулзы

| Тулз | Причина |
|---|---|
| `ebay_set_user_tokens` | запись токенов только через ebay_messaging |
| `ebay_set_user_tokens_with_expiry` | то же |
| `ebay_exchange_authorization_code` | consent-флоу живёт в ebay_messaging |
| `ebay_get_oauth_url` | то же |
| `ebay_clear_tokens` | то же |
| `ebay_display_credentials` | показывает `.env`-креды |
| `ebay_validate_token_expiry` | истечение проверяет каскад |

## C4. Изменённые тулзы

| Тулз | Новое поведение |
|---|---|
| `ebay_get_token_status` | `AccountTokenStatus` по slug (дефолт, если не задан) |
| `ebay_refresh_access_token` | принудительный `invalidate(slug)` + новый access; вход `{ account? }` |

## C5. HTTP-транспорт

**Заголовок привязки**: `X-Ebay-Account: <slug>` в запросе `initialize`.

- Успех: slug валидируется по реестру; 400 `unknown_account` при неизвестном.
- Все последующие запросы этой MCP-сессии без явного `account` используют привязанный slug.
- Явный `account` в вызове перекрывает сессионный дефолт (не переключает сессию).
- Заголовок в не-`initialize` запросах игнорируется (дефолт фиксируется один раз).

**Ошибки вызовов** (в `{error,status,details}` от `formatToolFailure`):

| Ситуация | `status` |
|---|---|
| нужна переавторизация | 409 |
| неизвестный slug | 404 |
| БД недоступна | 503 |
| неоднозначный выбор аккаунта | 400 |

## C6. Конфигурация

Обязательные при DB-режиме:

```dotenv
DB_HOST=...
DB_PORT=3306
DB_USER=...
DB_PASSWORD=...
DB_NAME=ebay_messaging
SECRETS_MASTER_KEY=<base64 32 bytes>
EBAY_CLIENT_ID=...
EBAY_CLIENT_SECRET=...
EBAY_ENVIRONMENT=production
```

Опциональные:

```dotenv
REDIS_HOST=localhost        # без него кэш-слой отключён
REDIS_PORT=6379
REDIS_PASSWORD=
REDIS_DB=0
EBAY_MCP_DEFAULT_ACCOUNT=depotop
```

Правила:
- Если `DB_HOST` ИЛИ `DB_NAME` пусты — сервер работает в `.env`-режиме (как сейчас) и предупреждает в логе.
- Если DB-режим, но нет `SECRETS_MASTER_KEY` или он не 32 байта — старт с ошибкой.
- `.env`-режим не требует БД и ни одной новой переменной.

## C7. Ошибки (внутренний контракт)

```ts
new AccountAuthError({ kind: 'reauth', slug, message: 'требуется переавторизация в ebay_messaging' })
new AccountAuthError({ kind: 'unknownAccount', slug, message, knownSlugs })
new AccountAuthError({ kind: 'dbUnavailable', message })
new AccountAuthError({ kind: 'missingKey', message })
```

`kind:'reauth'` в `ebayApiClient` не ретраится (401-ретрай пропускается для этого класса).
