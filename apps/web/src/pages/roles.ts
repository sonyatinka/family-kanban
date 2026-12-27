import type { FamilyRole } from '@family/shared';

// Record<FamilyRole, …> makes TypeScript complain here if a new role is added to shared
export const roleLabel: Record<FamilyRole, string> = {
  parent: 'Parent',
  child: 'Child',
  guest: 'Guest',
};

// A child account logs in with a PIN and has no email (the API's only mark of one)
export function isChildAccount(person: { email: string | null } | null | undefined): boolean {
  return person?.email === null;
}
