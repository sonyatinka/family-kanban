import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { FamiliesController } from './families.controller';
import { FamiliesService } from './families.service';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';

@Module({
  // AccessModule: @Requires on the members routes
  imports: [AccessModule],
  controllers: [FamiliesController, MembersController],
  providers: [FamiliesService, MembersService],
  // The invites module returns the joined family through this service
  exports: [FamiliesService],
})
export class FamiliesModule {}
