# CLAUDE.md

Family kanban: a learning project for family time management on kanban boards, built in stages (roadmap in `plan.txt`). Each app has its own CLAUDE.md with its conventions: [apps/api](apps/api/CLAUDE.md), [apps/web](apps/web/CLAUDE.md), [apps/e2e](apps/e2e/CLAUDE.md). Read the one of every app a change touches before changing it.

## Status

- Stage 0 (foundation), 1 (users, families, invites, login), 2 (boards, columns, cards, drag and drop, Swagger), 3 (roles, members, child accounts, API tests) are done.
- Stage 4 (real-time) is in progress. Done: 1. Socket.IO gateway, a room per family; 2. the web socket client; 3. a `version` on cards with "Save mine" / "Take theirs".
- Next: 4. Redis adapter (several API processes). Note for it: the room updates of two changes can run in the opposite order of their commits (a removal and an accepted invite right after it, for the same person and family), leaving a connected socket outside the room of a family it is in until it reconnects. In one process that practically can't happen; through Redis pub/sub a delayed publish from one node can arrive after another node's.

## Product decisions

These are the rules of the app; the code and the tests follow them.

- **Families:** a person can be in several families. A family keeps at least one parent while anyone is in it: the last parent can't leave, be removed or change their role (409). The last member leaving deletes the family with its boards.
- **Roles** (per family): a parent may do everything. A child and a guest have the same rights: they see all the family's boards and create cards; they edit, move and delete only cards they created or that are assigned to them; they don't manage boards, columns, invites or members.
- **Leaving:** a person who leaves or is removed stops being the assignee of the family's cards (`created_by` stays). A parent who stops being one (removed, left, made a child or a guest) loses the unused invites they created and the devices they trusted (a parent knows the PINs; a shared tablet has to be trusted again by another parent).
- **Child accounts:** created by a parent (a name and a 4–6 digit PIN, no email); log in only on a device the family trusts, by picking the profile and typing the PIN; always a child (409 for another role); can't leave, create a family or accept invites (409); deleted when a parent removes them.
- **Login limits:** 5 failed password or PIN logins per account in 15 minutes, then 429.
- **Boards:** a new board gets the columns "To do", "In progress", "Done"; a column with cards can't be deleted (409). A card has one assignee or none, a member of the board's family; its due date is a day without time.
- **Real-time:** an event is a signal "read this again" (`FamilyChange` in shared), never the changed data, so screens read through the usual routes and access checks, and a missed event is repaired by reading everything again after a reconnect. Everything of a family is live: boards, the list of boards, members and roles, invites, devices.
- **Card versions:** the second of two edits made on one version gets 409 with the current card and chooses to keep their text or take the other one. The version grows with every PATCH that sends a field (even with the value it already has) and when the assignee is cleared because they left; not with a move (it can't undo anyone's text and has its own 409). A conflict is about the whole card, not one field. A delete names no version: the person deleting sees the card and confirms.

## Language

