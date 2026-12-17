import type { FamilyRole } from './families';

// Who may do what in a family. The API checks it on every route (AccessGuard), the web app
// will use it to hide the controls a person can't use. A non-member never gets here: for them
// everything is a 404.
//
// - all: on anything in the family
// - own: only on cards the person created or that are assigned to them
// - none: never (the API answers 403 with `denied`)
export type Grant = 'all' | 'own' | 'none';

interface Permission {
  grants: Record<FamilyRole, Grant>;
  // The 403 message when the grant doesn't allow it
  denied: string;
}

const PARENTS_ONLY = { parent: 'all', child: 'none', guest: 'none' } as const;
const EVERYONE = { parent: 'all', child: 'all', guest: 'all' } as const;

export const PERMISSIONS = {
  // See the family's boards and a board with its columns and cards
  'board.view': { grants: EVERYONE, denied: "You can't see this board" },
  // Create, rename and delete boards
  'board.manage': { grants: PARENTS_ONLY, denied: 'Only parents can manage boards' },
  // Create, rename, move and delete columns
  'column.manage': { grants: PARENTS_ONLY, denied: 'Only parents can manage columns' },
  'card.create': { grants: EVERYONE, denied: "You can't add cards here" },
  // Change, move and delete a card
  'card.edit': {
    grants: { parent: 'all', child: 'own', guest: 'own' },
    denied: 'You can only change cards you created or that are assigned to you',
  },
  // Create, list and revoke invite links
  'invite.manage': { grants: PARENTS_ONLY, denied: 'Only parents can manage invites' },
  // Change a member's role, remove a member, create a child account and set its PIN
  'member.manage': { grants: PARENTS_ONLY, denied: 'Only parents can manage members' },
  // Trust a device for children's PIN logins, list and revoke trusted devices
  'device.manage': { grants: PARENTS_ONLY, denied: 'Only parents can manage devices' },
  // Leave the family oneself. The last parent can't while others stay (409, not 403)
  'family.leave': { grants: EVERYONE, denied: "You can't leave this family" },
} as const satisfies Record<string, Permission>;

export type Action = keyof typeof PERMISSIONS;

// The part of a card that decides whether it is "own"
export interface CardOwnership {
  createdBy: string | null;
  assigneeId: string | null;
}

// May a person with this role do the action? For card actions with the grant "own", pass the
// card: without it, "own" means no
export function can(
  role: FamilyRole,
  action: Action,
  userId: string,
  card?: CardOwnership,
): boolean {
  const grant: Grant = PERMISSIONS[action].grants[role];
  if (grant === 'all') return true;
  if (grant === 'none' || !card) return false;
  return card.createdBy === userId || card.assigneeId === userId;
}
