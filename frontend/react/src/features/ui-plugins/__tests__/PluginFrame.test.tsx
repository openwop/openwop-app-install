/**
 * PluginFrame loader boundary (ADR 0300, RFC 0117/0119). Asserts the load-bearing
 * client-side guarantees without a real iframe:
 *  - the sandbox tokens carry allow-scripts but NOT allow-same-origin (opaque origin),
 *  - the plugin is mounted ONLY by `src` from the host's frame document (ADR 0840),
 *    never an `srcdoc`: the policy it runs under is the header the suite reads,
 *  - the plugin-scoped allowlist forwards a DECLARED method but rejects an undeclared
 *    one with method_not_allowed BEFORE the host seam is ever contacted.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor, fireEvent, act, screen } from '@testing-library/react';
import { PluginFrame, PLUGIN_SANDBOX, makePluginMessageHandler, localArtifactResponder } from '../PluginFrame.js';
import { approvedViewerFor, isApprovedViewerType, primeArtifactViewers, resetArtifactViewers } from '../artifactViewerIndex.js';
import { PluginArtifactRenderer } from '../PluginArtifactRenderer.js';
import type { ArtifactProjection } from '../../../chat/artifacts/artifactClient.js';
import { frameUrl } from '../pluginClient.js';
import type { ServedPlugin } from '../pluginClient.js';
import { resolveColorScheme, themeChangedEvent, themeTokensEvent, readThemeTokens, isSafeColor, isSafeLength, THEME_TOKEN_ROLES, THEME_TOKENS_EVENT } from '../pluginTheme.js';

const VIEWER: ServedPlugin = {
  packName: 'community.openwop.artifact-viewer',
  packVersion: '1.0.0',
  pluginId: 'artifact-viewer',
  surface: 'artifact-viewer',
  hostApi: ['artifact.read'],
  entryPath: '/host/openwop-app/ui-plugin/packs/community.openwop.artifact-viewer/plugins/artifact-viewer/entry',
  framePath: '/host/ui-plugins/community.openwop.artifact-viewer/artifact-viewer/frame',
  rpcPath: '/host/ui-plugins/community.openwop.artifact-viewer/artifact-viewer/rpc',
};

const req = (id: number, method: string, params?: unknown) =>
  ({ openwop: 'ui-plugin/1', id, type: 'request' as const, method, params });

describe('PluginFrame isolation primitives', () => {
  it('sandbox is allow-scripts WITHOUT allow-same-origin (opaque origin)', () => {
    expect(PLUGIN_SANDBOX).toContain('allow-scripts');
    expect(PLUGIN_SANDBOX).not.toContain('allow-same-origin');
  });

  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('mounts the host frame document by src, sandboxed, and never by srcdoc (ADR 0840, RFC 0238 §B.5)', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<p>ok</p>', { status: 200 })));
    const { container } = render(<PluginFrame plugin={VIEWER} artifactId="a1" title="t" loadingLabel="loading" errorLabel="failed" />);
    await waitFor(() => { expect(container.querySelector('iframe')).not.toBeNull(); });
    const frame = container.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe(frameUrl(VIEWER));
    expect(frame.getAttribute('sandbox')).toBe(PLUGIN_SANDBOX);
    expect(frame.hasAttribute('srcdoc'), 'an srcdoc mount would run under a policy no HTTP observer sees').toBe(false);
  });
});

describe('PluginFrame host.announce (RFC 0130)', () => {
  const PREVIEW: ServedPlugin = {
    packName: 'community.openwop.checklist-preview',
    packVersion: '1.0.0',
    pluginId: 'checklist-preview',
    surface: 'canvas-preview',
    canvasTypes: ['canvas.checklist'],
    hostApi: ['artifact.read', 'host.announce'],
    entryPath: '/host/openwop-app/ui-plugin/packs/community.openwop.checklist-preview/plugins/checklist-preview/entry',
    framePath: '/host/ui-plugins/community.openwop.checklist-preview/checklist-preview/frame',
    rpcPath: '/host/ui-plugins/community.openwop.checklist-preview/checklist-preview/rpc',
  };

  it('handles host.announce FRAME-LOCALLY (never contacts the host seam), length-capped', async () => {
    const posts: unknown[] = [];
    const forward = vi.fn();
    const announced: Array<[string, string]> = [];
    const handle = makePluginMessageHandler(PREVIEW, (m) => posts.push(m), forward, (msg, pol) => announced.push([msg, pol]));

    await handle(req(3, 'host.announce', { message: 'x'.repeat(500), politeness: 'assertive' }));

    expect(forward).not.toHaveBeenCalled(); // live-region relay is a page concern
    expect(announced).toHaveLength(1);
    expect(announced[0]![0]).toHaveLength(400); // hosts MUST length-cap (RFC 0130)
    expect(announced[0]![1]).toBe('assertive');
    expect(posts[0]).toMatchObject({ id: 3, ok: true, result: {} });
  });

  it('still sits behind the declared-hostApi gate', async () => {
    const posts: unknown[] = [];
    const announced: string[] = [];
    const handle = makePluginMessageHandler(VIEWER, (m) => posts.push(m), vi.fn(), (msg) => announced.push(msg));

    await handle(req(4, 'host.announce', { message: 'hi' }));

    expect(announced).toHaveLength(0); // VIEWER never declared host.announce
    expect(posts[0]).toMatchObject({ id: 4, ok: false, error: { code: 'method_not_allowed' } });
  });

  it('rejects a non-string message without announcing', async () => {
    const posts: unknown[] = [];
    const announced: string[] = [];
    const handle = makePluginMessageHandler(PREVIEW, (m) => posts.push(m), vi.fn(), (msg) => announced.push(msg));

    await handle(req(5, 'host.announce', { message: 42 }));

    expect(announced).toHaveLength(0);
    expect(posts[0]).toMatchObject({ id: 5, ok: false, error: { code: 'handler_error' } });
  });
});

describe('PluginFrame allowlist bridge', () => {
  it('forwards a DECLARED method to the host seam and posts the response', async () => {
    const posts: unknown[] = [];
    const forward = vi.fn().mockResolvedValue({ openwop: 'ui-plugin/1', id: 7, type: 'response', ok: true, result: { version: '1' } });
    const handle = makePluginMessageHandler(VIEWER, (m) => posts.push(m), forward);

    await handle(req(7, 'artifact.read', { artifactId: 'a' }));

    expect(forward).toHaveBeenCalledOnce();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ id: 7, ok: true });
  });

  it('rejects an UNDECLARED method with method_not_allowed and never contacts the host', async () => {
    const posts: Array<Record<string, unknown>> = [];
    const forward = vi.fn();
    const handle = makePluginMessageHandler(VIEWER, (m) => posts.push(m as Record<string, unknown>), forward);

    await handle(req(8, 'artifact.write', { artifactId: 'a', payload: {}, version: '1' }));

    expect(forward).not.toHaveBeenCalled();
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ id: 8, ok: false, error: { code: 'method_not_allowed' } });
  });

  it('ignores anything that is not a ui-plugin/1 request', async () => {
    const posts: unknown[] = [];
    const forward = vi.fn();
    const handle = makePluginMessageHandler(VIEWER, (m) => posts.push(m), forward);

    await handle({ openwop: 'something-else', id: 1, type: 'request', method: 'artifact.read' });
    await handle({ openwop: 'ui-plugin/1', type: 'event', event: 'plugin.ready' });

    expect(forward).not.toHaveBeenCalled();
    expect(posts).toHaveLength(0);
  });
});

// ── Folded from src/features/ui-plugins/__tests__/pluginTheme.test.tsx (test-file cap) ──
{
/**
 * RFC 0117 §3 `host.themeChanged` from PluginFrame (ADR 1267). Why this exists: the
 * sandboxed pack pages cannot see the app's CSS, so without this event they draw in
 * the OS scheme while the user picked the other one. The core payload is exactly
 * `{ theme }` — a wider payload would be a wire change needing an RFC — so the
 * tests pin the shape, the moments it is sent, and that a theme switch re-sends it.
 * The brand roles ride in the host extension `x-openwop-app.themeTokens`, sent right
 * after; the tests pin that only listed roles with filtered values ever cross.
 */

