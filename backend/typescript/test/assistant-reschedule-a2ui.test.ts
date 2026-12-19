/**
 * ADR 0051 §3/§5 — the assistant's `calendar.reschedule` A2UI clarification
 * (the fourth producer, sharing the `planClarification` dispatcher + the
 * `buildEventTimes` time builder with `calendar.invite`).
 *
 * The `feature.assistant.nodes.enqueue-action` node, for a `calendar.reschedule`
 * that names WHICH event (`payload.eventId`) but NOT a new time
 * (`payload.patch.start`), raises a `clarification` interrupt carrying a
 * date/slot/duration A2UI surface via `ctx.suspend` — the SAME bridge as the
 * other producers. The resumed time merges into `patch.start`/`patch.end` before
 * the single `enqueueActionWithApproval` enqueue. A missing `eventId` is NOT
 * clarified (the catalog has no event picker); an unusable resumed date fails
 * fast rather than enqueuing a no-op reschedule.
 *
 * Stub-ctx pattern (the assistant-loops convention): a real
 * `buildAssistantSurface` over the in-memory store + a controllable
 * `ctx.suspend` standing in for the executor's `makeSuspendFn`.
 *
 * ADR 1013 D3/D4: the surface rides under `data.form` with one `questions[]` entry
 * per field, the resume value is `{ answers: [{ id, answer }] }`, and case 1 runs the
 * suspend payload through the host's own interrupt-form gate (`interruptFormDefect`:
 * `schemas/v2/interrupt-form.schema.json` + the field↔question binding).
 *
 * Sabotage-witnessed (/grade-tests w11, re-probed w120): a changed resumeKey, an
 * added eventId field or a field bound to no question reds case 1; dropping the
 * existing patch fields on merge or reading the answers off the wrong shape reds
 * case 2; clarifying without an eventId reds case 3; clarifying a patch that already
 * has a start reds case 4; dropping `requireAfter` reds case 5.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { interruptFormDefect } from '../src/host/interruptFormRules.js';
import { A2UI_CATALOG, A2UI_CATALOG_VERSION } from './helpers/interruptFormCatalog.js';
import { buildAssistantSurface } from '../src/features/assistant/surface.js';
import { __resetAssistantStore } from '../src/features/assistant/assistantService.js';
import { registerAssistantApprovalOwner } from '../src/features/assistant/capability.js';
import { listPendingActions } from '../src/host/actionQueue/store.js';

/** The resume value the form card sends: one answer per field (ADR 1013 D4). */
const answers = (values: Record<string, unknown>): { answers: Array<{ id: string; answer: unknown }> } => ({
  answers: Object.entries(values).map(([id, answer]) => ({ id, answer })),
});

// TST-OAS-3: derived from `schemas/v2/interrupt-form.schema.json`, no longer hand-copied.
const CATALOG_VERSION = A2UI_CATALOG_VERSION;
const CATALOG = A2UI_CATALOG;

