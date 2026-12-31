/**
 * ADR 0958 P2 — the collaborator's client. Every read is derived server-side from
 * a grant the signed-in person is bound to; nothing here names an agency id.
 * A failed read throws (never an empty list), so pages can say "couldn't load".
 */
import { authedHeaders, config, fetchOpts } from '../../client/config.js';
import { resolveSharedPublic } from '../sharing/sharingClient.js';
import type { PortalActionResult } from '../registry.js';

export interface SharedItem { grantId: string; resourceKind: string; title: string; clientName?: string; actions: string[]; expiresAt: string }
export interface GrantView {
  grant: { grantId: string; resourceKind: string; actions: string[]; expiresAt: string };
  title: string;
  clientName?: string;
  resource: Record<string, unknown>;
  /** ADR 1099 P4 — the portal chat is available on this grant (the kind names an
   *  agent and its switch is on). Absent on an older server ⇒ no chat. */
  chat?: boolean;
  /** ADR 1197 P4 — files can be attached on this grant's chat. Absent ⇒ no attach control. */
  chatFiles?: boolean;
}
export interface InviteView { collaboratorKind: string; displayName: string; clientName?: string }

/** A failed call: status plus the server's `details.reason`. */
export class CollabError extends Error {
  constructor(message: string, readonly status: number, readonly reason?: string) {
    super(message);
    this.name = 'CollabError';
  }
}

const base = `${config.baseUrl}/host/openwop-app/collab`;
async function asJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let message = ''; let reason: string | undefined;
    try { const b = (await res.json()) as { message?: string; details?: { reason?: string } }; message = b?.message ?? ''; reason = b?.details?.reason; } catch { /* non-JSON */ }
    throw new CollabError(message, res.status, reason);
  }
  return (await res.json()) as T;
}

export async function listShared(): Promise<SharedItem[]> {
  return (await asJson<{ items: SharedItem[] }>(await fetch(`${base}/shared`, fetchOpts({ headers: authedHeaders() })))).items;
}
export async function getGrant(grantId: string): Promise<GrantView> {
  return asJson<GrantView>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}`, fetchOpts({ headers: authedHeaders() })));
}
export async function acceptInvite(token: string): Promise<void> {
  await asJson<unknown>(await fetch(`${base}/invites/accept`, fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ token }) })));
}
/** Who the invite is for: the public `collab_invite` projection (never the email). */
export async function readInvite(token: string): Promise<InviteView> {
  const shared = await resolveSharedPublic(token);
  const r = shared.resource;
  return {
    collaboratorKind: typeof r.collaboratorKind === 'string' ? r.collaboratorKind : 'vendor',
    displayName: typeof r.displayName === 'string' ? r.displayName : '',
    ...(typeof r.clientName === 'string' ? { clientName: r.clientName } : {}),
  };
}

// ── ADR 0958 P3 — sending files (vendor asset intake) ──

/** The file types an agency accepts from collaborators (the server proves each by its bytes). */
export const INTAKE_ACCEPT = 'image/png,image/jpeg,image/gif,image/webp,application/pdf,video/mp4,video/webm';
/** Per upload, in total (the server's own cap). */
export const INTAKE_MAX_BYTES = 8 * 1024 * 1024;
export const INTAKE_MAX_FILES = 5;
export const INTAKE_LICENSES = ['work-for-hire', 'licensed-perpetual', 'licensed-term', 'client-owned', 'stock'] as const;
export type IntakeLicense = (typeof INTAKE_LICENSES)[number];

export interface IntakeRightsInput { license: IntakeLicense; termEndsAt?: string; credit?: string; modelReleases: boolean; attest: true }
export interface IntakeView {
  intakeId: string;
  status: 'submitted' | 'accepted' | 'rejected' | 'withdrawn';
  submittedAt: string;
  reviewedAt?: string;
  reason?: string;
  files: Array<{ fileId: string; name: string; contentType: string; bytes: number }>;
  rights: { license: IntakeLicense; termEndsAt?: string; credit?: string; modelReleases: boolean };
  note?: string;
}

/** Base64 of a picked file (no data-URL prefix). */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function sendIntake(grantId: string, files: File[], rights: IntakeRightsInput, note?: string): Promise<IntakeView> {
  const payload = {
    files: await Promise.all(files.map(async (f) => ({ name: f.name, contentType: f.type, contentBase64: await fileToBase64(f) }))),
    rights,
    ...(note ? { note } : {}),
  };
  const r = await asJson<{ intake: IntakeView }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/intakes`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(payload),
  })));
  return r.intake;
}
export async function listIntakes(grantId: string): Promise<IntakeView[]> {
  return (await asJson<{ intakes: IntakeView[] }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/intakes`, fetchOpts({ headers: authedHeaders() })))).intakes;
}
export async function withdrawIntake(grantId: string, intakeId: string): Promise<IntakeView> {
  return (await asJson<{ intake: IntakeView }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/intakes/${encodeURIComponent(intakeId)}/withdraw`, fetchOpts({
    method: 'POST', headers: authedHeaders(),
  })))).intake;
}

