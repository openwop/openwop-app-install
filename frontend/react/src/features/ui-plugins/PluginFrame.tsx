/**
 * PluginFrame — the front-end LOADER boundary for RFC 0117/0119 front-end plugin
 * packs (ADR 0300). SECURITY-CRITICAL: mounts a DOWNLOADED, untrusted plugin
 * `entry` bundle and drives it over the ui-plugin/1 host-RPC channel.
 *
 * Isolation (mirrors chat/artifacts/SandboxedArtifactFrame, reviewed via /architect):
 *  - `sandbox="allow-scripts"` WITHOUT `allow-same-origin` → the framed document has
 *    an OPAQUE/null origin (`frontend-plugin-isolation`): it cannot read the parent
 *    DOM, cookies, or storage, nor make credentialed same-origin requests. This is
 *    the host's advertised `cross-origin-iframe` mechanism (RFC 0119) — the same
 *    value `/ui-plugin/packs` reports, so advertise and apply can't drift.
 *  - The plugin is mounted ONLY by `src` from the host's RFC 0238 frame document
 *    (ADR 0840), whose Content-Security-Policy HEADER carries the same `sandbox` plus
 *    the deny-egress policy (`default-src 'none'`, no `connect-src` →
 *    `frontend-plugin-egress`). It used to be an `srcdoc` with a `<meta>` policy,
 *    which no HTTP observer could see. That policy blocks the plugin's requests; it
 *    does NOT stop the frame navigating itself, a meta refresh or WebRTC (ADR 1021,
 *    measured in `e2e/plugin-frame-egress.spec.ts`), so a plugin can send what it
 *    reads to a server it chooses. The page a navigation loads keeps this frame's
 *    `contentWindow`, so it passes the `ev.source` check below; ADR 1021 measured
 *    why counting the frame's loads cannot close that (D5).
 *  - The plugin talks to the host ONLY through ui-plugin/1 postMessage. Every inbound
 *    request is checked against the plugin's DECLARED `hostApi` (its closed allowlist,
 *    `frontend-plugin-rpc-allowlist`) BEFORE it is forwarded to the canonical host
 *    seam — an undeclared method is answered `method_not_allowed`, never executed.
 *  - No credential-bearing method exists in the host allowlist
 *    (`frontend-plugin-no-byok`) — the plugin can never read BYOK material.
 *
 * The loader is a thin bridge: it NEVER dispatches host logic itself — it forwards
 * allowed requests to the plugin's own `POST /host/ui-plugins/{pack}/{plugin}/rpc`
 * (ADR 0840: the host enforces the plugin's declared hostApi AND its own, tenant
 * isolation and canvas concurrency) and posts the response back into the frame. The
 * check below is the first of two, not the only one.
 *
 * @see docs/adr/0300-frontend-plugin-loader-rfc-0117-0119.md
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { callHostRpc, frameUrl, type ServedPlugin } from './pluginClient.js';
import { PLUGIN_SANDBOX } from './pluginSandbox.js';
import { UI_PLUGIN_PROTOCOL, themeMessages, useAppColorScheme } from './pluginTheme.js';

export { PLUGIN_SANDBOX };

interface UiPluginRequest {
  openwop: typeof UI_PLUGIN_PROTOCOL;
  id: number;
  type: 'request';
  method: string;
  params?: unknown;
}
function isRequest(m: unknown): m is UiPluginRequest {
  if (!m || typeof m !== 'object') return false;
  const r = m as Record<string, unknown>;
  return r.openwop === UI_PLUGIN_PROTOCOL && r.type === 'request' && typeof r.id === 'number' && typeof r.method === 'string';
}

interface Props {
  plugin: ServedPlugin;
  /** The artifact the viewer reads over ui-plugin/1 (host.init payload). */
  artifactId: string;
  title: string;
  /** Localized status copy (the feature owns its i18n; passed from the page's `t`). */
  loadingLabel: string;
  errorLabel: string;
  /** RFC 0130 (canvas-preview): the live edited document. A change posts a
   *  `host.documentChanged` event into the frame. */
  docContent?: string;
  /** RFC 0130 (canvas-preview): the editor selection. A change posts a
   *  `host.selectionChanged` event (advisory highlighting only). */
  selection?: unknown;
  /** RFC 0130: relay for plugin `host.announce` requests — the host page's
   *  accessibility live region (the sandbox is invisible to page-level AT). */
  onAnnounce?: (message: string, politeness: 'polite' | 'assertive') => void;
  /** ADR 1251 — a viewer in the chat workbench reads the ONE artifact the chat is already
   *  showing, from the content it already holds: `artifact.read` for `artifactId` is
   *  answered here, any other id is `artifact_not_found`, and no request reaches the
   *  host (so a plugin can never read past what the user is looking at). */
  localArtifact?: { payload: unknown; version: string };
}

/** RFC 0130: hosts MUST length-cap announce text (SHOULD ≤ 400 chars, truncating). */
const ANNOUNCE_MAX_CHARS = 400;
/** RFC 0130: hosts SHOULD rate-limit announces — excess is refused with an
 *  ordinary error response on the existing channel (no new error code). */
