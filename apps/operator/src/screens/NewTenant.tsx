/**
 * Provision a business. One form, one call: the API runs the saga (registry →
 * template → network → identity → owner invite) and returns the owner's
 * onboarding link.
 *
 * The idempotency key is made ONCE for this form. A failed or timed-out submit
 * retried from here RESUMES the same tenant from its last checkpoint; it never
 * makes a second one. "Start over" is the only way to a new key.
 *
 * Opened as /new?lead=<id> (from a demo request), the form starts prefilled
 * from the lead and sends its id, so the lead is marked as this business when
 * provisioning succeeds. Every prefilled field stays editable.
 */
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useApp, useLoad } from '../app-context';
import { slugify } from '../format';
import type { FormFactor, Jurisdiction, ProvisionInput, ProvisionResult, TemplateMeta } from '../types';
import { CopyLink } from './TenantDetail';

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const CODE_RE = /^[A-Z0-9][A-Z0-9-]{0,15}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function browserZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return '';
  }
}

function zones(): readonly string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (k: string) => string[] };
  try {
    return intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    return [];
  }
}

interface Draft {
  legalName: string;
  slug: string;
  slugTouched: boolean;
  jurisdictionCode: string;
  templateId: string;
  timezone: string;
  ownerName: string;
  ownerEmail: string;
  ownerPhone: string;
  deviceLabel: string;
  formFactor: FormFactor;
  location: 'head_office' | 'first_outlet';
  outletName: string;
  outletCode: string;
}

const blank = (): Draft => ({
  legalName: '',
  slug: '',
  slugTouched: false,
  jurisdictionCode: '',
  templateId: '',
  timezone: browserZone(),
  ownerName: '',
  ownerEmail: '',
  ownerPhone: '',
  deviceLabel: 'Owner’s tablet',
  formFactor: 'tablet',
  location: 'first_outlet',
  outletName: '',
  outletCode: 'MAIN',
});

export function problems(d: Draft): Partial<Record<keyof Draft, string>> {
  const p: Partial<Record<keyof Draft, string>> = {};
  if (!d.legalName.trim()) p.legalName = 'Enter the business’s legal name';
  if (d.slug.length < 2 || !SLUG_RE.test(d.slug)) p.slug = 'Lowercase letters, digits and hyphens; at least 2';
  if (!d.jurisdictionCode) p.jurisdictionCode = 'Choose a jurisdiction';
  if (!d.templateId) p.templateId = 'Choose a starter template';
  if (!d.timezone.trim()) p.timezone = 'Enter a time zone, e.g. Africa/Accra';
  if (!d.ownerName.trim()) p.ownerName = 'Enter the owner’s name';
  if (!EMAIL_RE.test(d.ownerEmail.trim())) p.ownerEmail = 'Enter the owner’s email — the set-up link goes there';
  if (d.ownerPhone.trim() && d.ownerPhone.trim().length < 5) p.ownerPhone = 'Too short for a phone number';
  if (!d.deviceLabel.trim()) p.deviceLabel = 'Name the first device';
  if (d.location === 'first_outlet') {
    if (!d.outletName.trim()) p.outletName = 'Name the first branch';
    if (!CODE_RE.test(d.outletCode.trim().toUpperCase())) p.outletCode = '1–16 letters, digits or dashes';
  }
  return p;
}