const VIEWER: ServedPlugin = {
  packName: 'community.openwop.artifact-viewer',
  packVersion: '1.0.0',
  pluginId: 'artifact-viewer',
  surface: 'artifact-viewer',
  hostApi: ['artifact.read'],
  entryPath: '/host/openwop-app/ui-plugin/packs/community.openwop.artifact-viewer/plugins/artifact-viewer/entry',
  framePath: '/host/ui-plugins/community.openwop.artifact-viewer/artifact-viewer/frame',
  rpcPath: '/host/ui-plugins/community.openwop.artifact-viewer/artifact-viewer/rpc',
};

const root = (classes: string[], theme?: string) => ({
  classList: { contains: (t: string) => classes.includes(t) },
  dataset: theme === undefined ? {} : { theme },
});

describe('resolveColorScheme', () => {
  it('the theme class on <html> wins over the system preference', () => {
    expect(resolveColorScheme(root(['theme-dark']), () => false)).toBe('dark');
    expect(resolveColorScheme(root(['theme-light']), () => true)).toBe('light');
  });
  it('with no class, the system preference decides', () => {
    expect(resolveColorScheme(root([]), () => true)).toBe('dark');
    expect(resolveColorScheme(root([]), () => false)).toBe('light');
  });
  it('honours data-theme for an embedder that sets it', () => {
    expect(resolveColorScheme(root([], 'dark'), () => false)).toBe('dark');
  });
});

