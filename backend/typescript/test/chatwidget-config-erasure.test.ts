/**
 * ADR 0464 — `chatwidget:config`, the last ACTOR_ATTRIBUTED_DEBT entry (user
 * decision 2026-12-01: re-attribute, keep the widget).
 *
 * Widgets are provisioned through the real service by alice and bob in one
 * tenant, and by alice in a second tenant. Then the real fan-out runs:
 * `exportSubject` before, `eraseSubject` with the RAW key over a `user:`-stored
 * creator, and `exportSubject` after.
 *
 * Red when:
 *  - alice's widget keeps her id;
 *  - the widget stops serving (its token no longer resolves, or it is disabled
 *    or changed);
 *  - bob's widget or the other tenant's widget is touched;
 *  - the export misses alice's widget, or leaks the embed token.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { exportSubject } from '../src/host/subjectExport.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';
import { exportChatWidgetConfigSubject, getWidget, provisionWidget, resolveWidgetByToken } from '../src/features/chat-widget/widgetService.js';

const T = 'org:cw-erase';
const T2 = 'org:cw-erase-other';
const input = { agentId: 'agent-1', allowedDomains: ['acme.com'], businessName: 'Acme' };

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-cw-erase-')) });
  initHostExtPersistence(await openStorage('memory://'));
});

describe('chatwidget:config — the creator is re-attributed and the widget keeps serving', () => {
  it('erases alice in one tenant only, keeps every widget live, and exports without the token', async () => {
    const mine = await provisionWidget(T, 'o1', 'user:alice', input);
    const bobs = await provisionWidget(T, 'o1', 'user:bob', input);
    const other = await provisionWidget(T2, 'o1', 'user:alice', input);

    const sectionsOf = async (): Promise<Record<string, unknown>[]> =>
      (await exportSubject(T, 'alice')).parts.flatMap((p) => (p.sections.chatWidgetsCreated ?? []) as Record<string, unknown>[]);
    const before = await sectionsOf();
    expect(before, 'the export lists the widget alice created').toEqual([
      expect.objectContaining({ widgetId: mine.widgetId, orgId: 'o1', agentId: 'agent-1', businessName: 'Acme', createdBy: 'user:alice' }),
    ]);
    expect(JSON.stringify(before), 'the embed token is a live credential and is never exported').not.toContain(mine.token);
    // The export seam's scrubSecrets also drops a field NAMED `token`; the exporter's
    // own projection must not rely on that second line.
    expect(JSON.stringify(await exportChatWidgetConfigSubject(T, 'alice')), 'the projection itself leaves the token out').not.toContain(mine.token);

    // Only this feature is booted, so the manifest's other erasers read "never
    // registered"; what matters is that nothing that DID run failed.
    const ran = (o: Awaited<ReturnType<typeof eraseSubject>>): string[] => o.failedFeatures.filter((f) => !f.endsWith('(never registered)'));
    const out = await eraseSubject(T, 'alice');
    expect(ran(out), JSON.stringify(out.failedFeatures)).toEqual([]);
    expect(out.rowsTouched, 'exactly alice\'s widget').toBe(1);

    const after = await getWidget(T, 'o1', mine.widgetId);
    expect(after, 'the widget is kept and only its creator changes').toEqual({ ...mine, createdBy: ERASED_USER_REF });
    expect((await resolveWidgetByToken(mine.token))?.widgetId, 'the embed still resolves').toBe(mine.widgetId);
    expect(await getWidget(T, 'o1', bobs.widgetId), 'another member is untouched').toEqual(bobs);
    expect(await getWidget(T2, 'o1', other.widgetId), 'another tenant is untouched').toEqual(other);
    expect(await sectionsOf(), 'nothing names alice afterwards').toEqual([]);

    const again = await eraseSubject(T, 'alice');
    expect(ran(again)).toEqual([]);
    expect(again.rowsTouched, 'nothing left to rewrite').toBe(0);
    expect(await getWidget(T, 'o1', mine.widgetId), 'idempotent').toEqual({ ...mine, createdBy: ERASED_USER_REF });
  });
});
