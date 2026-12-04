# Data Model — DB-backed multi-account credentials

Существующая схема ebay_messaging. **Не создаём и не мигрируем**; колонки читаем как есть, пишем только три колонки `ebay_tokens`.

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
| `refresh_token` | TEXT NOT NULL | read, write (только ротация) | конверт `v1:<b64 iv>:<b64 tag>:<b64 ct>` |
| `reauth_failed` | BOOLEAN | read, write | 1 = нужна переавторизация; сбрасывается успешным refresh |
| `access_token` | TEXT NULL | read, write | зеркало кэша |
| `expires_at` | TIMESTAMP NULL | read, write | UTC |
| `updated_at` | TIMESTAMP | write | `NOW()` при обновлении |

**Инварианты:**
- `refresh_token` никогда не логируется и не возвращается наружу; наружу — только `AccountTokenStatus` без материала.
- Строка создаётся только при наличии валидного refresh (после успешного обмена — не в этой фиче; у нас — при ротации от eBay, если строки нет и аккаунт существует).
- `reauth_failed = 1` и `access_token = NULL` выставляются атомарно в одном UPDATE.

## Domain-типы (наш код)

```ts
interface AccountInfo {
  slug: string;
  label: string | null;
  status: string;
  domain: string;          // 'ebay.fr'
  marketplaceId: string;   // нормализованный: 'EBAY_GB'
  contentLanguage: string; // 'fr-FR'
  connected: boolean;      // есть расшифровываемый refresh и reauth_failed = 0
  needsReauth: boolean;
}

interface AccountTokenStatus {
  slug: string;
  valid: boolean;
  needsReauth: boolean;
  accessExpiresAt: string | null; // ISO UTC
  source: 'memory' | 'redis' | 'db' | null;
}

type AccountAuthErrorKind = 'reauth' | 'unknownAccount' | 'dbUnavailable' | 'missingKey';

class AccountAuthError extends Error {
  kind: AccountAuthErrorKind;
  slug?: string;
  cause?: unknown;
}
```

## Состояния токена (на аккаунт)

```text
            refresh ok                     refresh ok
[no token] ─────────────▶ [valid access] ──────────────▶ [valid access]
     │                          │
     │ invalid_grant            │ invalid_grant
     ▼                          ▼
[not connected]           [needs reauth] ──(успех в ebay_messaging / refresh)──▶ [valid access]
                                ▲
                                │ 401 дважды подряд
                          [reauthFailed]
```

- `not connected` — строки нет либо refresh не расшифровывается.
- `needs reauth` — `reauth_failed=1`; все вызовы аккаунта отвечают 409-подобной ошибкой без обращения к eBay.
- Переход из `needs reauth` в `valid` — только следующим успешным refresh (в т.ч. после переавторизации в ebay_messaging).

## Кэши

| Слой | Ключ/место | Значение | TTL | Роль |
|---|---|---|---|---|
| Память | `Map<slug,{token,expiresAtMs}>` | access-токен | до `expiresAtMs - 60s` | горячий, без сети |
| Redis | `ebay:tokens:<slug>` | `{accessToken, expiresAtMs}` | `min(3600, max(60, expires_in-120))` | общий с ebay_messaging |
| DB | `ebay_tokens.access_token/expires_at` | access-токен | до `expiresAtMs - 60s` | переживает рестарт |

## Матрица записи в БД

| Операция | Колонки |
|---|---|
| успешный refresh | `access_token`, `expires_at`, `reauth_failed=0`, `updated_at` |
| `invalid_grant` | `access_token=NULL`, `expires_at=NULL`, `reauth_failed=1`, `updated_at` |
| eBay вернул новый refresh | `refresh_token` (зашифрован), остальное как при успешном refresh |

Никаких других записей нет: `accounts`/`platforms` — read-only.