describe('PluginFrame posts host.themeChanged', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    document.documentElement.classList.remove('theme-dark', 'theme-light');
  });

  async function mount() {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<p>ok</p>', { status: 200 })));
    const view = render(<PluginFrame plugin={VIEWER} artifactId="a1" title="t" loadingLabel="loading" errorLabel="failed" />);
    await waitFor(() => { expect(view.container.querySelector('iframe')).not.toBeNull(); });
    const frame = view.container.querySelector('iframe')!;
    const posted: unknown[] = [];
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => { posted.push(msg); });
    const themes = () => posted.filter((m) => (m as { event?: string }).event === 'host.themeChanged');
    return { frame, posted, themes };
  }

  it('carries exactly { theme } in the RFC 0117 envelope — no token map', () => {
    expect(themeChangedEvent('dark')).toEqual({ openwop: 'ui-plugin/1', type: 'event', event: 'host.themeChanged', data: { theme: 'dark' } });
  });

  it('sends the current mode when the frame loads', async () => {
    document.documentElement.classList.add('theme-dark');
    const { frame, themes } = await mount();
    fireEvent.load(frame);
    expect(themes().at(-1)).toEqual(themeChangedEvent('dark'));
  });

  it('sends it right after host.init when the plugin announces readiness', async () => {
    document.documentElement.classList.add('theme-light');
    const { frame, posted } = await mount();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: frame.contentWindow, data: { openwop: 'ui-plugin/1', type: 'event', event: 'plugin.ready' } }));
    });
    const events = posted.map((m) => (m as { event?: string }).event);
    expect(events).toEqual(['host.init', 'host.themeChanged', THEME_TOKENS_EVENT]);
    expect(posted[1]).toEqual(themeChangedEvent('light'));
  });

  it('re-sends when the user switches theme while the frame is mounted', async () => {
    document.documentElement.classList.add('theme-light');
    const { themes } = await mount();
    act(() => { document.documentElement.classList.replace('theme-light', 'theme-dark'); });
    await waitFor(() => { expect(themes().at(-1)).toEqual(themeChangedEvent('dark')); });
  });

  it('a readiness event from another window gets nothing', async () => {
    const { posted } = await mount();
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: window, data: { openwop: 'ui-plugin/1', type: 'event', event: 'plugin.ready' } }));
    });
    expect(posted).toEqual([]);
  });
});

