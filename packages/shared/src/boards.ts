import { z } from 'zod';
import { freeText, requiredText } from './text';

// Creating and renaming a board take the same body
export const boardNameSchema = z.object({
  name: requiredText('Board name', 100, 'Enter a board name'),
});

export type BoardNameRequest = z.infer<typeof boardNameSchema>;

// Creating and renaming a column take the same body
export const columnNameSchema = z.object({
  name: requiredText('Column name', 50, 'Enter a column name'),
});

export type ColumnNameRequest = z.infer<typeof columnNameSchema>;

// Moving a column: put it after this column, or first (null). The server computes the new key
export const moveColumnSchema = z.object({
  afterColumnId: z.uuid({ error: 'Invalid column id' }).nullable(),
});

export type MoveColumnRequest = z.infer<typeof moveColumnSchema>;

const cardTitle = requiredText('Title', 200, 'Enter a title');
const cardDescription = freeText('Description', 5000);
// A member of the board's family (checked by the server), or null for nobody
const cardAssignee = z.uuid({ error: 'Invalid assignee' }).nullable();

// The range of due dates. A due date in the past is fine (an overdue task), so the bounds are
// fixed and wide: they catch a mistyped year ("0026", "2206"), and the year 0000, which Zod
// accepts but Postgres has no such year. Rules like this one may be stricter than data saved
// before them, so the card form validates only the fields the user changed
export const DUE_DATE_MIN = '2000-01-01';
export const DUE_DATE_MAX = '2099-12-31';

// ISO 8601 calendar day, "2026-11-30": unambiguous and sorts as text in date order, so the
// range check compares strings. The web app shows it in a human format; Zod also rejects
// days like 2026-02-30
const cardDueDate = z.iso
  // abort: a malformed date gets only this message, the range check doesn't run on it
  .date({ error: 'Enter a date as YYYY-MM-DD', abort: true })
  .refine((d) => d >= DUE_DATE_MIN && d <= DUE_DATE_MAX, 'Enter a date between 2000 and 2099')
  .nullable();

export const createCardSchema = z.object({
  title: cardTitle,
  description: cardDescription.default(''),
  assigneeId: cardAssignee.default(null),
  dueDate: cardDueDate.default(null),
});

export type CreateCardRequest = z.infer<typeof createCardSchema>;

// The card's version an edit was made on (CardInfo.version). The ceiling is Postgres's integer:
// a bigger number would fail the query with a 500 instead of a 400
const cardVersion = z
  .int({ error: 'Send the version of the card you edited' })
  .min(1, { error: 'Invalid version' })
  .max(2147483647, { error: 'Invalid version' })
  .describe('The version of the card the edit was made on, from CardInfo.version');

// PATCH: only the fields that are sent change; null clears the assignee or the due date.
// A body with only the version changes nothing. The version is required: the edit is written
// only if the card still has it, otherwise 409 with the card as it is now (CardConflict)
export const updateCardSchema = z.object({
  version: cardVersion,
  title: cardTitle.optional(),
  description: cardDescription.optional(),
  assigneeId: cardAssignee.optional(),
  dueDate: cardDueDate.optional(),
});

export type UpdateCardRequest = z.infer<typeof updateCardSchema>;

// Moving a card: into this column (of the same board), after this card or first (null).
// The server computes the new key between that card and the next one
export const moveCardSchema = z.object({
  columnId: z.uuid({ error: 'Invalid column id' }),
  afterCardId: z.uuid({ error: 'Invalid card id' }).nullable(),
});

export type MoveCardRequest = z.infer<typeof moveCardSchema>;

// Fractional-indexing key; items are sorted by it in byte order, as JavaScript compares strings
const position = z
  .string()
  .describe('Order key: sort by it as plain strings (byte order). Never compute it on the client');

// A board in the family's list of boards
export const boardSummarySchema = z.object({
  id: z.uuid(),
  familyId: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
});

export type BoardSummary = z.infer<typeof boardSummarySchema>;

export const cardInfoSchema = z.object({
  id: z.uuid(),
  columnId: z.uuid(),
  title: z.string(),
  description: z.string(),
  assigneeId: z.uuid().nullable().describe('A member of the family, or null when nobody'),
  dueDate: z.iso.date().nullable().describe('A calendar day without time, "2026-11-30"'),
  position,
  createdBy: z.uuid().nullable(),
  version: z
    .int()
    .min(1)
    .describe(
      'Grows by one with every PATCH that sends a field (even with the value it already has) and when the assignee is cleared because they left the family; not with a move. Send it with PATCH',
    ),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type CardInfo = z.infer<typeof cardInfoSchema>;

// The 409 of PATCH /cards/:cardId when the card has a newer version than the edit was made on:
// someone changed it meanwhile. The answer carries the card as it is now, so the client can show
// both and let the person choose without another request. Other 409s have no `card`
export const CARD_CHANGED = 'Someone changed this card meanwhile';

export const cardConflictSchema = z.object({
  statusCode: z.literal(409),
  message: z.literal(CARD_CHANGED),
  card: cardInfoSchema.describe('The card as it is now'),
});

export type CardConflict = z.infer<typeof cardConflictSchema>;

// A column without its cards: the answer to creating, renaming and moving a column
export const columnSummarySchema = z.object({
  id: z.uuid(),
  boardId: z.uuid(),
  name: z.string(),
  position,
});

export type ColumnSummary = z.infer<typeof columnSummarySchema>;

export const columnInfoSchema = columnSummarySchema.extend({
  cards: z.array(cardInfoSchema).describe('Sorted by position'),
});

export type ColumnInfo = z.infer<typeof columnInfoSchema>;

// One board with its columns and cards, everything the board screen needs in one request
export const boardDetailsSchema = boardSummarySchema.extend({
  columns: z.array(columnInfoSchema).describe('Sorted by position'),
});

export type BoardDetails = z.infer<typeof boardDetailsSchema>;
