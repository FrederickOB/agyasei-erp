import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import type { OperatorApi } from './api';
import type { AuthDeps, OperatorSession } from './auth';

export interface AppServices {
  readonly api: OperatorApi;
  readonly auth: AuthDeps;
  readonly origin: string;
  /** Leave the page for the IdP. Swapped out in tests. */
  readonly assign: (url: string) => void;
}

interface AppState extends AppServices {
  readonly session: OperatorSession | null;
  readonly setSession: (s: OperatorSession | null) => void;
  readonly path: string;
  readonly navigate: (to: string) => void;
}

const Ctx = createContext<AppState | null>(null);

export function AppProvider(props: { services: AppServices; initialSession: OperatorSession | null; children: ReactNode }) {
  const [session, setSession] = useState(props.initialSession);
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const navigate = useCallback((to: string) => {
    if (to !== window.location.pathname + window.location.search) window.history.pushState(null, '', to);
    setPath(new URL(to, window.location.origin).pathname);
  }, []);
  return <Ctx.Provider value={{ ...props.services, session, setSession, path, navigate }}>{props.children}</Ctx.Provider>;
}

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useApp outside AppProvider');
  return v;
}

export type Loadable<T> = { state: 'loading' } | { state: 'ready'; data: T } | { state: 'error'; message: string };

/** Load once per `key`; `reload()` fetches again. A SignedOut error drops the session. */
export function useLoad<T>(key: string, load: () => Promise<T>): [Loadable<T>, () => void] {
  const { setSession } = useApp();
  const [value, setValue] = useState<Loadable<T>>({ state: 'loading' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setValue((v) => (v.state === 'ready' ? v : { state: 'loading' }));
    load().then(
      (data) => live && setValue({ state: 'ready', data }),
      (err: unknown) => {
        if (!live) return;
        if (err instanceof Error && err.name === 'SignedOut') setSession(null);
        setValue({ state: 'error', message: err instanceof Error ? err.message : String(err) });
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  return [value, () => setTick((t) => t + 1)];
}
