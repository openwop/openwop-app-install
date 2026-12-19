/**
 * ADR 0051 §3/§5 — the assistant's `email.send` A2UI clarification (the third
 * producer, sharing the per-kind `planClarification` dispatcher with
 * `calendar.invite`).
 *
 * The `feature.assistant.nodes.enqueue-action` node, for an `email.send` the
 * assistant drafted WITHOUT a recipient, raises a `clarification` interrupt
 * carrying a missing-fields A2UI surface (RFC 0102 `ui.a2ui-surface`, day-1
 * catalog 0.9.1) via `ctx.suspend` — the SAME interrupt→`a2uiInterruptCard`
 * bridge as the calendar producer. The resumed recipient/subject merge into the
 * payload before the single `enqueueActionWithApproval` enqueue. A missing
 * SUBJECT alone is not blocking (it has a default), so it does not interrupt.
 *
 * Stub-ctx pattern (the assistant-loops convention): a real
 * `buildAssistantSurface` over the in-memory store + a controllable
 * `ctx.suspend` standing in for the executor's `makeSuspendFn`.
 *
 * Sabotage-witnessed (/grade-tests w11): a changed resumeKey or a dropped subject
 * field reds case 1; ignoring the resumed subject reds case 2; interrupting a
 * recipient-bearing email reds cases 3+4; loosening `parseEmailList` reds case 5;
 * dropping `requireAfter` reds cases 6+7. Cases 6+7 are DOUBLE-guarded — the
 * resumed recipients pass both `parseEmailList` and `missingEmailSendFields`'s
 * regex — so loosening only the first leaves them green; `requireAfter` is the
 * one guard that alone reds both (re-probed at w119 after ADR 1013 moved the
 * surface under `data.form` and the resume value to `{answers:[{id,answer}]}`:
 * w119g3-em-*). The test's closed catalog is a copy, so the last case pins it
 * to the renderer's own `SUPPORTED_COMPONENTS` / `A2UI_CATALOG_VERSION`
 * (frontend `chat/a2ui/catalog.ts`): a shrunk renderer catalog reds it.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { buildAssistantSurface } from '../src/features/assistant/surface.js';
import { __resetAssistantStore } from '../src/features/assistant/assistantService.js';
import { registerAssistantApprovalOwner } from '../src/features/assistant/capability.js';
import { listPendingActions } from '../src/host/actionQueue/store.js';

/** The resume value the form card sends: one answer per field (ADR 1013 D4). */
const answers = (values: Record<string, unknown>): { answers: Array<{ id: string; answer: unknown }> } => ({
  answers: Object.entries(values).map(([id, answer]) => ({ id, answer })),
});

// Mirrors the host-pinned closed catalog (frontend `chat/a2ui/catalog.ts`).
const CATALOG_VERSION = '0.9.1';
const CATALOG = new Set(['heading', 'text', 'field.text', 'field.date', 'field.select', 'field.checkbox', 'action.button']);

