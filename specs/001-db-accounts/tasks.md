---

description: "Task list for DB-backed multi-account credentials"
---

# Tasks: DB-backed multi-account eBay credentials

**Input**: Design documents from `/specs/001-db-accounts/`

**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/

**Tests**: да — plan.md §R12 требует юнит-тесты критпутей и интеграционный routing-тест.

**Organization**: задачи сгруппированы по user stories; US1 и US2 — P1 (MVP вместе), US3/US4 — P2.

## Format: `[ID] [P?] [Story] Description`

---

## Phase 1: Setup (Shared Infrastructure)

- [ ] T001 `pnpm install` в корне репозитория; зафиксировать зелёную базовую линию (Node 24+, `pnpm dev --help`, `pnpm test`, `pnpm typecheck`)
- [ ] T002 Добавить зависимости `mysql2@^3` и `ioredis@^5` в `package.json`
- [ ] T003 [P] Создать скелет `src/accounts/` (пустые файлы с экспортами по плану: `db.ts`, `crypto.ts`, `redisCache.ts`, `tokenProvider.ts`, `registry.ts`, `marketplace.ts`, `accountTools.ts`, `types.ts`)
- [ ] T004 [P] Добавить переменные БД/Redis в `.env.example` по contracts/mcp-tools.md §C6 с комментарием про `.env`-фолбэк

---

## Phase 2: Foundational (Blocking Prerequisites)

**⚠️ CRITICAL**: Ни одна user story не начинается до завершения этой фазы.

- [ ] T005 `src/accounts/types.ts` — `AccountInfo`, `AccountTokenStatus`, `AccountAuthError` (kind-union), `EbayAccountSlug`
- [ ] T006 `src/accounts/crypto.ts` — AES-256-GCM decrypt/encrypt конверта `v1:iv:tag:ct`, валидация `SECRETS_MASTER_KEY` (32 байта), ошибки без утечки конверта
- [ ] T007 `src/accounts/marketplace.ts` — нормализация `EBAY_UK`→`EBAY_GB`, `lang`→`Content-Language`, вычисление Trading site id через существующую таблицу
- [ ] T008 `src/accounts/db.ts` — `mysql2/promise` пул, `SET time_zone='+00:00'` на соединение, ровно запросы из research.md §R1 (read accounts+platforms, read tokens, update mirror/reauth, update rotated refresh, insert on rotation)
- [ ] T009 `src/accounts/redisCache.ts` — `ioredis`, ключи `ebay:tokens:<slug>`, формат `{accessToken,expiresAtMs}`, TTL-расчёт ebay_messaging, no-op при отсутствии `REDIS_HOST`, ошибки не валят запрос
- [x] T010 `src/shared/environment.ts` — `getDbConfig()`, `getRedisConfig()`, валидация DB-режима (наличие `SECRETS_MASTER_KEY`, `DB_*`), предупреждение при `.env`-фолбэке
- [x] T011 [P] `tests/unit/accounts/crypto.spec.ts` — фикстура конверта, паритет, неверный ключ, кривой формат/версия
- [x] T012 [P] `tests/unit/accounts/marketplace.spec.ts` — UK→GB, lang→header, site id для FR/DE/IT/GB

**Checkpoint**: крипто/справочники/доступ к БД готовы; можно строить провайдер и реестр.

---

## Phase 3: User Story 1 — Read-only tool call against a chosen account (P1) 🎯 MVP

**Goal**: токен приходит из БД, вызов идёт на выбранный аккаунт; `.env` не участвует в выборе токена.

**Independent Test**: с БД и одним подключённым аккаунтом `ebay_get_orders {"account":"depotop"}` отдаёт данные eBay без `.env`-токенов.

### Tests

- [x] T013 [P] [US1] `tests/unit/accounts/tokenProvider.spec.ts` — каскад память→Redis→DB→refresh, запас 60 с, single-flight, `invalid_grant` → `reauth_failed`, ротация refresh
- [ ] T014 [P] [US1] `tests/integration/server/accountRouting.spec.ts` — `account` доходит до выбора api, неизвестный slug → 404-подобная ошибка

### Implementation

