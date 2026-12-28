/**
 * Postgres schema for the workflow-engine sample.
 *
 * Migrations are forward-only; each version adds DDL and bumps
 * LATEST_SCHEMA_VERSION. Tracks the same surface as
 * src/storage/sqlite/schema.ts so behavior is identical regardless of
 * backend. Reference-impl convention only — production deployers
 * should use a real migrator (knex / flyway / drizzle).
 *
 * Tables:
 *   runs              one row per run, indexed by (tenant_id, created_at desc)
 *   events            per-run sequence-ordered event log
 *   interrupts        suspend records with signed-token lookup
 *   webhooks          subscription registry
 *   idempotency       Layer-1 HTTP idempotency key cache
 *   invocation_log    Layer-2 engine-side idempotency cache
 *   workflows         saved workflow definitions, tenant-scoped
 *   audit_log         security + auth audit trail
 *   byok_secrets      encrypted-at-rest BYOK credential records
 */

import { MigrationLockTimeoutError } from '../storage.js';

/**
 * Minimal client surface the migrations need. `pg.Client` and
 * `pg.PoolClient` both satisfy it (their `query` method shape is
 * identical for our usage). Accepting the narrower type lets callers
 * pass a `pool.connect()` result without unsafe casts.
 */
export interface Queryable {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: R[] }>;
}

