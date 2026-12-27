import { pinLoginSchema, type ChildProfile } from '@family/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError, pinLogin } from '../api/client';
import { thisDeviceQuery } from '../api/devices';
import { fromApi, fromZod, noErrors } from '../pages/formErrors';
import { Field } from './Field';

// The children's login on a browser the family trusts: pick your name, type your PIN. On any
// other browser the API answers 404 and nothing is shown (the adult form below is the page).
// Whether the browser is trusted is in an httpOnly cookie, so only the API can tell
// onGone: the section went away while it had the focus (the browser is no longer trusted); the
// page moves the focus on
export function ChildLogin({ onGone }: { onGone?: () => void }) {
  const queryClient = useQueryClient();
  const device = useQuery(thisDeviceQuery);
  const [picked, setPicked] = useState<ChildProfile | null>(null);
  const [pin, setPin] = useState('');
  const [errors, setErrors] = useState(noErrors);
  const [pending, setPending] = useState(false);
  // Back from the PIN form: focus returns to the name that was picked
  const returnTo = useRef<string | null>(null);
  const names = useRef(new Map<string, HTMLButtonElement>());
  // The PIN form went away by itself (the picked child is gone, see stillListed): its field
  // had the focus, which fell to <body>
  const lostPick = useRef(false);
  useEffect(() => {
    if (!picked && returnTo.current) {
      names.current.get(returnTo.current)?.focus();
      returnTo.current = null;
    }
    if (!picked && lostPick.current) {
      lostPick.current = false;
      if (document.activeElement && document.activeElement !== document.body) return;
      // The first name still listed, or, with no children left, the adult form below
      const first = names.current.values().next().value;
      if (first) first.focus();
      else onGone?.();
    }
  }, [picked, onGone]);

  const pinInput = useRef<HTMLInputElement>(null);
  const profiles = device.data?.profiles ?? [];
  // The picked child is no longer on the list (a parent removed the account, or the browser is
  // no longer trusted, after the 401 below asked the API again): the PIN form would only ever
  // answer "Wrong PIN". Back to the names (or to nothing)
  const stillListed = !picked || profiles.some((p) => p.userId === picked.userId);
  useEffect(() => {
    if (stillListed) return;
    lostPick.current = true;
    setPicked(null);
  }, [stillListed]);

  if (profiles.length === 0) return null;

  function pick(profile: ChildProfile | null) {
    if (pending) return;
    if (!profile && picked) returnTo.current = picked.userId;
    setPicked(profile);
    setPin('');
    setErrors(noErrors);
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!picked) return;
    const parsed = pinLoginSchema.safeParse({ userId: picked.userId, pin });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    setPending(true);
    try {
      // On success the session changes and the router leaves the login page by itself
      await pinLogin(parsed.data);
    } catch (err) {
      setErrors(fromApi(err));
      // A wrong PIN is typed again from scratch, in the field (a tap on the button may have
      // left the focus there, and the button is disabled while the request runs)
      setPin('');
      pinInput.current?.focus();
      // A 401 may also mean the device was revoked or the profile removed meanwhile: ask the
      // API again, so the list shows what is true now
      if (err instanceof ApiError && err.status === 401) {
        void queryClient.invalidateQueries({ queryKey: thisDeviceQuery.queryKey });
      }
    } finally {
      setPending(false);
    }
  }

  return (
    <section className="card stack">
      <h2>Who&apos;s logging in?</h2>
      <p className="muted">{device.data?.familyName}: pick your name and type your PIN.</p>
      {picked ? (
        <form className="stack" onSubmit={onSubmit} noValidate>
          <Field
            label="PIN"
            name="pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            maxLength={6}
            ref={pinInput}
            autoFocus
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            errors={errors.fields.pin}
          />
          {errors.form && (
            <p className="error" role="alert">
              {errors.form}
            </p>
          )}
          <div className="row-actions">
            <button type="submit" disabled={pending}>
              {pending ? 'Logging in…' : `Log in as ${picked.name}`}
            </button>
            <button type="button" className="link" onClick={() => pick(null)} disabled={pending}>
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="profiles">
          {profiles.map((profile) => (
            <button
              key={profile.userId}
              ref={(el) => {
                if (el) names.current.set(profile.userId, el);
                else names.current.delete(profile.userId);
              }}
              type="button"
              onClick={() => pick(profile)}
            >
              {profile.name}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