export function toInput(d: Draft, idempotencyKey: string, leadId?: string | null): ProvisionInput {
  return {
    ...(leadId ? { leadId } : {}),
    idempotencyKey,
    legalName: d.legalName.trim(),
    slug: d.slug,
    jurisdictionCode: d.jurisdictionCode,
    templateId: d.templateId,
    timezone: d.timezone.trim(),
    owner: {
      displayName: d.ownerName.trim(),
      email: d.ownerEmail.trim(),
      ...(d.ownerPhone.trim() ? { phone: d.ownerPhone.trim() } : {}),
    },
    firstDevice: {
      label: d.deviceLabel.trim(),
      formFactor: d.formFactor,
      location: d.location,
      ...(d.location === 'first_outlet'
        ? { firstOutletName: d.outletName.trim(), firstOutletCode: d.outletCode.trim().toUpperCase() }
        : {}),
    },
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function leadFromUrl(): string | null {
  const id = new URLSearchParams(window.location.search).get('lead');
  return id && UUID_RE.test(id) ? id : null;
}

export function NewTenant() {
  const { api, navigate, setSession } = useApp();
  const [catalog] = useLoad('catalog', async () => {
    const [jurisdictions, templates] = await Promise.all([api.jurisdictions(), api.templates()]);
    return { jurisdictions, templates };
  });
  const [leadId, setLeadId] = useState<string | null>(leadFromUrl);
  const [fromLead] = useLoad(`lead-defaults:${leadId ?? ''}`, () => (leadId ? api.leadDefaults(leadId) : Promise.resolve(null)));
  const [draft, setDraft] = useState<Draft>(blank);
  // Prefill once, when the lead's defaults arrive. Never overwrites typing.
  const [prefilled, setPrefilled] = useState(false);
  useEffect(() => {
    if (prefilled || fromLead.state !== 'ready' || !fromLead.data) return;
    const p = fromLead.data;
    setDraft((d) => ({
      ...d,
      legalName: p.legalName,
      slug: slugify(p.legalName),
      jurisdictionCode: p.jurisdictionCode ?? d.jurisdictionCode,
      ownerName: p.owner.displayName,
      ownerEmail: p.owner.email,
      ownerPhone: p.owner.phone ?? '',
    }));
    setPrefilled(true);
  }, [fromLead, prefilled]);
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProvisionResult | null>(null);

  const issues = problems(draft);
  const show = (k: keyof Draft) => (shown ? issues[k] : undefined);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));
  const zoneList = useMemo(zones, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setShown(true);
    if (Object.keys(issues).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      setResult(await api.provision(toInput(draft, key, leadId)));
    } catch (err) {
      if (err instanceof Error && err.name === 'SignedOut') setSession(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      <div className="page narrow fade-in">
        <header className="page-head">
          <div>
            <h1>{draft.legalName.trim()} is set up</h1>
            <p className="muted">
              Send the owner this link. It opens the app on the device they will use, enrols it, and signs them in. The
              business stays in <strong>Setting up</strong> until you activate it.
            </p>
          </div>
        </header>
        <section className="card pad">
          {result.onboardingLink ? (
            <CopyLink link={result.onboardingLink} expiresAt={result.expiresAt} />
          ) : (
            <p>An onboarding link was issued earlier for this business. Issue a fresh one from its page.</p>
          )}
          <div className="actions">
            <button type="button" className="btn btn-primary" onClick={() => navigate(`/tenants/${result.tenantId}`)}>
              Open the business
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setDraft(blank());
                setKey(crypto.randomUUID());
                setLeadId(null);
                window.history.replaceState(null, '', '/new');
                setResult(null);
                setShown(false);
              }}
            >
              Set up another
            </button>
          </div>
        </section>
      </div>
    );
  }

  const jurisdictions: readonly Jurisdiction[] = catalog.state === 'ready' ? catalog.data.jurisdictions : [];
  const templates: readonly TemplateMeta[] =
    catalog.state === 'ready'
      ? catalog.data.templates.filter((t) => t.jurisdictionCode === null || t.jurisdictionCode === draft.jurisdictionCode)
      : [];

  return (
    <div className="page narrow fade-in">
      <header className="page-head">
        <div>
          <button type="button" className="link-back" onClick={() => navigate('/')}>
            ← Businesses
          </button>
          <h1>New business</h1>
          <p className="muted">Creates the tenant, applies a starter template and invites the owner. Nothing goes live until you activate it.</p>
        </div>
      </header>
      {leadId ? (
        <div className="card from-lead" data-testid="from-lead">
          <span className="badge badge-lead-qualified">From a demo request</span>
          <span className="small muted">
            {fromLead.state === 'ready' && fromLead.data
              ? `Prefilled from ${fromLead.data.legalName}. Check every field; the request is marked as this business once it is set up.`
              : fromLead.state === 'error'
                ? fromLead.message
                : 'Loading the request…'}
          </span>
        </div>
      ) : null}
      {catalog.state === 'error' ? (
        <p className="error" role="alert">
          {catalog.message}
        </p>
      ) : null}

      <form className="form" onSubmit={(e) => void submit(e)} noValidate>
        <fieldset className="card pad">
          <legend>The business</legend>
          <Field label="Legal name" error={show('legalName')}>
            <input
              value={draft.legalName}
              onChange={(e) =>
                setDraft((d) => ({ ...d, legalName: e.target.value, slug: d.slugTouched ? d.slug : slugify(e.target.value) }))
              }
              autoComplete="off"
            />
          </Field>
          <Field label="Slug" hint="Its short, permanent name on the platform" error={show('slug')}>
            <input
              className="mono"
              value={draft.slug}
              onChange={(e) => setDraft((d) => ({ ...d, slug: e.target.value.toLowerCase(), slugTouched: true }))}
              autoComplete="off"
            />
          </Field>
          <div className="grid-2">
            <Field label="Jurisdiction" error={show('jurisdictionCode')}>
              <select
                value={draft.jurisdictionCode}
                onChange={(e) => setDraft((d) => ({ ...d, jurisdictionCode: e.target.value, templateId: '' }))}
              >
                <option value="">Choose…</option>
                {jurisdictions.map((j) => (
                  <option key={j.code} value={j.code}>
                    {j.name} ({j.currencyCode})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Time zone" error={show('timezone')}>
              <input list="tz-list" value={draft.timezone} onChange={(e) => set('timezone', e.target.value)} />
              <datalist id="tz-list">
                {zoneList.map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </Field>
          </div>
          <Field label="Starter template" error={show('templateId')} group>
            <div className="choice-list" role="radiogroup" aria-label="Starter template">
              {draft.jurisdictionCode === '' ? <p className="muted small">Choose a jurisdiction first.</p> : null}
              {templates.map((t) => (
                <label key={t.id} className={`choice${draft.templateId === t.id ? ' choice-on' : ''}`}>
                  <input
                    type="radio"
                    name="template"
                    value={t.id}
                    checked={draft.templateId === t.id}
                    onChange={() => set('templateId', t.id)}
                  />
                  <span>
                    <span className="strong">{t.name}</span>
                    <span className="muted small block">{t.description}</span>
                  </span>
                </label>
              ))}
            </div>
          </Field>
        </fieldset>

        <fieldset className="card pad">
          <legend>The owner</legend>
          <div className="grid-2">
            <Field label="Full name" error={show('ownerName')}>
              <input value={draft.ownerName} onChange={(e) => set('ownerName', e.target.value)} autoComplete="off" />
            </Field>
            <Field label="Email" hint="Their sign-in set-up goes here, and only here" error={show('ownerEmail')}>
              <input type="email" value={draft.ownerEmail} onChange={(e) => set('ownerEmail', e.target.value)} autoComplete="off" />
            </Field>
          </div>
          <Field label="Phone (optional)" error={show('ownerPhone')}>
            <input type="tel" value={draft.ownerPhone} onChange={(e) => set('ownerPhone', e.target.value)} autoComplete="off" />
          </Field>
        </fieldset>

        <fieldset className="card pad">
          <legend>Their first device</legend>
          <div className="grid-2">
            <Field label="Device name" error={show('deviceLabel')}>
              <input value={draft.deviceLabel} onChange={(e) => set('deviceLabel', e.target.value)} />
            </Field>
            <Field label="Kind">
              <select value={draft.formFactor} onChange={(e) => set('formFactor', e.target.value as FormFactor)}>
                <option value="tablet">Tablet</option>
                <option value="phone">Phone</option>
                <option value="laptop">Laptop</option>
              </select>
            </Field>
          </div>
          <div className="choice-list" role="radiogroup" aria-label="Where the device works">
            <label className={`choice${draft.location === 'first_outlet' ? ' choice-on' : ''}`}>
              <input type="radio" name="loc" checked={draft.location === 'first_outlet'} onChange={() => set('location', 'first_outlet')} />
              <span>
                <span className="strong">At their first branch</span>
                <span className="muted small block">Creates the branch now, so the device can sell from day one.</span>
              </span>
            </label>
            <label className={`choice${draft.location === 'head_office' ? ' choice-on' : ''}`}>
              <input type="radio" name="loc" checked={draft.location === 'head_office'} onChange={() => set('location', 'head_office')} />
              <span>
                <span className="strong">At head office</span>
                <span className="muted small block">The owner adds branches themselves after signing in.</span>
              </span>
            </label>
          </div>
          {draft.location === 'first_outlet' ? (
            <div className="grid-2 reveal">
              <Field label="Branch name" error={show('outletName')}>
                <input value={draft.outletName} onChange={(e) => set('outletName', e.target.value)} />
              </Field>
              <Field label="Branch code" error={show('outletCode')}>
                <input className="mono" value={draft.outletCode} onChange={(e) => set('outletCode', e.target.value.toUpperCase())} />
              </Field>
            </div>
          ) : null}
        </fieldset>

        {error ? (
          <p className="error" role="alert">
            {error}
            <span className="block small">Submitting again resumes this same business — it will not create a second one.</span>
          </p>
        ) : null}
        <div className="actions">
          <button type="submit" className="btn btn-primary" disabled={busy || catalog.state !== 'ready'}>
            {busy ? 'Setting up…' : error ? 'Try again' : 'Create business'}
          </button>
          <button type="button" className="btn" onClick={() => navigate('/')}>
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}

function Field(props: { label: string; hint?: string; error?: string | undefined; group?: boolean; children: React.ReactNode }) {
  const cls = `field${props.error ? ' field-bad' : ''}`;
  const note = props.error ? (
    <span className="field-error">{props.error}</span>
  ) : props.hint ? (
    <span className="field-hint">{props.hint}</span>
  ) : null;
  // The hint and error sit OUTSIDE the <label>, so a control's accessible name
  // is its label alone. A radio group holds its own labels, and a label may
  // not contain labels.
  if (props.group) {
    return (
      <div className={cls}>
        <span className="field-label">{props.label}</span>
        {props.children}
        {note}
      </div>
    );
  }
  return (
    <div className={cls}>
      <label className="field-control">
        <span className="field-label">{props.label}</span>
        {props.children}
      </label>
      {note}
    </div>
  );
}
