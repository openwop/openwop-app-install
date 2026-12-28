/// <reference types="vite/client" />

// Typed `import.meta.env` keys used by this app. Vite's own `ImportMetaEnv`
// (from `vite/client`) keeps its `[key: string]: any` index signature via
// declaration merging, so existing `import.meta.env.VITE_*` reads are unaffected;
// this just gives the ADR 0118 Phase 6 browser-OTel endpoint a precise type.
interface ImportMetaEnv {
  /** OTLP HTTP endpoint for browser-side OpenTelemetry (ADR 0118 Phase 6). When
   *  set at BUILD time, the SPA lazily bootstraps `sdk-trace-web`; unset ⇒ off. */
  readonly VITE_OTEL_EXPORTER_OTLP_ENDPOINT?: string;
  /** ADR 0873 D12 — hours a last-known offline entitlement grant stays valid.
   *  Unset, non-numeric or non-positive ⇒ 24. */
  readonly VITE_OFFLINE_ENTITLEMENT_TTL_H?: string;
  /** ADR 0065 — the UI languages this build offers and picks from the browser (a comma
   *  list, e.g. `en,pt-BR`). Unset ⇒ every supported one. English is always in. */
  readonly VITE_OPENWOP_ADVERTISED_LOCALES?: string;
  /** ADR 0065 — more languages a person may choose, never picked from the browser. */
  readonly VITE_OPENWOP_CHOOSABLE_LOCALES?: string;
}
