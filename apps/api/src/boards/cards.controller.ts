import { Controller, Delete, HttpCode, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  cardConflictSchema,
  cardInfoSchema,
  createCardSchema,
  moveCardSchema,
  updateCardSchema,
  type CardInfo,
  type CreateCardRequest,
  type MoveCardRequest,
  type UpdateCardRequest,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { CardResource, ColumnResource } from '../access/resources';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { ZodBody } from '../common/zod-body.decorator';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { CardsService } from './cards.service';
import { Broadcast } from '../realtime/broadcast';

// A child or a guest may change only cards they created or that are assigned to them
const NOT_MINE = 'I am a child or a guest, and the card is neither mine nor assigned to me';
// For a child or a guest the write itself checks that the card is still theirs
const CHANGED = 'For a child or a guest: the card was deleted or reassigned meanwhile';

// Adding a card to a column: any member of the family
@ApiTags('cards')
@Controller('columns/:columnId/cards')
export class ColumnCardsController {
  constructor(private readonly cards: CardsService) {}

  // POST /api/columns/:columnId/cards → 201, the new card at the end of the column
  @Post()
  @Requires('card.create', 'columnId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Add a card at the end of the column',
    status: 201,
    returns: cardInfoSchema,
    errors: {
      400: 'Invalid column id or fields; the assignee is not in the family (errors.assigneeId)',
      404: 'No such column, or I am not in its family',
      409: 'The board is changing right now (three attempts failed), try again',
    },
  })
  create(
    @CurrentUser() user: AuthUser,
    @Resource('column') column: ColumnResource,
    @ZodBody(createCardSchema) body: CreateCardRequest,
  ): Promise<CardInfo> {
    return this.cards.create(column, user.id, body);
  }
}

// One card, addressed by its own id (the access check finds the board's family)
@ApiTags('cards')
@Controller('cards')
export class CardsController {
  constructor(private readonly cards: CardsService) {}

  // PATCH /api/cards/:cardId → the card; only the sent fields change, null clears a field
  @Patch(':cardId')
  @Requires('card.edit', 'cardId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Change a card',
    description:
      'Send the version of the card the edit was made on. Only the sent fields change; null clears assigneeId or dueDate; a body with only the version changes nothing.',
    status: 200,
    returns: cardInfoSchema,
    errors: {
      400: 'Invalid card id or fields, no version; the assignee is not in the family (errors.assigneeId)',
      403: NOT_MINE,
      404: 'No such card, or I am not in its family',
      409: `The card has a newer version: someone changed it meanwhile (CardConflict, with the card as it is now). ${CHANGED}`,
    },
    errorBodies: { 409: cardConflictSchema },
  })
  update(
    @CurrentUser() user: AuthUser,
    @Resource('card') card: CardResource,
    @ZodBody(updateCardSchema) body: UpdateCardRequest,
  ): Promise<CardInfo> {
    return this.cards.update(card, user.id, body);
  }

  // POST /api/cards/:cardId/move → 200, the card in its new column and position
  @Post(':cardId/move')
  @HttpCode(200)
  @Requires('card.edit', 'cardId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Move a card into a column, after another card or first',
    description: 'The server computes the new position key; the client only says where.',
    status: 200,
    returns: cardInfoSchema,
    errors: {
      400: 'Invalid id, or the card is placed after itself',
      403: NOT_MINE,
      404: 'No such card, or the column is not on the same board',
      409: `afterCardId is not in the target column (reload the board), or the board is busy. ${CHANGED}`,
    },
  })
  move(
    @CurrentUser() user: AuthUser,
    @Resource('card') card: CardResource,
    @ZodBody(moveCardSchema) body: MoveCardRequest,
  ): Promise<CardInfo> {
    return this.cards.move(card, user.id, body);
  }

  // DELETE /api/cards/:cardId → 204
  @Delete(':cardId')
  @HttpCode(204)
  @Requires('card.edit', 'cardId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Delete a card',
    status: 204,
    errors: {
      400: 'Invalid card id',
      403: NOT_MINE,
      404: 'No such card, or I am not in its family',
      409: CHANGED,
    },
  })
  remove(@CurrentUser() user: AuthUser, @Resource('card') card: CardResource): Promise<void> {
    return this.cards.remove(card, user.id);
  }
}
