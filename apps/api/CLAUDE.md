# API (NestJS 11)

The product rules are in the root CLAUDE.md ("Product decisions"). Every route lives under `/api` (`setGlobalPrefix`). Manual requests: `requests.http`.

## Structure

- One feature module per folder (`src/<feature>/<feature>.module.ts`, `.controller.ts`, `.service.ts`), registered in `AppModule.imports`. Controllers stay thin and delegate to a service.
- Request bodies: a Zod schema in `@family/shared` and `@ZodBody(schema)` (`src/common/zod-body.decorator.ts`), which validates, normalizes (a lowercased email) and describes the body in Swagger. A 400 has `errors` by field. No class-validator or DTO classes.
- Never return DB rows: map them to a shared response type (`toPublicUser`, `toCardInfo`), so a new column such as `password_hash` can't leak.
- `experimentalDecorators` and `emitDecoratorMetadata` are on (Nest DI needs them); `reflect-metadata` is imported first in `main.ts`.
- Modules that own connections close them in `onApplicationShutdown` (`DbModule` the pg pool, `RedisModule` the Redis client). Redis is one client (`REDIS` token) with `lazyConnect` and `maxRetriesPerRequest: 1`, so the API stays up without Redis and a command fails fast. The Socket.IO adapter has two connections of its own (`src/realtime/redis-adapter.ts`).
- `GET /api/health` checks Postgres and Redis in parallel and never throws: a failed one is `'down'`, the status `'degraded'`.

## Database (Drizzle)

- `src/db/schema.ts` is the source of truth: snake_case in SQL, camelCase in TypeScript. `DB` token: `@Inject(DB) private readonly db: Database`.
- Migrations: change the schema → `pnpm db:generate --name <what>` → read the SQL in `drizzle/` → `pnpm db:migrate`. Commit them; never edit them by hand.
- Unique conflicts: insert and catch `23505`, don't check then insert. Use `src/common/pg-errors.ts` (`pgError`, `isUniqueViolation(err, constraint?)`; the code is on `err.cause` of Drizzle's `DrizzleQueryError`). Match the constraint name when a table has several. Never log a `DrizzleQueryError` message: it contains the query params (password hashes).
- Related reads that must agree (a board's columns and cards, a family's `myRole` and members) run in one `REPEATABLE READ READ ONLY` transaction, so they share one snapshot.
- Times of tokens and invites are set and compared in SQL with `now()`, never with `Date.now()` (Postgres in Docker drifts from the host clock). Lifetimes are added in hours (`make_interval(hours => …)`): SQL days are calendar days. `updatedAt` is `sql\`now()\`` too.
- The order of columns and cards is a fractional-indexing key in `position`, a `text COLLATE "C"` column (a Drizzle `customType`), so Postgres sorts keys byte by byte as JavaScript does. Our Alpine image would hide a missing `COLLATE "C"`; a glibc or ICU database would not.

## Text and limits (Zod in shared)

