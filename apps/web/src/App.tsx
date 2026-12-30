import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { useCallback, useEffect, useState } from 'react';
import { Provider as ReduxProvider } from 'react-redux';
import { forgetMoves } from './api/boards';
import { ApiError, currentSession, getUser, refreshSession, subscribe } from './api/client';
import { isPrivateQuery, queryClient } from './api/queryClient';
import { startRealtime } from './api/realtime';
import { router } from './router';
import { boardUiReset } from './store/boardUiSlice';
import { store } from './store/store';

type State = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready' };

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' });

  // Before showing any route, find out whether the user is logged in. The access token is
  // only in memory and is gone after a reload, but the refresh cookie survives it.
  // StrictMode runs this effect twice in development; refreshSession shares one request.
  const start = useCallback(() => {
    setState({ kind: 'loading' });
    refreshSession()
      .then(() => setState({ kind: 'ready' }))
      // An answer from the server (a 5xx: the API without its database, or the Vite proxy while
      // the API is down) has its own message; only a failed fetch (a TypeError) means no server
      // at all. Anything else (an answer that isn't JSON, a bug) is logged, not called a network
      // problem
      .catch((err: unknown) => {
        let message = 'Cannot reach the server. Is the API running?';
        if (err instanceof ApiError) message = err.message;
        else if (!(err instanceof TypeError)) {
          console.error(err);
          message = 'Something went wrong while starting the app.';
        }
        setState({ kind: 'error', message });
      });
  }, []);
  useEffect(start, [start]);

  // Live updates: a socket for whoever is logged in, closed on logout (api/realtime.ts)
  useEffect(startRealtime, []);

  useEffect(() => {
    // The same rule as for moves (currentSession in client.ts): the person in the tab changed
    let session = currentSession();
    return subscribe(() => {
      const changed = currentSession() !== session;
      session = currentSession();
      if (changed && getUser()) {
        // Another user took over this tab (for example, they logged in in a second tab and
        // the shared refresh cookie brought their session here). resetQueries drops the
        // cached data and makes the pages on screen load again as the new user; clear() would
        // leave the previous user's data in the mounted pages. A token refresh keeps the same
        // user and the cache.
        void queryClient.resetQueries();
        // resetQueries leaves the mutations: the previous user's moves would stay laid over
        // the boards and in the queue (see forgetMoves). After a logout the whole mutation
        // cache is cleared instead (afterGuards below)
        forgetMoves(queryClient);
      }
      // The interface state (open card, filters) belongs to the previous user too: a new user,
      // or nobody after a logout, starts with a clean board screen
      if (changed) store.dispatch(boardUiReset());
      // Login, logout or an expired session: re-run the route guards, so the user is
      // redirected to the right page. After a logout the cache is emptied only then: while
      // the protected pages are still on screen, they would refetch at once, without a token.
      // The same on a failed invalidate: the cache of a logged-out user must not stay.
      // Every query but the public ones: the login page is on screen with its own query (is
      // this browser trusted?, under ['auth']) and the status widget with ['health']. A clear()
      // would cancel those silently, and the page would wait for them forever. Not "the
      // inactive ones": the protected page's observers unsubscribe in passive effect cleanups,
      // which React may run after this point, and its queries would stay. The mutations go too
      // (the previous user's moves, see forgetMoves)
      const afterGuards = () => {
        if (getUser()) return;
        queryClient.removeQueries({ predicate: isPrivateQuery });
        // This browser's children may be out of date (a parent revoked it meanwhile): reset
        // drops the data and asks again, so the login page never offers names from before.
        // Unlike remove, reset keeps the query in the cache, and the page's observer gets the
        // new fetch instead of waiting for a cancelled one
        void queryClient.resetQueries({ queryKey: ['auth'] });
        queryClient.getMutationCache().clear();
      };
      void router.invalidate().then(afterGuards, afterGuards);
    });
  }, []);

  if (state.kind === 'loading') return <p className="center muted">Loading…</p>;
  if (state.kind === 'error') {
    return (
      <div className="center stack">
        <p className="error">{state.message}</p>
        <button onClick={start}>Try again</button>
      </div>
    );
  }
  return (
    // Two separate stores: TanStack Query for server data, Redux for the interface state
    <ReduxProvider store={store}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ReduxProvider>
  );
}
