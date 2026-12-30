import {
  cardConflictSchema,
  type BoardDetails,
  type BoardNameRequest,
  type BoardSummary,
  type CardInfo,
  type ColumnNameRequest,
  type ColumnSummary,
  type MoveCardRequest,
  type MoveColumnRequest,
  type UpdateCardRequest,
} from '@family/shared';
import {
  queryOptions,
  useMutation,
  useMutationState,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query';
import { useCallback } from 'react';
import { insertAfter } from '../lib/lists';
import { api, ApiError, currentSession } from './client';

// Query keys:
//   ['families', familyId, 'boards']   a family's boards (without columns)
//   ['boards', boardId]                one board with its columns and cards
// The board screen needs everything at once, and the API gives it in one request, so a board
// is one cache entry. Every change to a column or a card reloads that entry.

const enc = encodeURIComponent;

export const boardsQuery = (familyId: string) =>
  queryOptions({
    queryKey: ['families', familyId, 'boards'],
    queryFn: () => api<BoardSummary[]>(`/families/${enc(familyId)}/boards`),
  });

export const boardQuery = (boardId: string) =>
  queryOptions({
    queryKey: ['boards', boardId],
    // boardId comes from the URL, so it is encoded before going into the request path
    queryFn: () => api<BoardDetails>(`/boards/${enc(boardId)}`),
  });

// Resolves once a board fetched after this call is in the cache (or the fetch failed).
// invalidateQueries alone is not always enough. A later invalidateQueries (another change, a
// move) cancels the running fetch and starts its own; TanStack Query then moves the waiting
// caller onto the new fetch, but only once: if that one is replaced too, the caller's promise
// gives up (a silent cancel), with the old board still in the cache. So: while a fetch of the
// board runs, wait for that fetch's own promise (query.promise); when it is replaced, the next
// round waits for the new one. Neither fetchQuery nor refetchQueries would do: with fresh
// data, or for a query they treat as disabled, they return at once without waiting, and the
// loop would spin without ever letting the answer in, freezing the tab. The rounds are
// counted all the same, so that no case we haven't thought of can freeze it. After a failed
// fetch nothing runs, and the loop ends: no second round of attempts against a failing server
async function reloadBoard(queryClient: QueryClient, boardId: string): Promise<void> {
  const { queryKey } = boardQuery(boardId);
  await queryClient.invalidateQueries({ queryKey });
  for (let round = 0; round < 20; round++) {
    const query = queryClient.getQueryCache().find({ queryKey, exact: true });
    const running = query?.state.fetchStatus === 'fetching' ? query.promise : undefined;
    if (!running) return;
    await running.catch(() => undefined);
  }
}

function reloadBoards(queryClient: QueryClient, familyId: string) {
  void queryClient.invalidateQueries({ queryKey: boardsQuery(familyId).queryKey });
}

// The board is out of date after any change to it, also after an error: the request may have
// reached the server, and only the answer was lost (or someone else changed the board, which
// is what a 409 means).
// After a success the mutation waits for the reload: TanStack Query awaits a promise returned
// from onSuccess, so mutateAsync resolves only when the new board is in the cache. React gets
// it a moment later (TanStack Query notifies components with setTimeout(0)), so the screen
// catches up within the same frame or the next. Without the wait, a form would close or clear
// for the whole length of the reload while the old board is shown: a cleared "Add card" form
// with no new card invites a second, duplicate card. (invalidateQueries resolves even if the
// reload fails; the page then keeps the old data, as everywhere.) After an error the reload
// runs in the background, so the error message shows at once.
// Moves don't wait: they are optimistic (see useMove below). Creating needs the id the
// server gives, and renaming and deleting are not done many times a minute, so they wait.
function afterBoardChange(queryClient: QueryClient, boardId: string) {
  return {
    onSuccess: () => reloadBoard(queryClient, boardId),
    onError: () => void reloadBoard(queryClient, boardId),
  };
}

export function useCreateBoard(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: BoardNameRequest) =>
      api<BoardDetails>(`/families/${enc(familyId)}/boards`, { method: 'POST', body: data }),
    // The answer is the complete new board: its screen opens without another request
    onSuccess: (board) => {
      queryClient.setQueryData(boardQuery(board.id).queryKey, board);
    },
    onSettled: () => reloadBoards(queryClient, familyId),
  });
}

export function useRenameBoard(board: { id: string; familyId: string }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: BoardNameRequest) =>
      api<BoardSummary>(`/boards/${enc(board.id)}`, { method: 'PATCH', body: data }),
    ...afterBoardChange(queryClient, board.id),
    // The family page's list shows the name too; it is not on screen, so no need to wait
    onSettled: () => reloadBoards(queryClient, board.familyId),
  });
}

