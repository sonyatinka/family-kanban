# Web (React 19 + Vite 7)

The product rules are in the root CLAUDE.md ("Product decisions"). React 19 in `StrictMode` (`src/main.tsx`, root `App.tsx`). Plain CSS in `src/styles.css` with color tokens and dark mode.

## Wiring

- The Vite proxy forwards `/api` to the API, WebSockets too (`ws: true` for `/api/socket.io`; `API_PROXY_TARGET` overrides the target for e2e). Call relative URLs (`/api/...`); never hardcode the API host. A proxy `read ECONNRESET` after a browser closes with an open socket is harmless.
- `@family/shared` resolves to `packages/shared/src` through a Vite alias (Rollup can't see named exports of a linked CommonJS package), while `tsc --noEmit` reads `dist/`: `pnpm build` is the reliable type check.
- Every API call goes through `api<T>(path, { method, body })` in `src/api/client.ts`, never raw `fetch`. It adds the Bearer token and on a 401 refreshes once and retries. The session lives in module memory, never in `localStorage`; components read the user with `useUser()`.
- `refreshSession()` shares one request between all callers: the server treats a reused refresh token as theft. A 401 with `reason: 'rotated'` (another tab rotated the shared cookie) is asked again after a random 200–800 ms, up to 3 times; any other status but 401 keeps the session. `logout()` waits for a refresh in flight; if the logout request fails, the session stays and the top bar says so.
- Routing: TanStack Router, code-based (`src/router.tsx`). Protected pages under `authed`, login and sign-up under `guest`, both checked in `beforeLoad`. `App.tsx` restores the session before rendering the router and calls `router.invalidate()` on every session change. `?redirect=` goes through `safeRedirect` (only a path of our own origin).

## Server data (TanStack Query)

- Server data goes through TanStack Query (`src/api/queryClient.ts`), never `useState` + `useEffect`, never Redux. Each feature has a file in `src/api/` with `queryOptions` and mutation hooks.
- Keys: `['families']`, `['families', id]`, `['families', id, 'invites' | 'boards' | 'devices']`, `['invites', token]` (`staleTime: 0`), `['boards', id]` (a board with its columns and cards), `['auth', 'device']` (this browser's trusted family or `null`). Defaults: `staleTime` 30 s, no retry for a 4xx.
- A mutation invalidates the queries it made out of date. A board mutation goes through `afterBoardChange`: after a success `mutateAsync` resolves only once the reloaded board is in the cache (`reloadBoard`, which survives other invalidations cancelling its fetch). Don't `cancelQueries` the board in a mutation: it cuts that wait short. A mutation that returns a family I'm now in calls `rememberFamily()`.
- Navigate after a mutation with `await mutateAsync(...)`, not with callbacks passed to `mutate()` (skipped once the component unmounts). After deleting a board or leaving a family, navigate away first, then `forgetBoard()` / `forgetFamily()` (removing it while the screen is mounted refetches it).
- Render cached `data` before `isError`, so a failed background refetch doesn't replace a loaded page (exceptions: the health widget; and a 404 wins on the family, members and board pages: removed, or gone).
- Every mutation answered 403 reloads `['families']` (the role changed meanwhile).
- When another user takes over the tab, `App.tsx` calls `resetQueries()`, removes pending moves (`forgetMoves`) and dispatches `boardUiReset()`. After a logout it removes every query but the public ones (`PUBLIC_QUERIES`: `['auth', …]`, `['health']`) and every mutation, then resets `['auth', …]`. Not `clear()`: it would silently cancel the login page's own query.

## Live updates (`src/api/realtime.ts`)

- One socket per tab while someone is logged in, following the session; `auth` is a function, so every connect sends the current token. An event invalidates what it made out of date (`members` invalidates the families, everything under the family, all boards and invite previews). After every connect all private queries are invalidated: events sent while the socket was down are lost.
- After the server ended the socket or refused it, `reconnect` refreshes the session and connects again with growing delays (0–30 s, ±30 % at random); a refresh answered 401 ends the session.
- While connected, `api()` sends `X-Socket-Id` with every non-GET request, so the tab gets no event about its own change. The top bar shows "Live updates paused, reconnecting…" after 5 s down (`data-connected` on it is for the tests). The 30 s `staleTime` and the reload on focus stay, for a socket that is down.

## Moves (drag and drop)

- Moves are optimistic **through the interface, not the cache**: `useMove` never writes a guess into the cache; the board screen shows `withMoves(cached board, usePendingMoves(id))`. A move leaves the pending list only once a board fetched after its answer is in the cache. So a reload can't put a moving card back, and a failed move just leaves the list.
- Moves of one board run one at a time (`scope`). A move whose list was built on a move that failed is not sent (`MoveSkipped`); a move of a session that has ended is not sent (`MoveAbandoned`). Use `useMove().mutate` only: it stamps the session.
- Report move errors through the hook's `MoveCallbacks`, not `mutate(vars, { onError })` (TanStack Query calls those only for the latest call). The board screen keeps them in Redux by board id until the next drag on that board.
- dnd-kit in `BoardPage.tsx`, rules without React in `pages/boardDnd.ts`, list math in `lib/lists.ts`. A drop "takes the place of the item under it", so the screen during a drag shows where the item lands. Handlers read the drag with `useAppStore().getState()`: dnd-kit can call them before React re-renders. The mouse drags a tile or a column head (5 px), touch after 250 ms, the keyboard only by the handles. A removed tile with focus gives focus to its column, or to its new tile (`focusFollows`). Drop ids come from a counter (`crypto.randomUUID` needs HTTPS).

## Interface state (Redux Toolkit, `src/store/`)

- Only state that outlives a page component and means nothing to the server: board filters by board id, the open card, the drag and the drop. Things there is one of per tab (the open card, the drag) are single fields with a `boardId` to check. Never copy server data into Redux; no RTK Query. Use the typed `useAppSelector` / `useAppDispatch`. One value has one home.
- Other async UI state is a discriminated union (`{ kind: 'loading' | 'error' | 'ready' }`).

## Roles on screen

- Screens hide what the role can't do with `can()` and `PERMISSIONS` from shared: a convenience, never the protection. The role is `myRole` of the family query: until it is loaded, nothing that may be denied is shown.
- A read-only card dialog uses `readOnly` fields, not `disabled` (those leave the Tab order). A dialog that turns read-only while I type shows the card, not my unsaved text.
- A child account (`isChildAccount`: `email === null`) is offered no "Create family", no "Join" and no "Leave".

## Card dialog (`components/CardDialog.tsx`)

- Every edit is made on a version (`base`) and sends it. A newer version comes from a board reload or the 409 (`cardConflict(err)` reads the card from `ApiError.body`). With nothing of mine to lose the form quietly takes the fields they changed; otherwise the notice offers "Save mine" (sent on their version) or "Take theirs" (nothing sent). The notice takes the focus only after my Save met it, never while I type, and never shows while a request runs.
- `save()` takes the version it sends as a parameter: `setBase()` changes `base` only for the next render.
- The comments in the file explain each rule; read them before changing it.

## Focus and accessibility

- A control that goes away with its row hands the focus to the section heading (`tabIndex={-1}`); in the card dialog, to Save or Close. Buttons that keep their place stay enabled during a request and ignore a second click (a disabled button loses the focus).
- A select only picks the role and a button sends it: in Chromium on Windows an arrow key on a closed select fires `change` at once.
- Notices that appear use `role="alert"` and come and go with their text; status lines that are always there use `role="status"`.

## Forms and dates

- Forms validate with the shared Zod schemas before sending (`pages/formErrors.ts` maps Zod and API errors to fields). The card form validates and sends only the fields the user changed.
- Due dates (`YYYY-MM-DD`) are days, not moments: never `new Date('2026-11-30')` (midnight UTC, the previous day west of Greenwich). Format with `formatDueDate`, compare as strings with `today()` (`pages/format.ts`).
