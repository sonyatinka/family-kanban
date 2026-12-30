import { Controller, Delete, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  createChildSchema,
  familyMemberInfoSchema,
  setPinSchema,
  updateMemberRoleSchema,
  type CreateChildRequest,
  type FamilyMemberInfo,
  type SetPinRequest,
  type UpdateMemberRoleRequest,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { FamilyResource } from '../access/resources';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { uuidParam } from '../common/uuid-param';
import { ZodBody } from '../common/zod-body.decorator';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { MembersService } from './members.service';
import { Broadcast, SocketId } from '../realtime/broadcast';

const LAST_PARENT = 'The family would be left without a parent';

// The members of a family: parents change roles and remove members, anyone may leave
@ApiTags('families')
@Controller('families/:familyId')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  // PATCH /api/families/:familyId/members/:userId → the member with the new role
  @Patch('members/:userId')
  @Requires('member.manage', 'familyId')
  @Broadcast(['members'])
  @ApiDoc({
    summary: "Change a member's role (parents only)",
    description:
      'A parent who stops being one loses the invites they created that nobody has used yet.',
    status: 200,
    returns: familyMemberInfoSchema,
    errors: {
      400: 'Invalid family or user id, or role',
      403: 'I am not a parent of this family',
      404: 'No such family or member',
      409: `${LAST_PARENT}, or a child account would get another role than child`,
    },
  })
  changeRole(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @Param('userId', uuidParam('Invalid user id')) userId: string,
    @ZodBody(updateMemberRoleSchema) body: UpdateMemberRoleRequest,
  ): Promise<FamilyMemberInfo> {
    return this.members.changeRole(family, user.id, userId, body.role);
  }

  // DELETE /api/families/:familyId/members/:userId → 204
  @Delete('members/:userId')
  @HttpCode(204)
  @Requires('member.manage', 'familyId')
  @Broadcast(['members'])
  @ApiDoc({
    summary: 'Remove a member (parents only)',
    description:
      "The member is no longer the assignee of the family's cards. A child account is deleted. " +
      'Removing myself is leaving.',
    status: 204,
    errors: {
      400: 'Invalid family or user id',
      403: 'I am not a parent of this family',
      404: 'No such family or member',
      409: LAST_PARENT,
    },
  })
  remove(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @Param('userId', uuidParam('Invalid user id')) userId: string,
    @SocketId() except: string | undefined,
  ): Promise<void> {
    return this.members.remove(family, user.id, userId, except);
  }

  // POST /api/families/:familyId/children → 201, the new child account as a member
  @Post('children')
  @Requires('member.manage', 'familyId')
  @Broadcast(['members'])
  @ApiDoc({
    summary: 'Create a child account (parents only)',
    description:
      'No email or password: the child logs in with the PIN on a device the family trusts.',
    status: 201,
    returns: familyMemberInfoSchema,
    errors: {
      400: 'Invalid family id, name or PIN (4 to 6 digits)',
      403: 'I am not a parent of this family',
      404: 'No such family, or I am not a member',
    },
  })
  createChild(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @ZodBody(createChildSchema) body: CreateChildRequest,
  ): Promise<FamilyMemberInfo> {
    return this.members.createChild(family, user.id, body);
  }

  // PUT /api/families/:familyId/children/:userId/pin → 204
  @Put('children/:userId/pin')
  @HttpCode(204)
  @Requires('member.manage', 'familyId')
  @ApiDoc({
    summary: "Set a child account's PIN (parents only)",
    description: 'Logs the child out everywhere and clears the failed PIN attempts.',
    status: 204,
    errors: {
      400: 'Invalid family or user id, or PIN',
      403: 'I am not a parent of this family',
      404: 'No such family or member',
      409: 'The member is an adult and logs in with a password',
    },
  })
  setPin(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @Param('userId', uuidParam('Invalid user id')) userId: string,
    @ZodBody(setPinSchema) body: SetPinRequest,
  ): Promise<void> {
    return this.members.setPin(family, user.id, userId, body.pin);
  }

  // POST /api/families/:familyId/leave → 204
  @Post('leave')
  @HttpCode(204)
  @Requires('family.leave', 'familyId')
  @Broadcast(['members'])
  @ApiDoc({
    summary: 'Leave the family',
    description:
      'The last member leaving deletes the family with its boards. The last parent can leave ' +
      'only when nobody else stays.',
    status: 204,
    errors: {
      400: 'Invalid family id',
      404: 'No such family, or I am not a member',
      409: `${LAST_PARENT}, or I am a child account (a parent removes it)`,
    },
  })
  leave(
    @CurrentUser() user: AuthUser,
    @Resource('family') family: FamilyResource,
    @SocketId() except: string | undefined,
  ): Promise<void> {
    return this.members.leave(family, user.id, except);
  }
}