export const MIGRATIONS: Record<number, (client: Queryable) => Promise<void>> = {
  1: async (client) => {
    await client.query(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        scope_id TEXT,
        status TEXT NOT NULL,
        inputs JSONB,
        metadata JSONB,
        configurable JSONB,
        callback_url TEXT,
        idempotency_key TEXT,
        parent_run_id TEXT,
        parent_seq INTEGER,
        fork_mode TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        completed_at TIMESTAMPTZ,
        error_code TEXT,
        error_message TEXT,
        current_node_id TEXT,
        scheduler_snapshot TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_runs_tenant_status
        ON runs (tenant_id, status, created_at DESC);
      -- The tenant-recency read (listRuns: WHERE tenant_id ORDER BY created_at
      -- DESC LIMIT n) canNOT use idx_runs_tenant_status for its ordering —
      -- status sits between tenant_id and created_at — so at ~4k runs/tenant
      -- it degraded to a 35s bitmap+sort on Cloud SQL and blew the 30s
      -- statement timeout (the 2026-07-14 silent-board incident: every
      -- run-snapshot read 500ed inside its child-run scan). The ordered index
      -- turns it into an early-terminating LIMIT walk. (Applied to prod live
      -- via CREATE INDEX CONCURRENTLY the same day; IF NOT EXISTS makes this
      -- a no-op there.)
      CREATE INDEX IF NOT EXISTS idx_runs_tenant_created
        ON runs (tenant_id, created_at DESC);
      -- Child-run lookup (snapshot childRuns + the cancel cascade) by parent —
      -- replaces the O(tenant) listRuns+filter scan.
      CREATE INDEX IF NOT EXISTS idx_runs_parent
        ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        node_id TEXT,
        payload JSONB,
        timestamp TIMESTAMPTZ NOT NULL,
        causation_id TEXT,
        UNIQUE (run_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS idx_events_run_seq ON events (run_id, sequence);

      CREATE TABLE IF NOT EXISTS interrupts (
        interrupt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        data JSONB,
        resume_schema JSONB,
        created_at TIMESTAMPTZ NOT NULL,
        resolved_at TIMESTAMPTZ,
        resolved_value JSONB
      );
      CREATE INDEX IF NOT EXISTS idx_interrupts_run_node
        ON interrupts (run_id, node_id, resolved_at);

      -- RFC 0056 annotations: created in migration v20 (NOT here). It was
      -- briefly declared in this v1 block, but forward-only migrations never
      -- re-run v1, so long-lived DBs initialized before that edit never got the
      -- table. Creating it once in v20 fixes those DBs and keeps fresh DBs to a
      -- single CREATE (avoids a redundant no-op create that pg-mem rejects).

      CREATE TABLE IF NOT EXISTS webhooks (
        subscription_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events JSONB NOT NULL,
        tags JSONB,
        secret TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        response_body TEXT NOT NULL,
        response_status INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );

      -- ADR 0618's invocation_claim: created in migration v44 (NOT here) — the
      -- same trap as annotations above, a third time. The v1 block is FROZEN;
      -- test/postgres-v1-migration-frozen.test.ts pins its table set.

      CREATE TABLE IF NOT EXISTS invocation_log (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        provider_key TEXT NOT NULL,
        result JSONB,
        created_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (run_id, node_id, attempt, provider_key)
      );

      CREATE TABLE IF NOT EXISTS workflows (
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        definition JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, workflow_id)
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        audit_id TEXT PRIMARY KEY,
        timestamp TIMESTAMPTZ NOT NULL,
        principal_id TEXT,
        action TEXT NOT NULL,
        resource TEXT,
        outcome TEXT,
        payload JSONB
      );
      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (timestamp DESC);

      CREATE TABLE IF NOT EXISTS byok_secrets (
        credential_ref TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT '__global__',
        encrypted_record TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, credential_ref)
      );
    `);
  },
  2: async (client) => {
    // Per-tenant, per-day token usage for managed (server-held-key)
    // providers — see src/providers/managedProvider.ts. Mirrors the
    // sqlite-side migration v4. `date` is the UTC calendar day in
    // YYYY-MM-DD form (TEXT, not DATE, to match the sqlite shape so
    // the Storage interface can stay backend-agnostic).
    await client.query(`
      CREATE TABLE IF NOT EXISTS managed_provider_usage (
        tenant_id TEXT NOT NULL,
        date TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, date, provider_id)
      );
    `);
  },
  3: async (client) => {
    // Envelope-correlation persistence — mirrors sqlite migration v5.
    // Backs the cross-process replay contract from
    // `ai-envelope.md §"Replay determinism"`. Outcome JSON carries the
    // already-redacted payload from envelopeAcceptor.ts §"Step 7", so
    // plaintext envelopes never enter this table (SR-1 redaction-
    // carry-forward holds across the persistence boundary).
    await client.query(`
      CREATE TABLE IF NOT EXISTS envelope_correlations (
        run_id TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        envelope_type TEXT NOT NULL,
        recorded_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (run_id, correlation_id)
      );
    `);
  },
  4: async (client) => {
    // Run-scoped index for future cleanup-on-run-terminal queries
    // (`DELETE FROM envelope_correlations WHERE run_id = $1`). The
    // composite PK's leftmost-prefix usually covers this, but the
    // explicit index makes the intent visible and matches the sqlite
    // v6 mirror. Mirrors `sqlite/schema.ts` v6.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_envelope_correlations_run
        ON envelope_correlations (run_id);
    `);
  },
  5: async (client) => {
    // Host-extension chat-session history backing the new
    // `/v1/host/openwop-app/chat/sessions/*` routes (chat improvements
    // plan §2C.1). Mirrors `sqlite/schema.ts` v7 — two tables,
    // tenant-scoped index, cascade-on-delete from sessions to
    // messages. TIMESTAMPTZ columns round-trip ISO-8601-Z strings.
    await client.query(`
      CREATE TABLE IF NOT EXISTS chat_sessions (
        session_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_chat_sessions_tenant
        ON chat_sessions (tenant_id, updated_at DESC);
      CREATE TABLE IF NOT EXISTS chat_messages (
        message_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES chat_sessions(session_id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        meta TEXT,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_session
        ON chat_messages (session_id, created_at);
    `);
  },
  6: async (client) => {
    // Per-tenant notification inbox (PR #143). Backs the bell + panel
    // surface in the FE app. The `metadata` column is a free-form JSONB
    // payload — `kind`, `resumeSchema` digest, originating event-log
    // sequence, etc. The `(tenant_id, status, created_at DESC)` index
    // covers the panel's "unread first" listing.
    await client.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        notification_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        type TEXT NOT NULL,
        priority TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'unread',
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        run_id TEXT,
        workflow_id TEXT,
        node_id TEXT,
        interrupt_id TEXT,
        action_url TEXT,
        metadata JSONB,
        created_at TIMESTAMPTZ NOT NULL,
        read_at TIMESTAMPTZ,
        archived_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created
        ON notifications (tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_tenant_status
        ON notifications (tenant_id, status, created_at DESC);
    `);
  },
  7: async (client) => {
    // Web Push subscriptions (RFC 8030 / Web Push Protocol). Each row
    // is one browser/device per tenant — a user with two laptops + a
    // phone produces three rows. The BE pushes a notification to every
    // subscription owned by the tenant on every emit.
    //
    // `endpoint` is the pushService URL the browser handed us at
    // subscribe time (FCM / Mozilla / Apple). `p256dh_key` + `auth_key`
    // are the ECDH + HMAC keys the pushService uses to encrypt the
    // payload before delivering to the browser — these MUST be stored
    // verbatim per the Web Push spec; the `web-push` library handles
    // the cryptography.
    //
    // No PII beyond the tenant id; everything else is a browser-
    // generated opaque identifier. The endpoint URL is sensitive only
    // in the sense that anyone with both keys could push to that
    // browser, so we treat it like a credential.
    await client.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh_key TEXT NOT NULL,
        auth_key TEXT NOT NULL,
        user_agent TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        last_used_at TIMESTAMPTZ
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subs_endpoint
        ON push_subscriptions (endpoint);
      CREATE INDEX IF NOT EXISTS idx_push_subs_tenant
        ON push_subscriptions (tenant_id, created_at DESC);
    `);
  },
  8: async (client) => {
    // Messaging relay-gateway (demo host-extension; NON-normative). Mirrors
    // ../sqlite/schema.ts migration 10. TEXT timestamps (ISO strings) for
    // string-identity with the sqlite backend + the ChatEgressEnvelope shape.
    // Device tokens persisted as SHA-256 hash only.
    await client.query(`
      CREATE TABLE IF NOT EXISTS relay_devices (
        relay_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        device_name TEXT,
        status TEXT NOT NULL,
        device_token_hash TEXT,
        token_expires_at TEXT,
        activation_code TEXT,
        activation_expires_at TEXT,
        registered_at TEXT NOT NULL,
        last_heartbeat_at TEXT,
        last_reported_status TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_relay_devices_token
        ON relay_devices (device_token_hash);
      CREATE TABLE IF NOT EXISTS relay_outbound (
        egress_id TEXT PRIMARY KEY,
        relay_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        text TEXT NOT NULL,
        reply_to_message_id TEXT,
        enqueued_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_relay_outbound_relay
        ON relay_outbound (relay_id, enqueued_at ASC);
      CREATE TABLE IF NOT EXISTS messaging_connectors (
        connector_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        display_name TEXT NOT NULL,
        enabled BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_connectors_tenant
        ON messaging_connectors (tenant_id);
      CREATE TABLE IF NOT EXISTS messaging_sessions (
        session_key TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        peer_display TEXT,
        last_inbound_at TEXT NOT NULL,
        message_count INTEGER NOT NULL DEFAULT 0,
        last_run_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_sessions_tenant
        ON messaging_sessions (tenant_id, last_inbound_at DESC);
    `);
  },
  9: async (client) => {
    // Messaging policies / routing / identities / delivery log (demo
    // host-extension; NON-normative). Mirrors ../sqlite/schema.ts migration 11.
    await client.query(`
      CREATE TABLE IF NOT EXISTS messaging_policies (
        connector_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        dm_policy TEXT NOT NULL,
        group_policy TEXT NOT NULL,
        require_mention BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messaging_routing_rules (
        rule_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT,
        pattern TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_routing_tenant
        ON messaging_routing_rules (tenant_id, priority DESC);
      CREATE TABLE IF NOT EXISTS messaging_identities (
        identity_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        display_name TEXT,
        peers TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_identities_tenant
        ON messaging_identities (tenant_id);
      CREATE TABLE IF NOT EXISTS messaging_delivery_log (
        log_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        relay_id TEXT,
        channel TEXT NOT NULL,
        direction TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_delivery_log_tenant
        ON messaging_delivery_log (tenant_id, at DESC);
    `);
  },
  10: async (client) => {
    // Envelope v2: rich outbound fields (media/components/reactions) as a JSON
    // blob so they survive the relay outbound queue. Mirrors sqlite mig 12.
    await client.query(`ALTER TABLE relay_outbound ADD COLUMN IF NOT EXISTS extra TEXT;`);
  },
  11: async (client) => {
    // Per-session turn history for chat-style continuity. Mirrors sqlite mig 13.
    await client.query(`
      CREATE TABLE IF NOT EXISTS messaging_turns (
        turn_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        run_id TEXT,
        at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_turns_session
        ON messaging_turns (session_key, at);
    `);
  },
  12: async (client) => {
    // Per-connector access gates: pairing + allowlist. Mirrors sqlite mig 14.
    await client.query(`
      CREATE TABLE IF NOT EXISTS messaging_pairings (
        pairing_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        code TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_pairings_lookup
        ON messaging_pairings (connector_id, code);
      CREATE INDEX IF NOT EXISTS idx_messaging_pairings_peer
        ON messaging_pairings (connector_id, channel, peer_id);
      CREATE TABLE IF NOT EXISTS messaging_allowlist (
        entry_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        peer_id TEXT NOT NULL,
        added_at TEXT NOT NULL,
        UNIQUE (connector_id, channel, peer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_messaging_allowlist_connector
        ON messaging_allowlist (connector_id);
    `);
  },
  13: async (client) => {
    // Routing rules may bind to an agent instead of a workflow. Mirrors sqlite mig 15.
    await client.query(`ALTER TABLE messaging_routing_rules ADD COLUMN IF NOT EXISTS agent_id TEXT;`);
  },
  14: async (client) => {
    // User-authored agents — mirrors sqlite mig 16. Backs
    // `POST /v1/host/openwop-app/agents` (Agents-tab authoring form,
    // 2026-05-28). Shape parity with sqlite: `tool_allowlist` is
    // JSONB (postgres prefers it over text); booleans are
    // bool-typed; `confidence_threshold` is double-precision.
    await client.query(`
      CREATE TABLE IF NOT EXISTS user_agents (
        agent_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        persona TEXT NOT NULL,
        label TEXT,
        description TEXT,
        model_class TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        tool_allowlist JSONB NOT NULL DEFAULT '[]'::jsonb,
        memory_scratchpad BOOLEAN NOT NULL DEFAULT FALSE,
        memory_conversation BOOLEAN NOT NULL DEFAULT FALSE,
        memory_long_term BOOLEAN NOT NULL DEFAULT FALSE,
        confidence_threshold DOUBLE PRECISION,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_agents_tenant
        ON user_agents (tenant_id, created_at DESC);
    `);
  },
  15: async (client) => {
    // Generic key→JSON store backing the reference app-extension stores (Kanban
    // boards, agent roster, org-chart) so they survive a restart. Coarse by
    // design — each service serializes its whole collection to one key.
    await client.query(`
      CREATE TABLE IF NOT EXISTS host_ext_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  16: async (client) => {
    // Durable webhook-delivery retry queue (backs `webhookWorker.ts`). One
    // row per delivery attempt-stream; the worker claims DUE rows with a
    // lease (FOR UPDATE SKIP LOCKED so it is multi-instance-safe), POSTs,
    // then marks delivered or reschedules with a backoff. Epoch-ms columns
    // are BIGINT (pg returns them as strings — the adapter coerces via
    // Number(...)). Mirrors sqlite mig 17.
    await client.query(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        delivery_id TEXT PRIMARY KEY,
        subscription_id TEXT NOT NULL,
        url TEXT NOT NULL,
        secret TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        max_attempts INTEGER NOT NULL,
        next_attempt_at BIGINT NOT NULL,
        claimed_by TEXT,
        claim_expires_at BIGINT,
        last_error TEXT,
        created_at BIGINT NOT NULL,
        updated_at BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
        ON webhook_deliveries (status, next_attempt_at);
    `);
  },
  17: async (client) => {
    // Run-dispatch lease (multi-instance crash recovery). A worker stamps
    // `dispatch_owner` + `dispatch_lease_expires_at` (epoch ms, BIGINT — pg
    // returns it as a string, the adapter coerces via Number(...)) when it
    // begins executing a run; `claimOrphanedRuns` re-claims runs whose lease
    // is absent or expired via FOR UPDATE SKIP LOCKED so it is multi-instance-
    // safe. The partial index covers the orphan scan (status + lease expiry).
    // Mirrors sqlite mig 18.
    await client.query(`
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatch_owner TEXT;
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS dispatch_lease_expires_at BIGINT;
      CREATE INDEX IF NOT EXISTS idx_runs_dispatch_lease
        ON runs (status, dispatch_lease_expires_at);
    `);
  },
  18: async (client) => {
    // Append-only agent-attributed-run index (RFC 0086). Mirrors sqlite mig 21:
    // written once at run creation; live status joined from runs at query time.
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_run_activity (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        roster_id TEXT NOT NULL,
        agent_id TEXT,
        source TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_activity_tenant_roster
        ON agent_run_activity (tenant_id, roster_id, created_at);

      -- Backfill from existing runs (metadata is JSONB) so the activity feed
      -- isn't empty after this migration. First present attribution block wins,
      -- matching recordRunAttribution's priority.
      INSERT INTO agent_run_activity (run_id, tenant_id, roster_id, agent_id, source, created_at)
      SELECT run_id, tenant_id,
        COALESCE(metadata->'heartbeat'->>'rosterId', metadata->'schedule'->>'rosterId',
                 metadata->'kanban'->>'rosterId',    metadata->'approval'->>'rosterId'),
        COALESCE(metadata->'heartbeat'->>'agentId',  metadata->'schedule'->>'agentId',
                 metadata->'kanban'->>'agentId',     metadata->'approval'->>'agentId'),
        CASE
          WHEN metadata->'heartbeat'->>'rosterId' IS NOT NULL THEN 'heartbeat'
          WHEN metadata->'schedule'->>'rosterId'  IS NOT NULL THEN 'schedule'
          WHEN metadata->'kanban'->>'rosterId'    IS NOT NULL THEN 'kanban'
          ELSE 'approval'
        END,
        created_at
      FROM runs
      WHERE COALESCE(metadata->'heartbeat'->>'rosterId', metadata->'schedule'->>'rosterId',
                     metadata->'kanban'->>'rosterId',    metadata->'approval'->>'rosterId') IS NOT NULL
      ON CONFLICT (run_id) DO NOTHING;
    `);
  },
  19: async (client) => {
    // Windowed run-budget counter for the autonomous daemons. Mirrors sqlite
    // mig 22: atomic upsert-increment per (tenant, window) bucket.
    await client.query(`
      CREATE TABLE IF NOT EXISTS run_budget (
        bucket TEXT PRIMARY KEY,
        window_start BIGINT NOT NULL,
        count BIGINT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_budget_window ON run_budget (window_start);
    `);
  },
  20: async (client) => {
    // FORWARD-FIX for the RFC 0056 annotations table. It was originally declared
    // in migration v1, but a long-lived DB initialized before that declaration
    // was added to the v1 block never re-runs v1 (migrations are forward-only),
    // so production hit `relation "annotations" does not exist` on the first
    // annotation write (e.g. the workforce demo seed). This idempotent migration
    // creates it on existing DBs; fresh DBs already have it from v1 (no-op).
    // Mirrors sqlite mig 23.
    await client.query(`
      CREATE TABLE IF NOT EXISTS annotations (
        annotation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        payload JSONB NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_annotations_run
        ON annotations (run_id, created_at);
    `);
  },
  21: async (client) => {
    // RFC 0093 §A.3 — webhook subscriptions are tenant-scoped end-to-end.
    // `tenant_id` is the tenant established at registration (the membership
    // gate in routes/webhooks.ts); list/delete and the delivery fanout all
    // filter on it. Pre-existing rows migrate to the 'default' tenant — the
    // tenant every pre-RFC registration actually ran under (tenantOf()
    // fallback). Mirrors sqlite mig 24.
    await client.query(`
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      UPDATE webhooks SET tenant_id = 'default' WHERE tenant_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_webhooks_tenant ON webhooks (tenant_id);
    `);
  },
  22: async (client) => {
    // RFC 0093 §B.1 — interrupt signed-token expiry. Minted at creation by
    // the suspend manager (default 30 min via OPENWOP_INTERRUPT_TOKEN_TTL_SEC,
    // capped at the interrupt's own timeoutMs deadline when one exists); the
    // signed-token endpoints refuse an expired token with 410
    // interrupt_expired. Pre-existing rows keep NULL (non-expiring) — see
    // sqlite mig 25 for the rationale.
    await client.query(`
      ALTER TABLE interrupts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
    `);
  },
  23: async (client) => {
    // ADR 0050 — per-recipient notification targeting. NULL = broadcast
    // (tenant-wide, the pre-0050 behavior every existing row keeps); non-NULL
    // = addressed to that one user. Inbox returns recipient_user_id = me OR
    // IS NULL. Mirrors sqlite mig 26.
    await client.query(`
      ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_user_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_notifications_tenant_recipient
        ON notifications (tenant_id, recipient_user_id, created_at DESC);
    `);
    // ADR 0050 Phase 3 — role-addressed broadcast (visible only to role-holders).
    await client.query(`
      ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_role TEXT;
    `);
  },
  24: async (client) => {
    // ADR 0050 — push subscriptions record their owning user so addressed
    // notifications push only to that user's devices. Legacy rows keep NULL
    // (broadcast-only). Mirrors sqlite mig 27.
    await client.query(`
      ALTER TABLE push_subscriptions ADD COLUMN IF NOT EXISTS user_id TEXT;
      CREATE INDEX IF NOT EXISTS idx_push_subs_tenant_user
        ON push_subscriptions (tenant_id, user_id);
    `);
  },
  25: async (client) => {
    // ADR 0052 §D4/§D5 — app-tier metadata, sibling to __schema_version (app
    // version for fresh-vs-upgrade detection + the app-migration counter).
    // Mirrors sqlite mig 28.
    await client.query(`
      CREATE TABLE IF NOT EXISTS __app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL
      );
    `);
  },
  26: async (client) => {
    // ADR 0102 Phase 2 — per-message author for the edit-authz gate. Nullable +
    // additive; existing rows get a null author (⇒ owner-writable). Mirrors
    // sqlite mig 29.
    await client.query(`ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS author_subject TEXT;`);
  },
  27: async (client) => {
    // ADR 0106 — per-org daily media-generation usage (TTS chars + STT bytes) for
    // the media cost-governance budget. Mirrors managed_provider_usage + sqlite
    // mig 30. `date` is the UTC calendar day in YYYY-MM-DD form (TEXT to match the
    // sqlite shape, so the Storage interface stays backend-agnostic).
    await client.query(`
      CREATE TABLE IF NOT EXISTS media_provider_usage (
        tenant_id TEXT NOT NULL,
        date TEXT NOT NULL,
        tts_chars BIGINT NOT NULL DEFAULT 0,
        stt_bytes BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, date)
      );
    `);
  },
  28: async (client) => {
    // ADR 0050 Phase 3 (drift repair) — re-apply the role-addressed notification
    // column. It was originally appended as a SECOND statement INSIDE mig 23, so a
    // DB that recorded v23 before that line was added never got the column and the
    // forward-only migrator (runs version > recorded) never re-runs 23 → the
    // notifications list 500s with `column "recipient_role" does not exist`. This is
    // a NEW version so every drifted DB applies it; IF NOT EXISTS makes it a no-op
    // on DBs (incl. fresh ones) that already have it. Mirrors sqlite mig 31.
    await client.query(`
      ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_role TEXT;
    `);
  },
  29: async (client) => {
    // ADR 0151 — title provenance for conversation auto-titling. Nullable +
    // additive; existing rows keep NULL (⇒ treated as 'default', still auto-
    // titleable). 'auto' = LLM-titled (don't re-run), 'user' = manual rename
    // (never overwrite). Mirrors sqlite mig 32.
    await client.query(`
      ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS title_source TEXT;
    `);
  },
  30: async (client) => {
    // ADR 0178 — per-org daily BYOK LLM chat token usage (input + output tokens),
    // keyed by provider, for the BYOK chat spend-governance budget. Mirrors
    // managed_provider_usage / media_provider_usage + sqlite mig 33. `date_utc` is
    // the UTC calendar day in YYYY-MM-DD form (TEXT to match the sqlite shape, so
    // the Storage interface stays backend-agnostic).
    await client.query(`
      CREATE TABLE IF NOT EXISTS byok_chat_usage (
        tenant_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        date_utc TEXT NOT NULL,
        input_tokens BIGINT NOT NULL DEFAULT 0,
        output_tokens BIGINT NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, provider_id, date_utc)
      );
    `);
  },
  31: async (client) => {
    // PERF (incident 2026-07-13): host_ext_kv is read almost entirely via
    // `k LIKE 'hostext:<name>:%'` prefix scans (DurableCollection.list /
    // listByPrefix / listForTenantIndexed). The PRIMARY-KEY btree on `k` CANNOT
    // serve `LIKE 'prefix%'` under the db's en_US.UTF8 collation, so every such
    // read was a FULL SEQ SCAN of the table — at ~87k rows that measured ~1–3.7s
    // EACH, and a screen firing several of them loaded in 10–15s. A
    // `text_pattern_ops` index makes prefix LIKE an index range scan (~5ms).
    // (Prod was hotfixed via CREATE INDEX CONCURRENTLY; this migration is the
    // durable/replayable form — IF NOT EXISTS ⇒ no-op there. Non-concurrent here
    // because migrations may run in a txn; only a pre-existing LARGE db without
    // the index would block on boot, and the sole such db already has it.)
    // Postgres-only: SQLite (dev/test) DBs are tiny and never hit this.
    try {
      await client.query(`
        CREATE INDEX IF NOT EXISTS host_ext_kv_k_pattern ON host_ext_kv (k text_pattern_ops);
      `);
    } catch (err) {
      // pg-mem (the vitest harness) cannot parse index OPERATOR CLASSES — it
      // broke every pg-mem suite at boot the day this migration landed. A
      // plain same-named index is a functional no-op there (tests never
      // measure LIKE plans); REAL Postgres always succeeds on the first
      // statement and never reaches this branch. Anything other than the
      // opclass parse failure still throws — never swallow a prod error.
      if (!(err instanceof Error) || !err.message.includes('text_pattern_ops')) throw err;
      // Grade-pass: NEVER degrade silently — if this ever fires on real
      // Postgres (a stripped build missing the opclass), the LIKE-plan fix
      // is absent and the operator must know.
      console.warn('[storage] host_ext_kv_k_pattern: opclass index failed; created a PLAIN (k) index instead:', err.message);
      await client.query(`
        CREATE INDEX IF NOT EXISTS host_ext_kv_k_pattern ON host_ext_kv (k);
      `);
    }
  },
  32: async (client) => {
    // ADR 0369 — the runs-reference probe (`hasRunForWorkflow`) serves the
    // workflow DELETE guard + the promote gate. Runs are looked up by
    // workflow_id, which only had per-tenant/status indexes; without this,
    // the probe would seq-scan runs. Mirrors sqlite mig 34.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_runs_workflow ON runs (workflow_id);
    `);
  },
  33: async (client) => {
    // ADR 0371 — run retention. removal_at is precomputed at terminal
    // transition (storage-layer stamp); the sweeper range-scans the index.
    // Backfill: pre-policy terminal runs get a GRACE floor of now + 7 days
    // (repair-before-constrain — the first sweep must never be a mass
    // extinction of history nobody chose to expire). Mirrors sqlite mig 35.
    await client.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS removal_at TIMESTAMPTZ;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_runs_removal ON runs (removal_at) WHERE removal_at IS NOT NULL;`);
    await client.query(`
      UPDATE runs SET removal_at = NOW() + INTERVAL '7 days'
      WHERE removal_at IS NULL AND status IN ('completed', 'failed', 'cancelled');
    `);
  },
  34: async (client) => {
    // ADR 0379 P2 (PR-A) — user_agents PK becomes COMPOSITE (tenant_id,
    // agent_id): the prerequisite for persona-scoped ids (`user.<slug>`), and
    // the structural fold-collision mechanism (two tenants' same-persona rows
    // share a per-tenant key, so the adopt fold's tenant move collides instead
    // of duplicating). Mirrors sqlite mig 36 (which rebuilds the table —
    // sqlite can't ALTER a PK).
    await client.query(`
      ALTER TABLE user_agents DROP CONSTRAINT IF EXISTS user_agents_pkey;
      ALTER TABLE user_agents ADD PRIMARY KEY (tenant_id, agent_id);
    `);
  },
  35: async (client) => {
    // ADR 0549 P0 — the HTTP idempotency ledger, keyed (tenant_id,
    // endpoint_id, idempotency_key). Mirrors sqlite mig 37.
    //
    // A NEW table, not an ALTER of `idempotency`: the old table keeps serving
    // the daemons' fire-once mutex and is deliberately NOT dropped (ADR 0549
    // CORRECTION 4). Separating the lanes is what makes a caller-supplied key
    // structurally unable to collide with a host-generated one.
    //
    // No backfill — a raw legacy key cannot be attributed to a tenant after
    // the fact, and guessing an owner is the defect being fixed.
    //
    // Every primary-key column is NOT NULL. That is not decoration: Postgres
    // implies NOT NULL on a PK, but SQLITE DOES NOT — it permits NULLs in a
    // PK and treats multiple NULL rows as non-conflicting, which would make
    // the atomic claim silently non-atomic on one adapter and hard-fail on the
    // other. Writing it explicitly keeps the two schemas honestly identical.
    await client.query(`
      CREATE TABLE IF NOT EXISTS idempotent_response (
        tenant_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'completed', 'released')),
        claim_token TEXT,
        claim_expires_at TIMESTAMPTZ,
        response_status INTEGER,
        response_body TEXT,
        run_id TEXT,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, endpoint_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_idempotent_response_age
        ON idempotent_response (created_at);
    `);
  },
  36: async (client) => {
    // ADR 0551 P0 — durable RFC 0059 agent workspace. Mirrors sqlite mig 38.
    // See that migration for why every key column is explicitly NOT NULL.
    await client.query(`
      CREATE TABLE IF NOT EXISTS workspace_files (
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        content_type TEXT NOT NULL,
        version INTEGER NOT NULL,
        etag TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY (tenant_id, workspace_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_files_owner
        ON workspace_files (tenant_id, workspace_id, path);
    `);
  },
  37: async (client) => {
    // ADR 0549 P3 — RFC 0150 §B logical effect identity. Mirrors sqlite mig 39;
    // see that migration for why this is a RENAME and why `attempt` stays.
    //
    // `IF EXISTS` because a database whose `invocation_log` was created after
    // this migration landed already carries the new name; Postgres has no
    // `RENAME COLUMN IF EXISTS`, so the guard is the information_schema probe.
    const { rows } = await client.query<{ present: number }>(
      `SELECT 1 AS present FROM information_schema.columns
       WHERE table_name = 'invocation_log' AND column_name = 'provider_key'`,
    );
    if (rows.length > 0) {
      await client.query(`ALTER TABLE invocation_log RENAME COLUMN provider_key TO invocation_id`);
    }
  },
  38: async (client) => {
    // ADR 0551 P1 — the durable dispatch outbox. Mirrors sqlite mig 40; see
    // that migration for why `run_id` is the primary key, why there is no
    // backfill, and why a discharged intent is deleted rather than marked.
    //
    // Epoch-ms columns are BIGINT, matching `webhook_deliveries` (mig 16) — the
    // other leased queue in this schema — so the two claim paths compare
    // timestamps the same way on both adapters.
    await client.query(`
      CREATE TABLE IF NOT EXISTS dispatch_outbox (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at BIGINT NOT NULL,
        claimed_by TEXT,
        claim_expires_at BIGINT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_outbox_due
        ON dispatch_outbox (status, next_attempt_at);
    `);
  },
  39: async (client) => {
    // PR #3409 review fold-in — the `listAudit` exact-match `resource`
    // pushdown. Mirrors sqlite mig 41; see that migration for the two
    // window-scan consumers this replaces. Partial index: most audit rows
    // carry no resource, and NULL never matches the exact-match pushdown.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_audit_resource_ts
        ON audit_log (resource, timestamp DESC)
        WHERE resource IS NOT NULL;
    `);
  },
  40: async (client) => {
    // ADR 0591 P1 — the durable effect ESCAPE ledger. Mirrors sqlite mig 42;
    // see that migration for why this is a SECOND table rather than a count
    // over `invocation_log` (whose REPLACE-over-constant-`attempt` collapses
    // two escapes into one row — measured, not assumed).
    //
    // The row id is GENERATED, not caller-supplied — see mig 42 for the
    // measurement that forced this: a caller-supplied sequence is process-local,
    // restarts at 0 in the process that resumes after the kill, and so collides
    // with the pre-kill row for the same identity. Under this schema an append
    // cannot address an existing row at all, on either backend.
    await client.query(`
      CREATE TABLE IF NOT EXISTS effect_escape_ledger (
        escape_id BIGSERIAL PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        effect_kind TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_effect_escape_run
        ON effect_escape_ledger (run_id, invocation_id);
    `);
  },
  41: async (client) => {
    // v2 charter Phase 4 (P4-C) — THE ERA KEY. Mirrors sqlite mig 44; see that
    // migration for why the column is nullable and why there is no backfill
    // (`spec/v2/core/persistence.md` §"The era key": absent stays era `2`
    // forever, a host MUST NOT rewrite historical rows to add an explicit `2`,
    // and the snapshot field is synthesized at read time instead).
    //
    // `ADD COLUMN` with no DEFAULT takes no table rewrite on any supported
    // Postgres, so this is safe on a large `runs` table.
    await client.query(`
      ALTER TABLE runs ADD COLUMN IF NOT EXISTS event_log_schema_version INTEGER;
    `);
  },
  42: async (client) => {
    // v2 charter Phase 4 (P4-D) — THE SUBSCRIBER'S CONTRACT MAJOR. Mirrors
    // sqlite mig 45; see that migration for why a delivery cannot negotiate a
    // contract (it is an emission, not a response) and why NULL MUST read as
    // major 1 rather than being backfilled to 2.
    await client.query(`
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS protocol_major INTEGER;
    `);
  },
  43: async (client) => {
    // RFC 0187 §A.1 — the delivery header carries the same tenant-bound
    // subscription id minted by POST /webhooks. Persist the exact wire value
    // on the durable row so crash recovery/retry cannot revert to the raw
    // storage id. NULL preserves every historical and major-1 row.
    await client.query(`
      ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS wire_subscription_id TEXT;
    `);
  },
  44: async (client) => {
    // FORWARD-FIX for ADR 0618's invocation_claim (the Layer-2 atomic claim —
    // idempotency.md, "Concurrent duplicates (Layer 2)"). It was added to the
    // v1 block on 2026-09-01, which no existing DB re-runs, so production never
    // had it: MEASURED 2026-09-21, every run-retention tick since at least
    // 2026-09-14 failed on `relation "invocation_claim" does not exist` (99
    // logged in a week — runs were never purged), and the notification emitter
    // ran with duplicate suppression OFF. Idempotent. Mirrors sqlite, which
    // created it in its own forward migration from the start.
    await client.query(`
      CREATE TABLE IF NOT EXISTS invocation_claim (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        claimed_at BIGINT NOT NULL,
        PRIMARY KEY (run_id, node_id, invocation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_invocation_claim_run ON invocation_claim(run_id);
    `);
  },
  45: async (client) => {
    // RFC 0201 / ADR 0747 — the Standard Webhooks companion scheme. Mirrors
    // sqlite mig 47; see it for why every column is NULLABLE WITH NO BACKFILL
    // (NULL `signature_algorithms` = `["v1"]`, today's behaviour byte for byte)
    // and why `previous_secret` carries the sealed at-rest form. `ADD COLUMN`
    // with no DEFAULT takes no table rewrite.
    await client.query(`
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS signature_algorithms JSONB;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS previous_secret TEXT;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS previous_secret_expires_at BIGINT;
      ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS rotated_at BIGINT;
    `);
  },
  46: async (client) => {
    // RFC 0215 §A.3 / ADR 0752 P2 — the owning tenant on each delivery row, so
    // one tenant's unanswered attempts cannot take capacity another tenant
    // needs. Mirrors sqlite mig 48. NULLABLE WITH NO BACKFILL: only rows queued
    // before this deploy are NULL, they drain within minutes, and a NULL row is
    // simply not tenant-capped (never excluded) — the pre-P2 behaviour.
    await client.query(`
      ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS tenant_id TEXT;
    `);
  },
  47: async (client) => {
    // RFC 0173 §C.2 — the idempotency key an attempt PRESENTED to its provider.
    // Mirrors sqlite mig 49; see it for why this is a new column and not a
    // revival of the `provider_key` name mig 37 renamed away. NULLABLE WITH NO
    // BACKFILL; `ADD COLUMN` with no DEFAULT takes no table rewrite.
    await client.query(`
      ALTER TABLE invocation_log ADD COLUMN IF NOT EXISTS presented_key TEXT;
    `);
  },
  48: async (client) => {
    // ADR 0812 P3d — drop the subscriptions registered under the RETIRED major 1
    // (`protocol_major` 1, or NULL, which mig 42 defined to read as 1). Decision 2
    // already makes them receive nothing (`enqueueDelivery` skips them and logs
    // `webhook_v1_subscription_not_delivered`), so a row here is a subscription
    // that looks registered and never fires. Same shape as an unsubscribe
    // (`deleteWebhook`, WHD-16): PENDING deliveries go with the row, delivered
    // and dead rows stay as history. One query string = one implicit transaction.
    // MEASURED 2026-10-16 on app.openwop.dev: 0 such rows (1 subscription, major 2).
    await client.query(`
      DELETE FROM webhook_deliveries WHERE status = 'pending' AND subscription_id IN
        (SELECT subscription_id FROM webhooks WHERE protocol_major IS NULL OR protocol_major = 1);
      DELETE FROM webhooks WHERE protocol_major IS NULL OR protocol_major = 1;
    `);
  },
  49: async (client) => {
    // ADR 0987 D2 — the run's concurrency-admission scope (a digest, never a raw
    // session id, key or IP). Admission counts `pending`/`running` rows per key
    // inside the run insert, through this index. NULLABLE WITH NO BACKFILL: a row
    // that predates the column was admitted by the old per-process map and simply
    // never counts toward the new cap; it drains as those runs finish. `ADD COLUMN`
    // with no default rewrites no rows. Mirrors sqlite mig 51.
    //
    // The index is built as its own statement. A plain CREATE INDEX holds a lock
    // that blocks writes to `runs` for the build (a scan of the table). An
    // operator with a large `runs` table can pre-build it without that lock,
    // `CREATE INDEX CONCURRENTLY IF NOT EXISTS runs_admission_key_status_idx ON
    // runs (admission_key, status);`, before deploying, and this statement is then
    // a no-op (IF NOT EXISTS): the route `idx_runs_tenant_created` took (see mig 1).
    await client.query(`ALTER TABLE runs ADD COLUMN IF NOT EXISTS admission_key TEXT;`);
    await client.query(`CREATE INDEX IF NOT EXISTS runs_admission_key_status_idx ON runs (admission_key, status);`);
  },
  50: async (client) => {
    // ADR 1043 RELAY-LOG-RETENTION-1 — the delivery log's age-out (`pruneDeliveryLog`)
    // deletes by `at` across tenants; the (tenant_id, at) index cannot serve that.
    // The table is bounded by the same retention, so a plain build is short.
    // Mirrors sqlite mig 52.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_messaging_delivery_log_at ON messaging_delivery_log (at);`);
  },
  51: async (client) => {
    // ADR 1114 (#5868) — retiring a finished step's requests looks rows up by
    // run (`resolveRequestNotifications`), on every interrupt resolution and run
    // end. Partial: only rows that name an interrupt are ever requests.
    // Mirrors sqlite mig 53.
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notifications_tenant_run_request ON notifications (tenant_id, run_id) WHERE interrupt_id IS NOT NULL;`);
  },
  52: async (client) => {
    // ADR 1142 D7 (RFC 0260 §C) — the recipe-2 key of an LLM provider call.
    // Mirrors sqlite mig 54; see it. NULLABLE WITH NO BACKFILL; `ADD COLUMN`
    // with no DEFAULT takes no table rewrite.
    await client.query(`
      ALTER TABLE invocation_log ADD COLUMN IF NOT EXISTS llm_cache_key TEXT;
    `);
  },
  53: async (client) => {
    // ADR 1165 — tenant keys on the audit log and the run's child tables, and
    // two duplicate indexes retired. Mirrors sqlite mig 55.
    //
    // Every column is NULLABLE WITH NO DEFAULT, so `ADD COLUMN` rewrites no
    // rows and holds its lock only for the catalog change. New rows are filled
    // at write time; existing rows are filled by background conversions
    // (`audit-tenant-column`, `run-children-tenant-column`, ADR 1164), never
    // here: a boot migration must not do work proportional to data volume
    // (ADR 0789).
    //
    // `audit_log.tenant_id` is deliberately EXEMPT from tenant teardown and the
    // tenant fold (`TENANT_BULK_EXEMPT_TABLES` in the adapters): security
    // events persist past deletion by design.
    //
    // No index on the child tables' `tenant_id` yet: nothing queries by it until
    // database-enforced isolation lands, and building one on `events` here would
    // hold a write lock on the largest table in the system.
    //
    // Lock bound (grade-code MIG-1). Each `ALTER` needs an ACCESS EXCLUSIVE lock
    // for a moment, but WAITING for it queues every later reader and writer of
    // that table behind it — and the previous revision is still writing `events`
    // while this boots. `lock_timeout` makes a contended step fail fast (the
    // step rolls back whole and the next boot retries it, ADR 1163) instead of
    // stalling the live run log. `SET LOCAL` is scoped to the step's own
    // transaction (ADR 1163: every step runs in one), so it never leaks into
    // later steps or the pooled session.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`
      ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE events ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE interrupts ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE invocation_log ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE invocation_claim ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      DROP INDEX IF EXISTS idx_events_run_seq;
      DROP INDEX IF EXISTS idx_workspace_files_owner;
    `);
    // The audit index is built as its own statement, under the same lock bound.
    // A plain CREATE INDEX holds a lock that blocks writes to `audit_log` for
    // the build (a scan of the table). An operator with a large `audit_log` can
    // pre-build it without that lock, `CREATE INDEX CONCURRENTLY IF NOT EXISTS
    // idx_audit_tenant_ts ON audit_log (tenant_id, timestamp DESC) WHERE
    // tenant_id IS NOT NULL;`, before deploying, and this statement is then a
    // no-op (IF NOT EXISTS) — the route mig 49 documents for `runs`. On a fresh
    // or small table every row is still NULL here, so the partial index is
    // near-empty and the build is a short scan.
    await client.query(
      `CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit_log (tenant_id, timestamp DESC) WHERE tenant_id IS NOT NULL;`,
    );
  },
  54: async (client) => {
    // ADR 1180 P2 (DOC-2 expand) — `host_ext_kv` gains the columns the feature
    // store will be read by. Mirrors sqlite mig 56. EXPAND ONLY: nothing reads
    // them yet, CAS still compares text, and every existing row keeps NULLs (a
    // later backfill on the ADR 1164 runner fills `ns`/`tenant_id`).
    //  - `ns`: the owning collection name, stamped at write time (it cannot be
    //    parsed from the key: `hostext:workflow:ownership:<id>`).
    //  - `tenant_id`: stamped only by a writer that knows it.
    //  - `version`: bumped BY THE DATABASE on every write. `ADD COLUMN … NOT NULL
    //    DEFAULT 0` with a constant default is metadata-only on Postgres 11+ (no
    //    table rewrite), so a pre-existing row reads 0 until its next write.
    //  - `expires_at`: ISO-8601 TEXT like `updated_at`; nothing writes it yet.
    // IF NOT EXISTS throughout, so the step is safe to re-run.
    await client.query(`
      ALTER TABLE host_ext_kv ADD COLUMN IF NOT EXISTS ns TEXT;
      ALTER TABLE host_ext_kv ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE host_ext_kv ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 0;
      ALTER TABLE host_ext_kv ADD COLUMN IF NOT EXISTS expires_at TEXT;
    `);
    // The indexes are built as their own statements, the mig 49 route. A plain
    // CREATE INDEX blocks writes to `host_ext_kv` for one scan of the table (the
    // ~87k-row table measured in mig 31 builds in seconds, and the new columns
    // are all NULL, so the entries are tiny). An operator with a much larger
    // table can pre-build both without the write lock before deploying, and
    // these statements are then no-ops:
    //   CREATE INDEX CONCURRENTLY IF NOT EXISTS host_ext_kv_ns_tenant ON host_ext_kv (ns, tenant_id);
    //   CREATE INDEX CONCURRENTLY IF NOT EXISTS host_ext_kv_expires_at ON host_ext_kv (expires_at) WHERE expires_at IS NOT NULL;
    await client.query(`CREATE INDEX IF NOT EXISTS host_ext_kv_ns_tenant ON host_ext_kv (ns, tenant_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS host_ext_kv_expires_at ON host_ext_kv (expires_at) WHERE expires_at IS NOT NULL;`);
  },
  55: async (client) => {
    // ADR 1186 (WS14 ANA-2) — the analytics event outbox. Mirrors sqlite mig 57.
    // A NEW, empty table, so no lock on any existing one. EXPAND ONLY: nothing
    // reads it yet, and nothing writes it unless OPENWOP_ANALYTICS_OUTBOX=on.
    // Named apart from `dispatch_outbox` (the run-dispatch queue) on purpose.
    //  - `dedupe_key` UNIQUE: a retried write is `ON CONFLICT DO NOTHING`.
    //  - `tenant_id` NOT NULL: tenant teardown and the anon→user fold reach the
    //    table through the `tenant_id` introspection (ADR 0284).
    //  - `exported_at` NULL until the exporter (ANA-3) has shipped the row; the
    //    partial index is the exporter's work queue.
    await client.query(`
      CREATE TABLE IF NOT EXISTS analytics_event_outbox (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        subject_ref TEXT NOT NULL,
        event_type TEXT NOT NULL,
        occurred_at TIMESTAMPTZ NOT NULL,
        source TEXT NOT NULL,
        properties JSONB NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        exported_at TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_outbox_unexported ON analytics_event_outbox (created_at) WHERE exported_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_analytics_outbox_tenant ON analytics_event_outbox (tenant_id, occurred_at);
    `);
  },
  56: async (client) => {
    // ADR 1180 P7 (D5, DOC-10) — a JSONB copy of each `host_ext_kv` value,
    // written beside the TEXT `v`. Mirrors sqlite mig 58 (a marker: sqlite keeps
    // `v` only and reads it with json_extract). EXPAND ONLY: nothing reads it
    // yet. Nullable with no default, so `ADD COLUMN` is catalog-only (no table
    // rewrite, a brief ACCESS EXCLUSIVE lock and no scan). Existing rows read
    // NULL until their next write or the `kv-json-copy` backfill (ADR 1164
    // runner). NULL means "no copy" (a value that is not JSON stays NULL for
    // good). No index yet: the read switch adds expression indexes (DOC-6).
    // IF NOT EXISTS, so the step is safe to re-run.
    // KVJ-2 (grade fix) — bound the ACCESS EXCLUSIVE wait on the busiest table,
    // as mig 53 does: a contended step fails fast and rolls back whole (ADR
    // 1163), and the next boot retries it, instead of queueing every reader and
    // writer of `host_ext_kv` behind it. `SET LOCAL` ends with the step's own
    // transaction.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`ALTER TABLE host_ext_kv ADD COLUMN IF NOT EXISTS v_json JSONB;`);
    // ADR 1180 P7 review (HIGH-4) — a binary from before this step (a superseded
    // revision still serving, or a rollback) writes `v` and never `v_json`. That
    // would leave the copy of the OLD value in place for good: the backfill
    // fills NULL rows only. So a write that changes `v` without changing
    // `v_json` clears the copy; NULL is always correct, and the backfill then
    // refills it. A new-binary write whose new copy happens to equal the old one
    // (the same JSON re-spaced) is cleared too, which costs that row its copy
    // until the backfill, never correctness. `UPDATE OF v` fires for a plain
    // UPDATE and for the DO UPDATE arm of INSERT … ON CONFLICT that sets `v`;
    // the backfill's fill sets only `v_json`, so it never fires there. CREATE OR
    // REPLACE + DROP IF EXISTS, so the step stays re-runnable.
    try {
      await client.query(`
        CREATE OR REPLACE FUNCTION host_ext_kv_vjson_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.v IS DISTINCT FROM OLD.v AND NEW.v_json IS NOT DISTINCT FROM OLD.v_json THEN
            NEW.v_json := NULL;
          END IF;
          RETURN NEW;
        END $$;
      `);
    } catch (err) {
      // pg-mem (the hermetic vitest harness) has no plpgsql and cannot parse
      // CREATE TRIGGER, the mig 31 situation: skip the guard there (it only
      // protects against an old binary, which no hermetic test runs). Real
      // Postgres always has plpgsql and never reaches this branch; anything
      // other than pg-mem's missing-language error still throws.
      if (!(err instanceof Error) || !/language "plpgsql"/i.test(err.message)) throw err;
      // KVJ-6 — never silent: a real Postgres reaching this branch would run
      // with no guard, so say so (pg-mem prints it once per hermetic boot).
      console.warn('[storage] mig 56: plpgsql is unavailable (pg-mem); the host_ext_kv v_json guard trigger was NOT created');
      return;
    }
    await client.query(`DROP TRIGGER IF EXISTS host_ext_kv_vjson_guard ON host_ext_kv;`);
    // KVJ-3 (grade fix) — `WHEN (OLD.v_json IS NOT NULL)`: a row with no copy
    // has nothing to clear, so the function is not even called for it (every
    // write before the backfill reaches it, and every non-JSON row for good).
    await client.query(`
      CREATE TRIGGER host_ext_kv_vjson_guard BEFORE UPDATE OF v ON host_ext_kv
        FOR EACH ROW WHEN (OLD.v_json IS NOT NULL) EXECUTE FUNCTION host_ext_kv_vjson_guard();
    `);
  },
  57: async (client) => {
    // ADR 1202 (WS15 SEC-3) — `byok_secrets.expires_at`. Mirrors sqlite mig 59
    // (on `byok_tenant_secrets`). EXPAND ONLY: nullable with no default, so
    // `ADD COLUMN` is catalog-only (no rewrite, no scan). Every existing row
    // reads NULL = never expires; nothing writes a value until
    // OPENWOP_BYOK_ANON_PERSIST=on stores an anonymous-tenant row. The partial
    // index is the retention sweep's purge queue (empty on an install that never
    // enables the option). A FULL index, not a partial one: pg-mem (the
    // hermetic harness) answers `expires_at IS NULL OR …` through a partial
    // `WHERE expires_at IS NOT NULL` index and drops every NULL row, which
    // would hide every signed-in secret in tests (MEASURED). The table is one
    // row per (tenant, ref), so the NULL entries cost little. The lock wait is bounded like mig 56's: a contended
    // step rolls back whole and the next boot retries it.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`ALTER TABLE byok_secrets ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_byok_secrets_expires ON byok_secrets (expires_at);`);
  },
  58: async (client) => {
    // ADR 1185 ISO-9 (corrected scope, Data A+ Wave 3 P6) — a tenant key on the
    // four tables that had none: `chat_messages`, `relay_outbound`,
    // `effect_escape_ledger` and `run_budget`. Mirrors sqlite mig 60.
    //
    // EXPAND ONLY. Each column is NULLABLE WITH NO DEFAULT, so `ADD COLUMN` is a
    // catalog change: no table rewrite and no scan. New rows are stamped at write
    // time from their parent (session, relay device, run) or, for `run_budget`,
    // from the caller's tenant. Rows that predate the column are filled by the
    // `parent-tenant-columns` conversion (ADR 1164 runner), never here: a boot
    // migration must not do work proportional to data volume (ADR 0789).
    //
    // No index on these columns: nothing reads by them until database-enforced
    // isolation (ADR 1185 group 3), and the tenant-wide bulk operations reach the
    // rows through their parent keys (`PARENT_TENANT_TABLES`, `auditTenant.ts`).
    //
    // Lock bound, as migs 53 and 56: each ALTER takes ACCESS EXCLUSIVE for a
    // moment, and WAITING for it would queue every later reader and writer of the
    // table behind it while the previous revision still serves. A contended step
    // fails fast, rolls back whole (ADR 1163), and the next boot retries it.
    // `SET LOCAL` ends with the step's own transaction. IF NOT EXISTS throughout,
    // so the step is safe to re-run.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`
      ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE relay_outbound ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE effect_escape_ledger ADD COLUMN IF NOT EXISTS tenant_id TEXT;
      ALTER TABLE run_budget ADD COLUMN IF NOT EXISTS tenant_id TEXT;
    `);
  },
  59: async (client) => {
    // ADR 1200 SEC-7 finding — `messaging_routing_rules.workflow_id` becomes
    // NULLABLE. Mirrors sqlite mig 61. Mig 9 created it `NOT NULL`, and mig 13
    // then let a rule bind to an agent INSTEAD of a workflow (the route enforces
    // exactly one of the two). So every agent-only rule failed its insert and
    // `POST …/messaging/routing` answered 500. Found by the storage contract
    // suite.
    //
    // EXPAND ONLY. `DROP NOT NULL` is a catalog change: no rewrite, no scan, and
    // every existing row keeps its workflow_id. It is idempotent (dropping an
    // absent NOT NULL is a no-op). The lock wait is bounded like migs 53, 56 and 57: a
    // contended step rolls back whole and the next boot retries it.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`ALTER TABLE messaging_routing_rules ALTER COLUMN workflow_id DROP NOT NULL;`);
  },
  60: async () => {
    // migration-kind: expand
    // ADR 1008 P1 — a deliberate NO-OP that marks a code change, not a schema
    // change. Mirrors sqlite mig 62, which drops `envelope_correlations` there.
    //
    // From this version on no binary reads, writes or deletes
    // `envelope_correlations`: ADR 1007 deleted its only writer, and ADR 1008
    // P1 deleted its storage methods and its run-child cascade deletes. Every
    // binary BEFORE this version still deletes from it (in deleteRun, the
    // retention prune, tenant teardown and the run-child gauge), so dropping
    // the table under such a binary would fail those paths. That happens during
    // a rolling deploy (the previous revision keeps serving, and keeps running
    // its daemons, while this one boots) and after a rollback.
    //
    // So the drop is a separate CONTRACT step, Postgres mig 61 (ADR 1008 P2),
    // declared `expands=pg:60`: the migration guard (ADR 1169 F6) lets it run
    // only once this version has been live and healthy for the contract
    // window, i.e. once no deployed revision or rollback target still names the
    // table. SQLite has one process and no rolling deploy, so it drops at once.
  },
  61: async (client) => {
    // migration-kind: contract expands=pg:60
    // ADR 1008 P2 — drop `envelope_correlations` (created by mig 3, indexed by
    // mig 4). Mirrors sqlite mig 62 (the drop there, one release earlier) and
    // sqlite mig 63 (the lockstep no-op).
    //
    // A CONTRACT: every binary before pg mig 60 still deletes from this table,
    // so this may run only once mig 60 has been live and healthy for the
    // contract window (ADR 1169 F6; `scripts/migration-guard.mjs` reads the
    // declaration above, and until then grants the revision only up to 60, so
    // the boot stops before this step: decision 2026-12-20, `PG_CONTRACTS`
    // below). No binary from mig
    // 60 on names the table (`adr1222-run-children` guards that). Production
    // held 0 rows, with 0 inserts and 0 deletes ever recorded (measured
    // read-only, 2026-12-19).
    //
    // Dropping the table drops its index and the ADR 1222 run foreign key the
    // reconciler put on it. The lock wait is bounded like migs 53 and 56–59: a
    // contended step rolls back whole and the next boot retries it. IF EXISTS,
    // so a re-run is a no-op.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`DROP TABLE IF EXISTS envelope_correlations;`);
  },
  62: async (client) => {
    // migration-kind: expand
    // ADR 1221 P2 — `host_ext_kv_ns_expires`, the class sweep's selection
    // index: `kvExpiredPage` / `kvCountExpired` read `ns = $1 AND expires_at <
    // $2` ordered by `expires_at`. Mirrors sqlite mig 64.
    //
    // A FULL index, not `WHERE expires_at IS NOT NULL`: pg-mem (the hermetic
    // harness) answers a query through a partial index without applying the
    // index's predicate (the mig 57 measurement), and a partial index LED BY
    // `ns` would be picked for every `ns = …` query and hide rows with no
    // expiry. Most rows have no expiry (permanent classes), so their entries
    // are small.
    //
    // EXPAND ONLY: nothing older reads it. A plain CREATE INDEX blocks writes to
    // `host_ext_kv` for one scan of the table, the mig 54 trade (seconds on the
    // reference install's ~316k rows). An operator with a much larger table can
    // pre-build it without the write lock before deploying, and this is then a
    // no-op:
    //   CREATE INDEX CONCURRENTLY IF NOT EXISTS host_ext_kv_ns_expires ON host_ext_kv (ns, expires_at);
    // The lock wait is bounded like migs 56–61: a contended step rolls back
    // whole and the next boot retries it.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`CREATE INDEX IF NOT EXISTS host_ext_kv_ns_expires ON host_ext_kv (ns, expires_at);`);
  },
  63: async (client) => {
    // migration-kind: expand
    // Who registered a webhook (ADR 0755 correction 2026-12-23). Mirrors sqlite mig
    // 65; see it for why NULL is kept. `ADD COLUMN` with no DEFAULT rewrites nothing.
    // The lock wait is bounded like migs 53 and 56–62.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS created_by TEXT;`);
  },
  64: async (client) => {
    // migration-kind: expand
    // ADR 1226 P5a — `idx_runs_completed`, for `listRunsCompletedBetween`: the
    // daily run-cost reconcile pages yesterday's terminal runs by
    // `completed_at DESC, run_id DESC`. Mirrors sqlite mig 66.
    //
    // EXPAND ONLY: nothing older reads it. A plain CREATE INDEX blocks writes to
    // `runs` for one scan of the table, the mig 54 trade. An operator with a
    // large `runs` table can pre-build it without the write lock first, and
    // this is then a no-op:
    //   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_runs_completed ON runs (completed_at, run_id);
    // The lock wait is bounded like migs 56–63.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_runs_completed ON runs (completed_at, run_id);`);
  },
  65: async (client) => {
    // migration-kind: expand
    // ADR 1219 D3 (BLOB-10) — `media_bytes`: a media asset's raw bytes for an
    // install with no object store, so they leave the feature store's scans,
    // lists and JSONB copies. Mirrors sqlite mig 67. EXPAND ONLY: this release
    // reads `bytesAt: 'table'` rows; no write path targets the table yet.
    // `content` is STORAGE EXTERNAL: media is already compressed, and an
    // uncompressed TOAST value lets `substring` read only the chunks a range needs.
    // A new, empty table: no lock on any existing table. Bounded like migs 53–64.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`CREATE TABLE IF NOT EXISTS media_bytes (
      tenant_id TEXT NOT NULL,
      token TEXT NOT NULL,
      content BYTEA NOT NULL,
      size_bytes BIGINT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, token)
    );`);
    try {
      await client.query(`ALTER TABLE media_bytes ALTER COLUMN content SET STORAGE EXTERNAL;`);
    } catch (err) {
      // pg-mem (the hermetic vitest harness) cannot parse SET STORAGE, the mig 56
      // situation. Real Postgres always accepts it and never reaches this branch;
      // any other error still throws. Not silent: the column then compresses.
      if (!(err instanceof Error) || !/failed to parse[\s\S]*SET STORAGE EXTERNAL/i.test(err.message)) throw err;
      console.warn('[storage] mig 65: SET STORAGE EXTERNAL is unavailable (pg-mem); media_bytes.content keeps the default storage');
    }
  },
  66: async (client) => {
    // migration-kind: contract expands=pg:59
    // A CONTRACT under ADR 1169 F6: ADD CONSTRAINT tightens, even NOT VALID (an old
    // binary's new row can be refused), so the migration guard runs it only once
    // mig 59, the step that made `workflow_id` nullable, has been live and healthy
    // for the contract window. The route already refuses a rule with neither
    // target, so no binary depends on this step having run.
    // MSG-2 (data A+ assessment) — a routing rule names a workflow or an agent.
    // The route enforces exactly one (`features/messaging`), and mig 59 made
    // `workflow_id` nullable for agent-only rules, so nothing in the database
    // stopped a rule with neither. Mirrors sqlite mig 68.
    //
    // NOT VALID: new and updated rows are checked, existing rows are not scanned,
    // and the ACCESS EXCLUSIVE lock is held for a catalog change only. A row that
    // already breaks it stays readable. `VALIDATE CONSTRAINT` is a later migration,
    // once PROBE-28 reads 0. DROP IF EXISTS first, so a retried step is a no-op.
    // The lock wait is bounded like migs 53–65.
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    await client.query(`ALTER TABLE messaging_routing_rules DROP CONSTRAINT IF EXISTS messaging_routing_rules_target;`);
    try {
      await client.query(`ALTER TABLE messaging_routing_rules ADD CONSTRAINT messaging_routing_rules_target CHECK (workflow_id IS NOT NULL OR agent_id IS NOT NULL) NOT VALID;`);
    } catch (err) {
      // pg-mem (the hermetic vitest harness) cannot parse NOT VALID, the mig 56
      // situation. Real Postgres parses it, so anything else still throws, and the
      // constraint is witnessed on real Postgres (storage-contract-postgres-live).
      if (!(err instanceof Error) || !/failed to parse/i.test(err.message)) throw err;
      console.warn('[storage] mig 66: NOT VALID is unparseable here (pg-mem); the messaging_routing_rules_target check was NOT created');
    }
  },
  67: async (client) => {
    // migration-kind: expand after=pg:61,pg:66
    // MSG-2 VALIDATE — mig 66 added the routing-rule CHECK as NOT VALID, so rows
    // written before it were never scanned. This step validates it, but ONLY when no
    // row breaks it: VALIDATE fails the whole step (and the boot) on one bad row,
    // and one install's PROBE-28 cannot vouch for every install. With a bad row the
    // check stays NOT VALID (new and updated rows are still refused) and the boot
    // warns; Data Health / PROBE-28 is how an operator finds the row.
    // Expand, not contract: an old binary's writes are refused by mig 66 already,
    // and VALIDATE adds no refusal. It takes SHARE UPDATE EXCLUSIVE, so reads and
    // writes go on while it scans. It still sits after contract 66, so it runs only
    // once 66 is granted (the steps are strictly ordered).
    await client.query(`SET LOCAL lock_timeout = '5s'`);
    let pending: boolean;
    try {
      const r = await client.query(`SELECT 1 FROM pg_constraint WHERE conname = 'messaging_routing_rules_target' AND NOT convalidated`);
      pending = r.rows.length > 0;
    } catch (err) {
      // pg-mem (the hermetic vitest harness) has no pg_constraint and never created
      // the check (mig 66). Real Postgres always has the catalog; anything else throws.
      if (!(err instanceof Error) || !/pg_constraint|convalidated/i.test(err.message)) throw err;
      console.warn('[storage] mig 67: pg_constraint is unavailable here (pg-mem); nothing to validate');
      return;
    }
    if (!pending) return; // validated already, or mig 66 left no check (a re-run is a no-op)
    const bad = await client.query(`SELECT count(*)::int AS n FROM messaging_routing_rules WHERE workflow_id IS NULL AND agent_id IS NULL`);
    const n = Number((bad.rows[0] as { n?: unknown } | undefined)?.n ?? 0);
    if (n > 0) {
      console.warn(`[storage] mig 67: ${n} routing rule(s) name neither a workflow nor an agent; messaging_routing_rules_target stays NOT VALID (MSG-2, PROBE-28)`);
      return;
    }
    await client.query(`ALTER TABLE messaging_routing_rules VALIDATE CONSTRAINT messaging_routing_rules_target;`);
  },
};

/** The step that adds `webhooks.created_by`. The writer names the column only once this
 *  step has RUN (`stepApplied`): a boot that stopped below it (a pre-ADR-1374 runner not
 *  granted the contract at 61 stopped at 60) must still register webhooks. Renumber it
 *  WITH the step above. */
export const WEBHOOK_CREATOR_VERSION = 63;

/** Highest defined migration — DERIVED from MIGRATIONS, never a hand-bumped cap.
 *  A separate literal silently skipped a newly-added migration (the `recipient_role`
 *  drift, #935): the runner loops `current+1 … LATEST`, so a stale cap means the
 *  migration never executes. Deriving makes "add a migration, forget the cap"
 *  structurally impossible. */
export const LATEST_SCHEMA_VERSION = Math.max(...Object.keys(MIGRATIONS).map(Number));

/**
 * The declared CONTRACT steps (ADR 1169 F6): version → the expand it completes.
 * Every entry here carries `// migration-kind: contract expands=pg:N` in its body
 * and vice versa (`adr1163-migration-lock.test.ts` (ADR 1169 F6 block)); the deploy scripts read the
 * comments, this runner reads the map.
 *
 * Decision 2026-12-20 (ADR 1169 F6, "expand now, contract later"): the boot runner
 * does not run a contract the revision was not granted. A contract's CODE half
 * therefore ships with (or before) its expand: a binary at or past the contract's
 * version must run correctly on a schema where the contract has not run. Code that
 * needs the contract's effect (an `ON CONFLICT` on a new unique index, a dropped name
 * reused) belongs in a release after the contract.
 *
 * > CORRECTED 2026-12-25 (ADR 1374): the runner used to STOP before the first
 * > ungranted contract, so every later step waited with it. It now SKIPS the
 * > contract (and the steps that declare they depend on it, `PG_AFTER`), applies
 * > every other step in order, and records the skipped versions in
 * > `__schema_version.deferred_versions`; a later boot with the grant runs each one
 * > exactly once.
 */
