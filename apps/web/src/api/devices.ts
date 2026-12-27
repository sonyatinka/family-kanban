import type { DeviceInfo, TrustDeviceRequest, TrustedDevice } from '@family/shared';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './client';

// Query keys:
//   ['families', id, 'devices']   the family's trusted devices (parents only)
//   ['auth', 'device']            this browser as a trusted device: the family and its children
//                                 for the login page, or null when the browser isn't trusted

const devicesPath = (familyId: string) => `/families/${encodeURIComponent(familyId)}/devices`;

export const devicesQuery = (familyId: string) =>
  queryOptions({
    queryKey: ['families', familyId, 'devices'],
    queryFn: () => api<DeviceInfo[]>(devicesPath(familyId)),
  });

// The login page asks whether this browser is trusted. The answer depends on an httpOnly
// cookie the page can't read, so only the API can tell. 404 means "not trusted" (no cookie, or
// the device was revoked): a normal answer here, not an error
export const thisDeviceQuery = queryOptions({
  queryKey: ['auth', 'device'],
  queryFn: async () => {
    try {
      return await api<TrustedDevice>('/auth/device');
    } catch (err) {
      if (err instanceof ApiError && [401, 404].includes(err.status)) return null;
      throw err;
    }
  },
  // A parent may trust or revoke this browser at any moment: ask every time the page opens
  staleTime: 0,
});

// Trusting sets the device cookie in this browser (the API's answer carries it), so the login
// page of this browser will offer the children from now on
export function useTrustDevice(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: TrustDeviceRequest) =>
      api<DeviceInfo>(devicesPath(familyId), { method: 'POST', body: data }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: thisDeviceQuery.queryKey });
      return queryClient.invalidateQueries({ queryKey: devicesQuery(familyId).queryKey });
    },
  });
}

export function useRevokeDevice(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (deviceId: string) =>
      api<void>(`${devicesPath(familyId)}/${encodeURIComponent(deviceId)}`, { method: 'DELETE' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: thisDeviceQuery.queryKey });
      return queryClient.invalidateQueries({ queryKey: devicesQuery(familyId).queryKey });
    },
  });
}
