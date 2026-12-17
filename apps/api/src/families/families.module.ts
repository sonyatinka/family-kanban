import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { FamiliesController } from './families.controller';
import { FamiliesService } from './families.service';
import { MembersController } from './members.controller';
import { MembersService } from './members.service';

@Module({
  // AccessModule: @Requires on the members routes. AuthModule: LoginLimiter, since a new PIN
  // clears a child's failed attempts
  imports: [AccessModule, AuthModule],
  controllers: [FamiliesController, MembersController],
  providers: [FamiliesService, MembersService],
  // The invites module returns the joined family through this service
  exports: [FamiliesService],
})
export class FamiliesModule {}
