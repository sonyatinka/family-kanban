import { Module } from '@nestjs/common';
import { AccessGuard } from './access.guard';
import { Resources } from './resources';

// Who may reach what: @Requires(action, param) on a route applies AccessGuard. A module that
// uses @Requires imports this one: Nest builds the guard in the controller's module, and the
// guard needs Resources there
@Module({
  providers: [Resources, AccessGuard],
  exports: [Resources],
})
export class AccessModule {}
