/** grade-ux (workflow delete 409s): every refusal reason gets a message an
 * operator can act on. `workflow_referenced` offers Archive, its only way out,
 * and names no tenant (whoever's run holds the definition, one bit, ADR 0369);
 * a schedule or a live editing room is never answered with "try again".
 * Breaks if: the Archive action is lost, a non-retryable refusal falls back to
 * deleteFailed, or the copy stops naming the workflow. */
import { describe, expect, it } from 'vitest';
import i18n from '../../i18n/index.js';
import { deleteRefusal } from '../WorkflowsDashboard.js';

const t = (key: string, opts: Record<string, unknown>): string => i18n.t(`builder:${key}`, opts);

describe('workflow delete refusals', () => {
  it('maps each server reason to an actionable message; only a referenced workflow offers Archive', async () => {
    await i18n.loadNamespaces('builder');
    const ref = deleteRefusal('workflow_referenced', 'Weekly digest', t);
    expect(ref.archive).toBe(true);
    expect(ref.message).toBe('“Weekly digest” has run history that depends on it, so it can’t be deleted. Archive it to hide it.');
    expect(ref.message).not.toMatch(/tenant|workspace|another/i);
    expect(deleteRefusal('workflow_scheduled', 'Weekly digest', t)).toEqual({ archive: false, message: 'A schedule runs “Weekly digest”. Delete the schedule first, or archive the workflow.' });
    expect(deleteRefusal('workflow_room_live', 'Weekly digest', t)).toEqual({ archive: false, message: 'Someone is editing “Weekly digest” right now. Delete it after everyone leaves.' });
    for (const r of ['workflow_scheduled', 'workflow_room_live']) expect(deleteRefusal(r, 'x', t).message).not.toMatch(/try again/i);
    expect(deleteRefusal(undefined, 'Weekly digest', t).message).toMatch(/Try again/);
  });
});
