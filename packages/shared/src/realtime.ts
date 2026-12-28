// Real-time updates over Socket.IO. The API tells the members of a family that something in it
// changed, and each screen reads it again through the usual HTTP routes, with the usual access
// checks. An event carries no data, only what to read again: a missed event costs nothing that
// reading everything again after a reconnect doesn't repair.

// Under /api, so the dev server's proxy rule for /api can carry it too; for WebSocket that rule
// needs ws: true (apps/web/vite.config.ts, stage 4 step 2), without it only long-polling passes
export const SOCKET_PATH = '/api/socket.io';

// The one event the API sends
export const CHANGE_EVENT = 'changed';

// A request header with the id of the tab's own socket: that socket gets no event about the
// change the request makes (the tab reloads what it changed by itself). Other tabs of the same
// person still get it
export const SOCKET_ID_HEADER = 'X-Socket-Id';

// What changed:
// - board: one board's columns, cards or name;
// - boards: the family's list of boards (one created, renamed or deleted);
// - members: who is in the family and their roles. A change of members can also change the
//   invites and devices (a parent who stops being one loses theirs) and the cards' assignees
//   (a person who leaves stops being one), so it means "read the whole family again". It also
//   means "my list of families changed": every tab of a person hears it when they create or
//   join a family elsewhere, and when they leave or are removed. The tab that left gets it too
//   (it goes to the person's own room, which X-Socket-Id doesn't filter);
// - invites, devices: the parents' lists of active invites and trusted browsers. Children and
//   guests hear them too, though they can't read those lists: the event carries no data, it
//   only tells that a list changed.
export type FamilyChange =
  | { familyId: string; what: 'board'; boardId: string }
  | { familyId: string; what: 'boards' | 'members' | 'invites' | 'devices' };

export type ChangeKind = FamilyChange['what'];
