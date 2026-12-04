# Phase 0 Research — DB-backed multi-account credentials

Все неизвестные из Technical Context закрыты ниже. Источники: код ebay-mcp (форк) и `ebay_messaging/AUTH_REPLICATION.md` + `server/src/modules/{auth,db}`.

## R1. Доступ к БД: драйвер и объём запросов

**Decision**: `mysql2/promise` с пулом (`connectionLimit: 5`) и prepared statements; UTC-пин `SET time_zone = '+00:00'` на каждой сессии через `pool.on('connection')`.

**Rationale**: та же связка, что в ebay_messaging (mysql2 3.x), значит поведение типов/таймзон совпадает и не нужен ORM ради двух запросов. Пул мал: read-нагрузка на 5 строк.

**Alternatives**: TypeORM — тянет декораторы, миграции инициализации и конфликт с чужими entity; `knex` — лишняя зависимость; raw `mysql` (callback) — хуже для async/Effect.

**Запросы (полный список, только чтение)**:
- `SELECT a.id, a.slug, a.label, a.status, p.domain, p.marketplace, p.lang FROM accounts a JOIN platforms p ON p.id = a.platform_id ORDER BY a.slug`
- `SELECT account_id, refresh_token, reauth_failed, access_token, expires_at FROM ebay_tokens`
- `SELECT ... FROM ebay_tokens WHERE account_id=? LIMIT 1`

Ни INSERT, ни UPDATE: **авторизацию и обновление токенов выполняет ebay_messaging**, MCP-серверу выдаётся пользователь БД с правом SELECT.

**Obstacle → plan**: для аккаунта без строки в `ebay_tokens` статус «не авторизован», вызов даёт 409.

## R2. Refresh-токены не читаются

**Decision**: `refresh_token` никогда не расшифровывается и не используется. MCP-сервер потребляет готовый `access_token`, который обновил ebay_messaging. `SECRETS_MASTER_KEY` и `EBAY_CLIENT_SECRET` в DB-режиме не нужны.

**Rationale**: решение владельца — «авторизацию не трогать». Это снимает с MCP ответственность за refresh/ротацию/шифрование и доступ к самому чувствительному секрету.

**Alternatives**: портировать CryptoService — отвергнуто: требует мастер-ключ и создаёт второй владелец refresh-токена.

## R3. Получение access-токена

**Decision**: каскад `memory (60s margin) → Redis ebay:tokens:<slug> (60s margin) → ebay_tokens.access_token/expires_at (60s margin)`; при промахе — ошибка `reauth` (409), без обращения к eBay.

**Rationale**: AUTH_REPLICATION §7/§11; Redis-ключ и формат `{accessToken, expiresAtMs}` совпадают, поэтому оба приложения видят один и тот же токен, а MCP не может выпустить лишний.

**Alternatives**: refresh внутри MCP — отвергнуто (дублирует ebay_messaging, требует client_secret, конкурирует за лимит token-mint).

## R4. Конкурентность и 401

**Decision**: провайдер без сети и без мьютексов: параллельные вызовы читают кэш/БД. `invalidate(slug)` чистит память и Redis, чтобы 401-ретрай перечитал БД (ebay_messaging мог уже обновить токен).

**Rationale**: читать одну строку безопасно параллельно; гонок за запись нет, потому что записи нет вовсе.

## R5. Ошибка «нужна переавторизация»

**Decision**: класс `AccountAuthError` (`kind: 'reauth' | 'unknownAccount' | 'dbUnavailable' | 'ambiguousAccount' | 'tokenEndpoint' | 'config'`). Нет валидного токена → `kind:'reauth'` (409), текст: «нет валидного access-токена, обновление выполняет ebay_messaging». Маппинг в `formatToolFailure` (`runtime.ts`).

**Rationale**: FR-005, и существующий `formatToolFailure` уже отдаёт `{error,status,details}` — статус 409 по аналогии с ebay_messaging.

## R6. Маршрутизация аккаунта по тулзам

**Decision**: одна обёртка в `registerTool` (`src/server/runtime.ts`): shape расширяется `{ account: z.string().optional() }`, `account` вырезается перед вызовом handler, `api` выбирается `registry.apiFor(slug)`; если slug не задан — `session.getDefaultAccount()`.

`AccountRegistry.apiFor(slug)` лениво создаёт и кэширует `EbaySellerApi` на slug.

**Rationale**: FR-007/FR-009, минимальный дифф — сами 379 тулзов не меняются.

