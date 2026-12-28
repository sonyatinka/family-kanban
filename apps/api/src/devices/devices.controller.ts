import { Controller, Delete, Get, HttpCode, Param, Post, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import {
  deviceInfoSchema,
  trustDeviceSchema,
  type DeviceInfo,
  type TrustDeviceRequest,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { FamilyResource } from '../access/resources';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { uuidParam } from '../common/uuid-param';
import { ZodBody } from '../common/zod-body.decorator';
import { secureCookies } from '../config/environment';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { DEVICE_COOKIE, deviceCookieOptions } from './device-cookie';
import { DevicesService } from './devices.service';
import { Broadcast } from '../realtime/broadcast';

// A family's trusted devices, where its children log in with a PIN: parents only
@ApiTags('devices')
@Controller('families/:familyId/devices')
export class DevicesController {
  private readonly secure: boolean;

  constructor(
    private readonly devices: DevicesService,
    config: ConfigService,
  ) {
    this.secure = secureCookies(config);
  }

  // POST /api/families/:familyId/devices → 201 and the family_device cookie for this browser
  @Post()
  @Requires('device.manage', 'familyId')
  @Broadcast(['devices'])
  @ApiDoc({
    summary: 'Trust this browser for PIN logins (parents only)',
    description:
      'Sets the family_device cookie (httpOnly, path /api/auth). A browser trusts one family: ' +
      'trusting it again replaces the cookie, and the old device stays in the list until revoked.',
    status: 201,
    returns: deviceInfoSchema,
    errors: {
      400: 'Invalid family id or device name',
      403: 'I am not a parent of this family',
      404: 'No such family, or I am not a member',
    },
  })
  async trust(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @ZodBody(trustDeviceSchema) body: TrustDeviceRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<DeviceInfo> {
    const { device, token } = await this.devices.trust(family, user.id, body.name);
    res.cookie(DEVICE_COOKIE, token, deviceCookieOptions(this.secure));
    return device;
  }

  // GET /api/families/:familyId/devices → the devices that still work
  @Get()
  @Requires('device.manage', 'familyId')
  @ApiDoc({
    summary: 'Trusted devices (parents only)',
    status: 200,
    returns: z.array(deviceInfoSchema),
    errors: {
      400: 'Invalid family id',
      403: 'I am not a parent of this family',
      404: 'No such family, or I am not a member',
    },
  })
  list(@Resource('family') family: FamilyResource): Promise<DeviceInfo[]> {
    return this.devices.list(family);
  }

  // DELETE /api/families/:familyId/devices/:deviceId → 204, no more PIN logins there
  @Delete(':deviceId')
  @HttpCode(204)
  @Requires('device.manage', 'familyId')
  @Broadcast(['devices'])
  @ApiDoc({
    summary: 'Revoke a trusted device (parents only)',
    description: 'Children already logged in on it stay logged in until they log out.',
    status: 204,
    errors: {
      400: 'Invalid family or device id',
      403: 'I am not a parent of this family',
      404: 'No such family or trusted device',
    },
  })
  revoke(
    @Resource('family') family: FamilyResource,
    @Param('deviceId', uuidParam('Invalid device id')) deviceId: string,
  ): Promise<void> {
    return this.devices.revoke(family, deviceId);
  }
}