describe('x-openwop-app.themeTokens (host extension, ADR 1267)', () => {
  afterEach(() => { document.documentElement.removeAttribute('style'); });

  it('is host-namespaced, never the core event', () => {
    const ev = themeTokensEvent('light', { primary: '#123456' });
    expect(ev.event).toBe('x-openwop-app.themeTokens');
    expect(ev).toEqual({ openwop: 'ui-plugin/1', type: 'event', event: 'x-openwop-app.themeTokens', data: { theme: 'light', tokens: { primary: '#123456' } } });
  });

  it('the colour filter takes concrete colours and refuses anything that loads or nests', () => {
    for (const ok of ['#fff', '#1a2b3c80', 'rgb(1, 2, 3)', 'rgba(0, 0, 0, 0.07)', 'oklch(0.46 0.15 40)', 'oklab(0.5 0.01 0.02 / 0.08)', 'color(srgb 0.1 0.2 0.3)']) {
      expect(isSafeColor(ok), ok).toBe(true);
    }
    for (const bad of ['url(https://x.test/a.png)', 'red; background: url(x)', 'v' + 'ar(--secret)' /* split so the token gate does not read it as a reference */, 'rgb(1,2,3)) url(x', 'image-set("a.png" 1x)', 'expression(alert(1))', '']) {
      expect(isSafeColor(bad), bad).toBe(false);
    }
  });

  it('the shape filter takes plain lengths only', () => {
    expect(isSafeLength('8px')).toBe(true);
    expect(isSafeLength('0.75rem')).toBe(true);
    expect(isSafeLength('calc(8px + 1px)')).toBe(false);
    expect(isSafeLength('8px; color: red')).toBe(false);
  });

  it('reads only the listed roles from the document and drops values the filter refuses', () => {
    const root = document.documentElement;
    root.style.setProperty('--app-shape-sm', '8px');
    root.style.setProperty('--app-shape-md', 'calc(1px + url(x))');
    root.style.setProperty('--some-other-token', '4px');
    const tokens = readThemeTokens(document);
    const allowed = new Set([...Object.keys(THEME_TOKEN_ROLES.colors), ...Object.keys(THEME_TOKEN_ROLES.shapes)]);
    for (const k of Object.keys(tokens)) expect(allowed.has(k), k).toBe(true);
    expect(tokens['shape-sm']).toBe('8px');
    expect(tokens['shape-md']).toBeUndefined();
  });
});
}

