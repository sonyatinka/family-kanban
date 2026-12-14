import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import type { FamilyRole } from '@family/shared';
import { DB, type Database } from '../db/db.module';
import {
  boardColumns,
  boards,
  cards,
  familyMembers,
  type Board,
  type BoardColumn,
  type Card,
} from '../db/schema';

// What a route works on, found together with the caller's role in its family
interface InFamily {
  familyId: string;
  role: FamilyRole;
}
export interface FamilyResource extends InFamily {
  kind: 'family';
}
export interface BoardResource extends InFamily {
  kind: 'board';
  board: Board;
}
export interface ColumnResource extends InFamily {
  kind: 'column';
  column: BoardColumn;
}
export interface CardResource extends InFamily {
  kind: 'card';
  card: Card;
  // A card has no board_id: its board is its column's board
  boardId: string;
}
export type AnyResource = FamilyResource | BoardResource | ColumnResource | CardResource;
export type ResourceKind = AnyResource['kind'];

// Finds a family, a board, a column or a card together with the caller's role in its family.
// Each lookup is one query: the join with family_members finds no row both for a missing item
// and for someone else's, so the two get the same 404 and ids can't be probed
@Injectable()
export class Resources {
  constructor(@Inject(DB) private readonly db: Database) {}

  find(kind: ResourceKind, id: string, userId: string): Promise<AnyResource> {
    switch (kind) {
      case 'family':
        return this.family(id, userId);
      case 'board':
        return this.board(id, userId);
      case 'column':
        return this.column(id, userId);
      case 'card':
        return this.card(id, userId);
    }
  }

  async family(familyId: string, userId: string): Promise<FamilyResource> {
    const [row] = await this.db
      .select({ role: familyMembers.role })
      .from(familyMembers)
      .where(and(eq(familyMembers.familyId, familyId), eq(familyMembers.userId, userId)));
    if (!row) throw new NotFoundException('Family not found');
    return { kind: 'family', familyId, role: row.role };
  }

  async board(boardId: string, userId: string): Promise<BoardResource> {
    const [row] = await this.db
      .select({ board: boards, role: familyMembers.role })
      .from(boards)
      .innerJoin(familyMembers, this.member(userId))
      .where(eq(boards.id, boardId));
    if (!row) throw new NotFoundException('Board not found');
    return { kind: 'board', board: row.board, familyId: row.board.familyId, role: row.role };
  }

  async column(columnId: string, userId: string): Promise<ColumnResource> {
    const [row] = await this.db
      .select({ column: boardColumns, familyId: boards.familyId, role: familyMembers.role })
      .from(boardColumns)
      .innerJoin(boards, eq(boards.id, boardColumns.boardId))
      .innerJoin(familyMembers, this.member(userId))
      .where(eq(boardColumns.id, columnId));
    if (!row) throw new NotFoundException('Column not found');
    return { kind: 'column', ...row };
  }

  // card → column → board → family
  async card(cardId: string, userId: string): Promise<CardResource> {
    const [row] = await this.db
      .select({
        card: cards,
        boardId: boardColumns.boardId,
        familyId: boards.familyId,
        role: familyMembers.role,
      })
      .from(cards)
      .innerJoin(boardColumns, eq(boardColumns.id, cards.columnId))
      .innerJoin(boards, eq(boards.id, boardColumns.boardId))
      .innerJoin(familyMembers, this.member(userId))
      .where(eq(cards.id, cardId));
    if (!row) throw new NotFoundException('Card not found');
    return { kind: 'card', ...row };
  }

  // The caller's membership in the board's family
  private member(userId: string) {
    return and(eq(familyMembers.familyId, boards.familyId), eq(familyMembers.userId, userId));
  }
}
