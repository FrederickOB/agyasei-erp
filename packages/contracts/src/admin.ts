/**
 * The back-office administration wire: users, role assignments, roles and
 * their permission sets, devices and their enrolment codes (02 §2.4, §2.5,
 * §2.7). Laptop-first screens, tablet-usable — every input is a CONFIGURATION
 * write made online, never a trade write, and every one carries the mutation
 * envelope so a double-tap on a slow link is a replay, not a second act.
 *
 * Rules carried here, so they are compile errors rather than review comments:
 *   · no tenant field anywhere — the tenant is the caller's verified token;
 *   · no password, PIN or TOTP field — the IdP holds credentials (§2.2); a
 *     user is linked to an IdP SUBJECT, never given a secret here;
 *   · role NAMES are tenant data and travel as free text, never as an enum;
 *     permission CODES are platform vocabulary and are validated server-side
 *     against platform.permission, never trusted from here.
 */
import { z } from 'zod';
import { DEVICE_FORM_FACTORS, DEVICE_RETIRED_REASONS } from './identity.js';
import { mutationEnvelope, zUuid } from './wire.js';

const isoInstant = z.string().datetime({ offset: true });
const permissionCode = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

// ---- users -----------------------------------------------------------------

export const USER_STATUSES = ['ACTIVE', 'SUSPENDED', 'DISABLED'] as const;

/** Lower-cased; never an RFC 2606 `.invalid` address (the platform's placeholder for "no email"). */
export const zEmail = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email()
  .refine((e) => !/\.invalid$/i.test(e), 'not a deliverable address');
/** E.164: + and 7–15 digits. */
export const zPhone = z.string().trim().regex(/^\+[1-9][0-9]{6,14}$/, 'phone must be in international form, e.g. +233241234567');

export const createUserInput = z
  .object({
    ...mutationEnvelope,
    username: z.string().trim().min(2).max(64).regex(/^[a-z0-9._-]+$/i),
    displayName: z.string().trim().min(1).max(120),
    /**
     * Where the sign-in invitation goes, and what the People screen shows.
     * Never an identity: sign-in maps the IdP's iss + sub only. With an IdP
     * admin client configured, the server finds or creates the person's
     * sign-in identity from this; without one, a person with no email gets a
     * sign-in identity that belongs to this company alone (D4).
     */
    email: zEmail.optional(),
    /** E.164, display only. */
    phone: zPhone.optional(),
    /**
     * The IdP subject this user signs in as, pasted by hand — the path for a
     * server with no IdP admin client. Optional: link later. Not together
     * with `email`.
     */
    subjectRef: z.string().trim().min(1).max(255).optional(),
  })
  .strict()
  .refine((v) => !(v.email !== undefined && v.subjectRef !== undefined), {
    message: 'give an email or a sign-in subject, not both',
    path: ['subjectRef'],
  });
export type CreateUserInput = z.input<typeof createUserInput>;

export const updateUserInput = z
  .object({
    ...mutationEnvelope,
    userId: zUuid,
    displayName: z.string().trim().min(1).max(120).optional(),
    /** Link, re-link (null = unlink) the IdP subject. */
    subjectRef: z.string().trim().min(1).max(255).nullable().optional(),
  })
  .strict();
export type UpdateUserInput = z.input<typeof updateUserInput>;

export const setUserStatusInput = z
  .object({
    ...mutationEnvelope,
    userId: zUuid,
    status: z.enum(USER_STATUSES),
    reason: z.string().trim().min(3).max(500),
  })
  .strict();
export type SetUserStatusInput = z.input<typeof setUserStatusInput>;

/**
 * A fresh set-up link for a person with no email who has never signed in.
 * No idempotency envelope: every call is a new link superseding the last,
 * and the token is never stored where a replay could return it.
 */
export const reissueUserInviteInput = z.object({ userId: zUuid }).strict();
export type ReissueUserInviteInput = z.input<typeof reissueUserInviteInput>;

export const assignRoleInput = z
  .object({
    ...mutationEnvelope,
    userId: zUuid,
    roleId: zUuid,
    /** Any node in the tenant's location tree — an outlet, a region, the root. */
    scopeLocationId: zUuid,
    effectiveFrom: isoInstant.optional(),
    effectiveTo: isoInstant.nullable().optional(),
  })
  .strict();
export type AssignRoleInput = z.input<typeof assignRoleInput>;

export const endAssignmentInput = z
  .object({
    ...mutationEnvelope,
    assignmentId: zUuid,
    /** Default: now. A future instant schedules the end (swept by the reconciler). */
    effectiveTo: isoInstant.optional(),
  })
  .strict();
