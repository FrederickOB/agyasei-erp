/**
 * BACK-OFFICE ADMINISTRATION — people, devices, roles (02-security §2.4–§2.7),
 * and the location network (onboarding proposal §3.4).
 *
 * Laptop-first (ADR-0003 A1: every back-office screen is designed at laptop
 * width first) and usable on a tablet: single column below 900 px, 44 px
 * targets throughout. ONLINE ONLY — configuration, never trade.
 *
 * What these screens are NOT: a control. Every act is re-authorised by the
 * server against the database, including the escalation rule (you may hand
 * out only what you hold, where you hold it, no looser). A refusal is shown in
 * the server's own words, so "why could I not do that?" has an answer.
 *
 * No password, PIN or second factor is ever typed here: a person's credential
 * lives at the identity provider, and a user is LINKED to an IdP subject.
 * Role names are the tenant's words; nothing here branches on one.
 */
import { useMemo, useState, type ReactNode } from 'react';
import {
  CREATABLE_LOCATION_KINDS,
  DEVICE_FORM_FACTORS,
  DEVICE_RETIRED_REASONS,
  type CreatableLocationKind,
  type DeviceFormFactor,
  type DeviceRetiredReason,
} from '@erp/contracts';
import type { ApiCallOptions, ApiResult } from '../../data/api/client';
import {
  assignRole,
  createRole,
  createLocation,
  createUser,
  deactivateLocation,
  deleteRole,
  endAssignment,
  fetchAdminCatalogue,
  fetchAdminDevices,
  fetchAdminLocations,
  fetchAdminRoles,
  fetchAdminUsers,
  fetchLocationTypes,
  issueEnrolmentCode,
  reissueSetupLink,
  revokeDevice,
  setDeviceScope,
  setDeviceStatus,
  setUserStatus,
  updateLocation,
  updateRole,
  type AdminLocation,
  type AdminLocationType,
  type AdminUser,
  type IssuedCode,
  type PersonSetUp,
  type StaffSetupLink,
} from '../../data/api/admin';
import { useApiQuery } from '../../data/api/use-api-query';
import { Icon } from '../../ui/Icon';
import { QrCode } from '../../ui/QrCode';

const key = (): string => crypto.randomUUID();

interface Props {
  readonly apiOptions?: ApiCallOptions | undefined;
}

function useAct(): {
  busy: boolean;
  error: string | null;
  run: <T>(act: () => Promise<ApiResult<T>>, after?: (data: T) => void) => void;
} {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    busy,
    error,
    run(act, after) {
      setBusy(true);
      setError(null);
      void act()
        .then((r) => {
          if (r.ok) after?.(r.data);
          else setError(r.failure.detail ?? r.failure.message);
        })
        .finally(() => setBusy(false));
    },
  };
}

function Refusal({ error }: { readonly error: string | null }): ReactNode {
  return error === null ? null : (
    <p className="device-gate-error" role="alert">
      <Icon name="alert" size={20} />
      {error}
    </p>
  );
}

