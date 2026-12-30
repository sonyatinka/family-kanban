import {
  applyDecorators,
  createParamDecorator,
  Injectable,
  Logger,
  SetMetadata,
  UseInterceptors,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiHeader } from '@nestjs/swagger';
import { tap, type Observable } from 'rxjs';
import { SOCKET_ID_HEADER, type ChangeKind, type FamilyChange } from '@family/shared';
import type { AccessRequest } from '../access/access.guard';
import type { AnyResource } from '../access/resources';
import { RealtimeGateway } from './realtime.gateway';

const BROADCAST = 'broadcast';

interface BroadcastRule {
  kinds: ChangeKind[];
  // Where the family comes from: the item AccessGuard found (@Requires), or, on the routes that
  // create or join a family, the family the route returns
  familyFrom: 'resource' | 'response';
}

// @Broadcast(['board']): after the route succeeds, the members of the family get the event
// "this board changed" (see FamilyChange in @family/shared). After it succeeds, so the
// transaction has committed and a member who reads the board again sees the change; an error
// (403, 404, 409) sends nothing. The tab that sent the request names its socket in the
// X-Socket-Id header and gets no event about its own change.
export function Broadcast(
  kinds: ChangeKind[],
  familyFrom: BroadcastRule['familyFrom'] = 'resource',
) {
  const rule: BroadcastRule = { kinds, familyFrom };
  return applyDecorators(
    SetMetadata(BROADCAST, rule),
    UseInterceptors(BroadcastInterceptor),
    ApiHeader({
      name: SOCKET_ID_HEADER,
      required: false,
      description: "This tab's socket id: it gets no real-time event about this change",
    }),
  );
}

// Socket.IO ids are 20 characters of base64url; anything else can't name a socket
const SOCKET_ID = /^[\w-]{1,64}$/;

// The socket of the tab that sent the request (X-Socket-Id), if the header names one
export function socketIdOf(request: Pick<AccessRequest, 'headers'>): string | undefined {
  const header = request.headers[SOCKET_ID_HEADER.toLowerCase()];
  return typeof header === 'string' && SOCKET_ID.test(header) ? header : undefined;
}

// @SocketId() except: string | undefined, for a service that sends an event of its own (leaving a
// family: the event to the person's own room, see RealtimeGateway.leaveFamily)
export const SocketId = createParamDecorator((_: unknown, context: ExecutionContext) =>
  socketIdOf(context.switchToHttp().getRequest<AccessRequest>()),
);

@Injectable()
export class BroadcastInterceptor implements NestInterceptor {
  private readonly logger = new Logger(BroadcastInterceptor.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly realtime: RealtimeGateway,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const rule = this.reflector.get<BroadcastRule | undefined>(BROADCAST, context.getHandler());
    if (!rule) throw new Error('BroadcastInterceptor is applied by @Broadcast(), not on its own');
    const request = context.switchToHttp().getRequest<AccessRequest>();
    const except = socketIdOf(request);

    return next.handle().pipe(
      tap((result) => {
        const changes = changesOf(rule, request.resource, result);
        if (typeof changes === 'string') {
          // A mistake in the route's @Broadcast. Logged, not thrown: the change has committed,
          // and a 500 now would make the client try again a change that already happened
          this.logger.error(`${changes} (${request.method} ${request.route?.path ?? '?'})`);
          return;
        }
        for (const change of changes) this.realtime.familyChanged(change, except);
      }),
    );
  }
}

// The events of a route that succeeded, or what is wrong with its @Broadcast
function changesOf(
  rule: BroadcastRule,
  resource: AnyResource | undefined,
  result: unknown,
): FamilyChange[] | string {
  const familyId = rule.familyFrom === 'resource' ? resource?.familyId : familyIdOf(result);
  if (!familyId) return '@Broadcast on a route without a family';
  const changes: FamilyChange[] = [];
  for (const what of rule.kinds) {
    if (what !== 'board') {
      changes.push({ familyId, what });
      continue;
    }
    const boardId = boardIdOf(resource);
    if (!boardId) return "@Broadcast(['board']) on a route without a board, column or card id";
    changes.push({ familyId, what, boardId });
  }
  return changes;
}

// The board of the route's item: a board, a column's board or a card's board
function boardIdOf(resource: AnyResource | undefined): string | undefined {
  switch (resource?.kind) {
    case 'board':
      return resource.board.id;
    case 'column':
      return resource.column.boardId;
    case 'card':
      return resource.boardId;
  }
  return undefined;
}

// A route that returns a family (FamilyDetails)
function familyIdOf(result: unknown): string | undefined {
  if (typeof result !== 'object' || result === null || !('id' in result)) return undefined;
  return typeof result.id === 'string' ? result.id : undefined;
}
