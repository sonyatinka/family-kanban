import { MutationCache, QueryClient, type Query } from '@tanstack/react-query';
import { ApiError } from './client';

// Queries of public data (the first part of their keys): they stay after a logout (App.tsx), and
// a reconnect of the socket doesn't read them again (realtime.ts)
const PUBLIC_QUERIES = new Set(['auth', 'health']);

export function isPrivateQuery(query: Query): boolean {
  return !PUBLIC_QUERIES.has(String(query.queryKey[0]));
}

// One cache of server data for the whole app. Components ask for data by key (useQuery),
// and the client decides whether to use the cached copy or go to the API.
export const queryClient: QueryClient = new QueryClient({
  // A 403 means my role is not what the page thinks: a parent changed it meanwhile. Reload my
  // families (the list and each family with myRole), so the page hides what I may no longer do
  mutationCache: new MutationCache({
    onError: (error) => {
      if (error instanceof ApiError && error.status === 403) {
        void queryClient.invalidateQueries({ queryKey: ['families'] });
      }
    },
  }),
  defaultOptions: {
    queries: {
      // For 30 seconds cached data counts as fresh and is not refetched on every mount.
      // After that it is "stale": still shown at once, but refreshed in the background.
      staleTime: 30_000,
      // A 4xx answer (not found, forbidden, invalid) will be the same next time, so retrying
      // only delays the error message. Network failures, 5xx and the two temporary 4xx
      // (408 timeout, 429 too many requests) get two more attempts.
      retry: (failureCount, error) => {
        const permanent =
          error instanceof ApiError && error.status < 500 && ![408, 429].includes(error.status);
        return !permanent && failureCount < 2;
      },
      // By default a request is paused while the browser reports "offline", and the page
      // shows a loader with no end. 'always' sends it anyway: it fails like any network
      // error, and the page shows its error with "Try again". The browser's offline flag
      // also says nothing about an API on localhost.
      networkMode: 'always',
    },
    mutations: { networkMode: 'always' },
  },
});