function LocationPicker({
  locations,
  value,
  onChange,
  allowNone,
  label,
}: {
  readonly locations: readonly AdminLocation[];
  readonly value: string | null;
  readonly onChange: (id: string | null) => void;
  readonly allowNone?: string;
  readonly label: string;
}): ReactNode {
  return (
    <label className="admin-field">
      <span>{label}</span>
      <select value={value ?? ''} onChange={(e) => onChange(e.target.value === '' ? null : e.target.value)}>
        {allowNone !== undefined ? <option value="">{allowNone}</option> : <option value="" disabled>Choose…</option>}
        {locations
          .filter((l) => l.kind !== 'TRANSIT' && l.isActive)
          .map((l) => (
            <option key={l.id} value={l.id}>
              {l.name} ({l.code})
            </option>
          ))}
      </select>
    </label>
  );
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------

export function PeopleAdmin({ apiOptions }: Props): ReactNode {
  const o = apiOptions ?? {};
  const users = useApiQuery(() => fetchAdminUsers(o), []);
  const roles = useApiQuery(() => fetchAdminRoles(o), []);
  const locations = useApiQuery(() => fetchAdminLocations(o), []);
  const act = useAct();
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [subject, setSubject] = useState('');
  const [assignFor, setAssignFor] = useState<string | null>(null);
  const [roleId, setRoleId] = useState('');
  const [scope, setScope] = useState<string | null>(null);
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [handOver, setHandOver] = useState<{ readonly name: string; readonly link: StaffSetupLink } | null>(null);

  const refresh = (): void => users.refresh();
  const offerLink = (name: string, setUp: PersonSetUp): void => {
    setHandOver(setUp.setupLink === null ? null : { name, link: setUp.setupLink });
  };
  const roleList = roles.state.status === 'ready' ? roles.state.data : [];
  const locs = locations.state.status === 'ready' ? locations.state.data : [];

  return (
    <section className="admin-screen" aria-label="People">
      <header className="admin-head">
        <h1>People</h1>
        <p>Who may sign in, what they may do, and where. Credentials live at the identity provider — never here.</p>
      </header>

      <form
        className="admin-card admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          const name = displayName.trim();
          setHandOver(null);
          act.run(
            () =>
              createUser(
                {
                  idempotencyKey: key(),
                  username: username.trim(),
                  displayName: displayName.trim(),
                  ...(email.trim() ? { email: email.trim() } : {}),
                  ...(phone.trim() ? { phone: phone.trim() } : {}),
                  ...(subject.trim() && !email.trim() ? { subjectRef: subject.trim() } : {}),
                },
                o,
              ),
            (setUp) => {
              setUsername('');
              setDisplayName('');
              setEmail('');
              setPhone('');
              setSubject('');
              offerLink(name, setUp);
              refresh();
            },
          );
        }}
      >
        <h2>Add a person</h2>
        <label className="admin-field">
          <span>Username</span>
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
        </label>
        <label className="admin-field">
          <span>Name</span>
          <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </label>
        <label className="admin-field">
          <span>Email</span>
          <input
            type="email"
            inputMode="email"
            autoComplete="off"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="optional — they get an email to set their password"
          />
        </label>
        <label className="admin-field">
          <span>Phone</span>
          <input type="tel" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="optional — e.g. +233241234567" />
        </label>
        {email.trim() === '' ? (
          <details className="admin-field">
            <summary>Already has a sign-in identity?</summary>
            <label className="admin-field">
              <span>Identity provider subject</span>
              <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="only if your administrator gave you one" />
            </label>
          </details>
        ) : null}
        <button type="submit" className="primary-action pressable" disabled={act.busy || username.trim().length < 2 || displayName.trim() === ''}>
          Add
        </button>
      </form>
      <Refusal error={act.error} />
      {handOver !== null ? <SetupLinkHandOver name={handOver.name} link={handOver.link} onDone={() => setHandOver(null)} /> : null}

      {users.state.status === 'failed' ? <Refusal error={users.state.failure.message} /> : null}
      {users.state.status === 'ready' ? (
        <ul className="admin-list">
          {users.state.data.map((u) => (
            <li key={u.id} className="admin-card">
              <div className="admin-row">
                <strong>{u.displayName}</strong>
                <span className="admin-meta">
                  {u.username}
                  {u.email ? ` · ${u.email}` : ''} · {u.status.toLowerCase()} · {u.linkedToIdentityProvider ? 'can sign in' : 'no sign-in yet'} ·{' '}
                  {u.openSessions} open session(s)
                </span>
              </div>
              <ul className="admin-assignments">
                {u.assignments.map((a) => (
                  <li key={a.id} className={a.live ? '' : 'ended'}>
                    {a.roleName} at {a.scopeName}
                    {a.effectiveTo ? ` until ${a.effectiveTo.slice(0, 16)}` : ''}
                    {a.live ? (
                      <button
                        type="button"
                        className="secondary-action pressable"
                        disabled={act.busy}
                        onClick={() => act.run(() => endAssignment({ idempotencyKey: key(), assignmentId: a.id }, o), refresh)}
                      >
                        End
                      </button>
                    ) : null}
                  </li>
                ))}
              </ul>
              <div className="admin-actions">
                <button type="button" className="secondary-action pressable" onClick={() => setAssignFor(assignFor === u.id ? null : u.id)}>
                  Give a role
                </button>
                {mayHaveSetupLink(u) ? (
                  <button
                    type="button"
                    className="secondary-action pressable"
                    disabled={act.busy}
                    onClick={() => {
                      setHandOver(null);
                      act.run(
                        () => reissueSetupLink({ userId: u.id }, o),
                        (setUp) => offerLink(u.displayName, setUp),
                      );
                    }}
                  >
                    New set-up link
                  </button>
                ) : null}
                {u.status === 'ACTIVE' ? (
                  <>
                    <button
                      type="button"
                      className="secondary-action pressable"
                      disabled={act.busy}
                      onClick={() =>
                        act.run(
                          () => setUserStatus({ idempotencyKey: key(), userId: u.id, status: 'SUSPENDED', reason: 'suspended from the back office' }, o),
                          refresh,
                        )
                      }
                    >
                      Suspend
                    </button>
                    <button
                      type="button"
                      className="secondary-action pressable"
                      disabled={act.busy}
                      onClick={() =>
                        act.run(
                          () => setUserStatus({ idempotencyKey: key(), userId: u.id, status: 'DISABLED', reason: 'disabled from the back office' }, o),
                          refresh,
                        )
                      }
                    >
                      Disable
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="secondary-action pressable"
                    disabled={act.busy}
                    onClick={() =>
                      act.run(
                        () => setUserStatus({ idempotencyKey: key(), userId: u.id, status: 'ACTIVE', reason: 'reinstated from the back office' }, o),
                        refresh,
                      )
                    }
                  >
                    Reinstate
                  </button>
                )}
              </div>
              {assignFor === u.id ? (
                <form
                  className="admin-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!roleId || !scope) return;
                    act.run(
                      () =>
                        assignRole(
                          {
                            idempotencyKey: key(),
                            userId: u.id,
                            roleId,
                            scopeLocationId: scope,
                            ...(from ? { effectiveFrom: new Date(from).toISOString() } : {}),
                            ...(until ? { effectiveTo: new Date(until).toISOString() } : {}),
                          },
                          o,
                        ),
                      () => {
                        setAssignFor(null);
                        setRoleId('');
                        setScope(null);
                        setFrom('');
                        setUntil('');
                        refresh();
                      },
                    );
                  }}
                >
                  <label className="admin-field">
                    <span>Role</span>
                    <select value={roleId} onChange={(e) => setRoleId(e.target.value)}>
                      <option value="">Choose…</option>
                      {roleList.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <LocationPicker label="Where" locations={locs} value={scope} onChange={setScope} />
                  <label className="admin-field">
                    <span>From (optional — default now)</span>
                    <input type="datetime-local" value={from} onChange={(e) => setFrom(e.target.value)} />
                  </label>
                  <label className="admin-field">
                    <span>Until (optional)</span>
                    <input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
                  </label>
                  <button type="submit" className="primary-action pressable" disabled={act.busy || !roleId || !scope}>
                    Give role
                  </button>
                </form>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

/**
 * Whether a person can be handed a set-up link: active, with a sign-in at the
 * identity provider, no email of their own (an email identity gets its set-up
 * code in the mailbox, D4) and no open session. The server decides — it also
 * refuses anyone who has ever signed in — this only keeps the button off rows
 * where it could never work.
 */
export function mayHaveSetupLink(u: AdminUser): boolean {
  return u.status === 'ACTIVE' && u.linkedToIdentityProvider && u.email === null && u.openSessions === 0;
}

function SetupLinkHandOver({
  name,
  link,
  onDone,
}: {
  readonly name: string;
  readonly link: StaffSetupLink;
  readonly onDone: () => void;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  return (
    <div className="admin-card enrol-issued" role="status" aria-label={`Set-up link for ${name}`}>
      <h2>Set-up link for {name}</h2>
      <QrCode value={link.url} label={`Set-up link QR code for ${name}`} />
      <label className="admin-field">
        <span>Link</span>
        <input readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} />
      </label>
      <p>
        Give this to {name}: they open it, choose a password and add an authenticator app. It works once, until{' '}
        {new Date(link.expiresAt).toLocaleString()}. It is not stored anywhere — if it is lost, make a new one from their
        entry below.
      </p>
      <div className="admin-actions">
        <button
          type="button"
          className="primary-action pressable"
          onClick={() => {
            void navigator.clipboard
              ?.writeText(link.url)
              .then(() => setCopied(true))
              .catch(() => undefined);
          }}
        >
          {copied ? 'Copied' : 'Copy link'}
        </button>
        <button type="button" className="secondary-action pressable" onClick={onDone}>
          Done
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------------

export function DevicesAdmin({ apiOptions }: Props): ReactNode {
  const o = apiOptions ?? {};
  const devices = useApiQuery(() => fetchAdminDevices(o), []);
  const locations = useApiQuery(() => fetchAdminLocations(o), []);
  const act = useAct();
  const [label, setLabel] = useState('');
  const [formFactor, setFormFactor] = useState<DeviceFormFactor>('tablet');
  const [home, setHome] = useState<string | null>(null);
  const [issued, setIssued] = useState<IssuedCode | null>(null);
  const [revoking, setRevoking] = useState<{ id: string; reason: DeviceRetiredReason } | null>(null);
  const locs = locations.state.status === 'ready' ? locations.state.data : [];

  return (
    <section className="admin-screen" aria-label="Devices">
      <header className="admin-head">
        <h1>Devices</h1>
        <p>Tablets, phones and laptops enrolled to this business. A device holds only what its location and its user both allow.</p>
      </header>

      <form
        className="admin-card admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          setIssued(null);
          act.run(async () => {
            const r = await issueEnrolmentCode({ idempotencyKey: key(), label: label.trim(), formFactor, locationId: home }, o);
            if (r.ok) setIssued(r.data);
            return r;
          });
        }}
      >
        <h2>Enrol a device</h2>
        <label className="admin-field">
          <span>Name it</span>
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="e.g. Counter 2" />
        </label>
        <label className="admin-field">
          <span>Kind</span>
          <select value={formFactor} onChange={(e) => setFormFactor(e.target.value as DeviceFormFactor)}>
            {DEVICE_FORM_FACTORS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <LocationPicker
          label="Where it stands"
          locations={locs}
          value={home}
          onChange={setHome}
          allowNone="Nowhere — works online only, holds no data"
        />
        <button type="submit" className="primary-action pressable" disabled={act.busy || label.trim() === ''}>
          Issue a code
        </button>
        {issued !== null ? (
          <div className="enrol-issued" role="status">
            {issued.code !== null ? (
              <>
                <p className="enrol-code-display">{issued.code}</p>
                {issued.enrolUrl !== null ? (
                  <QrCode value={issued.enrolUrl} label={`Enrolment QR code for ${issued.code}`} />
                ) : null}
                <p>
                  {issued.enrolUrl !== null
                    ? 'Scan the QR code with the new device’s camera, or type the code on it, '
                    : 'Type this on the device '}
                  within 15 minutes ({new Date(issued.expiresAt).toLocaleTimeString()}). It works once. It is not stored
                  anywhere — if it is lost, issue another.
                </p>
              </>
            ) : (
              <p>This code was already issued and cannot be shown again. Issue a new one.</p>
            )}
          </div>
        ) : null}
      </form>
      <Refusal error={act.error} />

      {devices.state.status === 'failed' ? <Refusal error={devices.state.failure.message} /> : null}
      {devices.state.status === 'ready' ? (
        <ul className="admin-list">
          {devices.state.data.map((d) => (
            <li key={d.id} className={d.status === 'retired' ? 'admin-card retired' : 'admin-card'}>
              <div className="admin-row">
                <strong>{d.label}</strong>
                <span className="admin-meta">
                  {d.formFactor} · {d.status}
                  {d.retiredReason ? ` (${d.retiredReason})` : ''} ·{' '}
                  {d.locations.length > 0 ? d.locations.map((l) => l.name).join(', ') : 'no location — holds no data'} ·{' '}
                  {d.lastSeenAt ? `seen ${d.lastSeenAt.slice(0, 16)}` : 'not yet seen'}
                </span>
              </div>
              {d.status !== 'retired' ? (
                <div className="admin-actions">
                  <button
                    type="button"
                    className="secondary-action pressable"
                    disabled={act.busy}
                    onClick={() =>
                      act.run(
                        () => setDeviceStatus({ idempotencyKey: key(), deviceId: d.id, status: d.status === 'active' ? 'suspended' : 'active' }, o),
                        devices.refresh,
                      )
                    }
                  >
                    {d.status === 'active' ? 'Suspend' : 'Reinstate'}
                  </button>
                  <button type="button" className="secondary-action pressable danger" onClick={() => setRevoking({ id: d.id, reason: 'lost' })}>
                    Revoke…
                  </button>
                  <LocationPicker
                    label="Move to"
                    locations={locs}
                    value={d.locations[0]?.id ?? null}
                    allowNone="Nowhere — holds no data"
                    onChange={(id) =>
                      act.run(
                        () => setDeviceScope({ idempotencyKey: key(), deviceId: d.id, locationIds: id === null ? [] : [id] }, o),
                        devices.refresh,
                      )
                    }
                  />
                </div>
              ) : null}
              {revoking?.id === d.id ? (
                <div className="admin-form">
                  <label className="admin-field">
                    <span>Why</span>
                    <select value={revoking.reason} onChange={(e) => setRevoking({ id: d.id, reason: e.target.value as DeviceRetiredReason })}>
                      {DEVICE_RETIRED_REASONS.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  </label>
                  <p className="admin-meta">
                    {revoking.reason === 'stolen'
                      ? 'Stolen: the device is wiped the moment it reconnects. Anything it recorded that never reached the server is lost.'
                      : 'The device sends anything unsent for review, then wipes itself. Revocation is permanent — a found device is enrolled again.'}
                  </p>
                  <button
                    type="button"
                    className="primary-action pressable danger"
                    disabled={act.busy}
                    onClick={() =>
                      act.run(() => revokeDevice({ idempotencyKey: key(), deviceId: d.id, reason: revoking.reason }, o), () => {
                        setRevoking(null);
                        devices.refresh();
                      })
                    }
                  >
                    Revoke this device
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

/** Product chrome for the platform's location kinds. The tenant's own words are its location TYPES. */
const KIND_LABEL: Readonly<Record<CreatableLocationKind, string>> = {
  OUTLET: 'Selling location',
  WAREHOUSE: 'Warehouse (holds stock, does not sell)',
  GROUP: 'Group (a region or area — holds no stock)',
};
const kindLabel = (k: string): string => (k in KIND_LABEL ? KIND_LABEL[k as CreatableLocationKind] : k.toLowerCase());

export interface LocationNode {
  readonly location: AdminLocation;
  readonly depth: number;
}

/**
 * The network as an indented list, parents before children, siblings by
 * name. Transit nodes are the server's bookkeeping for stock on the road and
 * are never shown. A node whose parent is missing from the list (it should
 * not happen) is shown at the top level rather than dropped.
 */
export function locationTree(all: readonly AdminLocation[]): LocationNode[] {
  const shown = all.filter((l) => l.kind !== 'TRANSIT');
  const ids = new Set(shown.map((l) => l.id));
  const children = new Map<string | null, AdminLocation[]>();
  for (const l of shown) {
    const parent = l.parentId !== null && ids.has(l.parentId) ? l.parentId : null;
    children.set(parent, [...(children.get(parent) ?? []), l]);
  }
  const out: LocationNode[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null, depth: number): void => {
    for (const l of [...(children.get(parent) ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      out.push({ location: l, depth });
      walk(l.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

export function LocationsAdmin({ apiOptions }: Props): ReactNode {
  const o = apiOptions ?? {};
  const locations = useApiQuery(() => fetchAdminLocations(o), []);
  const types = useApiQuery(() => fetchLocationTypes(o), []);
  const act = useAct();
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const [kind, setKind] = useState<CreatableLocationKind>('OUTLET');
  const [parentId, setParentId] = useState<string | null>(null);
  const [typeId, setTypeId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string; code: string } | null>(null);
  const [closing, setClosing] = useState<string | null>(null);

  const locs = locations.state.status === 'ready' ? locations.state.data : [];
  const typeList: readonly AdminLocationType[] = types.state.status === 'ready' ? types.state.data : [];
  const tree = useMemo(() => locationTree(locs), [locs]);
  // In tree order, so the head office comes first and regions follow it.
  const groups = tree.map((n) => n.location).filter((l) => l.kind === 'GROUP' && l.isActive);
  const parent = parentId ?? (groups.find((g) => g.parentId === null)?.id ?? null);
  const typeName = (id: string | null): string | null => typeList.find((t) => t.id === id)?.name ?? null;

  return (
    <section className="admin-screen" aria-label="Locations">
      <header className="admin-head">
        <h1>Locations</h1>
        <p>
          Your branches, warehouses and the groups they sit in. A new selling location gets its own receipt numbers; a
          device placed under a group syncs every location in it.
        </p>
      </header>

      <form
        className="admin-card admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (parent === null) return;
          act.run(
            () =>
              createLocation(
                { idempotencyKey: key(), name: name.trim(), code: code.trim(), kind, parentId: parent, locationTypeId: typeId },
                o,
              ),
            () => {
              setName('');
              setCode('');
              locations.refresh();
            },
          );
        }}
      >
        <h2>Add a location</h2>
        <label className="admin-field">
          <span>Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kumasi Adum" />
        </label>
        <label className="admin-field">
          <span>Code</span>
          <input
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            placeholder="e.g. KSI-01 — printed on receipts"
            autoCapitalize="characters"
            autoComplete="off"
            maxLength={16}
          />
        </label>
        <label className="admin-field">
          <span>What it is</span>
          <select value={kind} onChange={(e) => setKind(e.target.value as CreatableLocationKind)}>
            {CREATABLE_LOCATION_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label className="admin-field">
          <span>Inside</span>
          <select value={parent ?? ''} onChange={(e) => setParentId(e.target.value === '' ? null : e.target.value)}>
            {groups.length === 0 ? <option value="">Loading…</option> : null}
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.code})
              </option>
            ))}
          </select>
        </label>
        {typeList.length > 0 ? (
          <label className="admin-field">
            <span>Type</span>
            <select value={typeId ?? ''} onChange={(e) => setTypeId(e.target.value === '' ? null : e.target.value)}>
              <option value="">None</option>
              {typeList.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <button
          type="submit"
          className="primary-action pressable"
          disabled={act.busy || name.trim() === '' || code.trim() === '' || parent === null}
        >
          Add location
        </button>
      </form>
      <Refusal error={act.error} />

      {locations.state.status === 'failed' ? <Refusal error={locations.state.failure.message} /> : null}
      {locations.state.status === 'ready' ? (
        <ul className="admin-list location-tree">
          {tree.map(({ location: l, depth }) => (
            <li
              key={l.id}
              className={l.isActive ? 'admin-card' : 'admin-card retired'}
              style={{ marginInlineStart: `${Math.min(depth, 4) * 1.5}rem` }}
            >
              <div className="admin-row">
                <strong>{l.name}</strong>
                <span className="admin-meta">
                  {l.code} · {kindLabel(l.kind)}
                  {typeName(l.locationTypeId) !== null ? ` · ${typeName(l.locationTypeId)}` : ''}
                  {l.isActive ? '' : ' · closed'}
                </span>
              </div>
              {l.isActive ? (
                <div className="admin-actions">
                  <button
                    type="button"
                    className="secondary-action pressable"
                    onClick={() => setEditing(editing?.id === l.id ? null : { id: l.id, name: l.name, code: l.code })}
                  >
                    Rename…
                  </button>
                  {l.parentId !== null ? (
                    <button
                      type="button"
                      className="secondary-action pressable danger"
                      onClick={() => setClosing(closing === l.id ? null : l.id)}
                    >
                      Close…
                    </button>
                  ) : null}
                </div>
              ) : null}
              {editing?.id === l.id ? (
                <form
                  className="admin-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    act.run(
                      () =>
                        updateLocation(
                          { idempotencyKey: key(), locationId: l.id, name: editing.name.trim(), code: editing.code.trim() },
                          o,
                        ),
                      () => {
                        setEditing(null);
                        locations.refresh();
                      },
                    );
                  }}
                >
                  <label className="admin-field">
                    <span>Name</span>
                    <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
                  </label>
                  <label className="admin-field">
                    <span>Code</span>
                    <input
                      value={editing.code}
                      maxLength={16}
                      onChange={(e) => setEditing({ ...editing, code: e.target.value.toUpperCase() })}
                    />
                  </label>
                  <p className="admin-meta">
                    A new code prints on receipts from now on. Receipts already issued keep the old one.
                  </p>
                  <button type="submit" className="primary-action pressable" disabled={act.busy}>
                    Save
                  </button>
                </form>
              ) : null}
              {closing === l.id ? (
                <div className="admin-form">
                  <p className="admin-meta">
                    Closing a location stops it trading and stops devices syncing it. Its history stays. It cannot close
                    while it holds stock, has an open till, or still has open locations inside it.
                  </p>
                  <button
                    type="button"
                    className="primary-action pressable danger"
                    disabled={act.busy}
                    onClick={() =>
                      act.run(() => deactivateLocation({ idempotencyKey: key(), locationId: l.id }, o), () => {
                        setClosing(null);
                        locations.refresh();
                      })
                    }
                  >
                    Close {l.name}
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

export function RolesAdmin({ apiOptions }: Props): ReactNode {
  const o = apiOptions ?? {};
  const roles = useApiQuery(() => fetchAdminRoles(o), []);
  const catalogue = useApiQuery(() => fetchAdminCatalogue(o), []);
  const act = useAct();
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const [name, setName] = useState('');
  const [codes, setCodes] = useState<Set<string>>(new Set());

  const byDomain = useMemo(() => {
    const out = new Map<string, { code: string; description: string; isSensitive: boolean; offlineMode: string }[]>();
    if (catalogue.state.status !== 'ready') return out;
    for (const p of catalogue.state.data) out.set(p.domain, [...(out.get(p.domain) ?? []), p]);
    return out;
  }, [catalogue.state]);

  const open = (id: string | 'new'): void => {
    setEditing(id);
    if (id === 'new') {
      setName('');
      setCodes(new Set());
    } else if (roles.state.status === 'ready') {
      const r = roles.state.data.find((x) => x.id === id);
      setName(r?.name ?? '');
      setCodes(new Set(r?.permissions.map((p) => p.code) ?? []));
    }
  };

  const existingBounds = (id: string): Map<string, Record<string, string | number | boolean> | null> => {
    const r = roles.state.status === 'ready' ? roles.state.data.find((x) => x.id === id) : undefined;
    return new Map((r?.permissions ?? []).map((p) => [p.code, p.bound === null ? null : (JSON.parse(p.bound) as Record<string, string | number | boolean>)] as const));
  };

  return (
    <section className="admin-screen" aria-label="Roles">
      <header className="admin-head">
        <h1>Roles</h1>
        <p>
          Your business's own roles, made from the platform's capabilities. You can only hand out what you hold yourself;
          the server checks every change.
        </p>
      </header>
      <button type="button" className="secondary-action pressable" onClick={() => open('new')}>
        New role
      </button>
      <Refusal error={act.error} />
      {roles.state.status === 'ready' ? (
        <ul className="admin-list">
          {roles.state.data.map((r) => (
            <li key={r.id} className="admin-card">
              <div className="admin-row">
                <strong>{r.name}</strong>
                <span className="admin-meta">
                  {r.isOwner ? 'holds every capability, by construction' : `${r.permissions.length} capabilities`} ·{' '}
                  {r.liveAssignments} assigned
                </span>
              </div>
              {!r.isOwner ? (
                <div className="admin-actions">
                  <button type="button" className="secondary-action pressable" onClick={() => open(r.id)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="secondary-action pressable danger"
                    disabled={act.busy || r.liveAssignments > 0}
                    title={r.liveAssignments > 0 ? 'End its assignments first' : undefined}
                    onClick={() => act.run(() => deleteRole({ idempotencyKey: key(), roleId: r.id }, o), roles.refresh)}
                  >
                    Delete
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {editing !== null ? (
        <form
          className="admin-card admin-form"
          onSubmit={(e) => {
            e.preventDefault();
            const bounds = editing === 'new' ? new Map() : existingBounds(editing);
            const permissions = [...codes].sort().map((code) => ({ code, bound: bounds.get(code) ?? null }));
            act.run(
              () =>
                editing === 'new'
                  ? createRole({ idempotencyKey: key(), name: name.trim(), permissions }, o)
                  : updateRole({ idempotencyKey: key(), roleId: editing, name: name.trim(), permissions }, o),
              () => {
                setEditing(null);
                roles.refresh();
              },
            );
          }}
        >
          <label className="admin-field">
            <span>Role name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {[...byDomain.entries()].map(([domain, perms]) => (
            <fieldset key={domain} className="admin-perms">
              <legend>{domain}</legend>
              {perms.map((p) => (
                <label key={p.code} className="admin-perm">
                  <input
                    type="checkbox"
                    checked={codes.has(p.code)}
                    onChange={(e) => {
                      const next = new Set(codes);
                      if (e.target.checked) next.add(p.code);
                      else next.delete(p.code);
                      setCodes(next);
                    }}
                  />
                  <span>
                    <code>{p.code}</code> {p.description}
                    {p.isSensitive ? ' · sensitive' : ''}
                    {p.offlineMode === 'always' ? ' · works offline' : p.offlineMode === 'never' ? ' · online only' : ''}
                  </span>
                </label>
              ))}
            </fieldset>
          ))}
          <div className="admin-actions">
            <button type="submit" className="primary-action pressable" disabled={act.busy || name.trim() === ''}>
              Save role
            </button>
            <button type="button" className="secondary-action pressable" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
