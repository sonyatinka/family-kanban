import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';

@Module({
  // AccessModule: @Requires on the routes
  imports: [AccessModule],
  controllers: [DevicesController],
  providers: [DevicesService],
  // The PIN login (AuthModule) looks the device up through this service
  exports: [DevicesService],
})
export class DevicesModule {}
