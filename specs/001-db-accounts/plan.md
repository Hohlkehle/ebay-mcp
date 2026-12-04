# Implementation Plan: DB-backed multi-account eBay credentials

**Branch**: `001-db-accounts` | **Date**: 2026-12-04 | **Spec**: [spec.md](./spec.md)

**Input**: Feature specification from `/specs/001-db-accounts/spec.md`

## Summary

Заменить `.env`-источник токенов на общую БД ebay_messaging (`accounts` / `platforms` / `ebay_tokens`) и сделать один инстанс MCP multi-account. Технически: новый слой `src/accounts/` (пул MySQL, расшифровка AES-256-GCM, провайдер токена с Redis-кэшем и DB-зеркалом, реестр аккаунтов), точка маршрутизации в `registerTool` (`src/server/runtime.ts`) по опциональному аргументу `account`, конфиг eBay на аккаунт вместо глобального `getEbayConfig()`, удаление тулзов, пишущих токены.

## Technical Context

**Language/Version**: TypeScript 5.9, ESM, Node >= 24

**Primary Dependencies**: `@modelcontextprotocol/sdk` 1.32.1, `effect` 3.21, `zod` 3.25, `express` 5; добавляются `mysql2` (пул, подготовленные запросы), `ioredis` (кэш токенов). Никакого ORM — три простых запроса.

**Storage**: MariaDB ebay_messaging (только существующие таблицы; новые не создаются, схема не мигрируется) + Redis (ключи `ebay:tokens:<slug>` в формате ebay_messaging).

**Testing**: vitest (`tests/unit`, `tests/integration`), существующие хелперы `mockHttp`, `mockTokenStorage`; новые фейки: fake MySQL-репозиторий, fake Redis, фикстуры конвертов AES-256-GCM.

**Target Platform**: Node CLI (stdio transport) и HTTP transport (Express, streamable MCP).

**Project Type**: single project — MCP-сервер (библиотека тулзов + два транспорта).

**Performance Goals**: добавленный overhead на вызов — один запрос в БД (или ноль при горячем кэше); refresh не чаще, чем раз в ~2 ч на аккаунт; параллельные вызовы одного аккаунта не делают больше одного refresh.

**Constraints**: токен-материал не попадает в логи/ответы; UTC-сессия БД; при недоступности БД сервер стартует, но вызовы отвечают внятной ошибкой; `.env`-режим остаётся рабочим фолбэком, когда БД не сконфигурирована.

**Scale/Scope**: 5 аккаунтов (расширяемо), 4 платформы, 379 тулзов без изменения контрактов, ~12 новых/изменённых файлов.

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

Конституция проекта — незаполненный шаблон (`.specify/memory/constitution.md`, все принципы — плейсхолдеры), поэтому формальных гейтов нет. Применяются правила по умолчанию из CLAUDE.md пользователя и репозитория:

| Проверка | Статус |
|---|---|
| Минимальный дифф, без новых архитектурных слоёв сверх необходимого | PASS — один новый модуль `src/accounts/`, БД-слой без ORM |
| Не менять чужую БД (ebay_messaging) | PASS — только чтение справочников + три колонки `ebay_tokens` |
| Не ломать существующих пользователей `.env` | PASS — фолбэк-режим (FR-014) |
| Секреты не логируются | PASS — маскирование в существующем logger + маска в статусах |
| Покрытие тестами критичных путей | PASS — crypto-паритет, каскад токена, reauth, маршрутизация |

## Project Structure

### Documentation (this feature)

```text
specs/001-db-accounts/
├── plan.md              # This file
├── research.md          # Phase 0 output
├── data-model.md        # Phase 1 output
├── quickstart.md        # Phase 1 output
├── contracts/           # Phase 1 output
│   └── mcp-tools.md
└── tasks.md             # Phase 2 output (/speckit-tasks)
```

### Source Code (repository root)

