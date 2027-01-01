import { Inject, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import {
  WebSocketGateway,
  WebSocketServer,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  type OnGatewayInit,
} from '@nestjs/websockets';
import { eq } from 'drizzle-orm';
import type Redis from 'ioredis';
import type { Server, Socket } from 'socket.io';
import { CHANGE_EVENT, SOCKET_PATH, type FamilyChange } from '@family/shared';
import type { AccessTokenPayload } from '../auth/jwt-auth.guard';
import { pgError } from '../common/pg-errors';
import { DB, type Database } from '../db/db.module';
import { familyMembers } from '../db/schema';
import { REDIS } from '../redis/redis.module';
import { redisAdapter, type RealtimeRedis } from './redis-adapter';

// What the API sends (the client sends nothing) and what it keeps on each socket
interface ServerEvents {
  [CHANGE_EVENT]: (change: FamilyChange) => void;
}
interface SocketData {
  userId: string;
  // When the access token the socket connected with expires, in ms since the epoch
  expiresAt: number;
}
// What one API process tells the others (serverSideEmit, through Redis; never to itself)
interface ServerSideEvents {
  // Read the person's memberships again and set the rooms of their sockets here; left: the
  // family a tab left by itself (X-Socket-Id), which that tab hears no "members" about (see
  // leaveFamily)
  memberships: (userId: string, left: { familyId: string; socketId: string } | null) => void;
  disconnectUser: (userId: string) => void;
}
type NoEvents = Record<string, never>;
export type RealtimeServer = Server<NoEvents, ServerEvents, ServerSideEvents, SocketData>;
type RealtimeSocket = Socket<NoEvents, ServerEvents, ServerSideEvents, SocketData>;

// Every socket of a person is in their own room, so changes to their memberships reach all of
// their tabs; and in one room per family they are in
const userRoom = (userId: string) => `user:${userId}`;
const familyRoom = (familyId: string) => `family:${familyId}`;
const FAMILY_ROOM = 'family:';
// How many times syncRooms reads the memberships before it gives up and disconnects the socket
const SYNC_ROUNDS = 5;

// Socket.IO sends the message of a middleware error to the client (connect_error)
const TOKEN_REQUIRED = 'Access token required';
const TOKEN_INVALID = 'Access token is invalid or expired';

// Socket.IO on the API's own HTTP server, at /api/socket.io. Rules:
// - a socket connects with an access token (handshake auth: { token }), checked like the HTTP
//   guard does; it is disconnected when that token expires, and the client connects again with
//   a fresh one: a connection lives for hours, a token for 15 minutes;
// - it is in its rooms before the client gets its connect event (the middleware joins them), and
//   syncRooms then repairs what changed meanwhile; an event it may have missed while a room was
//   being repaired is made up for with "members" for that family;
// - services change the rooms after their transaction commits: joinFamily, leaveFamily,
//   disconnectUser; BroadcastInterceptor sends familyChanged after a request succeeds;
// - several API processes are one server through Redis (redisAdapter): an event to a room reaches
//   the sockets of every process. A change of rooms is made here at once and only signalled to the
//   others, which read the memberships from the database: their messages can arrive in any order
//   (a removal and the invite accepted right after it), and the last read sees the last commit.
@WebSocketGateway({
  path: SOCKET_PATH,
  serveClient: false,
  // The web app comes through the Vite proxy (same origin); CORS is for other clients, as in
  // main.ts
  cors: { origin: 'http://localhost:5173' },
})
export class RealtimeGateway
  implements
    OnGatewayInit<RealtimeServer>,
    OnGatewayConnection<RealtimeSocket>,
    OnGatewayDisconnect<RealtimeSocket>,
    OnApplicationShutdown
{
  @WebSocketServer() private readonly server!: RealtimeServer;
  private readonly logger = new Logger(RealtimeGateway.name);
  // Timers that disconnect a socket when its token expires. Not in socket.data: the Redis
  // adapter sends that to other processes (fetchSockets), and a timer isn't data
  private readonly expiry = new WeakMap<RealtimeSocket, NodeJS.Timeout>();
  private realtimeRedis?: RealtimeRedis;

  constructor(
    private readonly jwt: JwtService,
    @Inject(DB) private readonly db: Database,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  afterInit(server: RealtimeServer): void {
    this.realtimeRedis = redisAdapter(this.redis, () => {
      // Events published while the subscription was lost never came: the clients connect again
      // and read everything again, as after any reconnection
      this.logger.warn(
        'Redis subscription made after an outage: disconnected the sockets so they read again',
      );
      server.local.disconnectSockets(true);
    });
    server.adapter(this.realtimeRedis.adapter);
    server.on('memberships', (userId, left) => {
      for (const socket of this.localSocketsOf(userId)) {
        const silent = left?.socketId === socket.id ? familyRoom(left.familyId) : undefined;
        void this.resync(socket, silent);
      }
    });
    server.on('disconnectUser', (userId) => {
      server.local.in(userRoom(userId)).disconnectSockets(true);
    });
    server.use((socket, next) => {
      this.admit(socket).then(
        () => next(),
        (err: Error) => next(err),
      );
    });
  }

  // Runs on every connection, before the client hears that it is connected
  private async admit(socket: RealtimeSocket): Promise<void> {
    const token: unknown = socket.handshake.auth.token;
    if (typeof token !== 'string' || !token) throw new Error(TOKEN_REQUIRED);
    let payload: AccessTokenPayload & { exp: number };
    try {
      // The same JwtService as the HTTP guard: HS256 only, the same secret
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new Error(TOKEN_INVALID);
    }
    socket.data.userId = payload.sub;
    socket.data.expiresAt = payload.exp * 1000;
    try {
      const families = await this.familiesOf(payload.sub);
      await socket.join([userRoom(payload.sub), ...families.map(familyRoom)]);
    } catch (err) {
      // Not the database's message: it would reach the client
      this.logger.error(`Failed to read memberships: ${pgError(err).code ?? 'unknown error'}`);
      throw new Error('Server error, try again');
    }
  }

  async handleConnection(socket: RealtimeSocket): Promise<void> {
    const timer = setTimeout(
      () => socket.disconnect(true),
      Math.max(0, socket.data.expiresAt - Date.now()),
    );
    // A timer doesn't keep the process alive at shutdown
    timer.unref();
    this.expiry.set(socket, timer);
    await this.resync(socket);
  }

  handleDisconnect(socket: RealtimeSocket): void {
    clearTimeout(this.expiry.get(socket));
  }

  // After the HTTP server and Socket.IO have closed
  onApplicationShutdown(): void {
    this.realtimeRedis?.close();
  }

  // syncRooms; a socket whose rooms can't be set is disconnected, and the client connects again
  // and starts over
  private async resync(socket: RealtimeSocket, silent?: string): Promise<void> {
    try {
      if (await this.syncRooms(socket, silent)) return;
      this.logger.warn(
        `Memberships kept changing while a socket's rooms were set, disconnected it`,
      );
    } catch (err) {
      this.logger.error(`Failed to read memberships: ${pgError(err).code ?? 'unknown error'}`);
    }
    socket.disconnect(true);
  }

  // The person's connected sockets in this process
  private localSocketsOf(userId: string): RealtimeSocket[] {
    const ids = this.server.sockets.adapter.rooms.get(userRoom(userId)) ?? [];
    return [...ids].flatMap((id) => this.server.sockets.sockets.get(id) ?? []);
  }

  // The memberships read again, now that the socket is connected. Until then it wasn't in the
  // server's list of sockets, and a change committed between the middleware's read and the
  // connection missed it: socketsJoin and socketsLeave act on connected sockets only.
  // One read isn't enough: a change whose room update runs while a read is on its way is undone
  // when the socket's rooms are set to that read (a removal put back, a join taken away). So
  // the rooms are compared with a read that starts after they were last set: a change made
  // before that has committed before the read, so if the two match, no change was undone; a
  // change committed after the read started updates the socket's rooms by itself, now that it
  // is connected. Returns false when they still differ after SYNC_ROUNDS reads.
  // While a family's room was being fixed, the socket was out of it for a moment (a join undone
  // by a late read, or a family only this added) and may have missed its events; once the rooms
  // match, the socket hears "members" for each such family and reads it again, except for the
  // room silent (a family this tab left by itself, see leaveFamily).
  // It also sets the rooms on a signal from another process (memberships): the same reasoning
  // holds for a socket that is connected already, and several runs on one socket agree in the end
  private async syncRooms(socket: RealtimeSocket, silent?: string): Promise<boolean> {
    const fixed = new Set<string>();
    for (let round = 0; round < SYNC_ROUNDS; round++) {
      const wanted = new Set((await this.familiesOf(socket.data.userId)).map(familyRoom));
      // Disconnected meanwhile (a new PIN, its token expired): nothing to keep in step
      if (!socket.connected) return true;
      // No await between the read and this comparison: no room update can run in between
      const current = new Set([...socket.rooms].filter((room) => room.startsWith(FAMILY_ROOM)));
      const leave = [...current].filter((room) => !wanted.has(room));
      const join = [...wanted].filter((room) => !current.has(room));
      if (leave.length === 0 && join.length === 0) {
        for (const room of fixed) {
          if (room === silent) continue;
          socket.emit(CHANGE_EVENT, { familyId: room.slice(FAMILY_ROOM.length), what: 'members' });
        }
        return true;
      }
      for (const room of leave) {
        fixed.add(room);
        await socket.leave(room);
      }
      join.forEach((room) => fixed.add(room));
      await socket.join(join);
    }
    return false;
  }

  private async familiesOf(userId: string): Promise<string[]> {
    const rows = await this.db
      .select({ familyId: familyMembers.familyId })
      .from(familyMembers)
      .where(eq(familyMembers.userId, userId));
    return rows.map((row) => row.familyId);
  }

  // Tells every member of the family; except: the socket of the tab that made the change
  familyChanged(change: FamilyChange, except?: string): void {
    const to = this.server.to(familyRoom(change.familyId));
    (except ? to.except(except) : to).emit(CHANGE_EVENT, change);
  }

  // The person created or joined the family: all their tabs start hearing it. Here at once; in
  // other processes once they have read the memberships (an event sent before that is made up for
  // with "members", see syncRooms)
  joinFamily(userId: string, familyId: string): void {
    this.server.local.in(userRoom(userId)).socketsJoin(familyRoom(familyId));
    this.server.serverSideEmit('memberships', userId, null);
  }

  // The person left or was removed: the family's room no longer includes them, and all their
  // tabs hear it (their screens read the family again and get a 404). The event goes to their
  // own room, which they stay in, so its order with the local leave doesn't matter; the event the
  // route sends to the family's room comes later and no longer reaches them. except: the tab
  // that left (X-Socket-Id), which goes on by itself; an event sent before the answer would make
  // its page read the family and show a 404 before it navigates away. In another process the
  // room is left once it has read the memberships, so the family's next event may still reach the
  // person there (accepted: it carries no data, and reading gets a 404). The signal names the
  // family and the tab, so that tab still hears "members" about any other family its run fixes.
  // Accepted: a signal of the same person's earlier change, read after this commit, may leave the
  // room first and tell that tab "members" (a 404 flash, only for two changes in a row)
  leaveFamily(userId: string, familyId: string, except?: string): void {
    const to = this.server.to(userRoom(userId));
    (except ? to.except(except) : to).emit(CHANGE_EVENT, { familyId, what: 'members' });
    this.server.local.in(userRoom(userId)).socketsLeave(familyRoom(familyId));
    this.server.serverSideEmit(
      'memberships',
      userId,
      except ? { familyId, socketId: except } : null,
    );
  }

  // The person's sessions ended (a new PIN, a deleted account, a stolen refresh token): a
  // socket would otherwise keep hearing the family until its access token expired. Not a hard
  // stop: a socket still in its handshake isn't reached (the adapter acts on connected sockets),
  // and the access token can connect again until it expires, as it can still call the API
  // Here at once, in other processes on their signal: the adapter's own disconnectSockets would
  // go through Redis even for this process, and do nothing while Redis is down
  disconnectUser(userId: string): void {
    this.server.local.in(userRoom(userId)).disconnectSockets(true);
    this.server.serverSideEmit('disconnectUser', userId);
  }
}
