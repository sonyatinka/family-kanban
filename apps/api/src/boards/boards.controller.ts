import { Controller, Delete, Get, HttpCode, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import {
  boardDetailsSchema,
  boardNameSchema,
  boardSummarySchema,
  type BoardDetails,
  type BoardNameRequest,
  type BoardSummary,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { BoardResource, FamilyResource } from '../access/resources';
import { ZodBody } from '../common/zod-body.decorator';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { BoardsService } from './boards.service';
import { Broadcast } from '../realtime/broadcast';

// A family's boards. @Requires checks membership (non-members get 404) and the role
@ApiTags('boards')
@Controller('families/:familyId/boards')
export class FamilyBoardsController {
  constructor(private readonly boards: BoardsService) {}

  // POST /api/families/:familyId/boards → 201, the new board with its default columns
  @Post()
  @Requires('board.manage', 'familyId')
  @Broadcast(['boards'])
  @ApiDoc({
    summary: 'Create a board with the columns To do, In progress, Done (parents only)',
    status: 201,
    returns: boardDetailsSchema,
    errors: {
      400: 'Invalid family id or board name',
      403: 'I am not a parent of this family',
      404: 'No such family, or I am not a member',
    },
  })
  create(
    @Resource('family') family: FamilyResource,
    @ZodBody(boardNameSchema) body: BoardNameRequest,
  ): Promise<BoardDetails> {
    return this.boards.create(family, body);
  }

  // GET /api/families/:familyId/boards → the family's boards, oldest first
  @Get()
  @Requires('board.view', 'familyId')
  @ApiDoc({
    summary: "The family's boards, oldest first",
    status: 200,
    returns: z.array(boardSummarySchema),
    errors: { 400: 'Invalid family id', 404: 'No such family, or I am not a member' },
  })
  list(@Resource('family') family: FamilyResource): Promise<BoardSummary[]> {
    return this.boards.list(family);
  }
}

// One board. The URL has no family id: nesting every level (/families/…/boards/…/columns/…)
// makes long URLs. The access check finds the board's family and the caller's role in it
@ApiTags('boards')
@Controller('boards')
export class BoardsController {
  constructor(private readonly boards: BoardsService) {}

  // GET /api/boards/:boardId → the board with its columns and cards
  @Get(':boardId')
  @Requires('board.view', 'boardId')
  @ApiDoc({
    summary: 'A board with its columns and cards',
    status: 200,
    returns: boardDetailsSchema,
    errors: { 400: 'Invalid board id', 404: 'No such board, or I am not in its family' },
  })
  get(@Resource('board') board: BoardResource): Promise<BoardDetails> {
    return this.boards.get(board);
  }

  // PATCH /api/boards/:boardId → the renamed board
  @Patch(':boardId')
  @Requires('board.manage', 'boardId')
  @Broadcast(['board', 'boards'])
  @ApiDoc({
    summary: 'Rename a board (parents only)',
    status: 200,
    returns: boardSummarySchema,
    errors: {
      400: 'Invalid board id or name',
      403: 'I am not a parent of this family',
      404: 'No such board, or I am not in its family',
    },
  })
  rename(
    @Resource('board') board: BoardResource,
    @ZodBody(boardNameSchema) body: BoardNameRequest,
  ): Promise<BoardSummary> {
    return this.boards.rename(board, body);
  }

  // DELETE /api/boards/:boardId → 204; the columns and cards are deleted with it
  @Delete(':boardId')
  @HttpCode(204)
  @Requires('board.manage', 'boardId')
  @Broadcast(['board', 'boards'])
  @ApiDoc({
    summary: 'Delete a board with all its columns and cards (parents only)',
    status: 204,
    errors: {
      400: 'Invalid board id',
      403: 'I am not a parent of this family',
      404: 'No such board, or I am not in its family',
    },
  })
  remove(@Resource('board') board: BoardResource): Promise<void> {
    return this.boards.remove(board);
  }
}