export type EndAssignmentInput = z.input<typeof endAssignmentInput>;

// ---- roles -----------------------------------------------------------------

/** A bound is tenant data: money members are DECIMAL STRINGS (ADR-0004). */
export const roleBound = z.record(z.union([z.string(), z.number().int(), z.boolean()]));

export const rolePermissionInput = z
  .object({ code: permissionCode, bound: roleBound.nullable().optional() })
  .strict();

export const createRoleInput = z
  .object({
    ...mutationEnvelope,
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).optional(),
    permissions: z.array(rolePermissionInput).max(200),
  })
  .strict();
export type CreateRoleInput = z.input<typeof createRoleInput>;

export const updateRoleInput = z
  .object({
    ...mutationEnvelope,
    roleId: zUuid,
    name: z.string().trim().min(1).max(80).optional(),
    description: z.string().trim().max(500).optional(),
    /** When present, REPLACES the role's permission set. */
    permissions: z.array(rolePermissionInput).max(200).optional(),
  })
  .strict();
export type UpdateRoleInput = z.input<typeof updateRoleInput>;

export const deleteRoleInput = z.object({ ...mutationEnvelope, roleId: zUuid }).strict();
export type DeleteRoleInput = z.input<typeof deleteRoleInput>;

// ---- devices ---------------------------------------------------------------

export const issueEnrolmentCodeInput = z
  .object({
    ...mutationEnvelope,
    label: z.string().trim().min(1).max(80),
    formFactor: z.enum(DEVICE_FORM_FACTORS),
    /**
     * The device's home location — seeds its ceiling. NULL is deliberate and
     * visible: a back-office laptop with an EMPTY ceiling, which syncs nothing
     * and works online (02 §2.5).
     */
    locationId: zUuid.nullable(),
  })
  .strict();
export type IssueEnrolmentCodeInput = z.input<typeof issueEnrolmentCodeInput>;

export const revokeDeviceInput = z
  .object({
    ...mutationEnvelope,
    deviceId: zUuid,
    reason: z.enum(DEVICE_RETIRED_REASONS),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type RevokeDeviceInput = z.input<typeof revokeDeviceInput>;

export const setDeviceStatusInput = z
  .object({
    ...mutationEnvelope,
    deviceId: zUuid,
    /** Suspend is reversible; retirement is `revoke`, and terminal. */
    status: z.enum(['active', 'suspended']),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
export type SetDeviceStatusInput = z.input<typeof setDeviceStatusInput>;

export const setDeviceScopeInput = z
  .object({
    ...mutationEnvelope,
    deviceId: zUuid,
    /** REPLACES the device's ceiling. Empty = syncs nothing. */
    locationIds: z.array(zUuid).max(50),
  })
  .strict();
export type SetDeviceScopeInput = z.input<typeof setDeviceScopeInput>;

// ---- locations (onboarding proposal §3.4, PR D) ----------------------------

/**
 * The kinds a tenant creates. TRANSIT is never created directly: a stock-
 * holding location gets its own paired TRANSIT node with it (04 §4.7.3).
 */
export const CREATABLE_LOCATION_KINDS = ['OUTLET', 'WAREHOUSE', 'GROUP'] as const;
export type CreatableLocationKind = (typeof CREATABLE_LOCATION_KINDS)[number];

/** Upper-case letters, digits and dashes; printed on receipts. */
export const zLocationCode = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,15}$/, 'code is 1–16 letters, digits or dashes, e.g. KUMASI-2');
const zLocationName = z.string().trim().min(1).max(80);

export const createLocationInput = z
  .object({
    ...mutationEnvelope,
    name: zLocationName,
    code: zLocationCode,
    kind: z.enum(CREATABLE_LOCATION_KINDS),
    /** A GROUP node: the root, or a region the tenant made. */
    parentId: zUuid,
    /** The tenant's own vocabulary (Branch, Warehouse…). Optional. */
    locationTypeId: zUuid.nullable().default(null),
  })
  .strict();
export type CreateLocationInput = z.input<typeof createLocationInput>;

export const updateLocationInput = z
  .object({
    ...mutationEnvelope,
    locationId: zUuid,
    name: zLocationName.optional(),
    code: zLocationCode.optional(),
    locationTypeId: zUuid.nullable().optional(),
  })
  .strict();
export type UpdateLocationInput = z.input<typeof updateLocationInput>;

export const deactivateLocationInput = z
  .object({
    ...mutationEnvelope,
    locationId: zUuid,
  })
  .strict();
export type DeactivateLocationInput = z.input<typeof deactivateLocationInput>;