- [x] T015 [US1] `src/accounts/tokenProvider.ts` — `DbTokenProvider`: `getAccessToken(slug)`, `invalidate(slug)`, single-flight, persist во все слои, `AccountAuthError`
- [x] T016 [US1] `src/shared/ebay.ts` — расширить `EbayConfig`: `accountSlug?`, `tokenProvider?`, `tradingSiteId?`
- [x] T017 [US1] `src/auth/oauth.ts` — `EbayOAuthClient` использует инжектированный `tokenProvider` вместо `.env`-пути; `DotEnvCredentialStore` остаётся дефолтом
- [x] T018 [US1] `src/ebay-client/ebayApiClient.ts` — acquisition через провайдер, 401-ретрай → `invalidate` + повтор; не ретраить `kind:'reauth'`
- [x] T019 [US1] `src/accounts/registry.ts` — `AccountRegistry.load()`, `getAccount`, `apiFor(slug)` с ленивым кэшем `EbaySellerApi`, `getEbayConfigForAccount()`
- [x] T020 [US1] `src/server/runtime.ts` — в `registerTool` обернуть shape полем `account`, вырезать его, выбрать api через реестр; без DB-режима — текущее поведение
- [x] T021 [US1] `src/index.ts` — инициализация реестра перед стартом, лог загруженных аккаунтов, отказ при `missingKey`

**Checkpoint**: US1 работает end-to-end. Проверить по quickstart §3–5 (без HTTPS-части).

---

## Phase 4: User Story 2 — Multiple accounts isolated per call (P1)

**Goal**: разные аккаунты в одном инстансе не смешивают marketplace, language и Trading site id.

**Independent Test**: два вызова подряд с разными `account` несут разные `X-EBAY-C-MARKETPLACE-ID`; Trading-вызов DE-аккаунта идёт на немецкий site id.

### Tests

- [x] T022 [P] [US2] `tests/unit/accounts/registry.spec.ts` — два аккаунта на `ebay.fr`, per-account marketplace, ленивое кэширование api
- [x] T023 [P] [US2] `tests/integration/server/accountIsolation.spec.ts` — заголовки двух аккаунтов не пересекаются

### Implementation

- [x] T024 [US2] `src/ebay-client/tradingApiClient.ts` — site id из `config.tradingSiteId`, не из глобального env
- [x] T025 [US2] `src/accounts/registry.ts` — заполнять `marketplaceId`, `contentLanguage`, `tradingSiteId` из платформы; fallback на env только в `.env`-режиме
- [x] T026 [US2] `src/server/httpTransport.ts` — `X-Ebay-Account` в `initialize` привязывает аккаунт к MCP-сессии (400 `unknown_account`), не влияет на другие сессии
- [x] T027 [US2] `src/accounts/registry.ts` — дефолт сессии: `account arg → session → EBAY_MCP_DEFAULT_ACCOUNT → единственный аккаунт → ошибка`

**Checkpoint**: US1+US2 = MVP; можно показать оператору.

---

## Phase 5: User Story 3 — Visible re-authorization state (P2)

**Goal**: отозванный/нерасшифровываемый refresh даёт внятную 409-ошибку и видимый статус, переживающий рестарт.

**Independent Test**: подменить refresh на битый конверт → ошибка reauth, `ebay_account_status.needsReauth=true` до и после рестарта.

### Tests

- [x] T028 [P] [US3] `tests/unit/accounts/reauth.spec.ts` — `invalid_grant` и недешифруемый refresh → флаг + ошибка; статус без токен-материала; успешный refresh сбрасывает флаг

### Implementation

- [x] T029 [US3] `src/accounts/tokenProvider.ts` — `markReauth`, недешифруемый refresh → `kind:'reauth'`, `kind:'dbUnavailable'` при падении БД
- [x] T030 [US3] `src/server/runtime.ts` — маппинг `AccountAuthError` в `{error,status,details}`: 409/404/503/400
- [x] T031 [US3] `src/accounts/registry.ts` — `statusOf(slug)`: каскад metadata без токенов (`valid/needsReauth/accessExpiresAt/source`)

**Checkpoint**: US3 независимо проверяем; статусные тулзы пока не нужны.

---

## Phase 6: User Story 4 — Shared DB, no credential writes (P2)

**Goal**: никакой записи токенов в `.env`, consent и поллинга relay.

### Independent Test**: после refresh `.env` не изменился, новых `processed_at` в `oauth_relay_callbacks` нет, тулзов записи токенов нет в `tools/list`.

### Tests