export const PG_CONTRACTS: Readonly<Record<number, { readonly expands: number }>> = {
  61: { expands: 60 },
  66: { expands: 59 },
};

/**
 * Declared ORDER dependencies (ADR 1374): version → the earlier versions it must
 * run after. A step whose dependency has not run (a deferred contract, or a step
 * itself waiting) is deferred with it and runs on the boot after its dependency
 * does. A contract implicitly depends on the expand it completes (`PG_CONTRACTS`).
 *
 * Every entry here carries `after=pg:N[,pg:M]` on its `// migration-kind:` line and
 * vice versa (`adr1163-migration-lock.test.ts`, ADR 1374 block). A step that is NOT
 * declared runs past a deferred contract; the migration guard and the same test
 * refuse an undeclared step that names any SQL object a deferred (or any) earlier
 * contract names, and one whose objects cannot be read (fail closed).
 */
export const PG_AFTER: Readonly<Record<number, readonly number[]>> = {
  // MSG-2 VALIDATE checks the constraint contract 66 adds, so it waits for 66 (and
  // for 61, which 66 itself waits behind: the grant is a ceiling).
  67: [61, 66],
};

/** The steps `version` must run after: its declared `after` list plus, for a
 *  contract, the expand it completes. Mirrors `stepDeps` in scripts/lib/pg-contract-grant.mjs. */
