import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RealtimeGateway } from './realtime.gateway';

// Global: services in every module tell the gateway about changes to rooms, and @Broadcast
// routes in every module send events. AuthModule: JwtService, to check a socket's access token
@Global()
@Module({
  imports: [AuthModule],
  providers: [RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