// The caller leaves the board screen first and then calls forgetBoard: removing the entry while
// the screen still shows it would make the screen load the deleted board again (and get a 404)
export function useDeleteBoard(board: { id: string; familyId: string }) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(`/boards/${enc(board.id)}`, { method: 'DELETE' }),
    onSuccess: () => {
      queryClient.setQueryData(boardsQuery(board.familyId).queryKey, (list) =>
        list?.filter((b) => b.id !== board.id),
      );
    },
    onSettled: () => reloadBoards(queryClient, board.familyId),
  });
}

// A deleted board must not stay in the cache: the page shows cached data before errors, so
// going back in history would show the deleted board again
export function forgetBoard(queryClient: QueryClient, boardId: string) {
  queryClient.removeQueries({ queryKey: boardQuery(boardId).queryKey });
}

export function useCreateColumn(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: ColumnNameRequest) =>
      api<ColumnSummary>(`/boards/${enc(boardId)}/columns`, { method: 'POST', body: data }),
    ...afterBoardChange(queryClient, boardId),
  });
}

export function useRenameColumn(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ columnId, ...data }: ColumnNameRequest & { columnId: string }) =>
      api<ColumnSummary>(`/columns/${enc(columnId)}`, { method: 'PATCH', body: data }),
    ...afterBoardChange(queryClient, boardId),
  });
}

export function useDeleteColumn(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (columnId: string) => api<void>(`/columns/${enc(columnId)}`, { method: 'DELETE' }),
    ...afterBoardChange(queryClient, boardId),
  });
}

export function useCreateCard(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    // Only the title for now; the description, assignee and due date are edited in the card
    // dialog. The API fills the rest with its defaults
    mutationFn: ({ columnId, title }: { columnId: string; title: string }) =>
      api<CardInfo>(`/columns/${enc(columnId)}/cards`, { method: 'POST', body: { title } }),
    ...afterBoardChange(queryClient, boardId),
  });
}

// PATCH with only the changed fields: null clears the assignee or the due date
export function useUpdateCard(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ cardId, ...data }: UpdateCardRequest & { cardId: string }) =>
      api<CardInfo>(`/cards/${enc(cardId)}`, { method: 'PATCH', body: data }),
    ...afterBoardChange(queryClient, boardId),
  });
}

// The card as it is now, if the error is the 409 of an edit made on an old version; null for
// any other error (another 409, "The board has changed", has no card)
export function cardConflict(err: unknown): CardInfo | null {
  if (!(err instanceof ApiError) || err.status !== 409) return null;
  const parsed = cardConflictSchema.safeParse(err.body);
  return parsed.success ? parsed.data.card : null;
}

export function useDeleteCard(boardId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (cardId: string) => api<void>(`/cards/${enc(cardId)}`, { method: 'DELETE' }),
    ...afterBoardChange(queryClient, boardId),
  });
}

// ---- Moving (drag and drop): optimistic updates through the interface ----

// A dropped card must stay where it was dropped. Waiting for the server and the reload, as the
// other changes do, would show it back in its old place for half a second. So the screen shows
// the board from the cache with every move that is still on its way laid over it (see
// usePendingMoves and withMoves; the board screen does this). The cache itself only gets what
// the server has confirmed.
//
// Why not write the move into the cache at once, with a snapshot to put back on an error (the
// other way TanStack Query documents)? We did, and a review found three holes, all because
// anything else that writes the cache fights with it: a reload after another change, or after
// the window gets focus again, could bring the old order while the move was still on its way
// and put the card back; putting the snapshot back after an error erased what had come in
// after the snapshot (a card just added); and with several moves in flight, one snapshot
// could undo another move. Laid over the cache, a move survives any reload while it is in the
// list (laying it over a board that already has it changes nothing), and a failed move simply
// leaves the list: there is nothing to put back.
//
// A move leaves the list only when a board fetched after the server's answer is in the cache.
// If it left earlier, a reload asked for before the server saved the move (after another
// change, or when the window gets focus) could still answer afterwards with the old order.
// Our reload cancels such a reload and starts a fresh one, and reloadBoard waits for it.
//
// The moves of one board run one after another (scope): the server gets them in the order the
// user made them, the order the screen lays them over the board. A move waiting for its turn
// is already pending, so the screen shows it at once.
//
//   onSuccess  write the move into the cache (in case the reload fails), then reload the board
//              and wait for it: the move stays in the list until then
//   onError    report it; leaving the list puts the card back at once. The board is reloaded
//              in the background: a 409 means it has changed
//
// A move made on a screen that showed a move which then failed is not sent: its "after this
// item" was chosen on a board that doesn't exist (A B C D: drag A under C, the screen shows
// B C A D; drag D under A; if A's move fails, "D after A" on the server gives A D B C, a place
// nobody dropped D in). Each move carries the drops that were on screen when it was made
// (basedOn); if one of them failed, it fails with MoveSkipped instead, and leaves the list
// too. A move made once the screen has dropped the failed move is sent as usual.
//
// The price of going one at a time: each move waits for the answer and the reload of the one
// before it, about two round trips. The screen doesn't wait, and families don't make long
// bursts of moves; stage 4 (versions and live updates) changes how this works anyway