export function stepDeps(
  version: number,
  contracts: Readonly<Record<number, { readonly expands: number }>>,
  after: Readonly<Record<number, readonly number[]>>,
): number[] {
  const deps = new Set<number>(after[version] ?? []);
  const c = contracts[version];
  if (c) deps.add(c.expands);
  return [...deps];
}

/** A step that did not run on this boot, and why (ADR 1374). */
export interface PendingMigration {
  readonly version: number;
  /** `contract-not-granted`: a declared contract above the grant. `after-pending`:
   *  a step whose dependency (`stepDeps`) has not run. `unknown-step`: recorded as
   *  not run by an earlier boot, above this binary's newest migration (a rollback),
   *  so this binary cannot run it and leaves it recorded. */
  readonly reason: 'contract-not-granted' | 'after-pending' | 'unknown-step';
  /** The contract's expand, for a contract; else null. */
  readonly expands: number | null;
  /** For `after-pending`: the dependencies that have not run. */
  readonly waitsFor: readonly number[];
}

/** What one `applyMigrations` call did. `to` is the version recorded afterwards: the
 *  highest step that has run. Every step at or below it ran EXCEPT those in
 *  `pending` (ADR 1374). `deferred` is the first contract not granted, kept for
 *  callers written before ADR 1374. */
