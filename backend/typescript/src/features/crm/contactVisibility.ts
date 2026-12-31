/**
 * ADR 1256 D2 (Campaign Studio, contacts per client) — who may see and change a
 * contact. ONE predicate, called by every route, agent tool and `ctx.features.crm`
 * read that returns a contact, so they cannot drift (the CLAUDE.md "one helper,
 * route and tool both call it" rule).
 *
 *  - An ASSIGNED contact (`contact.orgId`) is visible to whoever holds
 *    `workspace:read` on that client, and writable with its `workspace:write`.
 *  - A NOT-ASSIGNED contact (no `orgId`) belongs to the workspace itself: it is
 *    visible with `workspace:read` on the workspace ROOT and writable with its
 *    `workspace:write`. A member of a client only (no root membership: the
 *    client's own people) never sees one.
 *  - A workspace admin (`host:members:manage` on the root) sees every contact and
 *    is the only one who assigns (D5).
 *
 *  (Correction to D2 as first written, "not-assigned is admin-only": every
 *  existing contact starts not assigned, so that rule hid the whole contact list
 *  from every non-admin workspace member, including in a workspace with no
 *  clients at all. The workspace's own members keep it; a client's people do not.)
 *
 * Three callers see everything, as every tenant surface already treats them:
 * a lane with no acting person (a trigger, a system run, a schedule that acts for
 * nobody; one a person created acts for them), the
 * wildcard operator principal, and the owner of a personal (single-person)
 * workspace. A sub-workflow is not such a lane: it follows the run that started
 * it (`contactViewerForRun`).
 *
 * A contact the caller cannot see is answered exactly like a missing one (404,
 * ADR 0921 D3), never 403, so its existence does not leak.
 */
import type { Request } from 'express';
import { listOrgs, resolveEffectiveAccess } from '../../host/accessControlService.js';
import { actingPersonBehind, type ActingRunScope } from '../../host/actingRun.js';
import { isOwnPersonalWorkspace, isPersonalTenantId } from '../../host/requestSubject.js';
import { callerSubjectSpellings } from '../featureRoute.js';
import { OpenwopError } from '../../types.js';
import { assignContacts, getContact, type Contact } from './contactsService.js';
import { makeLinkValidators, type LinkValidators } from './entities/tasks.js';

export interface ContactViewer {
  /** Sees (and may write) every contact in the workspace. */
  all: boolean;
  /** A workspace admin: sees every contact and may assign them. */
  admin: boolean;
  /** Read / write on the workspace root: the not-assigned contacts. */
  rootRead: boolean;
  rootWrite: boolean;
  /** Clients whose contacts the viewer may read / write (ignored when `all`). */
  readable: ReadonlySet<string>;
  writable: ReadonlySet<string>;
}

const EMPTY: ReadonlySet<string> = new Set();
export const SEES_ALL: ContactViewer = Object.freeze({ all: true, admin: true, rootRead: true, rootWrite: true, readable: EMPTY, writable: EMPTY });

/** The req-less resolver: a person in a workspace, by every spelling they are
 *  known by (ADR 0774 D5: `user:<id>` and the raw principal both key real
 *  memberships; the union decides, exactly as `requireTenantScope` does). No
 *  subject = no acting person (a trigger, a schedule nobody is on), which sees every contact,
 *  as every surface does. */
export async function contactViewer(tenantId: string, subject: string | readonly string[] | undefined): Promise<ContactViewer> {
  const spellings = (typeof subject === 'string' ? [subject] : [...(subject ?? [])]).filter(Boolean);
  if (spellings.length === 0) return SEES_ALL;
  const scopesIn = async (orgId: string): Promise<Set<string>> => {
    const out = new Set<string>();
    for (const s of spellings) for (const scope of (await resolveEffectiveAccess(tenantId, { subject: s, orgId })).scopes) out.add(scope);
    return out;
  };
  const root = await scopesIn(tenantId);
  if (root.has('host:members:manage')) return SEES_ALL;
  const readable = new Set<string>();
  const writable = new Set<string>();
  for (const org of await listOrgs(tenantId)) {
    if (org.orgId === tenantId) continue;
    const access = await scopesIn(org.orgId);
    if (access.has('workspace:read')) readable.add(org.orgId);
    if (access.has('workspace:write')) writable.add(org.orgId);
  }
  return {
    all: false, admin: false,
    rootRead: root.has('workspace:read'),
    rootWrite: root.has('workspace:write'),
    readable, writable,
  };
}

/** The run resolver, for `ctx.features.*`: the person the run acts for (or who started it
 *  by hand from a board card), or, in a sub-workflow, the person the run that started it acts for. The owner of a personal
 *  workspace sees everything there, as over HTTP. A run nobody is behind sees every
 *  contact, and so does its sub-workflow. */
export async function contactViewerForRun(scope: ActingRunScope): Promise<ContactViewer> {
  const who = await actingPersonBehind(scope);
  if (!who) return SEES_ALL;
  if (who.personalTenant === scope.tenantId && isPersonalTenantId(scope.tenantId)) return SEES_ALL;
  return contactViewer(scope.tenantId, who.subject);
}

/** The request resolver: the wildcard operator and a personal workspace's owner see
 *  everything; anyone else resolves as a person. */