```text
src/
├── accounts/                     # NEW — DB-backed credentials layer
│   ├── db.ts                     # mysql2 pool, UTC pin, read/update queries
│   ├── crypto.ts                 # AES-256-GCM decrypt/encrypt (v1 envelope)
│   ├── redisCache.ts             # ioredis client, ebay:tokens:<slug> keys
│   ├── tokenProvider.ts          # getAccessToken cascade + single-flight + reauth
│   ├── registry.ts               # accounts+platforms load, per-account EbayConfig
│   ├── marketplace.ts            # platform domain/marketplace normalization
│   ├── accountTools.ts           # ebay_list_accounts / ebay_account_status / ebay_use_account
│   └── types.ts                  # AccountInfo, TokenStatusMetadata, AccountAuthError
├── auth/
│   ├── oauth.ts                  # MODIFIED — optional injected TokenProvider
│   ├── credentialSession.ts      # unchanged (DotEnvCredentialStore stays as fallback)
│   └── tokenManagementTools.ts   # MODIFIED — remove token-writing tools
├── server/
│   ├── runtime.ts                # MODIFIED — per-call account routing in registerTool
│   └── httpTransport.ts          # MODIFIED — session default account from header
├── ebay-apis/ebaySellerApi.ts    # MODIFIED — lazy per-account instances
├── ebay-client/
│   ├── ebayApiClient.ts          # MODIFIED — provider-driven token acquisition
│   └── tradingApiClient.ts       # MODIFIED — site id from account config
├── shared/
│   ├── ebay.ts                   # MODIFIED — EbayConfig.accountSlug/credentials
│   ├── environment.ts            # MODIFIED — getEbayConfigForAccount, DB env validation
│   └── toolFamilies.ts           # MODIFIED — include account tools in token-management family
└── tool-registry/
    └── toolCategories.ts         # MODIFIED — register accountTools

tests/
├── unit/accounts/                # crypto parity, marketplace normalization, cascade
├── unit/auth/                    # oauth provider integration
└── integration/server/           # account routing over stdio and HTTP
```

**Structure Decision**: single project, расширение существующего `src/` новым вертикальным модулем `src/accounts/`. Никаких новых пакетов/воркспейсов.

## Phase 0: Research (см. research.md)

Ключевые решения:
1. `mysql2/promise` + `ioredis` (совпадает со стеком ebay_messaging, минимальный объём).
2. Маршрутизация `account` — единая точка обёртки в `registerTool`, shape тулзов не меняются вручную.
3. Сессионный дефолт: заголовок `X-Ebay-Account` при `initialize` (HTTP), `ebay_use_account` (оба транспорта), env-фолбэк.
4. `EBAY_UK` → `EBAY_GB` нормализуется на нашей стороне.
5. Redis — ускоряющий слой; источник истины БД.
6. `.env`-режим сохраняется, если `DB_HOST`/`DB_NAME` не заданы.

## Phase 1: Design (см. data-model.md, contracts/, quickstart.md)

- Data model: Account, Platform, TokenRecord, AccountSession; матрица доступа к БД (read/write).
- Contracts: MCP tool contract (новый `account` параметр, 3 новых тулза, удалённые тулзы), HTTP header contract, статус-контракт.
- Quickstart: сценарии проверки на реальной БД и без неё.

## Complexity Tracking

> Нарушений конституции нет. Две точки, требующие обоснования:

| Решение | Почему нужно | Почему проще не выйдет |
|---|---|---|
| Второй источник конфигурации (per-account `EbayConfig`) | Рынок и язык принадлежат платформе аккаунта, глобальный env неверен для DE/IT/UK | Глобальный env даст `EBAY_US`-заголовки всем аккаунтам и сломает Trading site id |
| Инъекция `TokenProvider` в `EbayOAuthClient` | Точка получения токена одна, но источников два (БД/`.env`) | Дублировать `EbayOAuthClient` = копия 670 строк и расхождение в ретраях |