export interface MigrationResult {
  from: number;
  to: number;
  applied: number[];
  pending: PendingMigration[];
  deferred: { version: number; expands: number } | null;
}

/** Has step `version` run? True when it is at or below the recorded version and
 *  not pending (ADR 1374): `result.to >= v` alone is wrong once steps can be
 *  skipped past. */
export function stepApplied(result: Pick<MigrationResult, 'to' | 'pending'>, version: number): boolean {
  return result.to >= version && !result.pending.some((p) => p.version === version);
}

/** `"61,66"` → [61, 66]; '' / null → []. A part that is not an integer is a
 *  corrupt record and refuses the boot rather than being dropped. */
export function parseDeferredVersions(raw: string | null | undefined): number[] {
  const s = (raw ?? '').trim();
  if (s === '') return [];
  return s.split(',').map((part) => {
    const t = part.trim();
    if (!/^\d+$/.test(t)) throw new Error(`__schema_version.deferred_versions is corrupt: "${s.slice(0, 80)}"`);
    return Number(t);
  });
}

const formatDeferredVersions = (versions: Iterable<number>): string =>
  [...new Set(versions)].sort((a, b) => a - b).join(',');

/**
 * Which contracts this boot may run: `'all'` (the behaviour before the decision)
 * or a ceiling N (contracts at versions <= N). From `OPENWOP_PG_CONTRACT_GRANT`,
 * which deploy.sh stamps on each revision from the migration guard's decision.
 */
