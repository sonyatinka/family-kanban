import type {
  CreatedInvite,
  CreateInviteRequest,
  FamilyDetails,
  InvitePreview,
  InviteSummary,
} from '@family/shared';
import { queryOptions, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from './client';
import { familiesQuery, rememberFamily } from './families';

// Query keys:
//   ['families', id, 'invites']   a family's invites that still work (parents only)
//   ['invites', token]            what an invite link offers

const invitesPath = (familyId: string) => `/families/${encodeURIComponent(familyId)}/invites`;

export const invitesQuery = (familyId: string) =>
  queryOptions({
    queryKey: ['families', familyId, 'invites'],
    queryFn: () => api<InviteSummary[]>(invitesPath(familyId)),
    // An invite disappears from this list when someone uses it in another browser. With the
    // default 30 s a parent coming back to the tab could still copy a link that is already dead
    staleTime: 0,
  });

// Both mutations change the list, so it is reloaded after them, after an error too
// (for example, revoking an invite that someone has just used)

export function useCreateInvite(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (data: CreateInviteRequest) =>
      api<CreatedInvite>(invitesPath(familyId), { method: 'POST', body: data }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: invitesQuery(familyId).queryKey });
    },
  });
}

export function useRevokeInvite(familyId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (inviteId: string) =>
      api<void>(`${invitesPath(familyId)}/${encodeURIComponent(inviteId)}`, { method: 'DELETE' }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: invitesQuery(familyId).queryKey });
    },
  });
}

export const invitePreviewQuery = (token: string) =>
  queryOptions({
    queryKey: ['invites', token],
    // The token comes from the URL, so it is encoded before going into the request path
    queryFn: () => api<InvitePreview>(`/invites/${encodeURIComponent(token)}`),
    // An invite can be used or revoked at any moment: never trust a cached answer
    staleTime: 0,
  });

// The API answers 404 for every invite that doesn't work (unknown, used, revoked, expired)
export function isDeadInvite(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404;
}

export function useAcceptInvite(token: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () =>
      api<FamilyDetails>(`/invites/${encodeURIComponent(token)}/accept`, { method: 'POST' }),
    // Like creating a family: the response is the joined family
    onSuccess: (family) => rememberFamily(queryClient, family),
    // A 404: the link stopped working after its preview loaded (someone else used it, or it
    // was revoked or expired). Load the preview again without the old data (a refetch would
    // keep showing it), so the page says the link does not work instead of offering "Join"
    onError: (err) => {
      if (isDeadInvite(err)) {
        void queryClient.resetQueries({ queryKey: invitePreviewQuery(token).queryKey });
      }
    },
    // The list of my families has changed. Reloaded after an error too: the request may have
    // reached the server, and only the answer was lost on the way
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: familiesQuery.queryKey, exact: true });
    },
  });
}
