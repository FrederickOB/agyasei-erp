/**
 * One business: what state it is in, why it can or cannot be activated, and
 * the four things an operator may do to it — activate, suspend, reactivate,
 * issue a fresh onboarding link.
 *
 * Tax rates are NEVER confirmed from here (CLAUDE.md §2.8). The console only
 * shows which rates still wait for a qualified professional; activation stays
 * refused until they are confirmed elsewhere.
 */
import { useState } from 'react';
import { useApp, useLoad } from '../app-context';
import { humanStep, INVITE_LABEL, when } from '../format';
import type { TenantDetail as Detail } from '../types';
import { StatusBadge } from './Tenants';

export function CopyLink({ link, expiresAt }: { link: string; expiresAt: string | null }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }
  return (
    <div className="copy-link">
      <span className="field-label">Onboarding link</span>
      <div className="copy-row">
        <input readOnly value={link} aria-label="Onboarding link" className="mono" onFocus={(e) => e.target.select()} />
        <button type="button" className="btn btn-primary" onClick={() => void copy()}>
          {copied ? 'Copied ✓' : 'Copy link'}
        </button>
      </div>
      <span className="field-hint">
        One use{expiresAt ? `, until ${new Date(expiresAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}` : ''}. Send it to the owner
        yourself — it is not emailed.
      </span>
    </div>
  );
}

type Busy = null | 'activate' | 'suspend' | 'reactivate' | 'reissue';

