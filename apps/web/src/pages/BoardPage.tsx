import {
  boardNameSchema,
  can,
  columnNameSchema,
  createCardSchema,
  type BoardDetails,
  type CardOwnership,
  type FamilyRole,
  type CardInfo,
  type ColumnInfo,
} from '@family/shared';
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  useSensor,
  useSensors,
  type Active,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DraggableSyntheticListeners,
  type Over,
} from '@dnd-kit/core';
import {
  SortableContext,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from 'react';
import {
  boardQuery,
  forgetBoard,
  useCreateCard,
  useCreateColumn,
  useDeleteBoard,
  useDeleteColumn,
  MoveSkipped,
  useMove,
  usePendingMoves,
  movesBuiltOn,
  useRenameBoard,
  useRenameColumn,
  withMoves,
} from '../api/boards';
import { ApiError } from '../api/client';
import { familyQuery } from '../api/families';
import { useUser } from '../api/useUser';
import { itemAbove, moveTo, placeCard } from '../lib/lists';
import { BoardFilters } from '../components/BoardFilters';
import { CardDialog } from '../components/CardDialog';
import { EditableName } from '../components/EditableName';
import { Field } from '../components/Field';
import {
  cardClosed,
  cardDraggedOver,
  cardMatcher,
  cardOpened,
  dragDropped,
  dragEnded,
  dragsCleared,
  moveFailed,
  movesUndone,
  dragStarted,
  dropShown,
  filtersActive,
  filtersCleared,
  selectFilters,
  type DragState,
} from '../store/boardUiSlice';
import { useAppDispatch, useAppSelector, useAppStore } from '../store/store';
import {
  boardAnnouncements,
  boardCollisions,
  boardScreenReaderInstructions,
  dragData,
  type DragData,
} from './boardDnd';
import { formatDueDate, today } from './format';
import { fromApi, fromZod, noErrors } from './formErrors';

export function BoardPage() {
  const { boardId } = useParams({ from: '/authed/boards/$boardId' });
  const board = useQuery(boardQuery(boardId));

  if (board.isPending) return <p className="muted">Loading the board…</p>;

  // 404: no such board, or I am not in its family (the API answers the same).
  // 400: the id in the URL is not a UUID. For the user both mean "nothing here"
  const notFound = board.error instanceof ApiError && [400, 404].includes(board.error.status);
  // Data first, as on the family page: a failed background reload keeps the loaded board. Not
  // a 404: the board was deleted, or I am no longer in its family
  if (!board.data || notFound) {
    return (
      <div className="card stack">
        <p className="error">{notFound ? 'Board not found.' : 'Could not load the board.'}</p>
        {!notFound && <button onClick={() => void board.refetch()}>Try again</button>}
        <Link to="/">← Home</Link>
      </div>
    );
  }

  // A Board per board: going from one board straight to another (Back and Forward between two
  // board pages) gives a fresh component, whose hooks start over for the new board, and the old
  // one's unmount closes its card dialog and clears its drag. (Move errors are in Redux by board
  // id and stay either way)
  return <Board key={board.data.id} board={board.data} />;
}

// Drop ids only need to be unique in this tab, and they never leave it, so a counter does.
// (crypto.randomUUID exists only on HTTPS and localhost: the dev server opened from a phone over
// the local network has no such function, and every drop would throw)
let dropCounter = 0;
const nextDropId = () => `drop-${++dropCounter}`;

function Board({ board: cached }: { board: BoardDetails }) {
  const dispatch = useAppDispatch();
  const store = useAppStore();
  const queryClient = useQueryClient();
  // The board as the user should see it: the one in the cache with the moves that are still on
  // their way laid over it (see useMove). Recomputed only when one of the two changes
  const pending = usePendingMoves(cached.id);
  const board = useMemo(() => withMoves(cached, pending), [cached, pending]);
  // The family gives the link back and the names of the assignees. Usually it is already in
  // the cache: the user came here from the family page
  const family = useQuery(familyQuery(board.familyId));
  const members = family.data?.members;
  const names = new Map(members?.map((m) => [m.userId, m.name]));
  // What my role lets me do here (the same table the API checks). Until the family is loaded
  // the role is unknown, and nothing that may be denied is offered
  const myId = useUser()?.id;
  const myRole = family.data?.myRole;
  const rights = useMemo(() => boardRights(myRole, myId), [myRole, myId]);
  // The family answered 404: I was removed from it (or it is gone) while the board was cached.
  // The board would answer 404 too, but a fresh cached board isn't asked again for 30 s: ask
  // now, and the page shows "Board not found" instead of the board with my old role's
  // controls. Also with the family in the cache: a failed refetch keeps the old data
  const familyGone = family.error instanceof ApiError && [400, 404].includes(family.error.status);
  useEffect(() => {
    if (familyGone) void queryClient.invalidateQueries({ queryKey: boardQuery(board.id).queryKey });
  }, [familyGone, queryClient, board.id]);

  // Interface state from Redux: this board's filters and the open card
  const filters = useAppSelector((state) => selectFilters(state, board.id));
  const openCardId = useAppSelector((state) => state.boardUi.openCardId);
  // A deleted column goes away together with its focused Delete button; focus moves to the
  // "New column" field, which is always there, instead of falling to <body>
  const newColumnInput = useRef<HTMLInputElement>(null);
  // The drag and the drop on this board, if any (the state is kept per tab; the board id makes
  // sure it belongs here)
  const drag = useAppSelector((state) => state.boardUi.drag);
  const drop = useAppSelector((state) => state.boardUi.drop);
  const here = drag?.boardId === board.id ? drag : null;
  const dropHere = drop?.boardId === board.id ? drop : null;

  // Leaving the board closes its card: the filters are kept for a later visit, but the dialog
  // must not pop up by itself when the user comes back. A drag can't outlive the screen either
  useEffect(
    () => () => {
      dispatch(cardClosed());
      dispatch(dragsCleared());
    },
    [dispatch],
  );

  // A dropped item keeps its drop place until its move is in the list of moves on their way
  // (see BoardUiState.drop); from then on the list shows it there
  useEffect(() => {
    if (dropHere && pending.some((move) => move.dropId === dropHere.dropId)) {
      dispatch(dropShown(dropHere.dropId));
    }
  }, [dropHere, pending, dispatch]);

  // ---- What the screen shows: the board + the drop and the drag from Redux ----

  // Every card with its column, built once per board instead of searching on every pointer
  // move during a drag
  const cardsById = useMemo(() => {
    const map = new Map<string, { card: CardInfo; column: ColumnInfo }>();
    for (const column of board.columns) {
      for (const card of column.cards) map.set(card.id, { card, column });
    }
    return map;
  }, [board]);

  const filtered = filtersActive(filters);
  // A dropped column waits at its new place. A column being dragged is not placed here: dnd-kit
  // moves it on screen until the drop, wherever the board's columns are by then
  const columns = useMemo(
    () =>
      dropHere?.kind === 'column'
        ? moveTo(board.columns, dropHere.id, dropHere.index)
        : board.columns,
    [board, dropHere],
  );
  // The visible cards of every column, with a dropped card at its drop place. Filtered again
  // only when the board, the filters or the drop change, not on every pointer move
  const settled = useMemo(() => {
    const matches = cardMatcher(filters);
    const lists = new Map(columns.map((c) => [c.id, c.cards.filter(matches)]));
    return withCardAt(lists, dropHere, cardsById, false);
  }, [columns, filters, dropHere, cardsById]);
  // ...and with the dragged card where a drag state shows it. Built again only when the drag
  // state changes, not on every unrelated render during a drag
  const cardLists = (state: DragState | null) => withCardAt(settled, state, cardsById, true);
  const visible = useMemo(
    () => withCardAt(settled, here, cardsById, true),
    [settled, here, cardsById],
  );
  const draggedCard = here?.kind === 'card' ? cardsById.get(here.id)?.card : undefined;
  const total = board.columns.reduce((sum, c) => sum + c.cards.length, 0);
  const shown = [...visible.values()].reduce((sum, cards) => sum + cards.length, 0);
  // The number in a column's heading: all its cards, filter or not, with the dropped and the
  // dragged card where the screen shows them. The same rule (withCardAt) as for the visible
  // cards, applied to the full lists; only their lengths are used
  const allSettled = useMemo(
    () => withCardAt(new Map(columns.map((c) => [c.id, c.cards])), dropHere, cardsById, false),
    [columns, dropHere, cardsById],
  );
  const allCards = useMemo(
    () => withCardAt(allSettled, here, cardsById, true),
    [allSettled, here, cardsById],
  );
  const cardCount = (column: ColumnInfo) => allCards.get(column.id)?.length ?? 0;

  // The open card is looked up in the board's data on every render, so the dialog always knows
  // the card as the server has it, including that it was deleted (then it is undefined)
  const open = openCardId ? cardsById.get(openCardId) : undefined;

  // ---- Drag and drop ----

  // In Redux by board (see BoardUiState.moveErrors): the callbacks below are dispatches to the
  // store, which outlives this component
  const moveError = useAppSelector((state) => state.boardUi.moveErrors[board.id]);
  const move = useMove(board.id, {
    // A move that was not sent because an earlier one failed adds a sentence to that one's
    // message, instead of replacing it
    onFailed: (err) =>
      dispatch(
        err instanceof MoveSkipped
          ? movesUndone(board.id)
          : moveFailed({ boardId: board.id, message: moveErrorMessage(err) }),
      ),
    // A move that is over no longer needs its drop place, even if it failed before the screen
    // saw it in the list of moves on their way
    onSettled: (done) => dispatch(dropShown(done.dropId)),
  });

  // Mouse: after 5 px, so a click still opens the card. Touch: after holding 250 ms, so a
  // swipe still scrolls the board. Keyboard: Space or Enter on a drag handle
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // The drag as it is now. dnd-kit can call onDragOver and then onDragEnd (a quick flick into
  // another column) before React has re-rendered, so `here` of this render may be behind
  function currentDrag(): DragState | null {
    const state = store.getState().boardUi.drag;
    return state?.boardId === board.id ? state : null;
  }

  // Where a dragged card goes: the column it is over and its index among the visible cards
  // there, with that column's cards as they would be. Over a card of another column it takes
  // that card's place, as inside one column (that is how sortable lists work: the item under
  // the pointer moves aside); it goes below only when it is entirely below that card, which
  // happens under the last card. A softer rule ("below its middle") fought with sortable,
  // which, still seeing the pointer over that card, moved the card back above it
  function cardPlace(state: DragState, active: Active, over: Over) {
    // Usually the drag of the last render, whose lists are built already
    const lists = state === here ? visible : cardLists(state);
    const target = dragData(over);
    const card = cardsById.get(state.id)?.card;
    if (!card) return null;
    // Over the dragged card itself: the column it is shown in now. Its own data (columnId)
    // changes only when React re-renders, and a quick flick can come before that, right after
    // the card crossed into another column; the old column would put it at that column's end
    const columnId =
      target?.kind === 'card'
        ? over.id === active.id
          ? columnOf(lists, card.id)
          : target.columnId
        : target?.kind === 'column'
          ? String(over.id)
          : null;
    if (!columnId || !lists.has(columnId)) return null;

    if (columnId !== columnOf(lists, card.id)) {
      const cards = lists.get(columnId) ?? [];
      let index = cards.length;
      // A card that a reload has just taken away is not there any more: the end then
      const overIndex = target?.kind === 'card' ? cards.findIndex((c) => c.id === over.id) : -1;
      if (overIndex !== -1) {
        const dragged = active.rect.current.translated;
        const below = dragged !== null && dragged.top > over.rect.top + over.rect.height;
        index = overIndex + (below ? 1 : 0);
      }
      const placed = placeCard(lists, card, columnId, index).get(columnId) ?? [];
      return { columnId, index: placed.findIndex((c) => c.id === card.id), cards: placed };
    }

    // The same column: the place of the card it is over, or where it is
    const cards = lists.get(columnId) ?? [];
    const from = cards.findIndex((c) => c.id === card.id);
    const overIndex =
      target?.kind === 'card' && over.id !== active.id
        ? cards.findIndex((c) => c.id === over.id)
        : -1;
    const to = overIndex === -1 ? from : overIndex;
    return { columnId, index: to, cards: moveTo(cards, card.id, to) };
  }

  function onDragStart({ active, activatorEvent }: DragStartEvent) {
    const data = dragData(active);
    if (!data?.sortable) return;
    dispatch(
      dragStarted({
        boardId: board.id,
        kind: data.kind,
        id: String(active.id),
        columnId: data.kind === 'card' ? data.columnId : null,
        index: data.sortable.index,
        byKeyboard: activatorEvent instanceof KeyboardEvent,
      }),
    );
  }

  // Only a card that crosses into another column changes the state: it is shown in that
  // column from now on
  function onDragOver({ active, over }: DragOverEvent) {
    const state = currentDrag();
    if (state?.kind !== 'card' || !over) return;
    const place = cardPlace(state, active, over);
    if (!place || place.columnId === state.columnId) return;
    dispatch(cardDraggedOver({ columnId: place.columnId, index: place.index }));
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    const state = currentDrag();
    if (!state || !over) return dispatch(dragEnded());

    if (state.kind === 'column') {
      const from = columns.findIndex((c) => c.id === state.id);
      const to =
        dragData(over)?.kind === 'column' ? columns.findIndex((c) => c.id === over.id) : from;
      if (from === -1 || to === -1 || to === from) return dispatch(dragEnded());
      const afterColumnId = itemAbove(moveTo(columns, state.id, to), to);
      // The moves it builds on: those on their way now and those on screen (see movesBuiltOn)
      const columnMove = { kind: 'column' as const, columnId: state.id, afterColumnId };
      const basedOn = movesBuiltOn(queryClient, board.id, columnMove, pending);
      const dropId = nextDropId();
      dispatch(dragDropped({ columnId: null, index: to, dropId }));
      move.mutate({ ...columnMove, dropId, basedOn });
      return;
    }

    // A card. Its place is computed again here, from the state as it is now: the last
    // onDragOver may not have reached the screen yet. No place: a reload took the card or the
    // column away
    const place = cardPlace(state, active, over);
    if (!place) return dispatch(dragEnded());
    const afterCardId = itemAbove(place.cards, place.index);
    // Nothing changed: the same column and the same visible card above it as before the drag.
    // (Sending the move anyway would be wrong with a filter on: the server would put the card
    // right after that visible card, in front of hidden cards that were between them)
    const startColumn = columnOf(settled, state.id);
    const startCards = settled.get(startColumn ?? '') ?? [];
    const startAbove = itemAbove(
      startCards,
      startCards.findIndex((c) => c.id === state.id),
    );
    if (startColumn === place.columnId && startAbove === afterCardId) {
      return dispatch(dragEnded());
    }
    const cardMove = {
      kind: 'card' as const,
      cardId: state.id,
      fromColumnId: startColumn ?? place.columnId,
      columnId: place.columnId,
      afterCardId,
    };
    const basedOn = movesBuiltOn(queryClient, board.id, cardMove, pending);
    const dropId = nextDropId();
    dispatch(dragDropped({ columnId: place.columnId, index: place.index, dropId }));
    move.mutate({ ...cardMove, dropId, basedOn });
  }

  // The copy that follows the pointer. The real item stays in the list as a placeholder
  const draggedColumn = here?.kind === 'column' ? columns.find((c) => c.id === here.id) : undefined;
  const overlay = draggedCard ? (
    <div className="card-row drag-overlay">
      <span className="drag-handle" aria-hidden="true" />
      <div className="card-tile">
        <CardTileFace card={draggedCard} assignee={assigneeName(draggedCard, names)} />
      </div>
    </div>
  ) : draggedColumn ? (
    <div className="column drag-overlay">
      <h2>
        {draggedColumn.name}{' '}
        <span className="muted small">
          {columnCountText(visible.get(draggedColumn.id) ?? [], cardCount(draggedColumn), filtered)}
        </span>
      </h2>
    </div>
  ) : null;

  return (
    <div className="board stack">
      <BoardHeader
        board={board}
        familyName={family.data?.name}
        cardCount={total}
        canManage={rights.manageBoard}
      />
      {/* Without the family my role is unknown, and the board offers nothing that may be denied:
          say why, or a parent would see a read-only board with no reason (after a 404 the board
          is asked again, see familyGone) */}
      {!family.data && family.isError && (
        <div className="error stack-tight" role="alert">
          <p>Could not load the family, so the board is read-only for now.</p>
          <button
            type="button"
            onClick={() => {
              void family.refetch();
              void queryClient.invalidateQueries({ queryKey: boardQuery(board.id).queryKey });
            }}
          >
            Try again
          </button>
        </div>
      )}
      <BoardFilters
        boardId={board.id}
        filters={filters}
        members={members}
        shown={shown}
        total={total}
      />
      {moveError && (
        <p className="error" role="alert">
          {moveError}
        </p>
      )}
      <DndContext
        sensors={sensors}
        collisionDetection={boardCollisions}
        accessibility={{
          announcements: boardAnnouncements,
          screenReaderInstructions: boardScreenReaderInstructions,
        }}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragEnd={onDragEnd}
        onDragCancel={() => dispatch(dragEnded())}
      >
        <div className="board-columns">
          <SortableContext
            items={columns.map((c) => c.id)}
            strategy={horizontalListSortingStrategy}
          >
            {columns.map((column) => (
              <Column
                key={column.id}
                boardId={board.id}
                column={column}
                cards={visible.get(column.id) ?? []}
                count={cardCount(column)}
                filtered={filtered}
                names={names}
                columnDragged={here?.kind === 'column'}
                rights={rights}
                onDeleted={() => newColumnInput.current?.focus()}
              />
            ))}
          </SortableContext>
          {rights.manageColumns && <AddColumn boardId={board.id} inputRef={newColumnInput} />}
        </div>
        <DragOverlay>{overlay}</DragOverlay>
      </DndContext>
      {openCardId && (
        <CardDialog
          key={openCardId}
          boardId={board.id}
          card={open?.card}
          columnName={open?.column.name}
          members={members}
          canEdit={rights.editCard}
          roleKnown={myRole !== undefined}
        />
      )}
    </div>
  );
}

interface BoardHeaderProps {
  board: BoardDetails;
  familyName?: string;
  cardCount: number;
  // Rename and delete the board (parents)
  canManage: boolean;
}

function BoardHeader({ board, familyName, cardCount, canManage }: BoardHeaderProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const dispatch = useAppDispatch();
  const renameBoard = useRenameBoard(board);
  const deleteBoard = useDeleteBoard(board);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function onDelete() {
    const what = cardCount === 1 ? '1 card' : `${cardCount} cards`;
    if (!window.confirm(`Delete the board "${board.name}" with its ${what}?`)) return;

    setDeleteError(null);
    try {
      await deleteBoard.mutateAsync();
    } catch (err) {
      // 404: the board is already gone (deleted in another tab, or by someone else in the
      // family). That is what the user wanted, so leave as after a successful delete instead
      // of keeping a board that no longer exists on screen
      const gone = err instanceof ApiError && err.status === 404;
      if (!gone) return setDeleteError(fromApi(err).form ?? 'Could not delete the board.');
    }
    // Leave the screen first, then drop the board from the cache (see forgetBoard)
    await navigate({ to: '/families/$familyId', params: { familyId: board.familyId } });
    forgetBoard(queryClient, board.id);
    // Its filters in Redux go too: they belong to a board that no longer exists
    dispatch(filtersCleared(board.id));
  }

  return (
    <header className="stack-tight">
      <Link to="/families/$familyId" params={{ familyId: board.familyId }}>
        ← {familyName ?? 'Family'}
      </Link>
      <div className="board-title">
        <EditableName
          value={board.name}
          label="Board name"
          renameLabel="Rename board"
          schema={boardNameSchema}
          save={(name) => renameBoard.mutateAsync({ name })}
          editable={canManage}
        >
          <h1>{board.name}</h1>
        </EditableName>
        {canManage && (
          <button
            type="button"
            className="link danger small"
            onClick={() => void onDelete()}
            disabled={deleteBoard.isPending}
          >
            Delete board
          </button>
        )}
      </div>
      {deleteError && (
        <p className="error" role="alert">
          {deleteError}
        </p>
      )}
    </header>
  );
}

// What a role lets the user do on a board, from the shared permissions table
interface BoardRights {
  manageBoard: boolean;
  manageColumns: boolean;
  editCard: (card: CardOwnership) => boolean;
}

function boardRights(role: FamilyRole | undefined, userId: string | undefined): BoardRights {
  if (!role || !userId) return { manageBoard: false, manageColumns: false, editCard: () => false };
  return {
    manageBoard: can(role, 'board.manage', userId),
    manageColumns: can(role, 'column.manage', userId),
    editCard: (card) => can(role, 'card.edit', userId, card),
  };
}

// The column whose list has the card, or undefined
function columnOf(lists: Map<string, CardInfo[]>, cardId: string): string | undefined {
  for (const [columnId, cards] of lists) if (cards.some((c) => c.id === cardId)) return columnId;
  return undefined;
}

// The card lists with the card of a drop or a drag state at its place. A card being dragged
// inside the column it is shown in is left where it is (`dragging`): dnd-kit shows the new order
// there until the drop. A dropped card is always placed
function withCardAt(
  lists: Map<string, CardInfo[]>,
  state: DragState | null,
  cardsById: Map<string, { card: CardInfo }>,
  dragging: boolean,
): Map<string, CardInfo[]> {
  if (state?.kind !== 'card' || !state.columnId) return lists;
  const card = cardsById.get(state.id)?.card;
  if (!card) return lists;
  if (dragging && lists.get(state.columnId)?.some((c) => c.id === card.id)) return lists;
  return placeCard(lists, card, state.columnId, state.index);
}

// What a failed move says. The item is back in its place at once, and the board is reloaded in
// the background (see useMove). The text doesn't claim the board is up to date already: the
// reload may still be on its way when the message shows
function moveErrorMessage(err: unknown): string {
  if (err instanceof ApiError && err.status === 409) {
    // The board changed under the move, or (for a child or a guest) the card was given to
    // someone else meanwhile, and it is no longer theirs to move
    return 'The board changed meanwhile, so it went back. Try again on the updated board.';
  }
  if (err instanceof ApiError && err.status === 404) {
    return 'That card or column no longer exists.';
  }
  return fromApi(err).form ?? 'Could not move it. Try again.';
}

// The number in a column's heading: "3", or "1 of 3" while a filter is on
function columnCountText(visible: CardInfo[], count: number, filtered: boolean): string {
  return filtered ? `${visible.length} of ${count}` : String(count);
}

// dnd-kit's listeners for a column head, but not for its controls: a press in a text field
// (renaming the column) selects text, and a press on Rename or Delete that wobbles by 5 px
// stays a click instead of becoming a column drag that swallows the click. The drag handle is
// the exception: it is there to be dragged
function outsideFields(listeners: DraggableSyntheticListeners): DraggableSyntheticListeners {
  if (!listeners) return listeners;
  return Object.fromEntries(
    Object.entries(listeners).map(([event, listener]) => [
      event,
      (e: { target: EventTarget | null }) => {
        const control = 'input, textarea, select, button:not(.drag-handle)';
        if (e.target instanceof Element && e.target.closest(control)) return;
        listener(e);
      },
    ]),
  );
}

interface ColumnProps {
  boardId: string;
  column: ColumnInfo;
  // The column's cards that pass the filters, where they are shown now (during a drag too)
  cards: CardInfo[];
  // All of the column's cards, counted the same way
  count: number;
  filtered: boolean;
  names: Map<string, string>;
  // A column is being dragged: cards are not drop targets then
  columnDragged: boolean;
  rights: BoardRights;
  onDeleted: () => void;
}

function Column({
  boardId,
  column,
  cards,
  count,
  filtered,
  names,
  columnDragged,
  rights,
  onDeleted,
}: ColumnProps) {
  const renameColumn = useRenameColumn(boardId);
  const deleteColumn = useDeleteColumn(boardId);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const sortable = useSortable({
    id: column.id,
    data: { kind: 'column', name: column.name } satisfies DragData,
    attributes: { roleDescription: 'draggable column' },
    // Only parents move columns. The column stays a drop target for cards: a card is dropped
    // into a column, an empty one included
    disabled: { draggable: !rights.manageColumns, droppable: false },
  });
  // Made again only when dnd-kit's listeners change, not on every render during a drag
  const headListeners = useMemo(() => outsideFields(sortable.listeners), [sortable.listeners]);

  async function onDelete() {
    setDeleteError(null);
    try {
      await deleteColumn.mutateAsync(column.id);
    } catch (err) {
      // 409 when the column has cards: the server checks, under a lock, so a card added by
      // someone else a moment ago counts too. The message says what to do
      return setDeleteError(fromApi(err).form ?? 'Could not delete the column.');
    }
    onDeleted();
  }

  return (
    // tabIndex -1: not in the Tab order, but focusable from code. The card dialog moves focus
    // here when the tile that opened it is gone (deleted, or hidden by a filter).
    // The section is the column's place in the row of columns (it moves aside while another
    // column is dragged) and the drop target for cards, an empty column included
    <section
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={sortable.isDragging ? 'column dragging' : 'column'}
      aria-label={column.name}
      data-column-id={column.id}
      tabIndex={-1}
    >
      {/* The mouse drags a column by its head; the keyboard only by the handle */}
      <div className="column-head" {...headListeners}>
        {rights.manageColumns && (
          <button
            ref={sortable.setActivatorNodeRef}
            type="button"
            className="drag-handle"
            {...sortable.attributes}
            aria-label={`Move column ${column.name}`}
          />
        )}
        <EditableName
          value={column.name}
          label="Column name"
          renameLabel={`Rename column ${column.name}`}
          schema={columnNameSchema}
          save={(name) => renameColumn.mutateAsync({ columnId: column.id, name })}
          editable={rights.manageColumns}
        >
          <h2>
            {column.name}{' '}
            <span className="muted small">{columnCountText(cards, count, filtered)}</span>
          </h2>
        </EditableName>
        {rights.manageColumns && (
          <button
            type="button"
            className="link danger small"
            aria-label={`Delete column ${column.name}`}
            onClick={() => void onDelete()}
            disabled={deleteColumn.isPending}
          >
            Delete
          </button>
        )}
      </div>
      {deleteError && (
        <p className="error small" role="alert">
          {deleteError}
        </p>
      )}

      <SortableContext items={cards.map((c) => c.id)} strategy={verticalListSortingStrategy}>
        <ul className="cards">
          {cards.map((card) => (
            <CardTile
              key={card.id}
              card={card}
              assignee={assigneeName(card, names)}
              column={column}
              columnDragged={columnDragged}
              editable={rights.editCard(card)}
            />
          ))}
        </ul>
      </SortableContext>
      {filtered && cards.length === 0 && count > 0 && (
        <p className="muted small">No matching cards</p>
      )}

      <AddCard boardId={boardId} columnId={column.id} />
    </section>
  );
}

// The name comes from the family's members. While they load, or if loading them failed, the
// card still says that someone is assigned, instead of looking like a card for nobody
function assigneeName(card: CardInfo, names: Map<string, string>): string | null {
  if (!card.assigneeId) return null;
  return names.get(card.assigneeId) ?? 'Assigned';
}

interface CardTileProps {
  card: CardInfo;
  assignee: string | null;
  // The column the card is shown in now
  column: ColumnInfo;
  columnDragged: boolean;
  // May I change it? For a child or a guest someone else's card has no handle and can't be
  // dragged, and its dialog opens read-only
  editable: boolean;
}

// The card whose tile had the focus when React removed it, for its new tile mounted in the
// same commit (see CardTile). Module state: the two tiles are different components
let focusFollows: { cardId: string; handle: boolean } | null = null;

// A card on the board: a drag handle and a button that opens the card dialog (the open card is
// interface state, so the click only dispatches an action to Redux). The mouse drags the card
// by the whole tile; dnd-kit swallows the click that ends a drag, so a drag doesn't open the
// card. The keyboard drags it by the handle only: Space and Enter on the tile open the card
function CardTile({ card, assignee, column, columnDragged, editable }: CardTileProps) {
  const dispatch = useAppDispatch();
  const button = useRef<HTMLButtonElement>(null);
  const sortable = useSortable({
    id: card.id,
    data: {
      kind: 'card',
      title: card.title,
      columnId: column.id,
      columnName: column.name,
    } satisfies DragData,
    // While a column is dragged, cards are not where it can be dropped. boardCollisions skips
    // them anyway, but the keyboard's next place (sortableKeyboardCoordinates) is picked among
    // all enabled drop targets: with cards enabled, an arrow key could aim at a card instead of
    // the next column
    disabled: { draggable: !editable, droppable: columnDragged },
    attributes: { roleDescription: 'draggable card' },
  });
  const store = useAppStore();
  // Read in the cleanup below, which runs later than this render
  const dragging = useRef(false);
  dragging.current = sortable.isDragging;
  const handle = useRef<HTMLButtonElement>(null);
  // A tile that disappears while it (or its handle) has focus hands focus to its column:
  // otherwise focus would fall to <body>, and a keyboard user would start again from the top.
  // That happens when its card was deleted, or a filter now hides it (often right after the
  // card dialog gave focus back to it). When the card only moved to another column (a failed
  // move put it back, a reload brought it elsewhere), React makes a new tile for it there in
  // the same commit, and that tile takes the focus on (focusFollows, below).
  // A layout effect's cleanup runs before React removes the element, while it still has focus,
  // and before the new tiles' layout effects. Not for the dragged card: it only moves to
  // another column, and focusing the old one would scroll the board in the middle of the drag
  useLayoutEffect(() => {
    const el = button.current;
    return () => {
      // Read now, not at mount: the handle comes and goes with my right to move the card
      const handleEl = handle.current;
      const focused = document.activeElement;
      if (!el || dragging.current || (focused !== el && focused !== handleEl)) return;
      focusFollows = { cardId: card.id, handle: focused === handleEl };
      // Only for this commit: a tile of this card mounted later doesn't take the focus
      queueMicrotask(() => (focusFollows = null));
      el.closest<HTMLElement>('[data-column-id]')?.focus();
    };
  }, [card.id]);
  // The dragged card moves to another column during a keyboard drag: React takes its <li> out
  // of the old column and puts a new one into the new column, and the focused handle goes with
  // the old one, leaving focus on <body>. The new tile takes the focus back to its handle, so a
  // screen reader stays on the card (preventScroll: dnd-kit scrolls the board itself)
  // One function for the whole life of the tile: React calls a new ref function on every
  // render with null and then the element, and dnd-kit would see no handle in between
  const { setActivatorNodeRef } = sortable;
  const handleRef = useCallback(
    (el: HTMLButtonElement | null) => {
      setActivatorNodeRef(el);
      const old = handle.current;
      handle.current = el;
      // The handle goes away while the tile stays (a parent gave my card to someone else, and
      // the reload took my right to move it): the tile takes the focus instead of <body>. React
      // detaches a ref while the element is still in the page, so it still has the focus here.
      // A whole tile going away has moved the focus to its column already (the cleanup above)
      if (!el && old && document.activeElement === old && !dragging.current) {
        queueMicrotask(() => {
          if (!handle.current) button.current?.focus({ preventScroll: true });
        });
      }
    },
    [setActivatorNodeRef],
  );
  useLayoutEffect(() => {
    // The old tile of this card had the focus a moment ago (see above): the same element
    // gets it here, the handle or the tile
    if (focusFollows?.cardId === card.id) {
      // The new tile may have no handle (the card is no longer mine to move): then the tile
      const target = (focusFollows.handle && handle.current) || button.current;
      focusFollows = null;
      target?.focus({ preventScroll: true });
      return;
    }
    // Only in a keyboard drag: after a mouse drag, Enter on the focused handle would start a
    // keyboard drag where the user expects the tile (which had the focus) to open the card
    const drag = store.getState().boardUi.drag;
    const byKeyboard = drag?.id === card.id && drag.byKeyboard;
    if (dragging.current && byKeyboard && document.activeElement === document.body) {
      handle.current?.focus({ preventScroll: true });
    }
  }, [card.id, store]);
  return (
    <li
      ref={sortable.setNodeRef}
      style={{
        transform: CSS.Translate.toString(sortable.transform),
        transition: sortable.transition,
      }}
      className={sortable.isDragging ? 'card-row dragging' : 'card-row'}
      {...sortable.listeners}
    >
      {editable ? (
        <button
          ref={handleRef}
          type="button"
          className="drag-handle"
          {...sortable.attributes}
          aria-label={`Move card ${card.title}`}
        />
      ) : (
        // An empty space of the handle's size keeps the tiles in line
        <span className="drag-handle-space" aria-hidden="true" />
      )}
      <button
        ref={button}
        type="button"
        className="card-tile"
        onClick={() => dispatch(cardOpened(card.id))}
      >
        <CardTileFace card={card} assignee={assignee} />
      </button>
    </li>
  );
}

// What a tile shows; also the copy under the pointer during a drag
function CardTileFace({ card, assignee }: { card: CardInfo; assignee: string | null }) {
  // Compared as "YYYY-MM-DD" strings: both are days, no time zones involved
  const overdue = card.dueDate !== null && card.dueDate < today();
  return (
    <>
      <span className="card-title">{card.title}</span>
      {(assignee || card.dueDate) && (
        <span className="card-meta small">
          {assignee && <span>{assignee}</span>}
          {card.dueDate && (
            <span className={overdue ? 'error' : 'muted'}>
              {overdue ? 'Overdue: ' : 'Due '}
              <time dateTime={card.dueDate}>{formatDueDate(card.dueDate)}</time>
            </span>
          )}
        </span>
      )}
    </>
  );
}

const cardTitleSchema = createCardSchema.pick({ title: true });

// "+ Add a card" at the bottom of a column; opens a one-field form. The card goes to the end
function AddCard({ boardId, columnId }: { boardId: string; columnId: string }) {
  const createCard = useCreateCard(boardId);
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [errors, setErrors] = useState(noErrors);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    // Only the title field of the shared schema: the same rules (trimmed, 1–200) as the API
    const parsed = cardTitleSchema.safeParse({ title });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    try {
      // Resolves once the reloaded board with the new card is in the cache (afterBoardChange)
      await createCard.mutateAsync({ columnId, title: parsed.data.title });
    } catch (err) {
      return setErrors(fromApi(err));
    }
    // The form stays open for the next card, as in most kanban tools
    setTitle('');
  }

  // Closing the form removes the focused input: focus goes back to "+ Add a card", so a
  // keyboard user doesn't land on <body>
  const openButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!open && returnFocus.current) {
      returnFocus.current = false;
      openButton.current?.focus();
    }
  }, [open]);

  // A closed form starts empty next time, without the errors of the last attempt. Not while
  // the request runs: its result (an error especially) would land in a form nobody sees
  function close() {
    if (createCard.isPending) return;
    returnFocus.current = true;
    setOpen(false);
    setTitle('');
    setErrors(noErrors);
  }

  if (!open) {
    return (
      <button ref={openButton} type="button" className="link small" onClick={() => setOpen(true)}>
        + Add a card
      </button>
    );
  }

  return (
    <form
      className="stack-tight"
      onSubmit={onSubmit}
      onKeyDown={(e) => e.key === 'Escape' && close()}
      noValidate
    >
      <Field
        label="Card title"
        name={`card-title-${columnId}`}
        value={title}
        autoFocus
        maxLength={200}
        onChange={(e) => setTitle(e.target.value)}
        errors={errors.fields.title}
      />
      {errors.form && (
        <p className="error small" role="alert">
          {errors.form}
        </p>
      )}
      <div className="row-actions">
        <button type="submit" disabled={createCard.isPending}>
          {createCard.isPending ? 'Adding…' : 'Add card'}
        </button>
        <button type="button" className="link" onClick={close} disabled={createCard.isPending}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface AddColumnProps {
  boardId: string;
  inputRef: Ref<HTMLInputElement>;
}

function AddColumn({ boardId, inputRef }: AddColumnProps) {
  const createColumn = useCreateColumn(boardId);
  const [name, setName] = useState('');
  const [errors, setErrors] = useState(noErrors);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = columnNameSchema.safeParse({ name });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    try {
      await createColumn.mutateAsync(parsed.data);
    } catch (err) {
      return setErrors(fromApi(err));
    }
    setName('');
  }

  return (
    <form className="column column-new stack-tight" onSubmit={onSubmit} noValidate>
      <Field
        ref={inputRef}
        label="New column"
        name="columnName"
        value={name}
        onChange={(e) => setName(e.target.value)}
        errors={errors.fields.name}
      />
      {errors.form && (
        <p className="error small" role="alert">
          {errors.form}
        </p>
      )}
      <button type="submit" disabled={createColumn.isPending}>
        {createColumn.isPending ? 'Adding…' : 'Add column'}
      </button>
    </form>
  );
}
