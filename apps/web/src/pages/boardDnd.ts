import {
  closestCenter,
  pointerWithin,
  rectIntersection,
  type Active,
  type Announcements,
  type CollisionDetection,
  type DroppableContainer,
  type Over,
  type ScreenReaderInstructions,
} from '@dnd-kit/core';

// Rules of drag and drop on the board screen that don't need React: what the draggable items
// carry, how dnd-kit decides what is under the dragged item, and what a screen reader hears.

// The data every draggable carries (useSortable's `data`). dnd-kit adds `sortable` with the
// item's index in its list. `columnId` of a card is the column it is shown in now, which
// during a drag may differ from the one in the cache
export type DragData =
  | { kind: 'card'; title: string; columnId: string; columnName: string }
  | { kind: 'column'; name: string };

type SortableData = DragData & { sortable?: { index: number; items: unknown[] } };

export function dragData(item: Active | Over | DroppableContainer | null): SortableData | null {
  return (item?.data.current as SortableData | undefined) ?? null;
}

function only(containers: DroppableContainer[], kind: DragData['kind']) {
  return containers.filter((c) => dragData(c)?.kind === kind);
}

// What the dragged item is over.
// A column: the closest column (its center), nothing else counts.
// A card: first the column under the pointer (for the keyboard, which has no pointer, the
// column the dragged card overlaps), then the closest card in that column. A column without
// cards is the target itself, so a card can be dropped into an empty column. Looking at the
// column first keeps a card from snapping to a card of the neighbouring column that happens
// to be closer
export const boardCollisions: CollisionDetection = (args) => {
  const { active, droppableContainers } = args;
  if (dragData(active)?.kind === 'column') {
    return closestCenter({ ...args, droppableContainers: only(droppableContainers, 'column') });
  }
  const columns = only(droppableContainers, 'column');
  const underPointer = pointerWithin({ ...args, droppableContainers: columns });
  const columnHits = underPointer.length
    ? underPointer
    : rectIntersection({ ...args, droppableContainers: columns });
  const columnId = columnHits[0]?.id;
  if (columnId === undefined) return [];
  const cards = only(droppableContainers, 'card').filter((c) => {
    const data = dragData(c);
    return data?.kind === 'card' && data.columnId === columnId;
  });
  if (cards.length === 0) return columnHits.slice(0, 1);
  return closestCenter({ ...args, droppableContainers: cards });
};

function name(item: Active | Over): string {
  const data = dragData(item);
  if (data?.kind === 'card') return `card ${data.title}`;
  if (data?.kind === 'column') return `column ${data.name}`;
  return 'the item';
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// "position 2 of 3" from dnd-kit's sortable data of the item under the dragged one
function position(over: Over): string {
  const sortable = dragData(over)?.sortable;
  return sortable ? `position ${sortable.index + 1} of ${sortable.items.length}` : '';
}

function place(active: Active, over: Over): string {
  const target = dragData(over);
  if (dragData(active)?.kind === 'column') return `at ${position(over)}`;
  if (target?.kind === 'column') return `in column ${target.name}`;
  if (target?.kind === 'card') {
    // Over itself: still in its place
    if (over.id === active.id) return `in column ${target.columnName}, ${position(over)}`;
    return `next to card ${target.title} in column ${target.columnName}`;
  }
  return '';
}

// dnd-kit reads these out through its own live region (role="status"). Its defaults say
// "Draggable item 6f0c… was moved over droppable area …", with ids instead of names
export const boardAnnouncements: Announcements = {
  onDragStart: ({ active }) => `Picked up ${name(active)}.`,
  onDragOver: ({ active, over }) =>
    over
      ? `${capitalized(name(active))} is ${place(active, over)}.`
      : `${capitalized(name(active))} is not over a place to drop it.`,
  onDragEnd: ({ active, over }) =>
    over
      ? `${capitalized(name(active))} was dropped ${place(active, over)}.`
      : `${capitalized(name(active))} was dropped where it was.`,
  onDragCancel: ({ active }) => `Moving ${name(active)} was cancelled.`,
};

// Read out with every drag handle (aria-describedby)
export const boardScreenReaderInstructions: ScreenReaderInstructions = {
  draggable:
    'To pick it up, press Space or Enter. Move it with the arrow keys, ' +
    'drop it with Space or Enter, or cancel with Escape.',
};