Code comments, API messages, UI text, the README, `requests.http`, skills and agents are in **English**. Exceptions: `docs/` (theory pages and the quiz, in Russian, for the user's learning; local only, gitignored, never committed) and the Russian trigger phrases in skill descriptions. Talk to the user in Russian.

## Monorepo layout (pnpm workspaces)

```
apps/api         @family/api     NestJS 11, CommonJS, Express platform; integration tests in test/
apps/web         @family/web     React 19 + Vite 7, ESM
apps/e2e         @family/e2e     Playwright end-to-end tests for the web app
packages/shared  @family/shared  Shared types and Zod schemas (the API contract)
docker-compose.yml               Postgres 17 + Redis 7, with healthchecks and named volumes
```

- Apps depend on shared through `"@family/shared": "workspace:*"` and consume its **compiled output** (`dist/`): build shared before the apps can type-check or run.
- Response and request types live in shared as Zod schemas (`cardInfoSchema` → `type CardInfo`). Import them with `import type`. When a shape changes, change shared first and let the TypeScript errors show what else to fix on both sides.
- `pnpm-workspace.yaml`: `allowBuilds` lists dependencies allowed to run install scripts (pnpm 11 blocks them by default); `overrides` pin transitive versions that were too new when installed (`immer`); drop a pin once a newer version is two weeks old.

## Commands

Run from the repo root. Node 22.12 or newer (the API loads the ESM-only `fractional-indexing` with `require()`), pnpm 11 and Docker.

```bash
cp .env.example .env   # first time only
pnpm install
pnpm db:up             # start Postgres and Redis (docker compose up -d)
pnpm dev               # build shared once, then run the api and web dev servers
```

| Command                              | Purpose                                                                                             |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `pnpm build`                         | Build and type-check every package (shared first; the API tests and e2e specs are type-checked too) |
| `pnpm lint` / `pnpm format`          | ESLint on the whole repo / Prettier `--write .`                                                     |
| `pnpm test:api`                      | Build shared and the API, then run the API integration tests (`apps/api/test`)                      |
| `pnpm test:e2e`                      | Build shared, then run the Playwright tests (`apps/e2e`)                                            |
| `pnpm db:up` / `db:down` / `db:logs` | Manage the Docker Compose services                                                                  |
| `pnpm db:generate` / `db:migrate`    | Generate a SQL migration from the schema / apply pending migrations                                 |
| `pnpm db:studio`                     | Drizzle Studio                                                                                      |
| `pnpm --filter @family/api <script>` | Run one package's script                                                                            |

**Verify a change** with `pnpm build`, `pnpm lint`, `pnpm exec prettier --check apps packages CLAUDE.md`, `pnpm test:api` and, for screens, `pnpm test:e2e`. The skill `verify-step` has the full checklist, including a live API run on port 3001. There are no unit tests.

**Shared types:** `pnpm dev` builds `packages/shared` once and doesn't watch it. After editing `packages/shared/src`, run `pnpm --filter @family/shared build` (or its `dev`, `tsc --watch`); until then the apps see the old types.

**Ports:** API `3000`, Vite `5173` (the user's `pnpm dev`: never stop it or start a second one), Postgres `5432`, Redis `6379`. Playwright uses `3001` and `5174`, the API tests `3002`, `environment.test.ts` `3003`.

**Manual checks:** `apps/api/requests.http` (VS Code REST Client) for the API; [apps/web/browser-checklist.md](apps/web/browser-checklist.md) and its Russian copy [browser-checklist.ru.md](apps/web/browser-checklist.ru.md) for screens (local only, gitignored; keep both in sync and add scenarios when a step adds screens).

## This machine (Windows)

- **Use pnpm 11, not 12.** Smart App Control is enforced, and pnpm 12 ships an unsigned native `pnpm.exe` that it blocks; pnpm 11 is JavaScript run by the signed `node.exe`. The project's unsigned native parts (esbuild, rollup, argon2) pass thanks to their cloud reputation. If something new is blocked, check the `Microsoft-Windows-CodeIntegrity/Operational` event log (events 3033 and 3077).
- Never run `playwright install` (unsigned browser builds); the tests use the installed Edge.
- Docker Desktop port forwarding has gotten stuck before (`drizzle-kit migrate` then just exits 1): test the connection with `pg` directly, and `docker compose restart`.
- curl from Git Bash mangles non-ASCII text in `-d '...'`: send Cyrillic bodies from a UTF-8 file with `--data-binary @file`.
- A child process isn't killed with its parent: an API started by an interrupted test run can keep its port.

## Environment and CI

- The API reads the root `.env` (`ConfigModule`, working directory `apps/api`). Required: `DATABASE_URL`, `REDIS_URL`, `JWT_ACCESS_SECRET` (read with `getOrThrow`, so a missing one stops the API at startup). `NODE_ENV` must be `development` (local), `production` (a server) or `test` (the API tests); anything else stops the API. Development-only conveniences (Swagger, cookies without `Secure`) are turned on by naming `development`, never by the absence of `production`, so a mistake keeps them off.
- `.env` is gitignored. A new variable goes into `.env.example` with a value that works on CI, or gets a step in the workflow.
- CI (`.github/workflows/ci.yml`) runs on every push to `main`, on pull requests and by hand: Postgres and Redis services, `.env` from `.env.example` with a random secret, migrations, build, lint, Prettier, the API tests and the e2e tests (Playwright's own Chromium there, since `CI` is set). After a failure the `playwright-traces` artifact holds the traces and the API test log.

## New dependencies

Pick a version published at least two weeks ago and pin it exactly (`pnpm add pkg@x.y.z`), then check the publish dates of the transitive packages the lockfile gained.

## Code style

- Prettier: single quotes, trailing commas everywhere, `printWidth: 100`.
- TypeScript `strict` in every package. Prefer named exports (`export function App`, `export class HealthService`).
- Comments say why, not what. Write `\u200b`-style escapes in source, never invisible characters themselves (ESLint `no-irregular-whitespace`).

## Before commit

- remind me to translate all russian to english
