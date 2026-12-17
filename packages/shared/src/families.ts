import { z } from 'zod';
import { pinSchema } from './auth';
import { requiredText } from './text';

export const createFamilySchema = z.object({
  name: requiredText('Family name', 100, 'Enter a family name'),
});

export type CreateFamilyRequest = z.infer<typeof createFamilySchema>;

// Role in a particular family. What each role may do is in permissions.ts.
// A schema, not only a type: the invite form and the API validate the chosen role with it
export const familyRoleSchema = z.enum(['parent', 'child', 'guest'], { error: 'Choose a role' });

export type FamilyRole = z.infer<typeof familyRoleSchema>;

// A parent changes a member's role (their own too, unless they are the last parent)
export const updateMemberRoleSchema = z.object({ role: familyRoleSchema });

export type UpdateMemberRoleRequest = z.infer<typeof updateMemberRoleSchema>;

// A parent creates an account for a child: no email or password, a name and a PIN. The child
// joins the family with the role "child" and logs in on a trusted device (devices.ts)
export const createChildSchema = z.object({
  name: requiredText('Name', 100, "Enter the child's name"),
  pin: pinSchema,
});

export type CreateChildRequest = z.infer<typeof createChildSchema>;

// A parent sets a new PIN for a child (a forgotten one, or after a lockout)
export const setPinSchema = z.object({ pin: pinSchema });

export type SetPinRequest = z.infer<typeof setPinSchema>;

// A family in the "my families" list, with my role in it.
// A person can be in several families
export const familySummarySchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: z.iso.datetime(),
  myRole: familyRoleSchema.describe('My role in this family'),
});

export type FamilySummary = z.infer<typeof familySummarySchema>;

export const familyMemberInfoSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
  email: z.email().nullable().describe('null for a child account, which logs in with a PIN'),
  role: familyRoleSchema,
  joinedAt: z.iso.datetime(),
});

export type FamilyMemberInfo = z.infer<typeof familyMemberInfoSchema>;

// One family with its members
export const familyDetailsSchema = familySummarySchema.extend({
  members: z.array(familyMemberInfoSchema),
});

export type FamilyDetails = z.infer<typeof familyDetailsSchema>;
