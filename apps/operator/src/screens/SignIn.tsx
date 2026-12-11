import { useEffect, useRef, useState } from 'react';
import { useApp } from '../app-context';
import { beginSignIn, completeSignIn } from '../auth';

export function SignIn(props: { notice?: string | undefined }) {
  const { auth, origin, assign } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      assign(await beginSignIn(auth, origin));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-card fade-in" aria-labelledby="signin-title">
        <div className="brand-mark" aria-hidden="true">
          OP
        </div>
        <h1 id="signin-title">Operator console</h1>
        <p className="muted">
          For the platform team only. Sign in with your work account and its authenticator app — a password alone is refused.
        </p>
        {props.notice ? <p className="notice">{props.notice}</p> : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}
        <button type="button" className="btn btn-primary btn-block" onClick={() => void start()} disabled={busy}>
          {busy ? 'Opening sign-in…' : 'Sign in'}
        </button>
        <p className="fine">Your session lasts 30 minutes and is tied to this browser tab.</p>
      </section>
    </main>
  );
}

export function Callback() {
  const { auth, setSession, navigate } = useApp();
  const [error, setError] = useState<string | null>(null);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return; // StrictMode runs effects twice; the code is one-use
    ran.current = true;
    const href = window.location.href;
    // The code leaves the address bar (and history) before anything else.
    window.history.replaceState(null, '', '/callback');
    completeSignIn(auth, href).then(
      (session) => {
        setSession(session);
        navigate('/');
      },
      (err: unknown) => setError(err instanceof Error ? err.message : String(err)),
    );
  }, [auth, navigate, setSession]);

  if (!error) {
    return (
      <main className="auth-page">
        <section className="auth-card fade-in">
          <div className="spinner" aria-hidden="true" />
          <p className="muted">Finishing sign-in…</p>
        </section>
      </main>
    );
  }
  return (
    <main className="auth-page">
      <section className="auth-card fade-in">
        <h1>Sign-in did not complete</h1>
        <p className="error" role="alert">
          {error}
        </p>
        <button type="button" className="btn btn-primary btn-block" onClick={() => navigate('/')}>
          Back to sign-in
        </button>
      </section>
    </main>
  );
}
