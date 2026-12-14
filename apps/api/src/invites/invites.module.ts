import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { FamiliesModule } from '../families/families.module';
import { FamilyInvitesController, InvitesController } from './invites.controller';
import { InvitesService } from './invites.service';

@Module({
  // AccessModule: @Requires on the family's invite routes. FamiliesService: is the person
  // already in the family, and the family returned after joining
  imports: [AccessModule, FamiliesModule],
  controllers: [FamilyInvitesController, InvitesController],
  providers: [InvitesService],
})
export class InvitesModule {}