export function TenantDetail({ tenantId }: { tenantId: string }) {
  const { api, navigate, setSession } = useApp();
  const [tenant, reload] = useLoad(`tenant:${tenantId}`, () => api.getTenant(tenantId));
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<null | 'activate' | 'suspend'>(null);
  const [reason, setReason] = useState('');
  const [link, setLink] = useState<{ link: string; expiresAt: string } | null>(null);

  async function act(kind: Exclude<Busy, null>, run: () => Promise<unknown>) {
    setBusy(kind);
    setError(null);
    try {
      await run();
      setConfirming(null);
      setReason('');
      reload();
    } catch (err) {
      if (err instanceof Error && err.name === 'SignedOut') setSession(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (tenant.state === 'loading') {
    return (
      <div className="page fade-in" aria-busy="true">
        <div className="skeleton title" />
        <div className="card pad">
          <span className="skeleton" />
        </div>
      </div>
    );
  }
  if (tenant.state === 'error') {
    return (
      <div className="page fade-in">
        <button type="button" className="link-back" onClick={() => navigate('/')}>
          ← Businesses
        </button>
        <p className="error" role="alert">
          {tenant.message}
        </p>
      </div>
    );
  }
  const t: Detail = tenant.data;
  const unconfirmed = t.readiness.unconfirmedTaxCodes;

  return (
    <div className="page fade-in">
      <header className="page-head">
        <div>
          <button type="button" className="link-back" onClick={() => navigate('/')}>
            ← Businesses
          </button>
          <h1>
            {t.legalName} <StatusBadge status={t.status} />
          </h1>
          <p className="muted mono small">
            {t.slug} · {t.tenantId}
          </p>
        </div>
      </header>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="detail-grid">
        <section className="card pad">
          <h2>Overview</h2>
          <dl className="facts">
            <Fact k="Jurisdiction pack" v={t.jurisdictionCode} />
            <Fact k="Template" v={t.templateId ?? '—'} />
            <Fact k="Owner" v={INVITE_LABEL[t.ownerInviteState] ?? t.ownerInviteState} />
            <Fact k="Locations" v={String(t.locations)} />
            <Fact k="Devices" v={`${t.devicesActive} active of ${t.devicesEver} enrolled`} />
            <Fact k="People" v={String(t.usersActive)} />
            <Fact k="Last seen" v={when(t.lastSeenAt)} />
            <Fact k="Created" v={when(t.createdAt)} />
            {t.activatedAt ? <Fact k="Activated" v={when(t.activatedAt)} /> : null}
            {t.suspendedAt ? <Fact k="Suspended" v={when(t.suspendedAt)} /> : null}
            {t.suspendReason ? <Fact k="Reason" v={t.suspendReason} /> : null}
          </dl>
        </section>

        <section className="card pad">
          <h2>Going live</h2>
          {t.status === 'provisioning' ? (
            <>
              {unconfirmed.length > 0 ? (
                <div className="gate" data-testid="tax-gate">
                  <p className="strong">Waiting on tax rate confirmation</p>
                  <p className="small">
                    {unconfirmed.length} of {t.readiness.ratesInForce} rates in force for {t.jurisdictionCode} are not yet confirmed by a qualified
                    professional: <span className="mono">{unconfirmed.join(', ')}</span>. They are confirmed outside this console, and this
                    business cannot be activated until they are.
                  </p>
                </div>
              ) : (
                <p className="small ok">All {t.readiness.ratesInForce} tax rates in force are confirmed.</p>
              )}
              {confirming === 'activate' ? (
                <div className="confirm reveal">
                  <p>Activate {t.legalName}? Its devices start trading for real.</p>
                  <div className="actions">
                    <button type="button" className="btn btn-primary" disabled={busy !== null} onClick={() => void act('activate', () => api.activate(t.tenantId))}>
                      {busy === 'activate' ? 'Activating…' : 'Yes, activate'}
                    </button>
                    <button type="button" className="btn" onClick={() => setConfirming(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="btn btn-primary" disabled={!t.canActivate || busy !== null} onClick={() => setConfirming('activate')}>
                  Activate
                </button>
              )}
            </>
          ) : t.status === 'active' ? (
            <p className="small ok">Live since {when(t.activatedAt)}.</p>
          ) : (
            <p className="small">This business is {t.status}.</p>
          )}
        </section>

        <section className="card pad">
          <h2>Owner onboarding</h2>
          {t.devicesEver > 0 ? (
            <p className="small">The owner’s first device is enrolled. Further devices are added from the business’s own Devices screen.</p>
          ) : link ? (
            <CopyLink link={link.link} expiresAt={link.expiresAt} />
          ) : (
            <>
              <p className="small">
                {INVITE_LABEL[t.ownerInviteState] ?? t.ownerInviteState}. A fresh link replaces any earlier one, which stops working.
              </p>
              <button
                type="button"
                className="btn"
                disabled={busy !== null || (t.status !== 'provisioning' && t.status !== 'active')}
                onClick={() =>
                  void act('reissue', async () => {
                    const r = await api.reissueOnboardingLink(t.tenantId);
                    setLink({ link: r.onboardingLink, expiresAt: r.expiresAt });
                  })
                }
              >
                {busy === 'reissue' ? 'Issuing…' : 'Issue a fresh link'}
              </button>
            </>
          )}
        </section>

        <section className="card pad">
          <h2>Suspension</h2>
          {t.status === 'suspended' ? (
            <>
              <p className="small">Suspended {when(t.suspendedAt)}. Its devices are refused until it is reactivated.</p>
              <button type="button" className="btn" disabled={busy !== null} onClick={() => void act('reactivate', () => api.reactivate(t.tenantId))}>
                {busy === 'reactivate' ? 'Reactivating…' : 'Reactivate'}
              </button>
            </>
          ) : confirming === 'suspend' ? (
            <div className="confirm reveal">
              <label className="field">
                <span className="field-label">Reason (kept in the audit trail)</span>
                <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={3} />
              </label>
              <div className="actions">
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy !== null || reason.trim().length < 3}
                  onClick={() => void act('suspend', () => api.suspend(t.tenantId, reason.trim()))}
                >
                  {busy === 'suspend' ? 'Suspending…' : 'Suspend business'}
                </button>
                <button type="button" className="btn" onClick={() => setConfirming(null)}>
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              <p className="small">Stops every device and person in this business from signing in or syncing. Nothing is deleted.</p>
              <button
                type="button"
                className="btn btn-danger-quiet"
                disabled={busy !== null || (t.status !== 'active' && t.status !== 'provisioning')}
                onClick={() => setConfirming('suspend')}
              >
                Suspend…
              </button>
            </>
          )}
        </section>

        <section className="card pad">
          <h2>Set-up steps</h2>
          <ol className="steps">
            {t.provisioningSteps.map((s) => (
              <li key={s.step} className={s.at ? 'done' : ''}>
                <span>{humanStep(s.step)}</span>
                <span className="muted small">{when(s.at)}</span>
              </li>
            ))}
          </ol>
        </section>

        <section className="card pad">
          <h2>Operator activity</h2>
          {t.audit.length === 0 ? <p className="muted small">Nothing yet.</p> : null}
          <ul className="audit">
            {t.audit.map((a, i) => (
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

export function Fact({ k, v }: { k: string; v: string }) {
  return (
    <>
      <dt>{k}</dt>
      <dd>{v}</dd>
    </>
  );
}
