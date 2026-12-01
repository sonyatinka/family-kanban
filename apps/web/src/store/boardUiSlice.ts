import { createSlice, type PayloadAction } from '@reduxjs/toolkit';

// The board screen's interface state: what exists only in this tab and means nothing to the
// server. Server data (the board, its columns and cards) stays in TanStack Query.
//
// It lives in Redux, not in useState, so it outlives the page component: filters set on a
// board are still there after a visit to the family page, for every board visited.

// Whose cards to show: everyone's, nobody's (unassigned), or one member's (a user id)
export type AssigneeFilter = 'all' | 'nobody' | string;

export interface BoardFilters {
  // Matched against card titles and descriptions, ignoring case
  search: string;
  assignee: AssigneeFilter;
}

// A dragged item and where the screen shows it. Only that: the order of the columns and cards
// stays in TanStack Query, and the screen is "the board + this" (BoardPage).
export interface DragState {
  boardId: string;
  kind: 'card' | 'column';
  // The card's or the column's id
  id: string;
  // A card: the column it is shown in now. A column: null
  columnId: string | null;
  // Where it is shown now: among the visible cards of that column, or among the columns
  index: number;
  // Started with the keyboard (on a drag handle), not with the mouse or a finger
  byKeyboard: boolean;
}

export interface BoardUiState {
  // The card whose dialog is open. One at a time: the dialog is modal. The board screen
  // closes it when it unmounts, so it always belongs to the board on screen
  openCardId: string | null;
  // Filters by board id. A board without an entry has no filters
  byBoard: Record<string, BoardFilters>;
  // What is being dragged now
  drag: DragState | null;
  // What was dropped and sent to the server, at its final place. The screen keeps it there
  // until the move shows up in the list of moves on their way: TanStack Query hands that list
  // to React a moment later than Redux re-renders, and without this the item would jump back
  // to its old place for a frame. A field of its own, so a drag started right after a drop
  // doesn't take the drop place away. dropId names this drop: the move made for it carries the
  // same id, so an older move of the same card doesn't count as this one
  drop: (DragState & { dropId: string }) | null;
  // The error of the last failed move, by board id. In Redux, not in the board component: a
  // move can fail after the user has left the board and come back, and the component that
  // started it is gone by then
  moveErrors: Record<string, string>;
}

// Added to a move's error when the moves made on top of it were not sent (see useMove)
export const UNDONE_TOO = 'The moves made after it were undone too.';

export const noFilters: BoardFilters = { search: '', assignee: 'all' };

const initialState: BoardUiState = {
  openCardId: null,
  byBoard: {},
  drag: null,
  drop: null,
  moveErrors: {},
};

export const boardUiSlice = createSlice({
  name: 'boardUi',
  initialState,
  // createSlice uses Immer: the reducers "mutate" a draft, and Immer turns that into a new
  // immutable state object. Writing state.openCardId = id here is not a real mutation
  reducers: {
    cardOpened(state, action: PayloadAction<string>) {
      // While a card is open, another one is not opened. This matters when a repeated Esc has
      // closed the dialog during a save (see CardDialog): the dialog is still mounted, waiting
      // to show the result, and opening another card would unmount it and lose that result
      if (state.openCardId === null) state.openCardId = action.payload;
    },
    cardClosed(state) {
      state.openCardId = null;
    },
    searchChanged(state, action: PayloadAction<{ boardId: string; search: string }>) {
      const { boardId, search } = action.payload;
      state.byBoard[boardId] = { ...(state.byBoard[boardId] ?? noFilters), search };
    },
    assigneeFilterChanged(
      state,
      action: PayloadAction<{ boardId: string; assignee: AssigneeFilter }>,
    ) {
      const { boardId, assignee } = action.payload;
      state.byBoard[boardId] = { ...(state.byBoard[boardId] ?? noFilters), assignee };
    },
    filtersCleared(state, action: PayloadAction<string>) {
      delete state.byBoard[action.payload];
    },
    // A new drag starts on a clean slate: the last move error of the board goes away
    dragStarted(state, action: PayloadAction<DragState>) {
      state.drag = action.payload;
      delete state.moveErrors[action.payload.boardId];
    },
    // A card crossed into another column (moves inside one column are shown by dnd-kit itself)
    cardDraggedOver(state, action: PayloadAction<{ columnId: string; index: number }>) {
      if (state.drag?.kind !== 'card') return;
      state.drag.columnId = action.payload.columnId;
      state.drag.index = action.payload.index;
    },
    // The final place; the move is being sent. The drag becomes the drop
    dragDropped(
      state,
      action: PayloadAction<{ columnId: string | null; index: number; dropId: string }>,
    ) {
      if (!state.drag) return;
      state.drop = { ...state.drag, ...action.payload };
      state.drag = null;
    },
    // Cancelled, or dropped where it was
    dragEnded(state) {
      state.drag = null;
    },
    // The screen shows the move of this drop now (it is in the list of moves on their way, or
    // over): its drop place is not needed any more. Only for this drop (by its dropId)
    dropShown(state, action: PayloadAction<string>) {
      if (state.drop?.dropId === action.payload) state.drop = null;
    },
    // The board screen went away: its drag and its drop. Not its move error, which stays for
    // the next visit (a move may fail while the user is away) until the next drag. Clearing it
    // here would also lose it in development, where StrictMode unmounts every component once
    // right after mounting it
    dragsCleared(state) {
      state.drag = null;
      state.drop = null;
    },
    moveFailed(state, action: PayloadAction<{ boardId: string; message: string }>) {
      state.moveErrors[action.payload.boardId] = action.payload.message;
    },
    // Moves made on top of a failed one were not sent: one sentence more, once
    movesUndone(state, action: PayloadAction<string>) {
      const shown = state.moveErrors[action.payload];
      if (shown?.endsWith(UNDONE_TOO)) return;
      state.moveErrors[action.payload] = `${shown ?? 'A move failed.'} ${UNDONE_TOO}`;
    },
    // Logout or another user in this tab: nothing of the previous user's screen may stay
    boardUiReset() {
      return initialState;
    },
  },
});

export const {
  cardOpened,
  cardClosed,
  searchChanged,
  assigneeFilterChanged,
  filtersCleared,
  dragStarted,
  cardDraggedOver,
  dragDropped,
  dragEnded,
  dropShown,
  dragsCleared,
  moveFailed,
  movesUndone,
  boardUiReset,
} = boardUiSlice.actions;

// The filters of one board. A board without filters gets the one constant noFilters object,
// so useSelector sees the same value every time and doesn't re-render for nothing
export function selectFilters(state: { boardUi: BoardUiState }, boardId: string): BoardFilters {
  return state.boardUi.byBoard[boardId] ?? noFilters;
}

export function filtersActive(filters: BoardFilters): boolean {
  return filters.search.trim() !== '' || filters.assignee !== 'all';
}

interface FilterableCard {
  title: string;
  description: string;
  assigneeId: string | null;
}

// A test for the cards: "does this card pass the filters?". The search text is prepared once
// here, not again for every card. Plain data in, boolean out
export function cardMatcher(filters: BoardFilters): (card: FilterableCard) => boolean {
  const search = filters.search.trim().toLowerCase();
  const { assignee } = filters;
  return (card) => {
    if (
      search &&
      !card.title.toLowerCase().includes(search) &&
      !card.description.toLowerCase().includes(search)
    ) {
      return false;
    }
    if (assignee === 'all') return true;
    if (assignee === 'nobody') return card.assigneeId === null;
    return card.assigneeId === assignee;
  };
}
