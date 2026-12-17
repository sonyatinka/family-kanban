import { z } from 'zod';
import { requiredText } from './text';

// A trusted device: a parent marks a browser (the family tablet, a child's phone) as one where
// the family's children may log in with a PIN. The device keeps a token in an httpOnly cookie;
// the database keeps only its hash, as with invites and refresh tokens

export const trustDeviceSchema = z.object({
  name: requiredText('Device name', 50, 'Name the device, for example "Kitchen tablet"'),
});

export type TrustDeviceRequest = z.infer<typeof trustDeviceSchema>;

// A trusted device in the family's list, without its token
export const deviceInfoSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  createdByName: z.string().nullable().describe('null if that account was deleted'),
  createdAt: z.iso.datetime(),
});

export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

// What the login page of a trusted device shows: the family and its children's profiles
export const childProfileSchema = z.object({
  userId: z.uuid(),
  name: z.string(),
});

export type ChildProfile = z.infer<typeof childProfileSchema>;

export const trustedDeviceSchema = z.object({
  familyName: z.string(),
  profiles: z.array(childProfileSchema),
});

export type TrustedDevice = z.infer<typeof trustedDeviceSchema>;
