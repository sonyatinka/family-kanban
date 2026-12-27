import { loginSchema } from '@family/shared';
import { Link, useSearch } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { login } from '../api/client';
import { ChildLogin } from '../components/ChildLogin';
import { Field } from '../components/Field';
import { fromApi, fromZod, noErrors } from './formErrors';

export function LoginPage() {
  // Keep ?redirect= when switching to the sign-up page
  const search = useSearch({ from: '/guest' });
  const fromInvite = search.redirect?.startsWith('/invite/') ?? false;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState(noErrors);
  const [pending, setPending] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    // Check the form with the shared schema first: no request for an obviously invalid form
    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) return setErrors(fromZod(parsed.error));

    setErrors(noErrors);
    setPending(true);
    try {
      // On success the session changes and the router redirects; nothing else to do here
      await login(parsed.data);
    } catch (err) {
      setErrors(fromApi(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="stack">
      {/* The page's heading comes first, above the children's section (an h2), so a screen
          reader reads the outline in order */}
      <h1>Log in</h1>
      {/* Only on a browser the family trusts: the children's names and a PIN */}
      {/* If the children's section goes away while it has the focus (the browser was revoked),
          the focus goes on to the adult form */}
      <ChildLogin onGone={() => emailInput.current?.focus()} />
      <form className="card stack" onSubmit={onSubmit} noValidate>
        {/* Someone who came from an invite link may have no account yet. The hint depends only
          on the address, not on the email, so it reveals nothing about who is registered */}
        {fromInvite && (
          <p>
            You were invited to a family. New here?{' '}
            <Link to="/register" search={search}>
              Create an account
            </Link>{' '}
            to accept the invite. Already have one? Log in below.
          </p>
        )}
        <Field
          label="Email"
          name="email"
          ref={emailInput}
          type="email"
          autoComplete="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          errors={errors.fields.email}
        />
        <Field
          label="Password"
          name="password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          errors={errors.fields.password}
        />
        {errors.form && (
          <p className="error" role="alert">
            {errors.form}
          </p>
        )}
        <button type="submit" disabled={pending}>
          {pending ? 'Logging in…' : 'Log in'}
        </button>
        <p className="muted">
          No account yet?{' '}
          <Link to="/register" search={search}>
            Sign up
          </Link>
        </p>
      </form>
    </div>
  );
}
