import { Outlet } from '@tanstack/react-router';
import { useState } from 'react';
import { currentSession, logout } from '../api/client';
import { useLiveUpdatesPaused, useSocketConnected } from '../api/realtime';
import { useUser } from '../api/useUser';

export function RootLayout() {
  const user = useUser();
  const paused = useLiveUpdatesPaused();
  const connected = useSocketConnected();
  const [leaving, setLeaving] = useState(false);
  // The session whose logout failed (currentSession()). The layout stays mounted for the whole
  // app, so a plain flag would also show the error after the session ends: to the next person
  // who logs in on this tab, or to the same person in a new session
  const [failedFor, setFailedFor] = useState<number | null>(null);

  async function onLogout() {
    setLeaving(true);
    setFailedFor(null);
    try {
      // After logout the session is null, and the route guard sends the user to /login
      await logout();
    } catch {
      // The server didn't revoke the session, so the user is still logged in (see logout).
      // The session as it is now: the refresh logout() waited for may have changed it
      setFailedFor(currentSession());
    } finally {
      setLeaving(false);
    }
  }

  return (
    <>
      <header className="topbar">
        <span className="brand">Family Kanban</span>
        {user && (
          <span className="topbar-user">
            {/* Always there, so a screen reader announces the text when it appears */}
            <span className="live-status small" role="status" data-connected={connected}>
              {paused && 'Live updates paused, reconnecting…'}
            </span>
            <span className="muted">{user.name}</span>
            {failedFor === currentSession() && (
              <span className="error small" role="alert">
                Could not log out. Try again.
              </span>
            )}
            <button className="link" onClick={() => void onLogout()} disabled={leaving}>
              Log out
            </button>
          </span>
        )}
      </header>
      <main className="page">
        <Outlet />
      </main>
    </>
  );
}
