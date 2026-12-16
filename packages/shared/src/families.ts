import { z } from 'zod';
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
  email: z.email(),
  role: familyRoleSchema,
  joinedAt: z.iso.datetime(),
});

export type FamilyMemberInfo = z.infer<typeof familyMemberInfoSchema>;

// One family with its members
export const familyDetailsSchema = familySummarySchema.extend({
  members: z.array(familyMemberInfoSchema),
});

export type FamilyDetails = z.infer<typeof familyDetailsSchema>;
