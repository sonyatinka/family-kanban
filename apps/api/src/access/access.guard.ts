import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { can, PERMISSIONS, type Action } from '@family/shared';
import type { AuthenticatedRequest } from '../auth/auth.decorators';
import { Resources, type AnyResource, type ResourceKind } from './resources';

// The URL parameters a route can be checked by, what each one names, and the 400 message for
// a value that isn't a UUID
export const ID_PARAMS = {
  familyId: { kind: 'family', invalid: 'Invalid family id' },
  boardId: { kind: 'board', invalid: 'Invalid board id' },
  columnId: { kind: 'column', invalid: 'Invalid column id' },
  cardId: { kind: 'card', invalid: 'Invalid card id' },
} as const satisfies Record<string, { kind: ResourceKind; invalid: string }>;

export type IdParam = keyof typeof ID_PARAMS;

export interface Requirement {
  action: Action;
  param: IdParam;
}

export const REQUIRES = 'requires';

export type AccessRequest = AuthenticatedRequest & { resource?: AnyResource };

// Postgres accepts any 8-4-4-4-12 hex string as a uuid; anything else fails the cast with 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Applied by @Requires(action, param). Runs after the global JwtAuthGuard (global guards run
// first) and before pipes, so before the body is validated:
// 1. the id isn't a UUID → 400, without a database query;
// 2. no such item, or the caller isn't in its family → 404, the same answer for both;
// 3. the caller's role doesn't allow the action, or the card isn't theirs → 403;
// 4. otherwise the item goes into the request, for @Resource() in the controller.
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly resources: Resources,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const rule = this.reflector.get<Requirement | undefined>(REQUIRES, context.getHandler());
    if (!rule) throw new Error('AccessGuard is applied by @Requires(), not on its own');
    const request = context.switchToHttp().getRequest<AccessRequest>();
    const user = request.user;
    if (!user) throw new Error('AccessGuard on a route without token verification');

    const { kind, invalid } = ID_PARAMS[rule.param];
    const id = request.params[rule.param];
    if (typeof id !== 'string' || !UUID.test(id)) throw new BadRequestException(invalid);

    const resource = await this.resources.find(kind, id, user.id);
    const card = resource.kind === 'card' ? resource.card : undefined;
    if (!can(resource.role, rule.action, user.id, card)) {
      throw new ForbiddenException(PERMISSIONS[rule.action].denied);
    }
    request.resource = resource;
    return true;
  }
}