// ADR 1251 — an approved artifact-viewer plugin in the chat workbench. The frame reads
// only the artifact the chat already shows, answered in the page, and no request for it
// reaches the host. With no approved viewer the artifact shows as its text.
describe('ADR 1251 — artifact viewer in chat', () => {
  const TYPE = 'community.openflow3d.canvas.twin3d';
  const TWIN: ServedPlugin = {
    packName: 'vendor.openwop.openflow3d-twin3d-viewer',
    packVersion: '0.1.0',
    pluginId: 'twin3d-viewer',
    surface: 'artifact-viewer',
    hostApi: ['artifact.read'],
    artifactTypes: [TYPE],
    entryPath: '/x/entry',
    framePath: '/host/ui-plugins/vendor.openwop.openflow3d-twin3d-viewer/twin3d-viewer/frame',
    rpcPath: '/host/ui-plugins/vendor.openwop.openflow3d-twin3d-viewer/twin3d-viewer/rpc',
  };
  const req = (id: number, method: string, params?: unknown) => ({ openwop: 'ui-plugin/1', id, type: 'request' as const, method, params });
  const ARTIFACT = { artifactId: 'art-1', artifactTypeId: TYPE, title: 'Line 4', latestRevisionId: 'rev-2' } as ArtifactProjection;
  const SCENARIO = { version: 1, nodes: [{ type: 'source', id: 'in' }] };

  afterEach(() => { cleanup(); vi.unstubAllGlobals(); resetArtifactViewers(); });

  describe('localArtifactResponder', () => {
    const respond = localArtifactResponder('art-1', { payload: SCENARIO, version: 'rev-2' });
    it('answers a read of the shown artifact with its payload', async () => {
      expect(await respond(req(1, 'artifact.read', { artifactId: 'art-1' }))).toMatchObject({ id: 1, ok: true, result: { payload: SCENARIO, version: 'rev-2' } });
    });
    it('refuses any other artifact as not found, and every other method', async () => {
      expect(await respond(req(2, 'artifact.read', { artifactId: 'someone-elses' }))).toMatchObject({ id: 2, ok: false, error: { code: 'artifact_not_found' } });
      expect(await respond(req(3, 'artifact.write', { artifactId: 'art-1', payload: {} }))).toMatchObject({ id: 3, ok: false, error: { code: 'method_not_allowed' } });
    });
    it('still sits behind the declared-hostApi gate', async () => {
      const posted: unknown[] = [];
      const forward = vi.fn(respond);
      await makePluginMessageHandler(TWIN, (m) => posted.push(m), forward)(req(4, 'artifact.write', {}));
      expect(forward).not.toHaveBeenCalled();
      expect(posted[0]).toMatchObject({ ok: false, error: { code: 'method_not_allowed' } });
    });
  });

  describe('PluginFrame with a local artifact', () => {
    it('answers the frame in the page: the only request is the frame document', async () => {
      const fetchSpy = vi.fn(() => Promise.resolve(new Response('<p>ok</p>', { status: 200 })));
      vi.stubGlobal('fetch', fetchSpy);
      const { container } = render(<PluginFrame plugin={TWIN} artifactId="art-1" title="t" loadingLabel="l" errorLabel="e" localArtifact={{ payload: SCENARIO, version: 'rev-2' }} />);
      const iframe = await waitFor(() => { const f = container.querySelector('iframe'); if (!f) throw new Error('no frame'); return f; });
      const win = iframe.contentWindow!;
      const posted: unknown[] = [];
      vi.spyOn(win, 'postMessage').mockImplementation((m: unknown) => { posted.push(m); });
      await act(async () => { window.dispatchEvent(new MessageEvent('message', { data: req(7, 'artifact.read', { artifactId: 'art-1' }), source: win })); });
      await waitFor(() => expect(posted).toContainEqual(expect.objectContaining({ id: 7, ok: true, result: { payload: SCENARIO, version: 'rev-2' } })));
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toContain('/frame');
    });
  });

  describe('artifactViewerIndex', () => {
    it('maps only artifact-viewer plugins that hold artifact.read, by their approved types', async () => {
      const noRead: ServedPlugin = { ...TWIN, pluginId: 'no-read', hostApi: [], artifactTypes: ['community.x.no-read'] };
      const route: ServedPlugin = { ...TWIN, pluginId: 'route', surface: 'route', artifactTypes: ['community.x.route'] };
      await primeArtifactViewers(() => Promise.resolve({ plugins: [noRead, route, TWIN] }));
      expect(isApprovedViewerType(TYPE)).toBe(true);
      expect(approvedViewerFor(TYPE)?.pluginId).toBe('twin3d-viewer');
      expect(isApprovedViewerType('community.x.no-read')).toBe(false);
      expect(isApprovedViewerType('community.x.route')).toBe(false);
    });
    it('a list that cannot load leaves nothing approved', async () => {
      await primeArtifactViewers(() => Promise.reject(new Error('403')));
      expect(isApprovedViewerType(TYPE)).toBe(false);
    });
  });

  describe('PluginArtifactRenderer', () => {
    it('with no approved viewer, shows the artifact as its text', async () => {
      const { artifactTypes: _approved, ...unlisted } = TWIN;
      await primeArtifactViewers(() => Promise.resolve({ plugins: [unlisted] }));
      const { container } = render(<PluginArtifactRenderer artifact={ARTIFACT} content={JSON.stringify(SCENARIO)} />);
      await waitFor(() => expect(container.querySelector('pre code')?.textContent).toBe(JSON.stringify(SCENARIO)));
      expect(container.querySelector('iframe')).toBeNull();
    });
    it('with an approved viewer, mounts it sandboxed; content that is not JSON gets a notice instead', async () => {
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('<p>ok</p>', { status: 200 })));
      await primeArtifactViewers(() => Promise.resolve({ plugins: [TWIN] }));
      const { container, rerender } = render(<PluginArtifactRenderer artifact={ARTIFACT} content={JSON.stringify(SCENARIO)} />);
      await waitFor(() => expect(container.querySelector('iframe')).not.toBeNull());
      expect(container.querySelector('iframe')!.getAttribute('sandbox')).not.toContain('allow-same-origin');
      rerender(<PluginArtifactRenderer artifact={ARTIFACT} content="not json {" />);
      expect(await screen.findByText(/not valid JSON/)).toBeTruthy();
    });
  });
});