describe('Assistant email.send A2UI clarification (ADR 0051 §3/§5)', () => {
  let nodes: (typeof import('../../../packs/feature.assistant.nodes/index.mjs'))['nodes'];

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    // Storage only — no createApp boot, no HTTP server: every case drives the node
    // directly, and `enqueueActionWithApproval` seeds the assistant agent on demand.
    initHostExtPersistence(await openStorage('memory://'));
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-email-a2ui-')) });
    // Core-shrink S10 — the owner the assistant's boot registers on the host
    // queue; this suite does not boot, so it registers it itself.
    registerAssistantApprovalOwner();
    await __resetAssistantStore();
    nodes = (await import('../../../packs/feature.assistant.nodes/index.mjs')).nodes;
  });

  const enqueueAction = (ctx: unknown) => nodes['feature.assistant.nodes.enqueue-action'](ctx);
  const field = (r: { outputs?: Record<string, unknown> }, key: string): unknown => (r.outputs ?? {})[key];

  const assertCatalogValid = (payload: Record<string, unknown>): void => {
    expect((payload.form as Record<string, unknown>).catalogVersion).toBe(CATALOG_VERSION);
    const surface = (payload.form as Record<string, unknown>).surface as { components?: unknown };
    expect(Array.isArray(surface.components)).toBe(true);
    for (const c of surface.components as Array<Record<string, unknown>>) {
      expect(CATALOG.has(String(c.component))).toBe(true);
      if (c.component === 'action.button') {
        expect((c.action as { target?: unknown }).target).toBe('resume');
      }
    }
  };

  it('an email.send with no recipient suspends with an A2UI surface asking for it', async () => {
    let captured: Record<string, unknown> | undefined;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail' }) },
      inputs: { kind: 'email.send', draft: 'Thanks for the chat — following up.', payload: {} },
      suspend: async (payload: Record<string, unknown>) => {
        captured = payload;
        throw new Error('__suspended__');
      },
    };
    await expect(enqueueAction(ctx)).rejects.toThrow('__suspended__');

    expect(captured!.reason).toBe('clarification');
    expect(captured!.resumeKey).toBe('email-send-clarify');
    assertCatalogValid(captured!);
    const components = ((captured!.form as Record<string, unknown>).surface as { components: Array<Record<string, unknown>> }).components;
    const fieldIds = components.filter((c) => String(c.component).startsWith('field.')).map((c) => c.id);
    // No recipient and no subject → asks for both, and for nothing else.
    expect(fieldIds).toEqual(['to', 'subject']);
    expect(components.filter((c) => c.component === 'action.button')).toHaveLength(1);
  });

  it('resumed recipient + subject merge into the payload and enqueue', async () => {
    const resume = { to: 'sam@acme.com, lee@acme.com', subject: 'Following up' };
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail2' }) },
      inputs: { kind: 'email.send', draft: 'Following up on our chat.', payload: {} },
      suspend: async () => answers(resume),
    };
    const r = await enqueueAction(ctx);
    const pa = field(r, 'pendingAction') as { actionId: string; status: string; kind: string; payload: { to?: unknown; subject?: unknown } };
    expect(pa.status).toBe('pending');
    expect(pa.kind).toBe('email.send');
    expect(pa.payload.to).toEqual(['sam@acme.com', 'lee@acme.com']);
    expect(pa.payload.subject).toBe('Following up');
    // Positive control for cases 6+7's "nothing enqueued": the store reader sees an
    // enqueue when one happens.
    expect((await listPendingActions('t-mail2')).map((a) => a.actionId)).toEqual([pa.actionId]);
  });

  it('a recipient already present → no clarification (subject-only gap is not blocking)', async () => {
    let suspendCalled = false;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail3' }) },
      inputs: { kind: 'email.send', draft: 'Hi', payload: { to: 'x@y.com' } },
      suspend: async () => {
        suspendCalled = true;
        return {};
      },
    };
    const r = await enqueueAction(ctx);
    expect(suspendCalled).toBe(false);
    const pa = field(r, 'pendingAction') as { status: string };
    expect(pa.status).toBe('pending');
  });

  it('a fully-specified email.send enqueues directly — no clarification', async () => {
    let suspendCalled = false;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail4' }) },
      inputs: { kind: 'email.send', draft: 'Hi', payload: { to: ['a@b.com'], subject: 'Re: sync' } },
      suspend: async () => {
        suspendCalled = true;
        return {};
      },
    };
    const r = await enqueueAction(ctx);
    expect(suspendCalled).toBe(false);
    const pa = field(r, 'pendingAction') as { payload: { subject?: string } };
    expect(pa.payload.subject).toBe('Re: sync');
  });

  it('the recipient field re-validates the resumed value (drops non-emails)', async () => {
    const resume = { to: 'not-an-email, real@acme.com, also bad' };
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail5' }) },
      inputs: { kind: 'email.send', draft: 'Hi', payload: {} },
      suspend: async () => answers(resume),
    };
    const r = await enqueueAction(ctx);
    const pa = field(r, 'pendingAction') as { payload: { to?: unknown } };
    expect(pa.payload.to).toEqual(['real@acme.com']);
  });

  it('an all-invalid recipient on resume fails fast — no doomed email is enqueued', async () => {
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail6' }) },
      inputs: { kind: 'email.send', draft: 'Hi', payload: {} },
      // Only invalid addresses → after re-validation the recipient is still missing.
      suspend: async () => answers({ to: 'nope, also-bad' }),
    };
    await expect(enqueueAction(ctx)).rejects.toThrow('enqueue-action: email.send still needs a valid recipient after clarification');
    // The node failed BEFORE the enqueue — the store has no pending action.
    expect((await listPendingActions('t-mail6')).length).toBe(0);
  });

  it('a CR/LF-bearing recipient is rejected (header-injection defense)', async () => {
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-mail7' }) },
      inputs: { kind: 'email.send', draft: 'Hi', payload: {} },
      // The newline makes the whole token fail the email regex → dropped → still missing → fail fast.
      suspend: async () => answers({ to: 'a@b.com\nBcc: evil@x.com' }),
    };
    await expect(enqueueAction(ctx)).rejects.toThrow('enqueue-action: email.send still needs a valid recipient after clarification');
    // Rejected means nothing reached the approval queue.
    expect((await listPendingActions('t-mail7')).length).toBe(0);
  });

  it('the closed catalog this file checks against IS the renderer\'s (frontend chat/a2ui/catalog.ts)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(resolve(here, '../../../frontend/react/src/chat/a2ui/catalog.ts'), 'utf8');
    const version = /export const A2UI_CATALOG_VERSION = '([^']+)';/.exec(src)?.[1];
    const list = /export const SUPPORTED_COMPONENTS = \[([^\]]*)\] as const;/.exec(src)?.[1];
    expect(version).toBe(CATALOG_VERSION);
    expect(list, 'SUPPORTED_COMPONENTS is still a literal array').toBeTypeOf('string');
    const renderer = [...list!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect([...renderer].sort()).toEqual([...CATALOG].sort());
  });
});
