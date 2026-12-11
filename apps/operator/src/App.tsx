import { useApp } from './app-context';
import { signOut } from './auth';
import { LeadDetail } from './screens/LeadDetail';
import { Leads } from './screens/Leads';
import { NewTenant } from './screens/NewTenant';
import { Callback, SignIn } from './screens/SignIn';
import { TenantDetail } from './screens/TenantDetail';
import { Tenants } from './screens/Tenants';

const TENANT_PATH = /^\/tenants\/([0-9a-f-]{36})$/i;
const LEAD_PATH = /^\/leads\/([0-9a-f-]{36})$/i;

export function App() {
  const { path, session, setSession, auth, navigate } = useApp();

  if (path === '/callback') return <Callback />;
  if (!session) return <SignIn />;

  const tenant = TENANT_PATH.exec(path);
  const lead = LEAD_PATH.exec(path);
  let screen: JSX.Element;
  if (path === '/new') screen = <NewTenant />;
  else if (tenant?.[1]) screen = <TenantDetail key={tenant[1]} tenantId={tenant[1]} />;
  else if (path === '/leads') screen = <Leads />;
  else if (lead?.[1]) screen = <LeadDetail key={lead[1]} leadId={lead[1]} />;
  else screen = <Tenants />;
  const inLeads = path.startsWith('/leads');

  return (
    <div className="shell">
      <header className="topbar">
        <button type="button" className="brand" onClick={() => navigate('/')}>
          <span className="brand-mark small" aria-hidden="true">
            OP
          </span>
          <span>Operator console</span>
        </button>
        <nav className="tabs" aria-label="Sections">
          <a
            href="/"
            className={`tab${inLeads ? '' : ' tab-on'}`}
            aria-current={inLeads ? undefined : 'page'}
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
          >
            Businesses
          </a>
          <a
            href="/leads"
            className={`tab${inLeads ? ' tab-on' : ''}`}
            aria-current={inLeads ? 'page' : undefined}
            onClick={(e) => {
              e.preventDefault();
              navigate('/leads');
            }}
          >
            Leads
          </a>
        </nav>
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