export type ContractGrant = 'all' | number;

/** Unset, '' or 'all' → 'all'; a non-negative integer → that ceiling; anything
 *  else → 0 with `invalid` set: a typo must never widen the grant. Mirrors
 *  `parseContractGrant` in scripts/lib/pg-contract-grant.mjs. */
export function parseContractGrant(raw: string | undefined): { grant: ContractGrant; invalid?: string } {
  const s = (raw ?? '').trim();
  if (s === '' || s.toLowerCase() === 'all') return { grant: 'all' };
  if (/^\d+$/.test(s)) return { grant: Number(s) };
  return { grant: 0, invalid: s };
}

/** May the contract at `version` run under `grant`? */
export function contractGranted(grant: ContractGrant, version: number): boolean {
  return grant === 'all' || version <= grant;
}

/**
 * Apply every pending schema migration, ONE TRANSACTION PER STEP (ADR 1163).
 *
 * Each step runs inside `BEGIN … COMMIT` together with the write that stamps
 * its version, so a step either lands whole WITH its stamp or not at all. Before
 * ADR 1163 the version was written once, after the last step: a crash between
 * steps left the schema ahead of the stamp, and the next boot re-ran steps that
 * were not all re-runnable (v21, v22 and v34 were plain `ADD COLUMN` /
 * `DROP CONSTRAINT`). Postgres DDL is transactional, so this is exact.
 *
 * A step MUST NOT need to run outside a transaction (`CREATE INDEX
 * CONCURRENTLY`, `VACUUM`, `ALTER TYPE … ADD VALUE` on old servers). None does
 * today. If one ever must, give it its own runner path; do not weaken this one.
 *
 * SKIPPED STEPS (ADR 1374, correcting ADR 1169 F6's "stop"). A declared CONTRACT
 * (`PG_CONTRACTS`) runs only when `opts.contractGrant` allows it. One it does not
 * allow is SKIPPED, and so is every step whose dependency (`stepDeps`: its
 * declared `PG_AFTER` list, or a contract's own expand) is skipped. Every other
 * step runs, in version order. The state is one row:
 *
 *   __schema_version.version            the highest step that has run
 *   __schema_version.deferred_versions  the steps at or below it (or trailing it)
 *                                       that have NOT run, as "61,66" ('' = none)
 *
 * So a database that never skipped anything reads exactly as before (the column
 * defaults to ''), and a binary from before ADR 1374, which reads only `version`,
 * sees the highest step run: it applies nothing below it and never runs a skipped
 * contract (that waits for a binary with this runner). Each skipped step is
 * written into the list in the transaction of the next step that runs past it,
 * and removed in the transaction that runs it, so a later boot with the grant runs
 * it exactly once. The order on such a database differs from a fresh install's
 * (61 after 62–64); the guard and `adr1163-migration-lock.test.ts` refuse a step
 * that runs past a skipped one while naming an object the skipped one names, so
 * the two orders end at the same schema (witnessed on a real server by the
 * ADR 1374 block of `adr1163-migration-lock-postgres-live.test.ts`).
 *
 * A recorded skipped step above this binary's newest migration (a rollback to an
 * older binary) is kept in the list untouched: this binary cannot run it.
 *
 * The default grant is `'all'`, the behaviour before ADR 1169 F6's decision.
 *
 * This function takes NO lock. Production boots go through
 * {@link applyMigrationsLocked}, which serialises instances. `migrations`,
 * `opts.contracts` and `opts.after` are injectable for tests only.
 */
