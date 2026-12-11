/**
 * One demo request. Follow it up (contacted, qualified, not a fit), or set it
 * up as a business: New business opens prefilled, and the lead is marked as
 * that business only when provisioning succeeds.
 */
import { useState } from 'react';
import { useApp, useLoad } from '../app-context';
import { LEAD_LABEL, OUTLETS_LABEL, when } from '../format';
import type { SettableLeadStatus } from '../types';
import { LeadBadge } from './Leads';
import { Fact } from './TenantDetail';

const MOVES: readonly SettableLeadStatus[] = ['contacted', 'qualified', 'rejected', 'new'];

export function LeadDetail({ leadId }: { leadId: string }) {
  const { api, navigate, setSession } = useApp();
  const [detail, reload] = useLoad(`lead:${leadId}`, () => api.getLead(leadId));
  const [busy, setBusy] = useState<SettableLeadStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (detail.state === 'loading') {
    return (
      <div className="page fade-in" aria-busy="true">
        <span className="skeleton" />
      </div>
    );
  }
  if (detail.state === 'error') {
    return (
      <div className="page fade-in">
        <button type="button" className="link-back" onClick={() => navigate('/leads')}>
          ← Leads
        </button>
        <p className="error" role="alert">
          {detail.message}
        </p>
      </div>
    );
  }
  const { lead, audit } = detail.data;
  const converted = lead.status === 'converted';

  async function move(status: SettableLeadStatus) {
    setBusy(status);
    setError(null);
    try {
      await api.setLeadStatus(leadId, status);
      reload();
    } catch (err) {
      if (err instanceof Error && err.name === 'SignedOut') setSession(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="page fade-in">
      <header className="page-head">
        <div>
          <button type="button" className="link-back" onClick={() => navigate('/leads')}>
            ← Leads
          </button>
          <h1>
            {lead.company} <LeadBadge status={lead.status} />
          </h1>
          <p className="muted small">Received {when(lead.createdAt)}</p>
        </div>
        {converted && lead.convertedTenantId ? (
          <button type="button" className="btn btn-primary" onClick={() => navigate(`/tenants/${lead.convertedTenantId}`)}>
            Open the business
          </button>
        ) : (
          <button type="button" className="btn btn-primary" onClick={() => navigate(`/new?lead=${lead.leadId}`)}>
            Set up as a business
          </button>
        )}
      </header>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="detail-grid">
        <section className="card pad">
          <h2>Who asked</h2>
          <dl className="facts">
            <Fact k="Name" v={lead.name} />
            <Fact k="Email" v={lead.email} />
            <Fact k="Phone" v={lead.phone ?? '—'} />
            <Fact k="Country" v={lead.countryCode} />
            <Fact k="Size" v={OUTLETS_LABEL[lead.outletsBand] ?? lead.outletsBand} />
            <Fact k="Source" v={lead.source} />
          </dl>
          {lead.message ? (
            <blockquote className="lead-message" data-testid="lead-message">
              {lead.message}
            </blockquote>
          ) : null}
        </section>

        <section className="card pad">
          <h2>Follow-up</h2>
          {converted ? (
            <p className="muted">This request became a business. Its status is final.</p>
          ) : (
            <>
              <p className="muted small">Where this request stands. Setting it up as a business marks it for you.</p>
              <div className="actions" role="group" aria-label="Set status">
                {MOVES.filter((s) => s !== lead.status).map((s) => (
                  <button key={s} type="button" className="btn" disabled={busy !== null} onClick={() => void move(s)}>
                    {busy === s ? 'Saving…' : `Mark ${LEAD_LABEL[s].toLowerCase()}`}
                  </button>
                ))}
              </div>
            </>
          )}
          {lead.statusChangedAt ? <p className="fine">Last changed {when(lead.statusChangedAt)}</p> : null}
        </section>

        <section className="card pad">
          <h2>Operator activity</h2>
          {audit.length === 0 ? <p className="muted small">Nothing yet.</p> : null}
          <ul className="audit">
            {audit.map((a, i) => (
              <li key={`${a.at}-${i}`}>
                <span className="mono small">{a.action}</span>
                <span className="muted small">
                  {when(a.at)} · {a.operator}
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}