const ANNOUNCE_MIN_INTERVAL_MS = 1000;

/** Build the message handler for one mounted plugin. Exported for unit tests so the
 *  allowlist + forward-vs-reject decision is verified without a real iframe.
 *  `host.announce` (RFC 0130) is handled FRAME-LOCALLY: the live-region relay is a
 *  page concern, so it never round-trips the backend seam — but it still sits
 *  behind the plugin's declared-hostApi gate like every other method. */
export function makePluginMessageHandler(
  plugin: ServedPlugin,
  post: (msg: unknown) => void,
  forward: (message: unknown) => Promise<unknown> = (message) => callHostRpc(plugin, message),
  onAnnounce?: (message: string, politeness: 'polite' | 'assertive') => void,
  // The rate-limit clock OUTLIVES handler recreation (a re-render re-creates
  // the handler; a fresh clock would reset the limiter — grade pass GC-CV-3).
  announceClock: { last: number } = { last: 0 },
): (data: unknown) => Promise<void> {
  const allow = new Set<string>(plugin.hostApi);
  return async (data: unknown): Promise<void> => {
    if (!isRequest(data)) return; // RFC 0117 §5: ignore anything not a ui-plugin/1 request
    if (!allow.has(data.method)) {
      // Plugin-scoped allowlist gate (frontend-plugin-rpc-allowlist) — reject BEFORE
      // the host is ever contacted; an undeclared method is never executed.
      post({ openwop: UI_PLUGIN_PROTOCOL, id: data.id, type: 'response', ok: false, error: { code: 'method_not_allowed', message: `method '${data.method}' is not in this plugin's hostApi` } });
      return;
    }
    if (data.method === 'host.announce') {
      const p = (data.params ?? {}) as Record<string, unknown>;
      if (typeof p.message !== 'string') {
        post({ openwop: UI_PLUGIN_PROTOCOL, id: data.id, type: 'response', ok: false, error: { code: 'handler_error', message: "'message' must be a string" } });
        return;
      }
      const now = Date.now();
      if (now - announceClock.last < ANNOUNCE_MIN_INTERVAL_MS) {
        post({ openwop: UI_PLUGIN_PROTOCOL, id: data.id, type: 'response', ok: false, error: { code: 'handler_error', message: 'rate limited' } });
        return;
      }
      announceClock.last = now;
      const politeness = p.politeness === 'assertive' ? 'assertive' : 'polite';
      onAnnounce?.(p.message.slice(0, ANNOUNCE_MAX_CHARS), politeness);
      post({ openwop: UI_PLUGIN_PROTOCOL, id: data.id, type: 'response', ok: true, result: {} });
      return;
    }
    const response = await forward(data);
    post(response);
  };
}

/** ADR 1251 — answer a viewer's requests from the artifact the chat already shows. Only
 *  `artifact.read` of that one id succeeds; the declared-hostApi gate runs before this
 *  (`makePluginMessageHandler`), and nothing here contacts the host. */
export function localArtifactResponder(artifactId: string, artifact: { payload: unknown; version: string }): (message: unknown) => Promise<unknown> {
  return async (message: unknown) => {
    const m = message as UiPluginRequest;
    const p = (m.params ?? {}) as Record<string, unknown>;
    if (m.method === 'artifact.read') {
      if (p.artifactId !== artifactId) {
        return { openwop: UI_PLUGIN_PROTOCOL, id: m.id, type: 'response', ok: false, error: { code: 'artifact_not_found', message: `artifact '${String(p.artifactId)}' not found` } };
      }
      return { openwop: UI_PLUGIN_PROTOCOL, id: m.id, type: 'response', ok: true, result: { payload: artifact.payload, version: artifact.version } };
    }
    return { openwop: UI_PLUGIN_PROTOCOL, id: m.id, type: 'response', ok: false, error: { code: 'method_not_allowed', message: `method '${m.method}' is not available to a viewer in chat` } };
  };
}

/** UPU-1 — how long to wait for a plugin's entry bytes before calling the load failed.
 *  Generous (a plugin bundle may be large on a slow link) but finite: an unbounded wait
 *  is indistinguishable from a working download that never finishes. */
const ENTRY_FETCH_TIMEOUT_MS = 15_000;

