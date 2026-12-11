import { useApp } from './app-context';
import { signOut } from './auth';
import { NewTenant } from './screens/NewTenant';
import { Callback, SignIn } from './screens/SignIn';
import { TenantDetail } from './screens/TenantDetail';
import { Tenants } from './screens/Tenants';

const TENANT_PATH = /^\/tenants\/([0-9a-f-]{36})$/i;

export function App() {
  const { path, session, setSession, auth, navigate } = useApp();

  if (path === '/callback') return <Callback />;
  if (!session) return <SignIn />;

  const tenant = TENANT_PATH.exec(path);
  let screen: JSX.Element;
  if (path === '/new') screen = <NewTenant />;
  else if (tenant?.[1]) screen = <TenantDetail key={tenant[1]} tenantId={tenant[1]} />;
  else screen = <Tenants />;

  return (
    <div className="shell">
      <header className="topbar">
        <button type="button" className="brand" onClick={() => navigate('/')}>
          <span className="brand-mark small" aria-hidden="true">
            OP
          </span>
          <span>Operator console</span>
        </button>
        <div className="who">
          <span className="muted small" title={session.operator.issuer}>
            {session.operator.subject}
          </span>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() =>
              void signOut(auth).then(() => {
                setSession(null);
                navigate('/');
              })
            }
          >
            Sign out
          </button>
        </div>
      </header>
      <main className="main" key={path}>
        {screen}
      </main>
    </div>
  );
}