// ── ADR 1099 P4 — the portal: the conversation with the project agent, and sections ──

/** One remembered exchange line (P3d). Only the host writes these. */
export interface PortalTurn { role: 'collaborator' | 'agent'; text: string; at: string }

export async function listPortalTurns(grantId: string): Promise<PortalTurn[]> {
  return (await asJson<{ messages: PortalTurn[] }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/turns`, fetchOpts({ headers: authedHeaders() })))).messages;
}
/** ADR 1099 D13 — `about` is the item this message is about. `aboutSent` says a message
 *  went to the firm carrying it, so the page can stop offering it. */
export async function sendPortalTurn(grantId: string, message: string, opts: { attachmentIds?: readonly string[]; about?: { kind: string; id: string } } = {}): Promise<{ reply: string; aboutSent?: boolean }> {
  const { attachmentIds = [], about } = opts;
  const body = { message, ...(attachmentIds.length > 0 ? { attachmentIds } : {}), ...(about ? { about: { kind: about.kind, id: about.id } } : {}) };
  return asJson<{ reply: string; aboutSent?: boolean }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/turn`, fetchOpts({ method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(body) })));
}

// ── ADR 1197 P4 — files on a portal turn ──

/** What the server takes (it proves each type by the bytes). Mirrors `collabAttachments.ts`. */
export const PORTAL_ATTACH_TYPES: readonly string[] = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv', 'image/png', 'image/jpeg', 'image/webp', 'image/tiff',
];
export const PORTAL_ATTACH_ACCEPT = `${PORTAL_ATTACH_TYPES.join(',')},.pdf,.docx,.xlsx,.csv,.png,.jpg,.jpeg,.webp,.tif,.tiff`;
export const PORTAL_ATTACH_MAX_BYTES = 10 * 1024 * 1024;
export const PORTAL_ATTACH_MAX_PER_TURN = 3;

const BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf', docx: PORTAL_ATTACH_TYPES[1]!, xlsx: PORTAL_ATTACH_TYPES[2]!, csv: 'text/csv',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff',
};
/** The type to declare for `file`, or null when it is not one the portal takes. A
 *  browser often leaves `type` empty or wrong (a CSV is `application/vnd.ms-excel`
 *  on Windows), so the extension decides when the type is not on the list. */
export function portalAttachType(file: { name: string; type: string }): string | null {
  if (PORTAL_ATTACH_TYPES.includes(file.type)) return file.type;
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  return (ext && BY_EXTENSION[ext]) ?? null;
}

export interface PortalAttachment { attachmentId: string; name: string; mime: string; bytes: number }
export async function uploadPortalAttachment(grantId: string, file: File): Promise<PortalAttachment> {
  const payload = { name: file.name, contentType: portalAttachType(file) ?? file.type, contentBase64: await fileToBase64(file) };
  return (await asJson<{ attachment: PortalAttachment }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/attachments`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify(payload),
  })))).attachment;
}
export async function clearPortalTurns(grantId: string): Promise<void> {
  const res = await fetch(`${base}/grants/${encodeURIComponent(grantId)}/turns`, fetchOpts({ method: 'DELETE', headers: authedHeaders() }));
  if (!res.ok) await asJson<unknown>(res);
}

/** ADR 1099 D10 — the sections the server offers on this grant, in display order. */
export interface ListedPortalSection { id: string; order: number; actions?: string[] }
export async function listPortalSections(grantId: string): Promise<ListedPortalSection[]> {
  return (await asJson<{ sections: ListedPortalSection[] }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/sections`, fetchOpts({ headers: authedHeaders() })))).sections;
}
/** One section's data, as its server reader returned it (closed by the host). */
export async function readPortalSection(grantId: string, sectionId: string): Promise<Record<string, unknown>> {
  return (await asJson<{ data: Record<string, unknown> }>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/sections/${encodeURIComponent(sectionId)}`, fetchOpts({ headers: authedHeaders() })))).data;
}
/** ADR 1099 D11 — where the browser reads a file the section names (the grant is checked on every read). */
export function portalSectionAssetUrl(grantId: string, sectionId: string, assetId: string): string {
  return `${base}/grants/${encodeURIComponent(grantId)}/sections/${encodeURIComponent(sectionId)}/assets/${encodeURIComponent(assetId)}`;
}
/** ADR 1099 D12 — press a section's button. Nothing is recorded until the firm approves it. */
export async function sendPortalAction(grantId: string, sectionId: string, actionId: string, input: Record<string, unknown>): Promise<PortalActionResult> {
  const { held, alreadySent } = await asJson<PortalActionResult>(await fetch(`${base}/grants/${encodeURIComponent(grantId)}/sections/${encodeURIComponent(sectionId)}/actions/${encodeURIComponent(actionId)}`, fetchOpts({
    method: 'POST', headers: authedHeaders({ 'content-type': 'application/json' }), body: JSON.stringify({ input }),
  })));
  return { held, alreadySent };
}