export function PluginFrame({ plugin, artifactId, title, loadingLabel, errorLabel, docContent, selection, onAnnounce, localArtifact }: Props): JSX.Element {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const announceClock = useRef({ last: 0 });
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const url = useMemo(() => frameUrl(plugin), [plugin]);
  // RFC 0117 §3 `host.themeChanged` (advisory): the app's light/dark mode, followed by
  // the host-namespaced `x-openwop-app.themeTokens` with the brand roles — see
  // pluginTheme.ts for why the tokens do not ride on the core event (ADR 1267).
  const scheme = useAppColorScheme();
  const schemeRef = useRef(scheme);
  schemeRef.current = scheme;

  // ADR 0840 — the plugin is mounted ONLY from the host's frame document (RFC 0238
  // §B.5), by `src`, so the policy it runs under is the one in the response header:
  // the policy the conformance suite reads. A failed or unanswered frame request
  // shows its own error before anything is mounted.
  //
  // UPU-1 — BOUNDED. A frame URL that never answers (a plugin host that accepts the
  // connection and stalls) used to leave the `aria-busy` spinner up forever: no error, no
  // timeout, nothing to retry — the surface simply lied about being in progress. The
  // sibling `IsolationSelfTest` already carries the principle this copies: "a timeout is
  // NOT a pass — an unanswered probe proves nothing either way". So the fetch is bounded
  // and a timeout gets its OWN message, distinguishable from a network or status failure,
  // because "the plugin host did not answer" and "the plugin host refused" are different
  // things to the person deciding whether to trust it.
  useEffect(() => {
    let alive = true;
    setReady(false); setError(null);
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), ENTRY_FETCH_TIMEOUT_MS);
    void fetch(url, { signal: ctrl.signal })
      .then((r) => { if (!r.ok) throw new Error(`frame ${r.status}`); return r.text(); })
      .then(() => { if (alive) setReady(true); })
      .catch((e) => {
        if (!alive) return;
        const timedOut = ctrl.signal.aborted;
        setError(timedOut
          ? `timed out after ${Math.round(ENTRY_FETCH_TIMEOUT_MS / 1000)}s`
          : e instanceof Error ? e.message : String(e));
      })
      .finally(() => { window.clearTimeout(timer); });
    return () => { alive = false; window.clearTimeout(timer); ctrl.abort(); };
  }, [url]);

  // Bridge ui-plugin/1 postMessage ⇄ the canonical host seam, scoped to THIS frame.
  useEffect(() => {
    const frameWin = () => iframeRef.current?.contentWindow ?? null;
    const post = (msg: unknown): void => frameWin()?.postMessage(msg, '*');
    const forward = localArtifact ? localArtifactResponder(artifactId, localArtifact) : (m: unknown) => callHostRpc(plugin, m);
    const handle = makePluginMessageHandler(plugin, post, forward, onAnnounce, announceClock.current);

    const onMessage = (ev: MessageEvent): void => {
      // Only accept messages from OUR frame (the opaque-origin child) — ignore the rest.
      if (ev.source !== frameWin()) return;
      const data = ev.data as { openwop?: unknown; type?: unknown; event?: unknown };
      if (data?.openwop !== UI_PLUGIN_PROTOCOL) return;
      // When the plugin announces readiness, hand it the artifact to read (host.init).
      if (data.type === 'event' && data.event === 'plugin.ready') {
        post({ openwop: UI_PLUGIN_PROTOCOL, type: 'event', event: 'host.init', data: { artifactId } });
        for (const m of themeMessages(schemeRef.current)) post(m);
        return;
      }
      void handle(ev.data);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [plugin, artifactId, onAnnounce, ready, localArtifact]);

  // A theme switch while mounted posts the new mode. The first value goes on the
  // frame's `load` (for plugins that never send plugin.ready) and after host.init.
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    for (const m of themeMessages(scheme)) win?.postMessage(m, '*');
  }, [scheme]);
  // Layout effect: the listener is attached in the same commit that inserts the
  // frame. A passive effect runs later, and on a busy machine the frame's one
  // `load` could fire before it, so the plugin never got the mode.
  useLayoutEffect(() => {
    const frame = iframeRef.current;
    if (!frame) return;
    const onLoad = (): void => { for (const m of themeMessages(schemeRef.current)) frame.contentWindow?.postMessage(m, '*'); };
    frame.addEventListener('load', onLoad);
    return () => frame.removeEventListener('load', onLoad);
  }, [ready]);

  // RFC 0130 (canvas-preview): push live editor state into the frame as events.
  // Prop changes ARE the debounce boundary — the chassis batches via its own
  // history state, and plugins treat the latest event as authoritative.
  useEffect(() => {
    if (docContent === undefined) return;
    iframeRef.current?.contentWindow?.postMessage({ openwop: UI_PLUGIN_PROTOCOL, type: 'event', event: 'host.documentChanged', data: { content: docContent } }, '*');
  }, [docContent]);
  useEffect(() => {
    if (selection === undefined) return;
    iframeRef.current?.contentWindow?.postMessage({ openwop: UI_PLUGIN_PROTOCOL, type: 'event', event: 'host.selectionChanged', data: { selection } }, '*');
  }, [selection]);

  if (error) {
    return (
      <div className="chip chip--danger" role="alert">
        <span>{errorLabel}</span>
        <span>: {error}</span>
      </div>
    );
  }
  if (!ready) return <div className="muted" role="status" aria-busy="true">{loadingLabel}</div>;

  return (
    <iframe
      ref={iframeRef}
      sandbox={PLUGIN_SANDBOX}
      src={url}
      title={title}
      referrerPolicy="no-referrer"
      className="uiplugin-frame"
    />
  );
}
