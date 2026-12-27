import type {
  CreateChildRequest,
  CreateFamilyRequest,
  FamilyDetails,
  FamilyMemberInfo,
  FamilySummary,
  SetPinRequest,
  UpdateMemberRoleRequest,
} from '@family/shared';
import { queryOptions, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from './client';

// Query keys name the data in the cache:
//   ['families']        the list of my families
//   ['families', id]    one family with its members
//   ['families', id, 'devices']   its trusted devices (parents only, see devices.ts)
// queryOptions keeps the key and the fetch function together, so every useQuery for the
// same data uses the same key and gets the right type.

export const familiesQuery = queryOptions({
  queryKey: ['families'],
  queryFn: () => api<FamilySummary[]>('/families'),
});

export const familyQuery = (familyId: string) =>
  queryOptions({
    queryKey: ['families', familyId],
    // familyId comes from the URL, so it is encoded before going into the request path
    queryFn: () => api<FamilyDetails>(`/families/${encodeURIComponent(familyId)}`),
  });

// The API answered with a family the user is now in (created or joined through an invite).
// The response is the complete family: put it into the cache, so its page opens without
// another request. The cached list gets it too: if the background reload of the list fails,
// the home page must not offer to create a family again.
export function rememberFamily(queryClient: QueryClient, family: FamilyDetails) {
  queryClient.setQueryData(familyQuery(family.id).queryKey, family);
  const { id, name, createdAt, myRole } = family;
  queryClient.setQueryData(
    familiesQuery.queryKey,
    (list) => list && [...list.filter((f) => f.id !== id), { id, name, createdAt, myRole }],
  );
}

export function useCreateFamily() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateFamilyRequest) =>
      api<FamilyDetails>('/families', { method: 'POST', body: data }),
    onSuccess: (family) => rememberFamily(queryClient, family),
    // The list in the cache is out of date now. After an error too: the request may have
    // reached the server, and only the answer was lost on the way. `exact` leaves the ['families', id] entries alone. The reload runs in the background:
    // the mutation doesn't wait for it, so the form can show an error or move on at once.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: familiesQuery.queryKey, exact: true });
    },
  });
}

// ---- Members (parents manage them; everyone but a child account may leave) ----

const membersPath = (familyId: string) => `/families/${encodeURIComponent(familyId)}`;

// What a change of members makes out of date: the family (its members and my role), its
// invites (a parent who stops being one loses theirs) and the boards (a person who leaves
// stops being an assignee). Returned from onSuccess, so mutateAsync resolves once the family
// is reloaded and the page shows the change. Boards reload when they are next shown
function afterMembersChange(queryClient: QueryClient, familyId: string) {
  void queryClient.invalidateQueries({ queryKey: ['boards'] });
  void queryClient.invalidateQueries({ queryKey: familiesQuery.queryKey, exact: true });
  return queryClient.invalidateQueries({ queryKey: familyQuery(familyId).queryKey });
}

export function useChangeRole(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, role }: { userId: string } & UpdateMemberRoleRequest) =>
      api<FamilyMemberInfo>(`${membersPath(familyId)}/members/${encodeURIComponent(userId)}`, {
        method: 'PATCH',
        body: { role },
      }),
    onSuccess: () => afterMembersChange(queryClient, familyId),
    // A 409 or a 403 may mean the family changed meanwhile (another parent changed roles)
    onError: () => void afterMembersChange(queryClient, familyId),
  });
}

export function useRemoveMember(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) =>
      api<void>(`${membersPath(familyId)}/members/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
      }),
    onSuccess: () => afterMembersChange(queryClient, familyId),
    onError: () => void afterMembersChange(queryClient, familyId),
  });
}

export function useCreateChild(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateChildRequest) =>
      api<FamilyMemberInfo>(`${membersPath(familyId)}/children`, { method: 'POST', body: data }),
    onSuccess: () => afterMembersChange(queryClient, familyId),
  });
}

export function useSetPin(familyId: string) {
  return useMutation({
    mutationFn: ({ userId, pin }: { userId: string } & SetPinRequest) =>
      api<void>(`${membersPath(familyId)}/children/${encodeURIComponent(userId)}/pin`, {
        method: 'PUT',
        body: { pin },
      }),
  });
}

// The caller leaves the family's pages first and then calls forgetFamily (as with a deleted
// board: removing the entry while the page is mounted would only load it again, a 404)
export function useLeaveFamily(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<void>(`${membersPath(familyId)}/leave`, { method: 'POST' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: familiesQuery.queryKey, exact: true });
    },
  });
}

// Drops a family I am no longer in: the family, its invites and devices, and every board
// (their family isn't in the key; the boards of my other families load again when shown)
export function forgetFamily(queryClient: QueryClient, familyId: string) {
  queryClient.removeQueries({ queryKey: familyQuery(familyId).queryKey });
  queryClient.removeQueries({ queryKey: ['boards'] });
  queryClient.setQueryData(familiesQuery.queryKey, (list) =>
    list?.filter((f) => f.id !== familyId),
  );
}