describe('Assistant calendar.reschedule A2UI clarification (ADR 0051 §3/§5)', () => {
  let nodes: (typeof import('../../../packs/feature.assistant.nodes/index.mjs'))['nodes'];

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    // Storage only — no createApp boot, no HTTP server: every case drives the node
    // directly, and `enqueueActionWithApproval` seeds the assistant agent on demand.
    initHostExtPersistence(await openStorage('memory://'));
    initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-resched-a2ui-')) });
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

  it('a reschedule with a known event but no new time suspends with a date/slot surface', async () => {
    let captured: Record<string, unknown> | undefined;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-resched' }) },
      inputs: { kind: 'calendar.reschedule', draft: 'Move the sync', payload: { eventId: 'evt123', patch: {} } },
      suspend: async (payload: Record<string, unknown>) => {
        captured = payload;
        throw new Error('__suspended__');
      },
    };
    await expect(enqueueAction(ctx)).rejects.toThrow('__suspended__');

    expect(captured!.reason).toBe('clarification');
    expect(captured!.resumeKey).toBe('calendar-reschedule-clarify');
    assertCatalogValid(captured!);
    expect(interruptFormDefect(captured)).toBeNull();
    const components = ((captured!.form as Record<string, unknown>).surface as { components: Array<Record<string, unknown>> }).components;
    const ids = components.map((c) => c.id).filter((id): id is string => typeof id === 'string');
    expect(ids).toEqual(['date', 'time', 'durationMinutes', 'confirm']);
    // No event picker in the catalog — the surface never asks for an eventId.
    expect(ids).not.toContain('eventId');
  });

  it('resumed time merges into patch.start/end and preserves the eventId', async () => {
    const resume = { date: '2026-07-01', time: '14:00', durationMinutes: '60' };
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-resched2' }) },
      inputs: { kind: 'calendar.reschedule', draft: 'Move the sync', payload: { eventId: 'evt123', patch: { summary: 'Sync' } } },
      suspend: async () => answers(resume),
    };
    const r = await enqueueAction(ctx);
    const pa = field(r, 'pendingAction') as {
      status: string;
      kind: string;
      payload: { eventId?: string; patch?: { start?: { dateTime?: string }; end?: { dateTime?: string }; summary?: string } };
    };
    expect(pa.status).toBe('pending');
    expect(pa.kind).toBe('calendar.reschedule');
    expect(pa.payload.eventId).toBe('evt123');
    expect(pa.payload.patch?.start).toEqual({ dateTime: '2026-07-01T14:00:00', timeZone: 'UTC' });
    expect(pa.payload.patch?.end).toEqual({ dateTime: '2026-07-01T15:00:00', timeZone: 'UTC' });
    // A pre-existing patch field survives the merge.
    expect(pa.payload.patch?.summary).toBe('Sync');
    // Positive control for case 5's "nothing enqueued": this reader sees the write.
    expect((await listPendingActions('t-resched2')).map((a) => a.kind)).toEqual(['calendar.reschedule']);
  });

  it('a missing eventId is NOT clarified (no event picker) — enqueues as-is', async () => {
    let suspendCalled = false;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-resched3' }) },
      inputs: { kind: 'calendar.reschedule', draft: 'x', payload: { patch: {} } },
      suspend: async () => {
        suspendCalled = true;
        return {};
      },
    };
    const r = await enqueueAction(ctx);
    expect(suspendCalled).toBe(false);
    const pa = field(r, 'pendingAction') as { status: string; payload: unknown };
    expect(pa.status).toBe('pending');
    // "As-is": the drafted payload is enqueued unchanged.
    expect(pa.payload).toEqual({ patch: {} });
  });

  it('a reschedule that already names a new time does not clarify', async () => {
    let suspendCalled = false;
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-resched4' }) },
      inputs: {
        kind: 'calendar.reschedule',
        draft: 'x',
        payload: { eventId: 'evt9', patch: { start: { dateTime: '2026-07-02T10:00:00', timeZone: 'UTC' } } },
      },
      suspend: async () => {
        suspendCalled = true;
        return {};
      },
    };
    const r = await enqueueAction(ctx);
    expect(suspendCalled).toBe(false);
    const pa = field(r, 'pendingAction') as { payload: { patch?: { start?: { dateTime?: string } } } };
    expect(pa.payload.patch?.start?.dateTime).toBe('2026-07-02T10:00:00');
  });

  it('an unusable resumed date fails fast — no no-op reschedule is enqueued', async () => {
    const ctx = {
      features: { assistant: buildAssistantSurface({ tenantId: 't-resched5' }) },
      inputs: { kind: 'calendar.reschedule', draft: 'x', payload: { eventId: 'evt5', patch: {} } },
      suspend: async () => answers({ date: 'not-a-date', time: '14:00', durationMinutes: '60' }),
    };
    await expect(enqueueAction(ctx)).rejects.toMatchObject({
      code: 'validation_error',
      message: 'enqueue-action: calendar.reschedule still needs a new time after clarification',
    });
    expect((await listPendingActions('t-resched5')).length).toBe(0);
  });
});
