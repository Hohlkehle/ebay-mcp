# Tasks: DB-backed multi-account eBay credentials

**Input**: Design documents from `/specs/001-db-accounts/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: да — plan.md §R12 требует юнит-тесты критпутей и интеграционный routing-тест.

**Organization**: задачи сгруппированы по user stories; US1 и US2 — P1 (MVP вместе), US3/US4 — P2.

## Format: `[ID] [P?] [Story] Description`

---

## Phase 1: Setup (Shared Infrastructure)

- [x] T001 `pnpm install` в корне репозитория; зафиксировать зелёную базовую линию
- [x] T002 Добавить зависимости `mysql2@^3` и `ioredis@^5` в `package.json`
- [x] T003 [P] Создать скелет `src/accounts/`
- [x] T004 [P] Добавить переменные БД/Redis в `.env.example`

---

## Phase 2: Foundational (Blocking Prerequisites)

- [x] T005 `src/accounts/types.ts` — `AccountInfo`, `AccountTokenStatus`, `AccountAuthError`
- [x] T006 `src/accounts/marketplace.ts` — нормализация `EBAY_UK`→`EBAY_GB`, `lang`→`Content-Language`, Trading site id
- [x] T007 `src/accounts/db.ts` — `mysql2/promise` пул, UTC-пин, SELECT-only запросы (accounts+platforms, tokens, token row)
- [x] T008 `src/accounts/redisCache.ts` — `ioredis`, ключи `ebay:tokens:<slug>`, no-op без `REDIS_HOST`
- [x] T009 `src/shared/environment.ts` — `getDbSettings()`, `getRedisSettings()`, `isAccountDbMode()`, `getDefaultAccountSlug()`
- [x] T010 [P] `tests/unit/accounts/registry.test.ts` — marketplace/lang/site id, маршрутизация, токен-состояние

**Checkpoint**: справочники и доступ к БД готовы.

---

## Phase 3: User Story 1 — Read-only tool call against a chosen account (P1) 🎯 MVP

**Goal**: готовый access-токен читается из БД, вызов идёт на выбранный аккаунт; MCP ничего не выпускает и не пишет.

**Independent Test**: с БД и одним подключённым аккаунтом `ebay_get_orders {"account":"depotop"}` отдаёт данные eBay; `fetch` к token-эндпоинту не вызывается.

### Tests

- [x] T011 [P] [US1] `tests/unit/accounts/tokenProvider.test.ts` — каскад память→Redis→DB, запас 60 с, отсутствие fetch, отсутствие записи, `dbUnavailable`, статус без токен-материала

### Implementation

- [x] T012 [US1] `src/accounts/tokenProvider.ts` — `DbTokenProvider`: только чтение токена, `invalidate(slug)` для 401, `getStatus`
- [x] T013 [US1] `src/shared/ebay.ts` — `EbayConfig.accountSlug`, `tokenProvider`, `tradingSiteId`, `TokenProviderStatus`
- [x] T014 [US1] `src/auth/oauth.ts` — `EbayOAuthClient` использует инжектированный провайдер; `.env`-запись не выполняется
- [x] T015 [US1] `src/ebay-client/ebayApiClient.ts` — acquisition через провайдер, 401-ретрай → `invalidate` + повтор
- [x] T016 [US1] `src/accounts/registry.ts` — `AccountRegistry.load/get/apiFor`, per-account `EbayConfig`
- [x] T017 [US1] `src/server/runtime.ts` — обёртка shape полем `account`, вырез аргумента, выбор api через реестр
- [x] T018 [US1] `src/index.ts` / `src/server/httpTransport.ts` — инициализация реестра в DB-режиме

**Checkpoint**: US1 работает end-to-end (проверено живым прогоном).

---

## Phase 4: User Story 2 — Multiple accounts isolated per call (P1)

**Goal**: разные аккаунты в одном инстансе не смешивают marketplace, language и Trading site id.

- [x] T019 [P] [US2] `tests/unit/accounts/registry.test.ts` — два аккаунта на `ebay.fr`, per-account marketplace, ленивое кэширование api
- [x] T020 [P] [US2] `tests/unit/server/runtime.test.ts` — routing по `account`, `ebay_use_account`, ошибка неоднозначности
- [x] T021 [US2] `src/ebay-client/tradingApiClient.ts` — site id из `config.tradingSiteId`
- [x] T022 [US2] `src/accounts/registry.ts` — заполнять `marketplaceId`, `contentLanguage`, `tradingSiteId` из платформы
- [x] T023 [US2] `src/server/httpTransport.ts` — `X-Ebay-Account` привязывает аккаунт к MCP-сессии
- [x] T024 [US2] `src/accounts/registry.ts` — приоритет дефолта: explicit → session → env → единственный → ошибка

**Checkpoint**: US1+US2 = MVP.

---

## Phase 5: User Story 3 — Visible re-authorization state (P2)

**Goal**: отсутствие валидного access-токена даёт внятную 409-ошибку и видимый статус.

- [x] T025 [P] [US3] `tests/unit/accounts/tokenProvider.test.ts` — истёкший/отсутствующий токен → `reauth`; статус без токен-материала
- [x] T026 [US3] `src/accounts/tokenProvider.ts` — типизированные `reauth` / `dbUnavailable` без обращения к eBay
- [x] T027 [US3] `src/server/runtime.ts` — маппинг `AccountAuthError` в `{error,status,details}`: 409/404/503/400
- [x] T028 [US3] `src/accounts/registry.ts` — `statusOf(slug)`; `connected`/`needsReauth` из данных БД

---

## Phase 6: User Story 4 — Shared DB, no writes anywhere (P2)

**Goal**: никакой записи ни в `.env`, ни в БД; никакого consent и поллинга relay.

- [x] T029 [P] [US4] `tests/unit/accounts/tokenProvider.test.ts` — у стор-дубля нет методов записи; `fetch` не вызывается
- [x] T030 [US4] `src/auth/tokenManagementTools.ts` — удалены 7 тулзов, `ebay_get_token_status` и `ebay_refresh_access_token` перечитают БД
- [x] T031 [US4] `src/accounts/accountTools.ts` — `ebay_list_accounts`, `ebay_account_status`, `ebay_use_account`
- [x] T032 [US4] `src/server/runtime.ts` — в DB-режиме `DotEnvCredentialStore` не используется
- [x] T033 [US4] `src/cli/setupValidator.ts` — убраны упоминания удалённых тулзов

---

## Phase 7: Polish & Cross-Cutting

- [x] T034 `pnpm lint` — ошибок нет (остались только warnings предсуществующего baseline)
- [x] T035 Прогон `tsc`, unit-тестов и `pnpm build`
- [x] T036 Живой прогон на БД: 5 аккаунтов, `.env` и БД не изменились
- [x] T037 Push ветки `001-db-accounts` в `origin` (форк)

---

## Status (2026-12-04, финальная версия)

Реализация соответствует read-only модели: MCP-сервер только читает `accounts`/`platforms`/`ebay_tokens`
и `ebay:tokens:<slug>` в Redis, никогда не обращается к token-эндпоинту eBay и не делает ни одной записи.
Авторизацией (consent, refresh, `reauth_failed`) владеет ebay_messaging.

Живой прогон: DB-режим загрузил 5 аккаунтов, `ebay_get_inventory_items` вернул данные для всех
пяти слагов, запрос без `account` дал ошибку 400 со списком аккаунтов, `.env` ebay_messaging
не изменился.

Не сделано намеренно:
- справочник аккаунтов читается один раз при старте (новый аккаунт в БД виден после рестарта);
- live-проверка HTTP-транспорта (`X-Ebay-Account`) — код покрыт юнит-тестом routing, живой прогон не делался;
- сценарий «нет валидного токена» на живой БД не воспроизводился (требует вмешательства в данные).
