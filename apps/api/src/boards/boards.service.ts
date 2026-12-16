import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { asc, eq } from 'drizzle-orm';
import { generateNKeysBetween } from 'fractional-indexing';
import type { BoardDetails, BoardNameRequest, BoardSummary, CardInfo } from '@family/shared';
import type { BoardResource, FamilyResource } from '../access/resources';
import { DB, type Database } from '../db/db.module';
import { boardColumns, boards, cards } from '../db/schema';
import { toBoardSummary, toCardInfo, toColumnSummary } from './mappers';
import { BOARD_FAMILY_FK, notFoundOnForeignKey } from './positions';

// Every new board starts with these columns; they can be renamed and deleted later
const DEFAULT_COLUMNS = ['To do', 'In progress', 'Done'];

// Who may do what is checked before these methods run (@Requires in the controllers): they get
// the family or board already found, with the caller's role in it
@Injectable()
export class BoardsService {
  constructor(@Inject(DB) private readonly db: Database) {}

  // A board with the default columns
  async create(family: FamilyResource, data: BoardNameRequest): Promise<BoardDetails> {
    let boardId: string;
    try {
      // The board and its columns in one transaction: no board without columns is left behind
      boardId = await this.db.transaction(async (tx) => {
        const [board] = await tx
          .insert(boards)
          .values({ familyId: family.familyId, name: data.name })
          .returning({ id: boards.id });
        // ["a0", "a1", "a2"]: evenly spaced keys, so new columns fit in anywhere
        const keys = generateNKeysBetween(null, null, DEFAULT_COLUMNS.length);
        await tx
          .insert(boardColumns)
          .values(
            DEFAULT_COLUMNS.map((name, i) => ({ boardId: board.id, name, position: keys[i] })),
          );
        return board.id;
      });
    } catch (err) {
      // The last member left and deleted the family after the access check
      throw notFoundOnForeignKey(err, BOARD_FAMILY_FK, 'Family not found');
    }
    return this.read(boardId);
  }

  // The family's boards, oldest first
  async list(family: FamilyResource): Promise<BoardSummary[]> {
    const rows = await this.db
      .select()
      .from(boards)
      .where(eq(boards.familyId, family.familyId))
      .orderBy(asc(boards.createdAt));
    return rows.map(toBoardSummary);
  }

  // A board with its columns and cards, both sorted by position
  get(board: BoardResource): Promise<BoardDetails> {
    return this.read(board.board.id);
  }

  async rename(board: BoardResource, data: BoardNameRequest): Promise<BoardSummary> {
    const [renamed] = await this.db
      .update(boards)
      .set({ name: data.name })
      .where(eq(boards.id, board.board.id))
      .returning();
    // Deleted by someone else between the check and the update
    if (!renamed) throw new NotFoundException('Board not found');
    return toBoardSummary(renamed);
  }

  // Deletes the board with its columns and cards (ON DELETE CASCADE)
  async remove(board: BoardResource): Promise<void> {
    await this.db.delete(boards).where(eq(boards.id, board.board.id));
  }

  private async read(boardId: string): Promise<BoardDetails> {
    // The board, its columns and cards are read in one REPEATABLE READ transaction, so all
    // queries see the database at the same moment. In READ COMMITTED (the default) each query
    // has its own snapshot: a column created and a card moved into it between the two queries
    // would give a card whose column isn't in the list, and the card would silently drop out of
    // the answer. The board is read again here, although the access check has just found it:
    // a board deleted after the check is a 404, not its name with no columns
    const { board, columns, cardRows } = await this.db.transaction(
      async (tx) => {
        const [board] = await tx.select().from(boards).where(eq(boards.id, boardId));
        if (!board) throw new NotFoundException('Board not found');
        const columns = await tx
          .select()
          .from(boardColumns)
          .where(eq(boardColumns.boardId, boardId))
          .orderBy(asc(boardColumns.position));
        // All cards of the board in one query (through their columns), not one per column
        const cardRows = await tx
          .select({ card: cards })
          .from(cards)
          .innerJoin(boardColumns, eq(boardColumns.id, cards.columnId))
          .where(eq(boardColumns.boardId, boardId))
          .orderBy(asc(cards.position));
        return { board, columns, cardRows };
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );

    const cardsByColumn = new Map<string, CardInfo[]>();
    for (const { card } of cardRows) {
      const list = cardsByColumn.get(card.columnId) ?? [];
      list.push(toCardInfo(card));
      cardsByColumn.set(card.columnId, list);
    }

    return {
      ...toBoardSummary(board),
      columns: columns.map((c) => ({
        ...toColumnSummary(c),
        cards: cardsByColumn.get(c.id) ?? [],
      })),
    };
  }
}
