# Phase 0 Research — DB-backed multi-account credentials

Все неизвестные из Technical Context закрыты ниже. Источники: код ebay-mcp (форк) и `ebay_messaging/AUTH_REPLICATION.md` + `server/src/modules/{auth,db}`.

## R1. Доступ к БД: драйвер и объём запросов

**Decision**: `mysql2/promise` с пулом (`connectionLimit: 5`) и prepared statements; UTC-пин `SET time_zone = '+00:00'` на каждой сессии через `pool.on('connection')`.

**Rationale**: та же связка, что в ebay_messaging (mysql2 3.x), значит поведение типов/таймзон совпадает и не нужен ORM ради трёх запросов. Пул мал: у нас read-нагрузка на 5 строк + редкие `UPDATE`.

**Alternatives**: TypeORM — тянет декораторы, миграции инициализации и конфликт с чужими entity; `knex` — лишняя зависимость; raw `mysql` (callback) — хуже для async/Effect.

**Запросы (полный список)**:
- `SELECT a.id, a.slug, a.label, a.status, p.domain, p.marketplace, p.lang FROM accounts a JOIN platforms p ON p.id = a.platform_id ORDER BY a.slug`
- `SELECT account_id, refresh_token, reauth_failed, access_token, expires_at FROM ebay_tokens`
- `UPDATE ebay_tokens SET access_token=?, expires_at=?, reauth_failed=0, updated_at=NOW() WHERE account_id=?`
- `UPDATE ebay_tokens SET access_token=NULL, expires_at=NULL, reauth_failed=1, updated_at=NOW() WHERE account_id=?`
- `UPDATE ebay_tokens SET refresh_token=? WHERE account_id=?` (только ротация от eBay)
- `INSERT INTO ebay_tokens (account_id, refresh_token, reauth_failed) VALUES (?,?,0)` (аккаунт есть в `accounts`, строки токена нет — создаём при первом успешном обмене/refresh; иначе маршрут «не подключён» без записи)

**Obstacle → plan**: таблица `ebay_tokens` NOT NULL только на `refresh_token`; для аккаунта без токена строка не создаётся, пока нет валидного refresh — статус «не подключён».

## R2. Расшифровка refresh-токена

**Decision**: портировать `CryptoService.decrypt` байт-в-байт: `v1:<b64 iv12>:<b64 tag16>:<b64 ct>`, `aes-256-gcm`, ключ `Buffer.from(SECRETS_MASTER_KEY, 'base64')` ровно 32 байта; валидация на старте.

**Rationale**: AUTH_REPLICATION §9/§19 — тот же мастер-ключ обязателен, иначе все аккаунты нерасшифруемы.

**Alternatives**: перешифровать при первом чтении — отвергнуто: запись секретов должна остаться за ebay_messaging, и смена ключа сломает его.

## R3. Получение access-токена

**Decision**: каскад `memory (60s margin) → Redis ebay:tokens:<slug> (60s margin) → DB mirror access_token/expires_at (60s margin) → refresh POST`; результат пишется во все три слоя. Refresh: `POST {base}/identity/v1/oauth2/token`, `Authorization: Basic`, body `grant_type=refresh_token&refresh_token=...`, **без `scope`**.

**Rationale**: AUTH_REPLICATION §7/§11; Redis-ключ и формат `{accessToken, expiresAtMs}` совпадают — оба приложения видят один токен, refresh-шторм исключается.

**Alternatives**: только refresh каждый раз — упираемся в лимит 50 000/сутки и латентность; только память — после рестарта лишний refresh.

## R4. Single-flight и конкурентность

**Decision**: `Map<slug, Promise<string>>` в провайдере; при провале промис удаляется; `invalidate(slug)` чистит все слои (для 401-ретрая).

**Rationale**: 379 тулзов в MCP могут прийти параллельно; AUTH_REPLICATION требует не более одного refresh на аккаунт.

## R5. Ошибка «нужна переавторизация»

**Decision**: класс `AccountAuthError` (slug, reason, `kind: 'reauth' | 'unknownAccount' | 'dbUnavailable'`). `invalid_grant` → `markReauth` + `kind:'reauth'`; текст для пользователя: «аккаунт <slug>: требуется переавторизация в ebay_messaging». Маппинг в `formatToolFailure` (`runtime.ts`).

**Rationale**: FR-006/FR-007, и существующий `formatToolFailure` уже отдаёт `{error,status,details}` — статус 409 по аналогии с ebay_messaging.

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

**Decision**: `getEbayConfigForAccount(account, registry)`: `marketplaceId` из `platform.marketplace` (с нормализацией), `contentLanguage` из `platform.lang` (`fr` → `fr-FR` и т.п.), client_id/secret/риски/подписи — из env. Глобальный `getEbayConfig()` остаётся фолбэком.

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
- Удалить: `ebay_set_user_tokens`, `ebay_set_user_tokens_with_expiry`, `ebay_exchange_authorization_code`, `ebay_get_oauth_url`, `ebay_clear_tokens`, `ebay_display_credentials`, `ebay_validate_token_expiry` (проверка истечения больше не нужна — каскад обновляет сам).
- Перевести: `ebay_get_token_status` → метаданные из провайдера по slug; `ebay_refresh_access_token` → принудительный `invalidate + get` по slug.
- Оставить без изменений: `ebay_convert_date_to_timestamp` (не про токены), `ebay_create_signing_key` (подписи, ставим в отдельную семью `signing`, если мешает).

**Rationale**: FR-011; согласовано с решением «запись токенов только через ebay_messaging».

## R12. Тесты

**Decision**: юнит-тесты без сети и БД:
- `crypto.spec` — фикстура конверта, сгенерированная независимым скриптом; неверный ключ → реason-ошибка без конверта; формат/версия.
- `tokenProvider.spec` — fake Db+Redis: каскад, margin 60s, single-flight (два параллельных вызова → один refresh), `invalid_grant` → флаг, ротация refresh.
- `registry.spec` — нормализация `EBAY_UK`, site id, ленивое кэширование api-инстансов.
- `runtime.spec` — routing по `account`, ошибка при неоднозначности, `ebay_use_account`.
- `httpTransport.spec` — `X-Ebay-Account` привязан к сессии, чужой аккаунт в последующем запросе не утекает.

Интеграция с реальной БД — `tests/integration/accounts/` под энвым флагом (`EBAY_MCP_LIVE_DB=1`), в CI пропускается.

## R13. Открытые риски

1. `depotop` и `depotop-fr` делят `ebay.fr` — маршрутизация строго по slug, никогда по домену. ✅ решено в R8/R9.
2. Если ebay_messaging одновременно обновляет `access_token` — оба значения валидны; последняя запись побеждает. Приемлемо.
3. Удаление тулзов ломает скилл-подсказки в `src/cli/skills/content.ts` — нужно вычистить упоминания.
4. `update-notifier`-версия и README описывают `.env`-флоу — обновить README в рамках фичи не обязательно (out of scope), но `.env.example` дополнить переменными БД.
