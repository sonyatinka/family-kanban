# End-to-end tests (Playwright)

`pnpm test:e2e` runs `tests/*.spec.ts`; shared steps are in `tests/helpers.ts`. They automate the browser checklist (`apps/web/browser-checklist*.md`): each test title starts with its scenario number. When a step adds screens, add tests for them.

## Running

- Docker must be up. Playwright starts its own API on `3001` and Vite on `5174` and stops them afterwards, so the user's `pnpm dev` is not affected; the run fails if either port is taken.
- The browser is the installed Edge (`channel: 'msedge'`); on CI Playwright's own Chromium. Never run `playwright install`.
- One test: `pnpm --filter @family/e2e test tests/home.spec.ts -g "empty family name"` (`-g` matches the full title, which starts with the file, so don't anchor it with `^`). `--headed` or `--ui` to watch. A failed test leaves a trace in `test-results/`: `pnpm --filter @family/e2e exec playwright show-trace <trace.zip>`.

## Data

- The tests use the **development database**. Every user is signed up by the test with an email at `@claude-test.local` (`newUser()`); `global-teardown.ts` deletes them, their families and the child accounts left without a family. Never use another email domain.

## Writing tests

- Simulate server failures and slow answers with `page.route`, and time (the 30 s `staleTime`) with `page.clock`; never stop servers or wait in real time. To check what the page does while a request runs, `holdRequests(page, url, method, 'continue' | 'fail')` and call `release()`; `holdNextReload` holds the next board GET.
- Board helpers: `createBoard`, `addCard`, `tile`, `tileButton`, `apiLogin`, `addCardViaApi`, `cardViaApi`, `patchCardViaApi`, `boardOrderViaApi`. A card's `<li>` has two buttons (the handle and the tile): open a card with `tileButton`.
- A button name matches as a substring: use `exact: true` where another button contains it ("Save" and "Save mine").
- Check what was sent, not only what the screen shows: record request bodies (`page.on('request')`), and prove "nothing was sent" after an action whose effect you have already seen.

## Drag and drop (`drag.spec.ts`)

- Move the mouse in steps (dnd-kit needs moves past its 5 px threshold). Pick an item up with the keyboard through `pickUpWithKeyboard` (dnd-kit listens to arrows only after a `setTimeout`) and wait for the announcement in `[id^="DndLiveRegion"]` before the next key.
- `dragBetween` returns only after the drop animation: for 50 ms after a drop dnd-kit swallows every click. Column heads start a drag except on their controls (`outsideFields`).
- `watchCard` records every column a card is shown in (a `MutationObserver` catches a one-frame flash): start it after the drop, read it before `page.reload()`.

## Live updates

- `liveConnected(page)` waits until the page's socket is connected: wait for it before a change the page should hear (an event sent before the socket joined its rooms is lost). "Someone else" can be the same user through the API (`request`, no `X-Socket-Id`).
- A test of a lost event, or of the fallback reloads (`staleTime`, focus), or one that holds board GETs (the reload on connect would overtake them) calls `withoutLiveUpdates(page)` before the login.
- Engine.IO's ping timeout runs on the page's clock, the server's pings on real time: on a page with live updates keep the clock jumps within any 25 s of real time under 20 s in total, or turn live updates off (a longer jump may end the socket, and the reload after reconnecting makes a test pass for the wrong reason).
- `context.setOffline(true)` doesn't drop the socket on localhost; test 94 cuts it with its own routes (read its comments).