- [x] T032 [P] [US4] `tests/unit/auth/tokenTools.spec.ts` — удалённые тулзы отсутствуют в реестре; `ebay_get_token_status`/`ebay_refresh_access_token` используют провайдер

### Implementation

- [x] T033 [US4] `src/auth/tokenManagementTools.ts` — удалить 7 тулзов, переписать 2 (см. contracts §C3–C4)
- [x] T034 [US4] `src/accounts/accountTools.ts` — `ebay_list_accounts`, `ebay_account_status`, `ebay_use_account`
- [x] T035 [US4] `src/tool-registry/toolCategories.ts` + `src/shared/toolFamilies.ts` — регистрация `accountTools` в семье `token-management`
- [x] T036 [US4] `src/server/runtime.ts` — в DB-режиме не вызывать `DotEnvCredentialStore` (провайдер инжектится всегда)
- [x] T037 [US4] `src/cli/skills/content.ts` — убрать упоминания удалённых тулзов

**Checkpoint**: все истории закрыты.

---

## Phase 7: Polish & Cross-Cutting

- [ ] T038 `src/accounts/db.ts` — кэш справочника аккаунтов с TTL (например, 60 с) либо явный `reload`, чтобы новый аккаунт в БД появлялся без рестарта
- [ ] T039 [P] `tests/helpers/mockTokenStorage.ts` — совместимость с новым провайдером, обновить существующие тесты
- [ ] T040 [P] Логи: единая точка с маской токена, `AccountAuthError` в stderr без конверта; прогон грепом по логу
- [ ] T041 Прогон `pnpm verify` (biome + typecheck + unit + build)
- [x] T042 Прогон quickstart.md §1–8 на живой БД; записать результат в PR-описание
- [x] T043 `pnpm build` и smoke `node build/index.js` в DB-режиме (stdio initialize + `ebay_list_accounts`)
- [x] T044 Commit на ветке `001-db-accounts`, push в `origin` (форк), upstream не трогать

---

## Dependencies & Execution Order

- Phase 1 → Phase 2 (блокирует всё).
- Phase 3 (US1): T015→T019→T020→T021; T016/T017/T018 можно параллельно после T015.
- Phase 4 (US2): T024/T025/T026/T027 после T019.
- Phase 5 (US3): T029 после T015; T030 после T020; T031 после T019.
- Phase 6 (US4): T033–T035 после T019/T020 (нужен реестр и routing).
- Phase 7 — после всех.

**Параллельно допустимо**: T011/T012, T013/T014, T022/T023, T028, T032, T039/T040 — разные файлы.

## Implementation Strategy

1. Setup + Foundational → зелёный typecheck.
2. US1 → quickstart §3–5 (in-process), MVP.
3. US2 → HTTP-сессия и изоляция.
4. US3 → reauth-сценарий.
5. US4 → чистка тулзов.
6. Polish → `pnpm verify`, quickstart полностью, commit.

## Notes

- Тесты без сети: fake MySQL (объект с методами из `db.ts`), fake Redis (Map), `nock` для token endpoint.
- Live-проверки (quickstart §5) — только вручную, не в CI.
- Не менять схему ebay_messaging; любая мысль о `ALTER TABLE` — стоп.


## Status (2026-12-04)

Закрыто: T001–T037, T042 (quickstart §1–5, §7), T043, T044.

Не закрыто намеренно / осталось:
- **T038** — справочник аккаунтов читается один раз при старте; новый аккаунт в БД появится после рестарта.
- **T039** — `tests/helpers/mockTokenStorage.ts` не менялся: существующие тесты проходят без правок.
- **T040** — ручного грепа логов не делал; отсутствие токена в сообщениях покрыто юнит-тестами (`crypto.test.ts`, `tokenProvider.test.ts`).
- **T041** — `pnpm verify` не проходит из-за предсуществующих ошибок `biome ci` (CRLF-форматирование по всему репо, 432 ошибки на чистом `main`); `tsc`, unit-тесты и `build` зелёные.
- **T042 §6/§8** — сценарий переавторизации на живой БД и HTTP-транспорт не прогонялись.

Живой прогон (2026-12-04): DB-режим загрузил 5 аккаунтов, `ebay_get_inventory_items` вернул
данные для всех пяти слагов, запрос без `account` дал ошибку 400 со списком аккаунтов,
`.env` ebay_messaging не изменился.
