import {
  createChildSchema,
  setPinSchema,
  trustDeviceSchema,
  type FamilyMemberInfo,
  type FamilyRole,
} from '@family/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ApiError } from '../api/client';
import { devicesQuery, useRevokeDevice, useTrustDevice } from '../api/devices';
import {
  familyQuery,
  forgetFamily,
  useChangeRole,
  useCreateChild,
  useLeaveFamily,
  useRemoveMember,
  useSetPin,
} from '../api/families';
import { useUser } from '../api/useUser';
import { Field } from '../components/Field';
import { formatDateTime } from './format';
import { fromApi, fromZod, noErrors } from './formErrors';
import { isChildAccount, roleLabel } from './roles';

const ROLES: FamilyRole[] = ['parent', 'child', 'guest'];

// The members of a family. Everyone sees the list and may leave (a child account can't);
// parents also change roles, remove members, add child accounts with a PIN and trust devices.
// Hiding the controls is a convenience: the API checks every request again
export function MembersPage() {
  const { familyId } = useParams({ from: '/authed/families/$familyId/members' });
  const user = useUser();
  const family = useQuery(familyQuery(familyId));

  if (family.isPending) return <p className="muted">Loading the members…</p>;

  // A 404 wins over cached data: I was removed from the family, or it no longer exists
  const notFound = family.error instanceof ApiError && [400, 404].includes(family.error.status);
  if (!family.data || notFound) {
    return (
      <div className="card stack">
        <p className="error">{notFound ? 'Family not found.' : 'Could not load the family.'}</p>
        {!notFound && <button onClick={() => void family.refetch()}>Try again</button>}
        <Link to="/">← Home</Link>
      </div>
    );
  }

  const { name, myRole, members } = family.data;
  const parent = myRole === 'parent';
  return (
    <div className="stack">
      <Link to="/families/$familyId" params={{ familyId }}>
        ← {name}
      </Link>
      <h1>Members of {name}</h1>

      <MemberList familyId={familyId} members={members} parent={parent} myId={user?.id} />
      {parent && <AddChild familyId={familyId} />}
      {parent && <TrustedDevices familyId={familyId} />}
      {!isChildAccount(user) && <LeaveFamily familyId={familyId} alone={members.length === 1} />}
    </div>
  );
}

interface MemberListProps {
  familyId: string;
  members: FamilyMemberInfo[];
  parent: boolean;
  myId: string | undefined;
}

