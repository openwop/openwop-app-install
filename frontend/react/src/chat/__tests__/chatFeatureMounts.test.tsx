/**
 * Core-shrink Wave 2 (ADR 1241) — the chat surface's `chatMounts` slot. A
 * feature-contributed mount renders only while its feature is visible (toggle
 * resolved ON) AND not plan-locked, and UNMOUNTS when its feature turns off, so its
 * effect cleanup runs (that is how a mount's slash commands go away). Another
 * feature's mount is unaffected. The mounts are stubs: this pins the HOST's contract.
 *
 * Sabotage-witnessed: render every mount without the visibility filter → the "off"
 * case reds; drop the `!locked(...)` half → the "locked" case reds; drop the reader's
 * `chatMounts` read → the loader case reds; drop the slot from `ChatTab.tsx` → the
 * source case reds.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { useEffect } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const access = vi.hoisted(() => ({ off: new Set<string>(), locked: new Set<string>() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<typeof import('../../featureToggles/FeatureAccessContext.js')>()),
  useFeatureVisible: () => (id?: string) => !id || !access.off.has(id),
  useFeatureLocked: () => (id?: string) => !!id && !access.off.has(id) && access.locked.has(id),
}));

const { ChatFeatureMounts } = await import('../ChatFeatureMounts.js');
const { featureChatMounts, loadFeatureExtensions } = await import('../../features/featureExtensions.js');

const torn: string[] = [];
function Stub({ name }: { name: string }): JSX.Element {
  useEffect(() => () => { torn.push(name); }, [name]);
  return <span>{name}</span>;
}
const MOUNTS = [
  { featureId: 'stub-a', id: 'cmds', render: () => <Stub name="Stub A" /> },
  { featureId: 'stub-b', id: 'other', render: () => <Stub name="Stub B" /> },
];

afterEach(() => { cleanup(); access.off.clear(); access.locked.clear(); torn.length = 0; });

describe('chat feature mounts (chatMounts slot)', () => {
  it('mounts every contribution whose feature is on and entitled', async () => {
    render(<ChatFeatureMounts mounts={MOUNTS} />);
    expect(await screen.findByText('Stub A')).toBeTruthy();
    expect(screen.getByText('Stub B')).toBeTruthy();
  });

  it('skips a mount while its feature is off; another feature keeps its mount', async () => {
    access.off.add('stub-a');
    render(<ChatFeatureMounts mounts={MOUNTS} />);
    expect(await screen.findByText('Stub B')).toBeTruthy();
    expect(screen.queryByText('Stub A')).toBeNull();
  });

  it('skips a mount while its feature is plan-locked (on, not entitled)', async () => {
    access.locked.add('stub-a');
    render(<ChatFeatureMounts mounts={MOUNTS} />);
    expect(await screen.findByText('Stub B')).toBeTruthy();
    expect(screen.queryByText('Stub A')).toBeNull();
  });

  it('unmounts (runs the cleanup) when its feature turns off', async () => {
    const view = render(<ChatFeatureMounts mounts={MOUNTS} />);
    expect(await screen.findByText('Stub A')).toBeTruthy();
    access.off.add('stub-a');
    view.rerender(<ChatFeatureMounts mounts={[...MOUNTS]} />);
    expect(screen.queryByText('Stub A')).toBeNull();
    expect(torn).toEqual(['Stub A']);
  });

  it('the registry reader tags each declared mount with its owning feature, in registry order', async () => {
    const loaded = await loadFeatureExtensions([
      { id: 'f1', routes: [], lazyExtensions: async () => ({ chatMounts: [{ id: 'x', render: () => null }] }) },
      { id: 'f2', routes: [] },
      { id: 'f3', routes: [], lazyExtensions: async () => ({ chatMounts: [{ id: 'y', render: () => null }] }) },
    ]);
    expect(featureChatMounts(loaded).map((m) => `${m.featureId}:${m.id}`)).toEqual(['f1:x', 'f3:y']);
  });

  it('the chat renders the slot in both shells', () => {
    const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'ChatTab.tsx'), 'utf8');
    expect(src.match(/<ChatFeatureMounts\s*\/>/g)?.length).toBe(2);
  });
});