export async function contactViewerForRequest(req: Request): Promise<ContactViewer> {
  if (req.principal?.tenants?.includes('*') === true) return SEES_ALL;
  if (isOwnPersonalWorkspace(req)) return SEES_ALL;
  // One resolution per request: a merge reads two contacts, a list reads many.
  let cached = perRequest.get(req);
  if (!cached) {
    const tenantId = req.tenantId ?? 'default';
    // ADR 0601 — a developer key is a delegation: it sees what the person who
    // minted it sees (its declared scopes were already checked by the route).
    const auth = req.principal?.auth;
    cached = auth?.kind === 'api-key'
      ? contactViewer(tenantId, auth.issuer)
      : callerSubjectSpellings(req).then((spellings) => {
        if (spellings.length === 0) throw new OpenwopError('unauthenticated', 'Sign in to see contacts.', 401, {});
        return contactViewer(tenantId, spellings);
      });
    perRequest.set(req, cached);
  }
  return cached;
}
const perRequest = new WeakMap<Request, Promise<ContactViewer>>();

/** D2 — may this viewer see this contact? */
export function canSeeContact(v: ContactViewer, c: Pick<Contact, 'orgId'>): boolean {
  if (v.all) return true;
  return c.orgId ? v.readable.has(c.orgId) : v.rootRead;
}

/** D2 — may this viewer change this contact? */
export function canWriteContact(v: ContactViewer, c: Pick<Contact, 'orgId'>): boolean {
  if (v.all) return true;
  return c.orgId ? v.writable.has(c.orgId) : v.rootWrite;
}

/** The visible slice of a list, order kept. */
export function visibleContacts<T extends Pick<Contact, 'orgId'>>(v: ContactViewer, rows: readonly T[]): T[] {
  return v.all ? [...rows] : rows.filter((c) => canSeeContact(v, c));
}

/** By-id: the contact if the viewer may see it, else the same 404 a missing one gets. */
export function requireVisibleContact<T extends Pick<Contact, 'orgId' | 'contactId'>>(v: ContactViewer, c: T | null | undefined, contactId: string): T {
  if (!c || !canSeeContact(v, c)) throw new OpenwopError('not_found', 'Contact not found.', 404, { contactId });
  return c;
}

/** By-id write: invisible ⇒ 404; visible but read-only ⇒ 403. */
export function requireWritableContact<T extends Pick<Contact, 'orgId' | 'contactId'>>(v: ContactViewer, c: T | null | undefined, contactId: string): T {
  const seen = requireVisibleContact(v, c, contactId);
  if (!canWriteContact(v, seen)) throw new OpenwopError('forbidden_scope', 'You can view this contact but not change it.', 403, { contactId, requiredScope: 'workspace:write' });
  return seen;
}

/** D2 — may a caller put this contact on a row that belongs to `orgId` (a deal, a task,
 *  an activity, an order, a quote)? It must be a contact of this workspace the caller can
 *  see, and either not assigned or that client's own. The workspace root is not a client,
 *  so a row there takes any contact the caller can see. `viewer` is asked only when the
 *  answer depends on it. */
export async function canLinkContact(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string, contactId: string): Promise<boolean> {
  const c = await getContact(contactId);
  if (!c || c.tenantId !== tenantId) return false;
  if (c.orgId && orgId !== tenantId && c.orgId !== orgId) return false;
  return canSeeContact(await viewer(), c);
}

/** The same question for a custom field that points at a contact, which may not be a
 *  merged one. `validateCustomFields` asks it only for a contact the row does not have yet. */
export function contactRefCheck(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string): (contactId: string) => Promise<boolean> {
  return async (contactId) => !(await getContact(contactId))?.mergedInto && canLinkContact(viewer, tenantId, orgId, contactId);
}

/** The link checks for a row a CALLER writes (a route, a workflow step). A lane that
 *  resolved the contact itself (a booking, a paid order) uses `makeLinkValidators`. */
export function callerLinkValidators(viewer: () => Promise<ContactViewer>, tenantId: string, orgId: string): LinkValidators {
  return { ...makeLinkValidators(tenantId, orgId), validateContact: (id) => canLinkContact(viewer, tenantId, orgId, id) };
}

/** D2/D5 — the ONE guard for a client taking a contact as ITS OWN (lead convert, lead
 *  bind), shared by the HTTP routes and the `ctx.features.crm` surface so the two
 *  cannot drift (#7117 post-merge review: the surface convert skipped it).
 *
 *  - the contact must be in this workspace, not merged away, and writable by the
 *    viewer (invisible ⇒ the same 404 a missing one gets; read-only ⇒ 403);
 *  - another client's contact is refused (409 `contact_in_other_client`);
 *  - a not-assigned contact taken by a client is assigned to it in the same step
 *    (the workspace root is not a client, so acting there assigns nothing). An
 *    assignment that does not land (the client already holds that address) is
 *    refused rather than leaving the contact outside the client it was taken for. */
export async function claimContactForClient(input: {
  tenantId: string;
  orgId: string;
  contactId: string;
  viewer: ContactViewer;
  actor: string;
}): Promise<Contact> {
  const { tenantId, orgId, contactId, viewer, actor } = input;
  const found = await getContact(contactId);
  const contact = requireWritableContact(viewer, found && found.tenantId === tenantId && !found.mergedInto ? found : null, contactId);
  if (contact.orgId && contact.orgId !== orgId) {
    throw new OpenwopError('conflict', 'This contact belongs to another client. Assign it to this client first.', 409, { reason: 'contact_in_other_client', contactId });
  }
  if (!contact.orgId && orgId !== tenantId) {
    const [result] = await assignContacts(tenantId, [contactId], orgId, actor);
    if (result?.outcome === 'conflict') {
      throw new OpenwopError('conflict', 'This client already has a contact with this email.', 409, { reason: 'contact_email_in_client', contactId, ...(result.existingContactId ? { existingContactId: result.existingContactId } : {}) });
    }
    // `refusal_not_kept` cannot happen here: a not-assigned contact leaves no client.
    if (result?.outcome !== 'assigned' && result?.outcome !== 'unchanged') {
      throw new OpenwopError('not_found', 'Contact not found.', 404, { contactId });
    }
    return { ...contact, orgId };
  }
  return contact;
}
