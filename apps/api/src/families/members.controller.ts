import { Controller, Delete, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  familyMemberInfoSchema,
  updateMemberRoleSchema,
  type FamilyMemberInfo,
  type UpdateMemberRoleRequest,
} from '@family/shared';
import { Requires, Resource } from '../access/access.decorators';
import type { FamilyResource } from '../access/resources';
import { CurrentUser, type AuthUser } from '../auth/auth.decorators';
import { uuidParam } from '../common/uuid-param';
import { ZodBody } from '../common/zod-body.decorator';
import { ApiDoc } from '../swagger/api-doc.decorator';
import { MembersService } from './members.service';

const LAST_PARENT = 'The family would be left without a parent';

// The members of a family: parents change roles and remove members, anyone may leave
@ApiTags('families')
@Controller('families/:familyId')
export class MembersController {
  constructor(private readonly members: MembersService) {}

  // PATCH /api/families/:familyId/members/:userId → the member with the new role
  @Patch('members/:userId')
  @Requires('member.manage', 'familyId')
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
      409: LAST_PARENT,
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
  @ApiDoc({
    summary: 'Remove a member (parents only)',
    description:
      "The member is no longer the assignee of the family's cards. Removing myself is leaving.",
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
  ): Promise<void> {
    return this.members.remove(family, user.id, userId);
  }

  // POST /api/families/:familyId/leave → 204
  @Post('leave')
  @HttpCode(204)
  @Requires('family.leave', 'familyId')
  @ApiDoc({
    summary: 'Leave the family',
    description:
      'The last member leaving deletes the family with its boards. The last parent can leave ' +
      'only when nobody else stays.',
    status: 204,
    errors: {
      400: 'Invalid family id',
      404: 'No such family, or I am not a member',
      409: LAST_PARENT,
    },
  })
  leave(@CurrentUser() user: AuthUser, @Resource('family') family: FamilyResource): Promise<void> {
    return this.members.leave(family, user.id);
  }
}
