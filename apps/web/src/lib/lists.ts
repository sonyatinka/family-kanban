// Ordered lists of items with ids: the columns of a board, the cards of a column. Used both
// for the board as the server is going to have it after a move (api/boards.ts) and for the
// screen during a drag (BoardPage). Plain data in, plain data out; the input is never changed.

interface WithId {
  id: string;
}

const clamp = (index: number, length: number) => Math.max(0, Math.min(index, length));

// The list with `item` right after the item `afterId`, or first when it is null: the API's
// rule for a move. The item is taken out of its old place first. When `afterId` is not in the
// list (someone moved it away meanwhile; the server answers 409 then), the item goes last
export function insertAfter<T extends WithId>(items: T[], item: T, afterId: string | null): T[] {
  const rest = items.filter((i) => i.id !== item.id);
  const after = afterId === null ? -1 : rest.findIndex((i) => i.id === afterId);
  const at = afterId !== null && after === -1 ? rest.length : after + 1;
  rest.splice(at, 0, item);
  return rest;
}

// The list with one item moved to `index` (counted in the list without that item). The same
// array when the item is not there or already at that index, so nothing re-renders for nothing
export function moveTo<T extends WithId>(items: T[], id: string, index: number): T[] {
  const from = items.findIndex((item) => item.id === id);
  if (from === -1 || from === index) return items;
  const rest = items.filter((item) => item.id !== id);
  rest.splice(clamp(index, rest.length), 0, items[from]);
  return rest;
}

// Cards by column id, with `card` taken out of whichever list has it and put into the list of
// `columnId` at `index`. The same map when the card is already there, and the same arrays for
// the columns it doesn't touch
export function placeCard<T extends WithId>(
  lists: Map<string, T[]>,
  card: T,
  columnId: string,
  index: number,
): Map<string, T[]> {
  const target = lists.get(columnId);
  if (!target) return lists;
  const at = clamp(index, target.filter((c) => c.id !== card.id).length);
  if (target[at]?.id === card.id) return lists;
  const result = new Map<string, T[]>();
  for (const [id, cards] of lists) {
    const without = cards.some((c) => c.id === card.id)
      ? cards.filter((c) => c.id !== card.id)
      : cards;
    result.set(
      id,
      id === columnId ? [...without.slice(0, at), card, ...without.slice(at)] : without,
    );
  }
  return result;
}

// The item right above `index`, or null at the top: what the server needs to know about a
// drop. While a filter is on, the list holds only the visible cards, so a card goes after the
// visible card above it, as the user saw it
export function itemAbove<T extends WithId>(items: T[], index: number): string | null {
  return index > 0 ? (items[index - 1]?.id ?? null) : null;
}
