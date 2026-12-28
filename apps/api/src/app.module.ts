import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from './auth/auth.module';
import { BoardsModule } from './boards/boards.module';
import { validateEnvironment } from './config/environment';
import { DbModule } from './db/db.module';
import { DevicesModule } from './devices/devices.module';
import { FamiliesModule } from './families/families.module';
import { HealthModule } from './health/health.module';
import { InvitesModule } from './invites/invites.module';
import { RealtimeModule } from './realtime/realtime.module';
import { RedisModule } from './redis/redis.module';

@Module({
  imports: [
    // Reads .env from the monorepo root; stops at startup if NODE_ENV is missing or misspelled
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['../../.env', '.env'],
      validate: validateEnvironment,
    }),
    DbModule,
    RedisModule,
    RealtimeModule,
    HealthModule,
    AuthModule,
    FamiliesModule,
    DevicesModule,
    InvitesModule,
    BoardsModule,
  ],
})
export class AppModule {}
