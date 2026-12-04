# Data Model — DB-backed multi-account credentials

Существующая схема ebay_messaging. **Только чтение**: не создаём, не мигрируем и не пишем ни одной колонки.

## Account (`accounts`)

| Поле | Тип | Доступ | Примечание |
|---|---|---|---|
| `id` | INT PK | read | |
| `slug` | VARCHAR(50) UNIQUE | read | стабильный идентификатор; используется в `account` аргументе и Redis-ключе |
| `platform_id` | INT FK | read | |
| `label` | VARCHAR(100) NULL | read | для `ebay_list_accounts` |
| `status` | VARCHAR(16) | read | показываем в списке |
| `last_sync_at` | TIMESTAMP NULL | read | информативно |
| `created_at` | TIMESTAMP | read | |

## Platform (`platforms`)

| Поле | Тип | Доступ | Примечание |
|---|---|---|---|
| `id` | INT PK | read | |
| `domain` | VARCHAR(50) UNIQUE | read | `ebay.fr`, `ebay.de`, `ebay.it`, `ebay.co.uk` |
| `marketplace` | VARCHAR(20) | read | `EBAY_FR`…; нормализуется: `EBAY_UK` → `EBAY_GB` |
| `lang` | VARCHAR(2) | read | `fr`/`de`/`it`/`en` → `Content-Language` (`fr-FR`…) |

## TokenRecord (`ebay_tokens`, одна строка на аккаунт)

| Поле | Тип | Доступ | Примечание |
|---|---|---|---|
| `id` | INT PK | read | |
| `account_id` | INT UNIQUE | read | |
| `refresh_token` | TEXT NOT NULL | — (не читается) | конверт, принадлежит ebay_messaging |
| `reauth_failed` | BOOLEAN | read | 1 = нужна переавторизация (ставит ebay_messaging) |
| `access_token` | TEXT NULL | read | готовый токен от ebay_messaging |
| `expires_at` | TIMESTAMP NULL | read | UTC |
| `updated_at` | TIMESTAMP | read | информативно |

**Инварианты:**
- `refresh_token` не расшифровывается и не логируется; наружу — только `AccountTokenStatus` без материала.
- MCP-сервер не делает ни INSERT, ни UPDATE: авторизацию ведёт ebay_messaging.

## Domain-типы (наш код)

```ts
interface AccountInfo {
  slug: string;
  label: string | null;
  status: string;
  domain: string;          // 'ebay.fr'
  marketplaceId: string;   // нормализованный: 'EBAY_GB'
  contentLanguage: string; // 'fr-FR'
  connected: boolean;      // есть валидный access-токен и reauth_failed = 0
  needsReauth: boolean;
}

interface AccountTokenStatus {
  slug: string;
  valid: boolean;
  needsReauth: boolean;
  accessExpiresAt: string | null; // ISO UTC
  source: 'memory' | 'redis' | 'db' | null;
}

type AccountAuthErrorKind =
  | 'reauth'
  | 'unknownAccount'
  | 'dbUnavailable'
  | 'ambiguousAccount'
  | 'tokenEndpoint'
  | 'config';

class AccountAuthError extends Error {
  kind: AccountAuthErrorKind;
  slug?: string;
  knownSlugs?: readonly string[];
  cause?: unknown;
}
```

## Состояния токена (на аккаунт)

```text
[no row / expired / reauth_failed=1] ──(ebay_messaging обновил токен)──▶ [valid access]
        │                                                                        │
        └── вызов → 409 «нет валидного токена»                истечение TTL ─────┘
```

- `valid access` — `access_token` не пуст и до `expires_at` больше 60 с.
- `needs reauth` — строки нет, токен истёк или `reauth_failed = 1`; вызов отвечает 409 без обращения к eBay.
- Переход в `valid` происходит только у ebay_messaging; MCP-сервер видит его на следующем чтении (после `invalidate`/истечения кэша).

## Кэши

| Слой | Ключ/место | Значение | TTL | Роль |
|---|---|---|---|---|
| Память | `Map<slug,{token,expiresAtMs}>` | access-токен | до `expiresAtMs - 60s` | горячий, без сети |
| Redis | `ebay:tokens:<slug>` | `{accessToken, expiresAtMs}` | TTL, выставленный ebay_messaging | общий с ebay_messaging |
| DB | `ebay_tokens.access_token/expires_at` | access-токен | до `expiresAtMs - 60s` | источник истины |

## Запись в БД

Нет. Только SELECT к `accounts`, `platforms`, `ebay_tokens`.
