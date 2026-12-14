import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { FamiliesModule } from '../families/families.module';
import { BoardsController, FamilyBoardsController } from './boards.controller';
import { BoardsService } from './boards.service';
import { CardsController, ColumnCardsController } from './cards.controller';
import { CardsService } from './cards.service';
import { BoardColumnsController, ColumnsController } from './columns.controller';
import { ColumnsService } from './columns.service';

// Boards with their columns and cards: one feature
@Module({
  // AccessModule: @Requires on every route. FamiliesService: is the assignee a family member
  imports: [AccessModule, FamiliesModule],
  controllers: [
    FamilyBoardsController,
    BoardsController,
    BoardColumnsController,
    ColumnsController,
    ColumnCardsController,
    CardsController,
  ],
  providers: [BoardsService, ColumnsService, CardsService],
})
export class BoardsModule {}
