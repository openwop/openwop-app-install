/**
 * The shell's selected organization (ADR 1107 D1, #5788 §3).
 *
 * `useOrgSelection` was per-page state that defaulted to the first org, so every
 * page asked again and an adopter drew one picker per page header (CasaVoga drew
 * three). This is the one shared source of truth for that choice:
 *
 *  - **Read.** `useOrgSelection` prefers it when the page has no deep link, and
 *    only once the page's own org read CONFIRMS it is in the list. An unknown or
 *    stale id falls back to the first org, as before. A failed read leaves the
 *    page's `orgsFailed` state exactly as it was.
 *  - **Write.** Choosing a listed org on any page sets it, and so does a confirmed
 *    `?org=` deep link.
 *  - **Persistence.** Per workspace, per person, in this browser only
 *    (`STORAGE_PREFIXES.shellOrg` + `${tenantId}:${userId}`, swept on sign-out).
 *    It is a convenience, never an authority: every org-scoped route still runs
 *    its own org check (`requireOrgScope`), so a stored id for an org the person
 *    cannot read changes nothing server-side
 *    (`backend/typescript/test/adr1107-p2-shell-org-route.test.ts`).
 *
 * A MODULE-LEVEL STORE, not a provider mounted in the shell (ADR 1107 D1
 * correction, 2026-12-09). A provider in `App.tsx` put this module and its
 * identity lookup in the ENTRY chunk, which has no budget headroom. As a store
 * it is imported only by `useOrgSelection` and adopter pages, which are lazy
 * route chunks, so the entry chunk does not change. The module is a singleton,
 * so every page shares it just as they would have shared a provider.
 *
 * WHOSE choice it is, is looked up lazily on the first subscriber: the person
 * from the storage subject (`platform/storage`, set by the auth layer; it
 * re-keys this store on sign-in and sign-out) and the workspace from the
 * single-flight `ensureWireTenant` (normally already warm, so no request). A
 * workspace switch hard-reloads the app. Until the scope is known a choice is
 * kept in memory and persisted once it is; if it never resolves (offline) the
 * choice stays in memory, which is still the in-tab "page A's choice is page
 * B's initial" behaviour.
 *
 * INERT OUTSIDE THE APP SHELL. The store activates only when the shell's root
 * (`.app-shell`, `App.tsx`) is in the document. A page rendered on its own (every
 * existing page test) therefore gets `''`, makes no workspace request and keeps
 * no choice, so `useOrgSelection` behaves exactly as before there. This is what
 * mounting a provider in the shell used to guarantee, without an entry import.
 */
import { useEffect, useSyncExternalStore } from 'react';
import {
  readRaw, writeRaw, STORAGE_PREFIXES, getStorageSubject, isStorageSubjectResolved,
  subscribeStorageSubject, type StorageKeySpec,
} from '../platform/storage.js';
import { ensureWireTenant } from '../client/v2Wire.js';
import { listMyWorkspaces } from '../client/workspaceClient.js';

/** Org ids are opaque server ids; anything else in storage is not ours. */
const MAX_ORG_ID = 256;
function validOrgId(v: string | null): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_ORG_ID || /\s/.test(v)) return false;
  for (let i = 0; i < v.length; i += 1) if (v.charCodeAt(i) < 0x20) return false;
  return true;
}

function specFor(scope: string): StorageKeySpec {
  const p = STORAGE_PREFIXES.shellOrg;
  return { key: `${p.prefix}${scope}`, area: p.area, cls: p.cls, note: p.note };
}

function readStored(scope: string): string {
  const v = readRaw(specFor(scope));
  return validOrgId(v) ? v : '';
}

// ── The store ────────────────────────────────────────────────────────────────
let scope: string | null = null;
let orgId = '';
let demanded = false;
/** True once a consumer mounted inside the app shell (or a test set a scope). */
let active = false;
/** Bumped on every re-key, so a lookup that lands after a newer one is dropped. */
let generation = 0;
let unsubscribeSubject: (() => void) | null = null;
const listeners = new Set<() => void>();

function emit(): void { for (const fn of listeners) fn(); }

/** Move to `next`. From an unknown scope a choice made meanwhile is kept and
 *  persisted; between two KNOWN scopes nothing carries across, because another
 *  workspace's or person's org id is not this one's. */
function applyScope(next: string | null): void {
  if (next === scope) return;
  const prev = scope;
  scope = next;
  if (next === null) { orgId = ''; emit(); return; }
  const stored = readStored(next);
  if (!stored && prev === null && orgId) writeRaw(specFor(next), orgId);
  else orgId = stored;
  emit();
}

function resolveScope(): void {
  const mine = ++generation;
  if (!isStorageSubjectResolved()) return; // the subject listener re-runs this once auth settles
  const subject = getStorageSubject();
  void ensureWireTenant(listMyWorkspaces).then((tenant) => {
    if (mine !== generation) return;
    if (tenant) applyScope(`${tenant}:${subject ?? 'anon'}`);
  });
}

function shellMounted(): boolean {
  return typeof document !== 'undefined' && document.querySelector('.app-shell') !== null;
}

/** First consumer inside the shell: start the lookup and follow identity changes. */
function demand(): void {
  if (demanded || !shellMounted()) return;
  demanded = true;
  active = true;
  unsubscribeSubject = subscribeStorageSubject(() => {
    // A different person (or sign-out) must not keep the previous one's choice.
    applyScope(null);
    resolveScope();
  });
  resolveScope();
}

export function getShellOrgId(): string { return orgId; }

/** Record a choice. `''` and malformed ids are ignored. */
export function setShellOrgId(id: string): void {
  if (!active || !validOrgId(id) || id === orgId) return;
  orgId = id;
  if (scope) writeRaw(specFor(scope), id);
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The shell's selection as React state, starting the lookup on first use.
 *  Internal to `useOrgSelection` and `useShellOrg`. */
export function useShellOrgId(): string {
  useEffect(() => { demand(); }, []);
  return useSyncExternalStore(subscribe, getShellOrgId, getShellOrgId);
}

/**
 * The adopter seam (ADR 1107 D1): the shell's selected organization for a page
 * that does not render the shared picker. `setOrgId` records a choice for every
 * other page. The id is a convenience, not an authority: pass it to your own
 * org-scoped route, which checks it.
 */
export function useShellOrg(): { orgId: string; setOrgId: (id: string) => void } {
  return { orgId: useShellOrgId(), setOrgId: setShellOrgId };
}

// ── Test seams ───────────────────────────────────────────────────────────────
/** For tests: set the scope directly, as the lookup would. */
export function __setShellOrgScopeForTest(next: string | null): void {
  demanded = true; // a test that sets the scope owns it; no lookup
  active = true;
  ++generation;
  applyScope(next);
}

/** For tests: back to a fresh module state. Not for production paths. */
export function __resetShellOrgForTest(): void {
  unsubscribeSubject?.();
  unsubscribeSubject = null;
  scope = null;
  orgId = '';
  demanded = false;
  active = false;
  ++generation;
  listeners.clear();
}