export async function applyMigrations(
  client: Queryable,
  migrations: Record<number, (client: Queryable) => Promise<void>> = MIGRATIONS,
  opts: {
    contractGrant?: ContractGrant;
    contracts?: Readonly<Record<number, { readonly expands: number }>>;
    after?: Readonly<Record<number, readonly number[]>>;
  } = {},
): Promise<MigrationResult> {
  const grant = opts.contractGrant ?? 'all';
  const contracts = opts.contracts ?? PG_CONTRACTS;
  const after = opts.after ?? PG_AFTER;
  await client.query(`
    CREATE TABLE IF NOT EXISTS __schema_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL
    );
  `);
  // ADR 1374: the skipped steps. A DEFAULT, so an older binary's INSERT (which
  // names three columns) and UPDATE (which sets two) leave a valid row.
  await client.query(`ALTER TABLE __schema_version ADD COLUMN IF NOT EXISTS deferred_versions TEXT NOT NULL DEFAULT ''`);
  const cur = await client.query<{ version: number; deferred_versions: string | null }>(
    `SELECT version, deferred_versions FROM __schema_version WHERE id = 1`,
  );
  const current = cur.rows[0] ? Number(cur.rows[0].version) : 0;
  const recorded = parseDeferredVersions(cur.rows[0]?.deferred_versions);
  const latest = Math.max(...Object.keys(migrations).map(Number));
  let stamped = cur.rows.length > 0;
  let version = current;
  const applied: number[] = [];
  const pending = new Set<number>(recorded);
  const pendingOut: PendingMigration[] = [];
  const todo = [...new Set([...recorded.filter((v) => v <= latest), ...Array.from({ length: Math.max(0, latest - current) }, (_, i) => current + 1 + i)])]
    .sort((a, b) => a - b);

  for (const v of todo) {
    const migration = migrations[v];
    if (!migration) throw new Error(`Missing Postgres migration for schema version ${v}`);
    const contract = contracts[v];
    const waitsFor = stepDeps(v, contracts, after).filter((d) => pending.has(d)).sort((a, b) => a - b);
    if (contract && !contractGranted(grant, v)) {
      pending.add(v);
      pendingOut.push({ version: v, reason: 'contract-not-granted', expands: contract.expands, waitsFor });
      continue;
    }
    if (waitsFor.length > 0) {
      pending.add(v);
      pendingOut.push({ version: v, reason: 'after-pending', expands: contract?.expands ?? null, waitsFor });
      continue;
    }
    const nextVersion = Math.max(version, v);
    const rest = [...pending].filter((p) => p !== v);
    await client.query('BEGIN');
    try {
      await migration(client);
      if (stamped) {
        await client.query(
          `UPDATE __schema_version SET version = $1, deferred_versions = $2, applied_at = NOW() WHERE id = 1`,
          [nextVersion, formatDeferredVersions(rest)],
        );
      } else {
        await client.query(
          `INSERT INTO __schema_version (id, version, deferred_versions, applied_at) VALUES (1, $1, $2, NOW())`,
          [nextVersion, formatDeferredVersions(rest)],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { /* connection already broken */ });
      throw new Error(
        `Postgres schema migration v${v} failed and was rolled back; the database is at v${version}` +
          (rest.length ? ` with ${formatDeferredVersions(rest)} not run` : '') + ': ' +
          (err instanceof Error ? err.message : String(err)),
        { cause: err },
      );
    }
    stamped = true;
    pending.delete(v);
    version = nextVersion;
    applied.push(v);
  }
  // Steps skipped AFTER the last step that ran (a trailing contract) are recorded
  // too, so the row always names every step that has not run. One write, only when
  // the list changed; a fresh database whose first step is skipped gets its row.
  const finalList = formatDeferredVersions(pending);
  if (finalList !== formatDeferredVersions(recorded) || (!stamped && pending.size > 0)) {
    if (stamped) {
      await client.query(`UPDATE __schema_version SET deferred_versions = $1 WHERE id = 1`, [finalList]);
    } else {
      await client.query(
        `INSERT INTO __schema_version (id, version, deferred_versions, applied_at) VALUES (1, $1, $2, NOW())`,
        [version, finalList],
      );
    }
  }
  const firstContract = pendingOut.find((p) => p.reason === 'contract-not-granted');
  return {
    from: current,
    to: version,
    applied,
    pending: [...pending].sort((a, b) => a - b).map((v): PendingMigration =>
      pendingOut.find((p) => p.version === v) ?? { version: v, reason: 'unknown-step', expands: null, waitsFor: [] }),
    deferred: firstContract ? { version: firstContract.version, expands: firstContract.expands! } : null,
  };
}

/** Advisory-lock key for schema + app migrations. Two int4 keys: the class is
 *  the ASCII bytes of `owpm` ("OpenWOP migrations"), the object id separates the
 *  schema runner (1) from the app-migration runner (2). Event appends use the
 *  one-argument-hash form with partition ids 1 and 3 (`postgres/index.ts`), a
 *  different key space, so these cannot collide with them. */
export { MigrationLockTimeoutError };

/** SQLSTATE 42883 (undefined_function), or pg-mem's wording for the same. */
function isUndefinedFunction(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === '42883') return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /function pg_(try_)?advisory_(un)?lock\b[^]*does not exist/i.test(msg);
}