**Alternatives**: добавить `account` в каждый `inputSchema` вручную — 379 правок; глобальная mutable-переменная аккаунта — гонки при параллельных вызовах.

**Риск**: `rawTool` (communication) не валидирует args — но `account` снимается до валидации, поэтому безопасно; `formatResult`/`ui.map` получают уже очищенные args (не видят `account`).

## R7. Дефолтный аккаунт

**Решение**: приоритет `explicit account arg → session default → EBAY_MCP_DEFAULT_ACCOUNT → единственный аккаунт в БД → ошибка "укажи account"`.

- HTTP: `X-Ebay-Account` в запросе `initialize` привязывает slug к MCP-сессии (Express-транспорт уже ведёт `Map` сессий — добавляем поле).
- stdio: `ebay_use_account` меняет дефолт на процесс (один клиент = одна сессия).

**Rationale**: FR-008; stdio физически однопользовательский, поэтому процессный дефолт достаточен.

## R8. Per-account конфиг eBay

**Decision**: `getEbayConfigForAccount(account, registry)`: `marketplaceId` из `platform.marketplace` (с нормализацией), `contentLanguage` из `platform.lang` (`fr` → `fr-FR` и т.п.), client_id — из env. Глобальный `getEbayConfig()` остаётся фолбэком.

**Normalization**: `EBAY_UK` → `EBAY_GB`; прочие коды уже соответствуют ожидаемым eBay значениям (`EBAY_FR`, `EBAY_DE`, `EBAY_IT`). Mapping `domain → lang` берём из `platform.lang`, не из домена.

**Rationale**: FR-009, Trading site id для DE/IT/UK иначе будет 0 (US).

## R9. Trading API site id

**Decision**: `buildTradingHeaders` получает site id из `config.tradingSiteId`; `EbayConfig` расширяется этим полем; значение вычисляется реестром из marketplace через существующую таблицу `TRADING_SITE_IDS`.

**Rationale**: сейчас `getTradingSiteId()` читает env на каждый вызов (`tradingApiClient.ts:52`) — при multi-account это неверно.

## R10. Redis

**Decision**: `ioredis` с необязательной конфигурацией; если `REDIS_HOST` не задан — кэш-слой выключен (no-op). Ошибки Redis логируются один раз и не ломают запрос.

**Rationale**: FR-013; Redis ускоряет, но не источник истины.

## R11. Судьба тулзов токенов

**Decision**:
- Удалить: `ebay_set_user_tokens`, `ebay_set_user_tokens_with_expiry`, `ebay_exchange_authorization_code`, `ebay_get_oauth_url`, `ebay_clear_tokens`, `ebay_display_credentials`, `ebay_validate_token_expiry`.
- Перевести: `ebay_get_token_status` → метаданные из провайдера по slug; `ebay_refresh_access_token` → `invalidate + get` (перечитать БД, не выпускать токен).
- Оставить без изменений: `ebay_convert_date_to_timestamp` (не про токены), `ebay_create_signing_key` (подписи, ставим в отдельную семью `signing`, если мешает).

**Rationale**: FR-011; запись и обновление токенов — только через ebay_messaging.

## R12. Тесты

**Decision**: юнит-тесты без сети и БД:
- `tokenProvider.spec` — fake Db+Redis: каскад, margin 60s, отсутствие fetch, отсутствие записи в стор, `dbUnavailable`, статус без токен-материала.
- `registry.spec` — нормализация `EBAY_UK`, site id, ленивое кэширование api-инстансов.
- `runtime.spec` — routing по `account`, ошибка при неоднозначности, `ebay_use_account`.
- `httpTransport.spec` — `X-Ebay-Account` привязан к сессии, чужой аккаунт в последующем запросе не утекает.

Интеграция с реальной БД — `tests/integration/accounts/` под энвым флагом (`EBAY_MCP_LIVE_DB=1`), в CI пропускается.

## R13. Открытые риски

1. `depotop` и `depotop-fr` делят `ebay.fr` — маршрутизация строго по slug, никогда по домену. ✅ решено в R8/R9.
2. MCP и ebay_messaging читают один и тот же `access_token`; если ebay_messaging обновит его, MCP подхватит новое только после `invalidate` (401-ретрай) или истечения TTL памяти/Redis.
3. Удаление тулзов ломает скилл-подсказки в `src/cli/skills/content.ts` и `src/cli/setupValidator.ts` — упоминания вычищены.
4. README описывает `.env`-флоу — обновление README в рамках фичи не обязательно, `.env.example` дополнен переменными БД.
