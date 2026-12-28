import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { DevicesModule } from '../devices/devices.module';
import { UsersModule } from '../users/users.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { LoginLimiter } from './login-limiter';
import { RefreshTokensService } from './refresh-tokens.service';

@Module({
  imports: [
    UsersModule,
    // The PIN login finds the trusted device and the family's children through DevicesService
    DevicesModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        secret: config.getOrThrow<string>('JWT_ACCESS_SECRET'),
        // Short lifetime: a stolen access token works for 15 minutes at most,
        // and it can't be revoked because the server doesn't store JWTs
        signOptions: { algorithm: 'HS256', expiresIn: '15m' },
        // Accept HS256 only. Otherwise a forgery with alg: "none" or another algorithm
        // could pass verification in a library with unfortunate defaults
        verifyOptions: { algorithms: ['HS256'] },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    RefreshTokensService,
    LoginLimiter,
    // Global guard: checks the access token on every route except @Public() ones
    { provide: APP_GUARD, useClass: JwtAuthGuard },
  ],
  // A parent setting a new PIN clears the child's failed attempts (MembersService). JwtModule:
  // the real-time gateway checks a socket's access token with the same settings
  exports: [LoginLimiter, JwtModule],
})
export class AuthModule {}
