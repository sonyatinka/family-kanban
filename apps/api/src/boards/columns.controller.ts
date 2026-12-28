import { Controller, Delete, HttpCode, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  columnNameSchema,
  columnSummarySchema,
  moveColumnSchema,
  type ColumnNameRequest,
  type ColumnSummary,
  type MoveColumnRequest,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { BoardResource, ColumnResource } from '../access/resources';
import { ZodBody } from '../common/zod-body.decorator';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { ColumnsService } from './columns.service';
import { Broadcast } from '../realtime/broadcast';

const NOT_PARENT = 'I am not a parent of this family';

// Adding a column to a board
@ApiTags('columns')
@Controller('boards/:boardId/columns')
export class BoardColumnsController {
  constructor(private readonly columns: ColumnsService) {}

  // POST /api/boards/:boardId/columns → 201, the new column at the end of the board
  @Post()
  @Requires('column.manage', 'boardId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Add a column at the end of the board (parents only)',
    status: 201,
    returns: columnSummarySchema,
    errors: {
      400: 'Invalid board id or column name',
      403: NOT_PARENT,
      404: 'No such board, or I am not in its family',
      409: 'The board is changing right now (three attempts failed), try again',
    },
  })
  create(
    @Resource('board') board: BoardResource,
    @ZodBody(columnNameSchema) body: ColumnNameRequest,
  ): Promise<ColumnSummary> {
    return this.columns.create(board, body);
  }
}

// One column, addressed by its own id (the access check finds the board's family)
@ApiTags('columns')
@Controller('columns')
export class ColumnsController {
  constructor(private readonly columns: ColumnsService) {}

  // PATCH /api/columns/:columnId → the renamed column
  @Patch(':columnId')
  @Requires('column.manage', 'columnId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Rename a column (parents only)',
    status: 200,
    returns: columnSummarySchema,
    errors: {
      400: 'Invalid column id or name',
      403: NOT_PARENT,
      404: 'No such column, or I am not in its family',
    },
  })
  rename(
    @Resource('column') column: ColumnResource,
    @ZodBody(columnNameSchema) body: ColumnNameRequest,
  ): Promise<ColumnSummary> {
    return this.columns.rename(column, body);
  }

  // POST /api/columns/:columnId/move → 200, the column with its new position
  @Post(':columnId/move')
  @HttpCode(200)
  @Requires('column.manage', 'columnId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Move a column after another one, or first (parents only)',
    description: 'The server computes the new position key; the client only says where.',
    status: 200,
    returns: columnSummarySchema,
    errors: {
      400: 'Invalid id, or the column is placed after itself',
      403: NOT_PARENT,
      404: 'No such column, or I am not in its family',
      409: 'afterColumnId is not on this board (reload it), or the board is busy',
    },
  })
  move(
    @Resource('column') column: ColumnResource,
    @ZodBody(moveColumnSchema) body: MoveColumnRequest,
  ): Promise<ColumnSummary> {
    return this.columns.move(column, body);
  }

  // DELETE /api/columns/:columnId → 204; 409 if the column still has cards
  @Delete(':columnId')
  @HttpCode(204)
  @Requires('column.manage', 'columnId')
  @Broadcast(['board'])
  @ApiDoc({
    summary: 'Delete an empty column (parents only)',
    status: 204,
    errors: {
      400: 'Invalid column id',
      403: NOT_PARENT,
      404: 'No such column, or I am not in its family',
      409: 'The column has cards: move or delete them first',
    },
  })
  remove(@Resource('column') column: ColumnResource): Promise<void> {
    return this.columns.remove(column);
  }
}
