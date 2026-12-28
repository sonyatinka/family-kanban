# Family Kanban

Kanban boards for a family: parents, children and guests share boards for chores, errands and plans. Parents manage the family; kids log in with a PIN on the family's tablet and move their own cards.

![A family board with the columns To do, In progress and Done; cards show their assignee and due date](.github/images/board.png)

A personal project, built step by step in stages, each ending in a working version (the roadmap is in `plan.txt`). The focus is on how things work under the hood: authentication, permissions, concurrency, caching and testing.

## What it does

- **Families.** Sign up, create a family, invite people with one-time links (a role and a lifetime of 1, 7 or 30 days). A person can be in several families.
- **Boards, columns and cards.** Cards have a description, an assignee and a due date. Drag and drop with the mouse, touch or keyboard; moves show at once and are undone if the server refuses them. Search and a filter by assignee.
- **Roles.** A parent may do everything. A child and a guest see every board and add cards, but change only cards they created or that are assigned to them. The screens hide what a role can't do; the API checks every request against the same permission table.
- **Members.** Parents change roles, remove members and add child accounts. A family always keeps at least one parent.
- **Child accounts.** No email: a parent creates a child with a name and a 4–6 digit PIN. Children log in only on a browser the family trusts (a kitchen tablet), by picking their name and typing the PIN. Login attempts are limited (5 failures in 15 minutes), since a short PIN is easy to guess.

## Status

| Stage                    | What                                                                               | Status      |
| ------------------------ | ---------------------------------------------------------------------------------- | ----------- |
| 0. Foundation            | Monorepo, Docker Compose, linting, a health check                                  | done        |
| 1. Users and family      | Sign-up and login, JWT access and refresh tokens, families, invite links, login UI | done        |
| 2. Boards and tasks      | Boards, columns, cards, Swagger docs, the board screen, drag and drop              | done        |
| 3. Roles and tests       | Roles and guards, members, child accounts with a PIN, API and end-to-end tests     | done        |
| 4. Real-time             | Live updates over Socket.IO, concurrent edits                                      | in progress |
| 5. Recurrence, reminders | Recurring tasks, background jobs, notifications                                    | later       |
| 6. Mobile                | PWA, calendar view, shopping lists                                                 | later       |
| 7. Production            | Docker images, deployment, monitoring                                              | later       |

## Tech stack

- **TypeScript** everywhere, in a **pnpm** workspaces monorepo.
- **API:** NestJS 11, PostgreSQL 17 with Drizzle ORM, Redis 7, argon2, JWT, Swagger generated from Zod schemas.
- **Web:** React 19, Vite, TanStack Query (server data), TanStack Router, Redux Toolkit (board interface state), dnd-kit.
- **Shared:** Zod schemas for requests and responses, and the permission table, used by both the API and the web app.
- **Tests:** Vitest integration tests against a real API and a separate database; Playwright end-to-end tests in the browser; GitHub Actions runs everything on every push.

## Under the hood

A few problems the project solves, each with tests that fail without the fix:

- **Sessions.** Short-lived access tokens kept in memory, refresh tokens in an httpOnly cookie, rotated on every refresh. Reusing an old refresh token logs the account out everywhere (theft detection).
- **One contract.** The API validates requests with the same Zod schemas the forms use, and Swagger docs are generated from them.
- **Races.** Concurrent requests are handled in the database, not by "check, then act": row locks keep two parents from stepping down at once and leaving the family without one, conditional updates make invite links one-time, and an atomic counter in Redis keeps parallel PIN guesses within the limit.
- **Card order.** Fractional indexing (keys like `a0`, `a0V`, `a1`) moves a card by writing one row, with a byte-order collation so Postgres sorts keys as JavaScript does.
- **Optimistic moves.** A dropped card shows in its new place at once. Pending moves are laid over the cached board rather than written into the cache, so a background reload can't put a moving card back, and a failed move simply disappears.
- **Accessibility.** Drag and drop works from the keyboard with screen reader announcements, and when a control goes away, the keyboard focus moves to a sensible place instead of the top of the page.

## Getting started

You need Node.js 22.12 or newer, pnpm 11 (`npm install -g pnpm@11`) and Docker.

```bash
cp .env.example .env     # environment variables; set JWT_ACCESS_SECRET to a random value
pnpm install             # dependencies of all packages
pnpm db:up               # Postgres and Redis in Docker
pnpm db:migrate          # apply database migrations
pnpm dev                 # API on http://localhost:3000, web app on http://localhost:5173
```

Open http://localhost:5173, sign up and create a family.

- API docs (Swagger UI): http://localhost:3000/api/docs (with `NODE_ENV=development`, as in `.env.example`)
- Health check: http://localhost:3000/api/health
- Requests to try by hand: `apps/api/requests.http` (VS Code REST Client extension)

## Tests

```bash
pnpm test:api     # API integration tests: a fresh test database, the built API on port 3002
pnpm test:e2e     # Playwright browser tests: their own API and web servers on ports 3001 and 5174
```

Both need Docker running. They don't touch a running `pnpm dev`.

## Commands

| Command                  | What it does                                                        |
| ------------------------ | ------------------------------------------------------------------- |
| `pnpm dev`               | builds shared and runs api and web in development mode              |
| `pnpm build`             | builds and type-checks all packages                                 |
| `pnpm lint`              | ESLint over the whole repository                                    |
| `pnpm format`            | Prettier over the whole repository                                  |
| `pnpm test:api`          | API integration tests (Vitest)                                      |
| `pnpm test:e2e`          | end-to-end tests (Playwright)                                       |
| `pnpm db:up` / `db:down` | start or stop the containers                                        |
| `pnpm db:logs`           | container logs                                                      |
| `pnpm db:generate`       | create an SQL migration from changes in `apps/api/src/db/schema.ts` |
| `pnpm db:migrate`        | apply new migrations to the database                                |
| `pnpm db:studio`         | Drizzle Studio: browse the data                                     |

## Structure

```
family-kanban/
├── apps/
│   ├── api/            NestJS API: auth, families, members, devices, boards; integration tests in test/
│   ├── web/            React app: login, families, members, boards
│   └── e2e/            Playwright end-to-end tests
├── packages/
│   └── shared/         Zod schemas and the permission table, shared by api and web
├── docker-compose.yml  Postgres 17 and Redis 7
├── plan.txt            the roadmap
└── CLAUDE.md           conventions and design decisions, in detail
```

Developed with [Claude Code](https://claude.com/claude-code).
