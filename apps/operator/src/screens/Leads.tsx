/**
 * Demo requests from the marketing site (PR F). Platform data, not a
 * tenant's: who asked, for how many outlets, and where each one stands.
 */
import { useEffect, useState } from 'react';
import { useApp, useLoad } from '../app-context';
import { LEAD_LABEL, OUTLETS_LABEL, when } from '../format';
import type { Lead, LeadStatus } from '../types';

const FILTERS: readonly { label: string; status: LeadStatus | null }[] = [
  { label: 'All', status: null },
  { label: 'New', status: 'new' },
  { label: 'Contacted', status: 'contacted' },
  { label: 'Qualified', status: 'qualified' },
  { label: 'Became a business', status: 'converted' },
  { label: 'Not a fit', status: 'rejected' },
];

export function LeadBadge({ status }: { status: LeadStatus }) {
  return <span className={`badge badge-lead-${status}`}>{LEAD_LABEL[status] ?? status}</span>;
}

export function Leads() {
  const { api, navigate } = useApp();
  const [status, setStatus] = useState<LeadStatus | null>(null);
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 250);
    return () => clearTimeout(t);
  }, [typed]);

  const [list] = useLoad(`leads:${status ?? ''}:${q}`, () => api.listLeads({ ...(status ? { status } : {}), ...(q ? { q } : {}) }));
  const counts = list.state === 'ready' ? list.data.counts : null;
  const total = counts ? Object.values(counts).reduce((a, b) => a + b, 0) : null;

  return (
    <div className="page fade-in">
      <header className="page-head">
        <div>
          <h1>Leads</h1>
          <p className="muted">Demo requests from the website. Open one to follow it up, or set it up as a business.</p>
        </div>
      </header>

      <div className="toolbar">
        <div className="chips" role="group" aria-label="Filter by status">
          {FILTERS.map((f) => {
            const n = f.status === null ? total : (counts?.[f.status] ?? null);
            return (
              <button
                key={f.label}
                type="button"
                className={`chip${status === f.status ? ' chip-on' : ''}`}
                aria-pressed={status === f.status}
                onClick={() => setStatus(f.status)}
              >
                {f.label}
                {n !== null ? <span className="chip-count">{n}</span> : null}
              </button>
            );
          })}
        </div>
        <input
          className="search"
          type="search"
          placeholder="Search company, name or email"
          aria-label="Search leads"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
        />
      </div>

      {list.state === 'loading' ? (
        <div className="card table-card" aria-busy="true" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className="skeleton-row">
              <span className="skeleton" />
              <span className="skeleton short" />
            </div>
          ))}
        </div>
      ) : null}
      {list.state === 'error' ? (
        <p className="error" role="alert">
          {list.message}
        </p>
      ) : null}
      {list.state === 'ready' ? <LeadTable rows={list.data.rows} onOpen={(id) => navigate(`/leads/${id}`)} /> : null}
    </div>
  );
}

function LeadTable({ rows, onOpen }: { rows: readonly Lead[]; onOpen: (id: string) => void }) {
  if (rows.length === 0) {
    return (
      <div className="empty card">
        <p>No demo requests match.</p>
      </div>
    );
  }
  return (
    <div className="card table-card">
      <table className="table">
        <thead>
          <tr>
            <th>Company</th>
            <th>Contact</th>
            <th>Country</th>
            <th>Size</th>
            <th>Status</th>
            <th>Received</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((l, i) => (
            <tr
              key={l.leadId}
              className="row-link rise"
              style={{ animationDelay: `${Math.min(i, 12) * 25}ms` }}
              tabIndex={0}
              onClick={() => onOpen(l.leadId)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onOpen(l.leadId);
              }}
            >
              <td className="strong">{l.company}</td>
              <td>
                <div>{l.name}</div>
                <div className="muted small">{l.email}</div>
              </td>
              <td className="mono">{l.countryCode}</td>
              <td className="small">{OUTLETS_LABEL[l.outletsBand] ?? l.outletsBand}</td>
              <td>
                <LeadBadge status={l.status} />
              </td>
              <td className="small">{when(l.createdAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
