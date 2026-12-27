/**
 * ADR 1171 — signing out leaves no personal data in this browser.
 *
 * Red when: a server-backed cache (chat thread, session index, provider choice)
 * survives sign-out, in its bare or subject-scoped form (1); a browser-only key
 * with no server copy (user prompts, builder drafts, unsent drafts) is
 * destroyed, or a device preference is removed (2); the more specific prefix
 * stops winning (3); a forced sign-out (account erased) does not sweep, or an
 * expired session does (4); the number of modules that touch storage directly
 * grows, or a declared prefix's owner no longer exists (5).
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STORAGE_KEYS, STORAGE_PREFIXES, isSweptOnSignOut, sweepPersonalStorage } from '../storage.js';

const SRC = join(import.meta.dirname, '..', '..');

/** MEASURED 2026-11-27: non-test modules that call local/sessionStorage
 *  directly instead of through `platform/storage.ts`. Lower it when you move one
 *  behind the registry; NEVER raise it. 2026-12-22: 54 on main (media saved
 *  filters and the team-ledger seen marker went direct); both moved behind the
 *  registry, so 52. */
const DIRECT_STORAGE_MODULES_CEILING = 52;

beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });
afterEach(() => { localStorage.clear(); sessionStorage.clear(); vi.restoreAllMocks(); });

describe('ADR 1171 — sweepPersonalStorage', () => {
  it('1. removes server-backed caches and drafts, bare and subject-scoped', () => {
    localStorage.setItem(STORAGE_KEYS.chatSession.key, '{}');
    localStorage.setItem(`${STORAGE_KEYS.chatSession.key}:uid-1`, '{}');
    localStorage.setItem(`${STORAGE_KEYS.chatSessionsIndex.key}:uid-1`, '[]');
    localStorage.setItem(STORAGE_KEYS.byokActiveConfig.key, '{}');
    sessionStorage.setItem('openwop:creative-briefs:pending-reel:b1', '{}');
    localStorage.setItem('owp.voice.agentFor:conv-1', 'roster-7'); // grade-code UI-4
    expect(sweepPersonalStorage()).toBe(6);
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
  });

  it('2. keeps browser-only content and device preferences', () => {
    localStorage.setItem(`${STORAGE_KEYS.promptsUser.key}:uid-1`, '{}');
    localStorage.setItem(`${STORAGE_KEYS.builderWorkflows.key}:uid-1`, '{}');
    localStorage.setItem(STORAGE_KEYS.theme.key, 'dark');
    localStorage.setItem('openwop-app.chat.leftRail.activeTab.user:abc', 'agents');
    localStorage.setItem('some-third-party-key', 'x');
    // Unsent drafts have no server copy either (review finding): kept.
    localStorage.setItem('openwop-app.chat.draft:user:abc:s1', 'half a message');
    localStorage.setItem('owp.draft.prompt.agent-1', 'unsaved prompt');
    expect(sweepPersonalStorage()).toBe(0);
    expect(localStorage.length).toBe(7);
  });

  it('3. the most specific declaration wins', () => {
    expect(isSweptOnSignOut('openwop-app.chat.session:uid-1', 'local')).toBe(true); // a static content key's scoped copy
    expect(isSweptOnSignOut('openwop-app.chat.tabdeck:uid-1', 'local')).toBe(false); // open tabs: browser-only, kept
    expect(isSweptOnSignOut('openwop-app.chat.draft:t:s', 'local')).toBe(false); // a draft: kept
    expect(isSweptOnSignOut('openwop-app.chat.progressPanel.open.t', 'local')).toBe(false);
    expect(isSweptOnSignOut('openwop-app.chat.session:uid-1', 'session')).toBe(false); // area matters
  });

  it('4. a forced sign-out (account erased) sweeps too', async () => {
    vi.doMock('../../auth/firebase.js', () => ({ signOut: async () => {} }));
    localStorage.setItem(`${STORAGE_KEYS.chatSession.key}:uid-9`, '{}');
    const { hardSignOut } = await import('../../auth/hardSignOut.js');
    await hardSignOut('account_erased');
    expect(localStorage.getItem(`${STORAGE_KEYS.chatSession.key}:uid-9`)).toBeNull();
    // An expired session does not sweep: the same person signs back in (review finding).
    const { clearHardSignOutReason } = await import('../../auth/hardSignOut.js');
    clearHardSignOutReason();
    localStorage.setItem(`${STORAGE_KEYS.chatSession.key}:uid-9`, '{}');
    await hardSignOut('session_expired');
    expect(localStorage.getItem(`${STORAGE_KEYS.chatSession.key}:uid-9`)).toBe('{}');
    vi.doUnmock('../../auth/firebase.js');
  });
});

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== '__tests__' && name !== 'node_modules') walk(p, out); continue; }
    if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe('ADR 1171 — the direct-storage ratchet', () => {
  it('5. modules touching storage directly only go down, and every prefix owner exists', () => {
    const direct = walk(SRC)
      .filter((f) => !f.endsWith(join('platform', 'storage.ts')))
      .filter((f) => /\b(localStorage|sessionStorage)\.(getItem|setItem|removeItem|clear|key|length)\b/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(SRC, f));
    expect(direct.length, direct.join('\n')).toBeLessThanOrEqual(DIRECT_STORAGE_MODULES_CEILING);
    for (const p of Object.values(STORAGE_PREFIXES)) {
      expect(existsSync(join(SRC, p.owner)), `${p.prefix} owner ${p.owner}`).toBe(true);
    }
  });
});
