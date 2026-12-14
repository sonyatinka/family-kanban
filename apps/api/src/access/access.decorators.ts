import {
  applyDecorators,
  createParamDecorator,
  SetMetadata,
  UseGuards,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiParam } from '@nestjs/swagger';
import type { Action } from '@family/shared';
import {
  AccessGuard,
  REQUIRES,
  type AccessRequest,
  type IdParam,
  type Requirement,
} from './access.guard';
import type { ResourceKind } from './resources';

// @Requires('card.edit', 'cardId'): the route works on the card from the URL parameter cardId,
// and the caller must be allowed to edit it (PERMISSIONS in @family/shared). The controller
// gets the card with @Resource('card'). The id is checked by the guard, not by a pipe (guards
// run before pipes), so the route has no @Param for it; ApiParam describes it in Swagger.
export function Requires(action: Action, param: IdParam) {
  const rule: Requirement = { action, param };
  return applyDecorators(
    SetMetadata(REQUIRES, rule),
    UseGuards(AccessGuard),
    ApiParam({ name: param, type: String, format: 'uuid' }),
  );
}

// The item AccessGuard found, in a controller method parameter: @Resource('card') card:
// CardResource. On a route without @Requires (or with another kind) it throws, so a forgotten
// check fails with 500 instead of running the route unchecked, as @CurrentUser() does
export const Resource = createParamDecorator((kind: ResourceKind, ctx: ExecutionContext) => {
  const resource = ctx.switchToHttp().getRequest<AccessRequest>().resource;
  if (resource?.kind !== kind) {
    throw new Error(`@Resource('${kind}') on a route without @Requires for a ${kind} id`);
  }
  return resource;
});
