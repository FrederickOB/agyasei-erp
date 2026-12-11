import { useEffect, useState } from 'react';
import { useApp, useLoad } from '../app-context';
import { INVITE_LABEL, STATUS_LABEL, when } from '../format';
import type { TenantStatus, TenantSummary } from '../types';

const FILTERS: readonly { label: string; status: TenantStatus | null }[] = [
  { label: 'All', status: null },
  { label: 'Setting up', status: 'provisioning' },
  { label: 'Active', status: 'active' },
  { label: 'Suspended', status: 'suspended' },
];

export function StatusBadge({ status }: { status: TenantStatus }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status] ?? status}</span>;
}

export function Tenants() {
  const { api, navigate } = useApp();
  const [status, setStatus] = useState<TenantStatus | null>(null);
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);

  const [list] = useLoad(`tenants:${status ?? ''}:${q}`, () =>
    api.listTenants({ ...(status ? { status } : {}), ...(q ? { q } : {}) }),
  );

  return (
    <div className="page fade-in">
      <header className="page-head">
        <div>
          <h1>Businesses</h1>
          <p className="muted">Every tenant on the platform. Open one to activate, suspend or resend its onboarding link.</p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => navigate('/new')}>
          + New business
        </button>
      </header>

      <div className="toolbar">
        <div className="chips" role="group" aria-label="Filter by status">
          {FILTERS.map((f) => (
            <button
              key={f.label}
              type="button"
              className={`chip${status === f.status ? ' chip-on' : ''}`}
              aria-pressed={status === f.status}
              onClick={() => setStatus(f.status)}
            >
              {f.label}
            </button>
          ))}
        </div>
        <input
          className="search"
          type="search"
          placeholder="Search name or slug"
          aria-label="Search businesses"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </div>

      {list.state === 'loading' ? <SkeletonRows /> : null}
      {list.state === 'error' ? (
        <p className="error" role="alert">
          {list.message}
        </p>
      ) : null}
      {list.state === 'ready' ? <TenantTable rows={list.data} onOpen={(id) => navigate(`/tenants/${id}`)} /> : null}
    </div>
  );
}

function TenantTable({ rows, onOpen }: { rows: readonly TenantSummary[]; onOpen: (id: string) => void }) {
  if (rows.length === 0) {
    return (
      <div className="empty card">
        <p>No businesses match.</p>
      </div>
    );
  }
  return (
    <div className="card table-card">
      <table className="table">
        <thead>
          <tr>
            <th>Business</th>
            <th>Status</th>
            <th>Pack</th>
            <th>Owner</th>
            <th className="num">Devices</th>
            <th className="num">People</th>
            <th>Last seen</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((t, i) => (
            <tr
              key={t.tenantId}
              className="row-link rise"
              style={{ animationDelay: `${Math.min(i, 12) * 25}ms` }}
              tabIndex={0}
              onClick={() => onOpen(t.tenantId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onOpen(t.tenantId);
              }}
            >
              <td>
                <div className="strong">{t.legalName}</div>
                <div className="muted small mono">{t.slug}</div>
              </td>
              <td>
                <StatusBadge status={t.status} />
              </td>
              <td className="mono">{t.jurisdictionCode}</td>
              <td className="small">{INVITE_LABEL[t.ownerInviteState] ?? t.ownerInviteState}</td>
              <td className="num">
                {t.devicesActive}
                <span className="muted"> / {t.devicesEver}</span>
              </td>
              <td className="num">{t.usersActive}</td>
              <td className="small">{when(t.lastSeenAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SkeletonRows() {
  return (
    <div className="card table-card" aria-busy="true" aria-label="Loading">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="skeleton-row">
          <span className="skeleton" />
          <span className="skeleton short" />
        </div>
      ))}
    </div>
  );
}