function MemberList({ familyId, members, parent, myId }: MemberListProps) {
  // One message for the whole list: the last change that failed
  const [error, setError] = useState<string | null>(null);
  // Where focus goes when the focused control of a row goes away with it (a removed member, my
  // own select once I am no longer a parent): the list's heading, not <body>
  const heading = useRef<HTMLHeadingElement>(null);
  const focusList = () => heading.current?.focus();
  return (
    <section className="card stack">
      <h2 ref={heading} tabIndex={-1}>
        Members
      </h2>
      <ul className="list">
        {members.map((member) => (
          <MemberRow
            key={member.userId}
            familyId={familyId}
            member={member}
            parent={parent}
            me={member.userId === myId}
            onError={setError}
            focusList={focusList}
          />
        ))}
      </ul>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

interface MemberRowProps {
  familyId: string;
  member: FamilyMemberInfo;
  parent: boolean;
  me: boolean;
  onError: (message: string | null) => void;
  focusList: () => void;
}

function MemberRow({ familyId, member, parent, me, onError, focusList }: MemberRowProps) {
  const changeRole = useChangeRole(familyId);
  const removeMember = useRemoveMember(familyId);
  const [changingPin, setChangingPin] = useState(false);
  const [pinChanged, setPinChanged] = useState(false);
  // The role picked in the select, not yet sent. The select only picks: in Chromium on Windows
  // an arrow key on a closed select changes its value at once, so sending on change would
  // demote a parent while a keyboard user only looks through the options
  const [choice, setChoice] = useState<FamilyRole | null>(null);
  const select = useRef<HTMLSelectElement>(null);
  const changePin = useRef<HTMLButtonElement>(null);
  const child = isChildAccount(member);
  const busy = changeRole.isPending || removeMember.isPending;
  const picked = choice ?? member.role;
  // The PIN form replaces the "Change PIN" button; when it closes (saved, cancelled, Esc), the
  // button comes back and takes the focus, instead of leaving it on <body>
  const pinFormOpen = useRef(false);
  useEffect(() => {
    if (pinFormOpen.current && !changingPin) changePin.current?.focus();
    pinFormOpen.current = changingPin;
  }, [changingPin]);

  async function onRole() {
    const role = picked;
    // A parent who stops being one loses the invites and devices they set up, and turning
    // them back into a parent doesn't bring those back
    if (member.role === 'parent' && role !== 'parent') {
      const question = me
        ? 'You will no longer manage this family. Continue?'
        : `${member.name} will no longer manage this family, and the invites and trusted devices they set up will stop working. Continue?`;
      if (!window.confirm(question)) {
        // The button goes away with the choice: focus goes back to the select
        setChoice(null);
        select.current?.focus();
        return;
      }
    }
    onError(null);
    let steppedDown = false;
    try {
      await changeRole.mutateAsync({ userId: member.userId, role });
      steppedDown = me && role !== 'parent';
    } catch (err) {
      onError(fromApi(err).form ?? 'Could not change the role.');
    }
    // After a success the cache has the new role; after an error the old one shows again.
    // The button goes away with the choice: focus goes back to the select. If I stepped down
    // myself, the select goes too (I am no parent now): the list's heading takes the focus
    setChoice(null);
    if (steppedDown) focusList();
    else select.current?.focus();
  }

  async function onRemove() {
    // Not disabled while a request runs (a disabled button loses the focus, and after an error
    // it would be on <body>): a second click does nothing instead
    if (busy) return;
    const question = child
      ? `Delete ${member.name}'s child account? It can't be undone.`
      : `Remove ${member.name} from the family?`;
    if (!window.confirm(question)) return;
    onError(null);
    try {
      await removeMember.mutateAsync(member.userId);
    } catch (err) {
      return onError(fromApi(err).form ?? 'Could not remove the member.');
    }
    // The row goes away with its focused Remove button
    focusList();
  }

  return (
    <li className="row member-row">
      <span>
        {member.name}
        {me && <span className="muted"> (you)</span>}
        <br />
        <span className="muted small">{child ? 'Child account' : member.email}</span>
        {/* Always on the page, only its text changes: a live region added together with its
            text is often not announced by screen readers */}
        <span className="muted small" role="status">
          {pinChanged ? ' · PIN changed' : ''}
        </span>
      </span>
      <span className="row-actions">
        {/* A child account is always a child (the API answers 409 to any other role) */}
        {parent && !child ? (
          <>
            {/* Not disabled while a request runs: a disabled control loses the focus */}
            <select
              ref={select}
              aria-label={`Role of ${member.name}`}
              value={picked}
              onChange={(e) => setChoice(e.target.value as FamilyRole)}
            >
              {ROLES.map((r) => (
                <option key={r} value={r}>
                  {roleLabel[r]}
                </option>
              ))}
            </select>
            {picked !== member.role && (
              <button
                type="button"
                aria-label={`Change role for ${member.name}`}
                onClick={() => void onRole()}
                disabled={busy}
              >
                {changeRole.isPending ? 'Saving…' : 'Change role'}
              </button>
            )}
          </>
        ) : (
          <span className="badge">{roleLabel[member.role]}</span>
        )}
        {parent && child && !changingPin && (
          <button
            ref={changePin}
            type="button"
            className="link"
            aria-label={`Change PIN of ${member.name}`}
            onClick={() => {
              setPinChanged(false);
              setChangingPin(true);
            }}
          >
            Change PIN
          </button>
        )}
        {/* Removing oneself is leaving: that has its own section, with its own rules */}
        {parent && !me && (
          <button
            type="button"
            className="link danger"
            aria-label={`Remove ${member.name}`}
            onClick={() => void onRemove()}
            aria-disabled={busy}
          >
            Remove
          </button>
        )}
      </span>
      {/* Only for a parent: I may have been made a child or a guest while the form was open */}
      {parent && changingPin && (
        <PinForm
          familyId={familyId}
          userId={member.userId}
          onDone={(changed) => {
            setChangingPin(false);
            setPinChanged(changed);
          }}
        />
      )}
    </li>
  );
}

interface PinFormProps {
  familyId: string;
  userId: string;
  onDone: (changed: boolean) => void;
}

// A new PIN for a child account. The API ends the child's sessions, so the old PIN stops
// working on every device at once
function PinForm({ familyId, userId, onDone }: PinFormProps) {
  const setPin = useSetPin(familyId);
  const [pin, setPinValue] = useState('');
  const [errors, setErrors] = useState(noErrors);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = setPinSchema.safeParse({ pin });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    try {
      await setPin.mutateAsync({ userId, pin: parsed.data.pin });
    } catch (err) {
      return setErrors(fromApi(err));
    }
    onDone(true);
  }

  return (
    <form
      className="stack-tight pin-form"
      onSubmit={onSubmit}
      onKeyDown={(e) => e.key === 'Escape' && !setPin.isPending && onDone(false)}
      noValidate
    >
      <Field
        label="New PIN"
        name={`pin-${userId}`}
        type="password"
        inputMode="numeric"
        autoComplete="new-password"
        maxLength={6}
        autoFocus
        value={pin}
        onChange={(e) => setPinValue(e.target.value)}
        errors={errors.fields.pin}
      />
      {errors.form && (
        <p className="error small" role="alert">
          {errors.form}
        </p>
      )}
      <div className="row-actions">
        <button type="submit" disabled={setPin.isPending}>
          {setPin.isPending ? 'Saving…' : 'Save PIN'}
        </button>
        <button
          type="button"
          className="link"
          onClick={() => onDone(false)}
          disabled={setPin.isPending}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

// A child account: a name and a PIN, no email. The child logs in on a trusted device
function AddChild({ familyId }: { familyId: string }) {
  const createChild = useCreateChild(familyId);
  const [name, setName] = useState('');
  const [pin, setPin] = useState('');
  const [errors, setErrors] = useState(noErrors);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = createChildSchema.safeParse({ name, pin });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    try {
      await createChild.mutateAsync(parsed.data);
    } catch (err) {
      return setErrors(fromApi(err));
    }
    setName('');
    setPin('');
  }

  return (
    <section className="card stack">
      <h2>Add a child</h2>
      <p className="muted small">
        A child account has no email or password: the child picks their name and types the PIN on a
        device you trust below.
      </p>
      <form className="stack" onSubmit={onSubmit} noValidate>
        <div className="fields-row">
          <Field
            label="Child's name"
            name="childName"
            value={name}
            onChange={(e) => setName(e.target.value)}
            errors={errors.fields.name}
          />
          <Field
            label="PIN"
            name="childPin"
            type="password"
            inputMode="numeric"
            autoComplete="new-password"
            maxLength={6}
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            errors={errors.fields.pin}
          />
        </div>
        {errors.form && (
          <p className="error" role="alert">
            {errors.form}
          </p>
        )}
        <button type="submit" disabled={createChild.isPending}>
          {createChild.isPending ? 'Creating…' : 'Create child account'}
        </button>
      </form>
    </section>
  );
}

// Browsers where the family's children may log in with a PIN
function TrustedDevices({ familyId }: { familyId: string }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const devices = useQuery(devicesQuery(familyId));
  const trustDevice = useTrustDevice(familyId);
  const revokeDevice = useRevokeDevice(familyId);
  const [name, setName] = useState('');
  const [errors, setErrors] = useState(noErrors);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const parsed = trustDeviceSchema.safeParse({ name });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    try {
      await trustDevice.mutateAsync(parsed.data);
    } catch (err) {
      return setErrors(fromApi(err));
    }
    setName('');
  }

  async function onRevoke(deviceId: string) {
    // Not disabled while a request runs, like Remove on the members list
    if (revokeDevice.isPending) return;
    setRevokeError(null);
    try {
      await revokeDevice.mutateAsync(deviceId);
      // The row goes away with its focused Revoke button: the section's heading takes the focus
      heading.current?.focus();
    } catch (err) {
      setRevokeError(fromApi(err).form ?? 'Could not revoke the device.');
    }
  }

  return (
    <section className="card stack">
      <h2 ref={heading} tabIndex={-1}>
        Trusted devices
      </h2>
      <p className="muted small">
        On a trusted browser the login page shows the family&apos;s children, and they log in with
        their PIN. Trust only a browser the family uses, such as a kitchen tablet. A browser trusts
        one family at a time.
      </p>
      <form className="stack" onSubmit={onSubmit} noValidate>
        <Field
          label="Device name"
          name="deviceName"
          placeholder="Kitchen tablet"
          value={name}
          onChange={(e) => setName(e.target.value)}
          errors={errors.fields.name}
        />
        {errors.form && (
          <p className="error" role="alert">
            {errors.form}
          </p>
        )}
        <button type="submit" disabled={trustDevice.isPending}>
          {trustDevice.isPending ? 'Trusting…' : 'Trust this browser'}
        </button>
      </form>

      {devices.isPending && <p className="muted">Loading devices…</p>}
      {devices.isError && !devices.data && <p className="error">Could not load the devices.</p>}
      {devices.data?.length === 0 && <p className="muted small">No trusted devices yet.</p>}
      {devices.data && devices.data.length > 0 && (
        <ul className="list">
          {devices.data.map((device) => (
            <li key={device.id} className="row">
              <span>
                {device.name}
                <br />
                <span className="muted small">
                  Trusted by {device.createdByName ?? 'a former member'} on{' '}
                  {formatDateTime(device.createdAt)}
                </span>
              </span>
              <button
                type="button"
                className="link danger"
                aria-label={`Revoke ${device.name}`}
                onClick={() => void onRevoke(device.id)}
                aria-disabled={revokeDevice.isPending}
              >
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {revokeError && (
        <p className="error" role="alert">
          {revokeError}
        </p>
      )}
    </section>
  );
}

// Leaving. The last parent can't while others stay (the API answers 409 and says why);
// the last member takes the family with them
function LeaveFamily({ familyId, alone }: { familyId: string; alone: boolean }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const leave = useLeaveFamily(familyId);
  const [error, setError] = useState<string | null>(null);

  async function onLeave() {
    const question = alone
      ? 'You are the only member: the family will be deleted with all its boards. Leave?'
      : 'Leave the family? Only a new invite can bring you back.';
    if (!window.confirm(question)) return;
    setError(null);
    try {
      await leave.mutateAsync();
    } catch (err) {
      // 404: I am not in the family any more (removed meanwhile). That is what I wanted
      const gone = err instanceof ApiError && err.status === 404;
      if (!gone) return setError(fromApi(err).form ?? 'Could not leave the family.');
    }
    // Leave the family's pages first, then forget them (see forgetFamily)
    await navigate({ to: '/' });
    forgetFamily(queryClient, familyId);
  }

  return (
    <section className="card stack">
      <h2>Leave the family</h2>
      <button
        type="button"
        className="link danger"
        onClick={() => void onLeave()}
        disabled={leave.isPending}
      >
        {leave.isPending ? 'Leaving…' : 'Leave the family'}
      </button>
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