export const MIGRATION_LOCK_CLASS = 0x6f77706d;
export const SCHEMA_MIGRATION_LOCK_ID = 1;
export const APP_MIGRATION_LOCK_ID = 2;

/**
 * Run `fn` while holding a SESSION-level advisory lock on `client` (ADR 1163).
 *
 * Session-level, not transaction-level, because the migrations inside open and
 * commit their own transactions. The lock belongs to the connection, so a
 * crashed holder releases it when its connection closes — nothing can stay
 * locked across a dead process. `pg_try_advisory_lock` is polled rather than
 * blocking in `pg_advisory_lock`, so the wait is bounded and observable.
 */
export async function withAdvisoryLock<T>(
  client: Queryable,
  lockId: number,
  fn: () => Promise<T>,
  opts: { timeoutMs?: number; pollMs?: number; onWait?: (waitedMs: number) => void; onUnavailable?: (reason: string) => void } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 10 * 60_000;
  const pollMs = opts.pollMs ?? 500;
  const started = Date.now();
  let announced = false;
  for (;;) {
    let got: { rows: Array<{ locked: boolean }> };
    try {
      got = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock($1, $2) AS locked`,
        [MIGRATION_LOCK_CLASS, lockId],
      );
    } catch (err) {
      // A database with NO advisory-lock functions: pg-mem (every hermetic
      // adapter test), and some Postgres-compatible services an operator may
      // point a white-label install at. Real Postgres always has them. Run
      // unlocked — exactly the behaviour before ADR 1163 — and say so, rather
      // than refuse to boot. Any OTHER error (a dropped connection) is thrown.
      if (!isUndefinedFunction(err)) throw err;
      opts.onUnavailable?.(err instanceof Error ? err.message : String(err));
      return fn();
    }
    // `SELECT pg_try_advisory_lock(…)` returns exactly one row on any real
    // Postgres. No row means this is not a Postgres that implements it (a
    // scripted driver, a partial emulation): polling would wait the whole
    // timeout for an answer that cannot come. Same handling as above.
    if (got.rows.length === 0) {
      opts.onUnavailable?.('pg_try_advisory_lock returned no row');
      return fn();
    }
    if (got.rows[0]?.locked === true) break;
    const waited = Date.now() - started;
    if (waited >= timeoutMs) throw new MigrationLockTimeoutError(waited);
    if (!announced) { announced = true; opts.onWait?.(waited); }
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs));
  }
  try {
    return await fn();
  } finally {
    await client
      .query(`SELECT pg_advisory_unlock($1, $2)`, [MIGRATION_LOCK_CLASS, lockId])
      .catch(() => { /* the connection is gone; the session lock went with it */ });
  }
}

/**
 * The production entry point: serialise schema migrations across instances.
 *
 * Two instances booting together (a scale-out, or a rolling deploy) used to
 * BOTH run every pending step. The second instance now waits, then finds the
 * version already current and applies nothing — `applyMigrations` re-reads the
 * version after the lock is held, which is what makes the wait meaningful.
 */
export async function applyMigrationsLocked(
  client: Queryable,
  opts: { timeoutMs?: number; pollMs?: number; onWait?: (waitedMs: number) => void; onUnavailable?: (reason: string) => void; contractGrant?: ContractGrant } = {},
  migrations: Record<number, (client: Queryable) => Promise<void>> = MIGRATIONS,
): Promise<MigrationResult> {
  return withAdvisoryLock(client, SCHEMA_MIGRATION_LOCK_ID, () => applyMigrations(client, migrations, { contractGrant: opts.contractGrant ?? 'all' }), opts);
}