- Build text fields with `requiredText(what, max, emptyMessage)` (at least one visible character: `trim()` keeps U+200B) or `freeText(what, max)` (`packages/shared/src/text.ts`). Both reject control characters other than tab and line breaks (Postgres can't store U+0000 in `text`: a 500).
- Every string a client sends needs a `.max()` (emails 254: a longer one overflows the unique index). Every rule stops at its first failure (`abort: true`), so a field gets one message. Due dates are ISO days (`2026-11-30`) within `DUE_DATE_MIN`–`DUE_DATE_MAX` (2000–2099; Zod accepts the year 0000, Postgres doesn't).
- Until the first release rules can get stricter freely; after it, a stricter rule must not lock out data saved before it.

## Swagger (`src/swagger/`)

- UI at `/api/docs`, the document at `/api/docs-json`, only when `NODE_ENV=development`.
- Every route gets `@ApiDoc({ summary, status, returns, errors })` and every controller `@ApiTags(...)`. `status` must match what the route really answers. A new response schema must be added to `NAMES` in `openapi-schemas.ts` (the API fails at startup otherwise). A 409 with its own body (`CardConflict`) goes into `errorBodies`. Don't list 401 for protected routes: it is added to every route without `@Public()`.
- Write a field's meaning with `.describe()` in shared: it shows in Swagger.

## Auth and sessions (`src/auth/`)

- `JwtAuthGuard` is global: **every route requires a Bearer access token unless marked `@Public()`**. Get the caller with `@CurrentUser() user: AuthUser` (only `{ id }`).
- Access token: HS256, 15 min, `{ sub }`, never stored. Refresh token: 32 random bytes in an httpOnly `refresh_token` cookie (`SameSite=Strict`, `path=/api/auth`, `Max-Age`), stored as SHA-256 (`src/common/tokens.ts`), rotated on every `/auth/refresh`. `Secure` everywhere but development (`secureCookies`).
- A revoked token reused more than 10 s after revocation revokes all the user's tokens (theft); within 10 s its 401 carries `reason: 'rotated'` (`REFRESH_ROTATED`) so the client asks again: two tabs share one cookie. `/auth/refresh` doesn't clear the cookie on 401, on purpose.
- Every transaction that touches an account's sessions locks its `users` row first (`lockAccount`, `src/users/account-lock.ts`): refresh and PIN login `FOR KEY SHARE`, a new PIN and deleting a child account `FOR UPDATE`. One order for everyone, so a new PIN can't miss a session being started, and nothing deadlocks. Verify a PIN with argon2 before the transaction, never while holding the lock.
- Users can be deleted while their access token lives on: `requireAdultAccount` and the foreign key checks to `users` (`isDeletedUser`) answer 401 instead of a 500.
- Login attempts (`login-limiter.ts`): Redis keys `login:email:<email>` (unknown emails count too) and `login:pin:<userId>`, `INCR` with `EXPIRE … NX` in one `MULTI` before the password check, so parallel attempts can't slip past the count; success `DEL`s the key; 429 with `Retry-After`. Redis down → 503 (fail closed). A PIN attempt counts only on a device of the child's own family. Locked out while testing: `docker compose exec redis redis-cli DEL login:email:<email>`.

## Access (`src/access/`)

- What each role may do is `PERMISSIONS` in `packages/shared/src/permissions.ts` (action → role → `all` / `own` / `none`, plus the 403 message); the web app hides controls with the same table.
- Every route that takes a family, board, column or card id gets `@Requires(action, 'cardId')`. `AccessGuard` checks: the id is a UUID (400), the item exists and the caller is in its family (404 for both, so ids can't be probed), the role allows it, and for `own` the card is the caller's (403). The controller takes the item with `@Resource('card')` and passes it to the service; services never check access again. Route ids therefore have no `@Param`. Other ids use `uuidParam(...)` (`src/common/uuid-param.ts`).
- Always take `familyId` from the URL; never derive "the user's family" from the user.
- A child's or guest's write to a card repeats the `own` condition in its `WHERE` (`stillAllowed`), since a parent may reassign the card meanwhile; nothing matched → 409 "The board has changed, reload it".
- Rights are checked when a request starts: a request that passed the guard before a role change finishes with the old rights (accepted). Close a race only where it would leave something that keeps working or breaks a data rule afterwards; don't add membership locks to every write.

## Members, invites, devices (`src/families/`, `src/invites/`, `src/devices/`)

- Every change to a family's members (role, removal, leaving, accepting an invite, creating an invite or a device) first takes `lockFamily` / `lockFamilyAs` (`membership-locks.ts`, `FOR NO KEY UPDATE` on the family row) and checks the caller's role again under it: otherwise two parents stepping down at once leave none (write skew). Lock the family before its invites: the cascade of the last member's delete takes them in that order.
- A card's assignee is checked under `lockMember` (`FOR KEY SHARE` on the membership row) in the same transaction as the write, so a removal waits and then clears the new assignment too.
- A family can disappear between the access check and an insert (its last member left): turn that foreign key violation into a 404 (`BOARD_FAMILY_FK`), not a 500.
- Invites: the token is shown once (only its SHA-256 is stored); every token that doesn't work gets the same 404. Accepting is one conditional `UPDATE … WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING`, then the member insert; already a member → 409, and the rollback keeps the invite unused.
- A child account is a `users` row with `pin_hash` and no email (CHECK `users_adult_or_child`; the API shows it as `email: null`). A new PIN deletes the child's refresh tokens (deletes, not revokes: a revoked one reused later would count as theft) and clears the failed attempts.
- A trusted device is the httpOnly `family_device` cookie (path `/api/auth`, a year, renewed by every PIN login; `device-cookie.ts`). A wrong PIN, another family's child and an adult's id all get the same 401 "Wrong PIN", checked against a dummy hash too.

## Boards, columns, cards (`src/boards/`)

- One board is addressed without its family (`/boards/:id`, `/columns/:id`, `/cards/:id`). A card has no `board_id`: its board is its column's.
- Moving: the client sends where (`{ columnId, afterCardId }`, `{ afterColumnId }`), never a key. An `after…` id not in the target → 409 "The board has changed"; a column of another board → 404. Keys are written through `withPositionRetry` (`positions.ts`: on `23505` read the neighbors again, 3 attempts, then 409). If two lookups run in parallel, use `Promise.allSettled` and report errors in a fixed order.
- Deleting a column locks its row (`FOR UPDATE`) before counting its cards, so a card inserted meanwhile is never deleted by the cascade.
- `PATCH /cards/:id` changes only the sent fields (`null` clears assignee or due date). `version` is required and checked in the same `UPDATE … SET version = version + 1 WHERE … AND version = $v` (a separate check would let two edits on one version both pass). When nothing matched, the card is read again in the same transaction: gone (404, or 409 "The board has changed" for a child or guest) or 409 `CardConflict` with the card. Every other write of a card's content raises the version too (`MembersService` clearing the assignee).

## Real-time (`src/realtime/`)

- Socket.IO at `/api/socket.io`; a socket connects with an access token and is disconnected when it expires. Rooms `user:<id>` and `family:<id>`. The middleware's errors reach the client: never pass a driver's message.
- Every route that changes what members see gets `@Broadcast([...kinds])` next to `@Requires`, and a line in the table of `test/realtime.test.ts`. Its interceptor sends after the handler succeeds (committed); a mistake in it is logged, not thrown (a 500 would make the client repeat a committed change). The tab named in `X-Socket-Id` is left out.
- Services change rooms after their commit: `joinFamily`, `leaveFamily` (the event before the answer), `disconnectUser` (a new PIN, a removed child, theft). `syncRooms` repairs what changed during the handshake; read its comments before changing it.
- Several API processes are one Socket.IO server through `@socket.io/redis-adapter` (`redis-adapter.ts`): an event to a room reaches the sockets of every process. Room changes are made in this process at once (`server.local`) and only signalled to the others (`serverSideEmit`: `memberships`, `disconnectUser`), which read the memberships from the database (`syncRooms`), so signals that arrive out of order can't leave a socket in the wrong rooms. Never use the adapter's own `socketsJoin` / `socketsLeave` / `disconnectSockets` across processes: they go through Redis even for this process, and do nothing while Redis is down.
- Processes on one Redis database are one cluster (channel prefix `socket.io-db<N>`; pub/sub ignores the database number) and must share Postgres. The adapter never waits for the commands it sends: `ignoreRejections` puts a `catch` on `publish` and on the subscription commands, or a lost Redis would stop Node with an unhandled rejection. While Redis is down a process still reaches its own sockets; when its subscription comes back it disconnects them, and the clients read everything again.
- Accepted limits: `disconnectUser` misses a socket still in its handshake, and an access token can connect again until it expires (as it can still call the API); children and guests hear `invites` and `devices` events though they can't read those lists (an event carries no data); a person removed through another process may hear the family's next event before that process has read the memberships; a tab that leaves a family right after the same person's other change may hear "members" about it from another process (a 404 flash); if only one process loses Redis, the others' sockets miss its events until they reconnect (one local Redis can't show it; check before stage 7).

## Integration tests (`test/`, Vitest)

- Black-box: `pnpm test:api` builds the API and `global-setup.ts` runs it as a process on port 3002 with `NODE_ENV=test`, a fresh database `family_kanban_test` (migrations applied) and Redis database 1 (flushed). Tests send HTTP requests and never import the API's code (Vitest's esbuild emits no decorator metadata). The API's output is in `test-results/api.log`: look there for a 500's stack trace. `pnpm --filter @family/api test` alone uses the existing `dist/`.
- `vite` is a devDependency only as Vitest's peer, pinned to the web app's version (otherwise pnpm installs Vite 8 and its native rolldown, which Smart App Control may block).
- Helpers (`test/helpers.ts`): `call(method, path, { token, body, cookies, base, socketId })` returns `{ status, body, headers, cookies }` (Node's fetch keeps no cookies); `expectStatus`, `fieldErrors`, `statusAndMessage`; `register`, `boardSetup`, `joinFamily`, `createChild`, `trustDevice`, `pinLogin`, `childSession`. Sockets (`test/sockets.ts`): `listen`, `refusal`, `signToken`, `closeAll`. Every test makes its own users, so files run in parallel.
- What goes where: requests the web app never makes (validation, outsiders, roles) are tested here, not in Playwright. A new route with an id goes into `routes()` in `access.test.ts`; a parents-only route into `parentRoutes` in `roles.test.ts`; a route with `@Broadcast` into the table of `realtime.test.ts`.
- Race tests repeat their requests in several families at once (`ROUNDS`) and accept every outcome a correct order could give. Check the body of an accepted error too, not only its status. Many races have windows of a millisecond that HTTP rarely hits: such tests state the contract, and the locks were checked by reasoning and by hand.
- Realtime tests prove a socket heard nothing with a marker (a change in its own second family after the requests), never with a timeout.
- `cluster.test.ts` starts a second API process on port 3004 (same databases; log `test-results/api-3004.log`): sockets connect to it, requests go to the shared one. A change of rooms there comes a moment after the answer, so those tests repeat their check until it holds (`until`). Markers and `ear(user, { origin })` are in `test/sockets.ts`.
- A lost Redis (503, and the adapter's publishes) is checked by hand (see `verify-step`).
