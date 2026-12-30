import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { and, asc, desc, eq, gt, ne, or, sql } from 'drizzle-orm';
import { generateKeyBetween } from 'fractional-indexing';
import {
  CARD_CHANGED,
  PERMISSIONS,
  type CardConflict,
  type CardInfo,
  type CreateCardRequest,
  type MoveCardRequest,
  type UpdateCardRequest,
  type ValidationErrorResponse,
} from '@family/shared';
import { Resources, type CardResource, type ColumnResource } from '../access/resources';
import { DB, type Database, type Tx } from '../db/db.module';
import { cards } from '../db/schema';
import { lockMember } from '../families/membership-locks';
import { isDeletedUser, USER_NOT_FOUND } from '../users/adult-account';
import { toCardInfo } from './mappers';
import {
  CARD_COLUMN_FK,
  CARD_POSITION_UNIQUE,
  notFoundOnForeignKey,
  withPositionRetry,
} from './positions';

const BOARD_CHANGED = 'The board has changed, reload it';

// The access check (@Requires in the controllers) has found the column or card already and
// checked the caller's role: a child or a guest gets here only with their own card
@Injectable()
export class CardsService {
  constructor(
    @Inject(DB) private readonly db: Database,
    private readonly resources: Resources,
  ) {}

  // A new card goes to the end of the column
  async create(column: ColumnResource, userId: string, data: CreateCardRequest): Promise<CardInfo> {
    const columnId = column.column.id;
    try {
      // Each attempt is its own transaction: after an error Postgres refuses every further
      // query of the transaction, so a retry can't continue the failed one
      return await withPositionRetry(CARD_POSITION_UNIQUE, () =>
        this.db.transaction(async (tx) => {
          await this.requireAssignee(tx, column.familyId, data.assigneeId);
          const [last] = await tx
            .select({ position: cards.position })
            .from(cards)
            .where(eq(cards.columnId, columnId))
            .orderBy(desc(cards.position))
            .limit(1);
          const [card] = await tx
            .insert(cards)
            .values({
              columnId,
              title: data.title,
              description: data.description,
              assigneeId: data.assigneeId,
              dueDate: data.dueDate,
              position: generateKeyBetween(last?.position ?? null, null),
              createdBy: userId,
            })
            .returning();
          return toCardInfo(card);
        }),
      );
    } catch (err) {
      // A child account removed (and so deleted) while its request was on the way
      if (isDeletedUser(err)) throw new UnauthorizedException(USER_NOT_FOUND);
      throw notFoundOnForeignKey(err, CARD_COLUMN_FK, 'Column not found');
    }
  }

  // Changes only the fields that were sent, and only if the card still has the version the edit
  // was made on. A body with only the version changes nothing (and checks nothing)
  async update(target: CardResource, userId: string, data: UpdateCardRequest): Promise<CardInfo> {
    const { version, ...fields } = data;
    if (Object.values(fields).every((v) => v === undefined)) return toCardInfo(target.card);

    const result = await this.db.transaction(async (tx) => {
      if (fields.assigneeId !== undefined) {
        await this.requireAssignee(tx, target.familyId, fields.assigneeId);
      }
      // One statement checks and writes: a check followed by a separate write would let two
      // edits made on the same version both pass. The row lock of the UPDATE makes the second
      // one wait; it then reads the row again (READ COMMITTED), sees the new version and skips it
      const [row] = await tx
        .update(cards)
        // Drizzle leaves out keys whose value is undefined; null sets NULL. The database's
        // clock, like created_at (defaultNow()): the API's clock may drift from it
        .set({ ...fields, version: sql`${cards.version} + 1`, updatedAt: sql`now()` })
        .where(and(this.stillAllowed(target, userId), eq(cards.version, version)))
        .returning();
      if (row) return { updated: row };
      // Nothing written: deleted, no longer mine (a child or a guest), or a newer version. The
      // card as it is now tells which, read in the same transaction
      const [now] = await tx.select().from(cards).where(this.stillAllowed(target, userId));
      return { current: now };
    });
    if (result.updated) return toCardInfo(result.updated);
    if (!result.current) throw this.gone(target);
    const body: CardConflict = {
      statusCode: 409,
      message: CARD_CHANGED,
      card: toCardInfo(result.current),
    };
    throw new ConflictException(body);
  }