// Moves of one board share a key (usePendingMoves finds them) and a scope (one at a time)
const moveKey = (boardId: string) => ['boards', boardId, 'move'];

// Another user took over the tab: the previous user's moves leave the mutation cache, so they
// are no longer laid over the boards, and the moves still waiting for their turn are thrown
// away with them and never run (nothing waits for them; they are simply garbage). A move
// already sent can only end, and reports nothing (see MoveAbandoned). Only the moves: other
// mutations still running (accepting an invite, saving a card) have nothing to do with it and
// stay in the cache
export function forgetMoves(queryClient: QueryClient): void {
  const cache = queryClient.getMutationCache();
  const moves = cache.findAll({
    predicate: ({ options }) =>
      options.mutationKey?.[0] === 'boards' && options.mutationKey[2] === 'move',
  });
  moves.forEach((mutation) => cache.remove(mutation));
}

// What moves where, plus what only the client knows (the request body is built from the other
// fields): the column a card was taken from, the id of its drop, by which the screen finds
// this move again (a card can have an older move of its own still on its way), and the drops
// of the moves on their way that it builds on (see movesBuiltOn)
export type MoveTarget =
  | ({ kind: 'card'; cardId: string; fromColumnId: string } & MoveCardRequest)
  | ({ kind: 'column'; columnId: string } & MoveColumnRequest);

// What the board screen sends to useMove
export type NewMove = MoveTarget & { dropId: string; basedOn: string[] };

// `session`: the session it was made in (currentSession), set by useMove
export type Move = NewMove & { session: number };

// The board's moves with this status in the mutation cache. One filter for the screen
// (usePendingMoves) and the handlers (movesBuiltOn, as of now rather than of the last render:
// several quick drops can come before React re-renders), so the two never disagree
const movesFilter = (boardId: string, status: 'pending' | 'error') => ({
  mutationKey: moveKey(boardId),
  status,
});

// ...oldest first, as they are right now
function movesWith(queryClient: QueryClient, boardId: string, status: 'pending' | 'error') {
  return queryClient
    .getMutationCache()
    .findAll(movesFilter(boardId, status))
    .map((mutation) => mutation.state.variables as Move);
}

// The drops of the moves on their way that a new move builds on: those that change the list it
// puts its item into. A card move depends on card moves into or out of its target column and
// on earlier moves of the same card; a column move depends on column moves. A column move
// doesn't change any column's cards, and a card move doesn't change the order of the columns.
// So a failed column move doesn't undo a card reordered meanwhile inside "To do".
//
// The moves looked at: those pending in the mutation cache now (a drop is there as soon as
// mutate is called, before React re-renders) and those the screen shows (`onScreen`, the list
// of the last render). The second list matters right after a move fails: the cache marks it
// failed at once, while the screen still shows it until React gets the news (one
// setTimeout(0) later). A drop made then was aimed at a board with that move on it
export function movesBuiltOn(
  queryClient: QueryClient,
  boardId: string,
  move: MoveTarget,
  onScreen: Move[],
): string[] {
  const pendingNow = movesWith(queryClient, boardId, 'pending');
  const ids = new Set(pendingNow.map((m) => m.dropId));
  return [...pendingNow, ...onScreen.filter((m) => !ids.has(m.dropId))]
    .filter((earlier) => {
      if (move.kind === 'column') return earlier.kind === 'column';
      return (
        earlier.kind === 'card' &&
        (earlier.cardId === move.cardId ||
          earlier.columnId === move.columnId ||
          earlier.fromColumnId === move.columnId)
      );
    })
    .map((earlier) => earlier.dropId);
}

export class MoveSkipped extends Error {
  constructor() {
    super('A move made before it failed, so it was not sent');
  }
}

// The user who made the move has logged out, or someone else uses the tab now: a move whose
// turn comes now is not sent (the API client would send it with the new user's token), and a
// move that ends now reports nothing (its error would show on the next person's board).
// Usually the queue is gone by then (forgetMoves, or queryClient.clear() after a logout, and
// the waiting moves never run); this covers the move in flight and the moment before that
class MoveAbandoned extends Error {
  constructor() {
    super('The session that made this move has ended');
  }
}

const sessionEnded = (move: Move) => move.session !== currentSession();