  async remove(target: CardResource, userId: string): Promise<void> {
    const deleted = await this.db
      .delete(cards)
      .where(this.stillAllowed(target, userId))
      .returning({ id: cards.id });
    // A parent deleting a card someone else has just deleted: the card is gone either way
    if (deleted.length === 0 && this.grant(target) === 'own') throw this.gone(target);
  }

  // Puts the card into a column of the same board, after another card or first (afterCardId
  // null). The key goes between that card and the next one, read now, so a card someone else
  // has put there in the meantime is taken into account
  async move(target: CardResource, userId: string, data: MoveCardRequest): Promise<CardInfo> {
    const cardId = target.card.id;
    // The card from the URL was checked by the guard; the column from the body is checked here.
    // A column of another family is "not found", like a missing one
    const column = await this.resources.column(data.columnId, userId);
    // Moving between boards isn't a feature: a column of another board is "not found" here
    if (column.column.boardId !== target.boardId) throw new NotFoundException('Column not found');
    const { afterCardId } = data;
    if (afterCardId === cardId)
      throw new BadRequestException("A card can't be placed after itself");
    const columnId = column.column.id;

    try {
      return await withPositionRetry(CARD_POSITION_UNIQUE, async () => {
        let after: string | null = null;
        if (afterCardId) {
          const [row] = await this.db
            .select({ position: cards.position })
            .from(cards)
            .where(and(eq(cards.id, afterCardId), eq(cards.columnId, columnId)));
          // Moved or deleted meanwhile: the client's picture of the board is stale
          if (!row) throw new ConflictException(BOARD_CHANGED);
          after = row.position;
        }
        // The next card after that place, not counting the card being moved
        const [next] = await this.db
          .select({ position: cards.position })
          .from(cards)
          .where(
            and(
              eq(cards.columnId, columnId),
              ne(cards.id, cardId),
              after === null ? undefined : gt(cards.position, after),
            ),
          )
          .orderBy(asc(cards.position))
          .limit(1);

        const [moved] = await this.db
          .update(cards)
          .set({
            columnId,
            position: generateKeyBetween(after, next?.position ?? null),
            updatedAt: sql`now()`,
          })
          .where(this.stillAllowed(target, userId))
          .returning();
        if (!moved) throw this.gone(target);
        return toCardInfo(moved);
      });
    } catch (err) {
      throw notFoundOnForeignKey(err, CARD_COLUMN_FK, 'Column not found');
    }
  }

  private grant(target: CardResource) {
    return PERMISSIONS['card.edit'].grants[target.role];
  }

  // The WHERE of a write to the card. For a child or a guest it also checks that the card is
  // still theirs: the guard checked it a moment ago, but a parent may have reassigned the card
  // since, and a check followed by a separate write would let the write through
  private stillAllowed(target: CardResource, userId: string) {
    const own =
      this.grant(target) === 'own'
        ? or(eq(cards.createdBy, userId), eq(cards.assigneeId, userId))
        : undefined;
    return and(eq(cards.id, target.card.id), own);
  }

  // The write matched no row: the card was deleted, or (for a child or a guest) it is no longer
  // theirs. One query can't tell which, and either way the client's board is out of date
  private gone(target: CardResource) {
    return this.grant(target) === 'own'
      ? new ConflictException(BOARD_CHANGED)
      : new NotFoundException('Card not found');
  }

  // The assignee must be a member of the board's family. The error has the same shape as a
  // validation error, so the card form shows it under the assignee field. The check locks the
  // membership (lockMember) until the card is written in the same transaction, so a removal of
  // the person can't slip in between: it waits, then clears this card with their others
  private async requireAssignee(tx: Tx, familyId: string, assigneeId: string | null) {
    if (assigneeId === null) return;
    if (await lockMember(tx, familyId, assigneeId)) return;
    const body: ValidationErrorResponse = {
      statusCode: 400,
      message: 'Validation failed',
      errors: { assigneeId: ['Choose a member of this family'] },
    };
    throw new BadRequestException(body);
  }
}