// The board as the server is going to have it after the move: the item goes right after the
// one named in the move, or first (the API's rule). Laid over the board on screen, a card
// keeps its old `position` key (the screen shows items in array order and never sorts by the
// key, which only the server computes). Once the server has answered, the item it sent back
// (`answer`, with its new key and updatedAt) takes the place of the old one
export function withMove(
  board: BoardDetails,
  move: Move,
  answer?: CardInfo | ColumnSummary,
): BoardDetails {
  if (move.kind === 'column') {
    const column = board.columns.find((c) => c.id === move.columnId);
    if (!column) return board;
    const moved = answer && 'name' in answer ? { ...column, ...answer } : column;
    return { ...board, columns: insertAfter(board.columns, moved, move.afterColumnId) };
  }
  const card = board.columns.flatMap((c) => c.cards).find((c) => c.id === move.cardId);
  if (!card || !board.columns.some((c) => c.id === move.columnId)) return board;
  return {
    ...board,
    columns: board.columns.map((column) => {
      if (column.id === move.columnId) {
        const moved = answer && 'title' in answer ? answer : { ...card, columnId: move.columnId };
        return { ...column, cards: insertAfter(column.cards, moved, move.afterCardId) };
      }
      if (column.cards.some((c) => c.id === move.cardId)) {
        return { ...column, cards: column.cards.filter((c) => c.id !== move.cardId) };
      }
      return column;
    }),
  };
}

// The moves in the order they were made
export function withMoves(board: BoardDetails, moves: Move[]): BoardDetails {
  return moves.reduce((shown, move) => withMove(shown, move), board);
}

export interface MoveCallbacks {
  // For the board screen: show the error. Called for every failed move, also when the screen
  // has started another one meanwhile (callbacks passed to mutate() would be skipped then)
  onFailed?: (err: unknown, move: Move) => void;
  // The move is over, with or without success
  onSettled?: (move: Move) => void;
}

export function useMove(boardId: string, callbacks: MoveCallbacks = {}) {
  const queryClient = useQueryClient();
  const { queryKey } = boardQuery(boardId);
  const mutationKey = moveKey(boardId);
  const mutation = useMutation({
    mutationKey,
    scope: { id: mutationKey.join('/') },
    mutationFn: (move: Move): Promise<CardInfo | ColumnSummary> => {
      if (sessionEnded(move)) return Promise.reject(new MoveAbandoned());
      // This runs when the move's turn comes. Made on top of a move that failed: not sent
      // Failed (or skipped) moves stay in the mutation cache: no list of our own to keep. The
      // cache forgets them on logout (queryClient.clear) and 5 minutes after they ended. That
      // is soon enough: moves go one at a time, so a move that builds on a failed one gets its
      // turn right after it (only a queue several minutes long would come too late)
      const failed = new Set(movesWith(queryClient, boardId, 'error').map((m) => m.dropId));
      if (move.basedOn.some((dropId) => failed.has(dropId))) {
        return Promise.reject(new MoveSkipped());
      }
      return move.kind === 'card'
        ? api<CardInfo>(`/cards/${enc(move.cardId)}/move`, {
            method: 'POST',
            body: { columnId: move.columnId, afterCardId: move.afterCardId },
          })
        : api<ColumnSummary>(`/columns/${enc(move.columnId)}/move`, {
            method: 'POST',
            body: { afterColumnId: move.afterColumnId },
          });
    },
    onSuccess: (answer, move) => {
      if (sessionEnded(move)) return;
      queryClient.setQueryData(queryKey, (board) => board && withMove(board, move, answer));
      return reloadBoard(queryClient, boardId);
    },
    onError: (err, move) => {
      if (sessionEnded(move)) return;
      // A skipped move is an error too, so a move made on top of it is skipped as well
      if (!(err instanceof MoveSkipped)) void reloadBoard(queryClient, boardId);
      callbacks.onFailed?.(err, move);
    },
    onSettled: (_answer, _err, move) => {
      if (!sessionEnded(move)) callbacks.onSettled?.(move);
    },
  });
  // The session is stamped here, at the drop, not when the move's turn comes
  // Only this way of starting a move is handed out: a move without its session (the plain
  // mutate or mutateAsync of the mutation) would never be sent
  const { mutate } = mutation;
  const send = useCallback(
    (move: NewMove) => mutate({ ...move, session: currentSession() }),
    [mutate],
  );
  return { mutate: send };
}

// The moves of the board that are on their way, oldest first. The board screen lays them over
// the board from the cache. The list is shared through the mutation cache, not through this
// component: a move started by any component counts
export function usePendingMoves(boardId: string): Move[] {
  return useMutationState({
    filters: movesFilter(boardId, 'pending'),
    select: (mutation) => mutation.state.variables as Move,
  });
}
