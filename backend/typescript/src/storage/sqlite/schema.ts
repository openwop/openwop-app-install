/**
 * sqlite schema for the workflow-engine sample.
 *
 * Migrations are forward-only; each version adds DDL and bumps
 * LATEST_SCHEMA_VERSION. Reference-impl convention only — production
 * deployers should use a real migrator (Knex / Prisma / drizzle).
 */

import type { Database } from 'better-sqlite3';

export const MIGRATIONS: Record<number, (db: Database) => void> = {
  1: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        scope_id TEXT,
        status TEXT NOT NULL,
        inputs TEXT,
        metadata TEXT,
        configurable TEXT,
        callback_url TEXT,
        idempotency_key TEXT,
        parent_run_id TEXT,
        parent_seq INTEGER,
        fork_mode TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        error_code TEXT,
        error_message TEXT,
        current_node_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_runs_tenant_status
        ON runs (tenant_id, status, created_at DESC);
      -- Child-run lookup (snapshot childRuns + the cancel cascade) by parent —
      -- replaces the O(tenant) listRuns+filter scan (see the postgres schema
      -- for the production incident this closed).
      CREATE INDEX IF NOT EXISTS idx_runs_parent
        ON runs (parent_run_id) WHERE parent_run_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS events (
        event_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        type TEXT NOT NULL,
        node_id TEXT,
        payload TEXT,
        timestamp TEXT NOT NULL,
        causation_id TEXT,
        UNIQUE (run_id, sequence)
      );

      CREATE INDEX IF NOT EXISTS idx_events_run_seq
        ON events (run_id, sequence);

      CREATE TABLE IF NOT EXISTS interrupts (
        interrupt_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        data TEXT,
        resume_schema TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_value TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_interrupts_run_node
        ON interrupts (run_id, node_id, resolved_at);

      -- RFC 0056 annotations: created in migration v23 (NOT here) — mirrors
      -- postgres v20. Kept to a single CREATE so long-lived DBs that predate the
      -- table get it via the forward migration.

      CREATE TABLE IF NOT EXISTS webhooks (
        subscription_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        events TEXT NOT NULL,
        tags TEXT,
        secret TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        response_body TEXT NOT NULL,
        response_status INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invocation_log (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        provider_key TEXT NOT NULL,
        result TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, node_id, attempt, provider_key)
      );

      CREATE TABLE IF NOT EXISTS workflows (
        workflow_id TEXT PRIMARY KEY,
        tenant_id TEXT,
        definition TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_log (
        audit_id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        principal_id TEXT,
        action TEXT NOT NULL,
        resource TEXT,
        outcome TEXT,
        payload TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log (timestamp DESC);
    `);
  },
  2: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS byok_secrets (
        credential_ref TEXT PRIMARY KEY,
        -- Encrypted record: JSON-serialized { v, iv, ct, tag } with
        -- AES-256-GCM ciphertext per src/byok/encryption.ts. The raw
        -- secret value MUST NEVER be written to this column.
        encrypted_record TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  3: (db) => {
    // P3.4: tenant-scoped BYOK for signed-in users. The legacy flat
    // table stays for backward-compat (treated as `tenant_id =
    // __global__`); new rows from the KMS-backed signed-in path carry
    // their owning tenant id. Composite PK enforces isolation.
    db.exec(`
      CREATE TABLE IF NOT EXISTS byok_tenant_secrets (
        tenant_id TEXT NOT NULL,
        credential_ref TEXT NOT NULL,
        -- KMS-envelope record per src/byok/kmsEncryption.ts; v: 2.
        -- For local dev (no OPENWOP_BYOK_KMS_KEY) we use an
        -- AES-256-GCM stub KMS so the wire shape is identical.
        encrypted_record TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, credential_ref)
      );
    `);
  },
  4: (db) => {
    // Per-tenant, per-day token usage for managed (server-held-key)
    // providers — see src/providers/managedProvider.ts. Lets us cap
    // each signed-in user's daily consumption against the operator's
    // shared key. `date` is the UTC calendar day in YYYY-MM-DD form.
    db.exec(`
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
  5: (db) => {
    // Envelope-correlation persistence — backs the cross-process replay
    // contract from `ai-envelope.md §"Replay determinism"`. When the
    // envelope acceptor short-circuits on a duplicate correlationId,
    // the in-process Map covers the same-process case; this table
    // covers the recovered-process case (envelope accepted by an
    // instance that then died before its caller persisted downstream
    // state — a recovered instance MUST reply with the SAME outcome
    // rather than re-running the handler against a now-different
    // capability surface).
    //
    // `outcome` stores the JSON-serialized EnvelopeOutcome from
    // src/host/envelopeAcceptor.ts:121, which already carries
    // `redactedPayload` (SR-1 redaction was applied BEFORE caching).
    // Plaintext envelopes never enter this table.
    //
    // Per-(runId, correlationId) primary key matches the in-process
    // Map's keying so test scenarios that swap between the two share
    // the same conflict semantics.
    db.exec(`
      CREATE TABLE IF NOT EXISTS envelope_correlations (
        run_id TEXT NOT NULL,
        correlation_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        envelope_type TEXT NOT NULL,
        recorded_at TEXT NOT NULL,
        PRIMARY KEY (run_id, correlation_id)
      );
    `);
  },
  6: (db) => {
    // Run-scoped index for future cleanup-on-run-terminal queries
    // (`DELETE FROM envelope_correlations WHERE run_id = ?`). The
    // composite PK covers point-lookups but its leading column scan
    // is sufficient for the run-scoped delete — sqlite happily uses
    // the leftmost-prefix of the PK index for this. The explicit
    // index here is belt-and-suspenders for backends where PK index
    // prefix-scan is less reliable, and signals intent at the schema
    // level.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_envelope_correlations_run
        ON envelope_correlations (run_id);
    `);
  },
  7: (db) => {
    // Host-extension chat-session history backing the new
    // `/v1/host/openwop-app/chat/sessions/*` routes (chat improvements
    // plan §2C.1). Two tables: per-session headers (`chat_sessions`)
    // and per-session messages (`chat_messages`) with cascade delete.
    // `tenant_id` lets the routes scope listings per tenant; `meta`
    // is opaque JSON carrying the FE's ChatMessage.meta block
    // (provider/model/tokens/error/citations/etc.) so message-shape
    // evolution doesn't force a new migration.
    db.exec(`
      CREATE TABLE IF NOT EXISTS chat_sessions (
        session_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        title TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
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
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_chat_messages_session
        ON chat_messages (session_id, created_at);
    `);
  },
  8: (db) => {
    // Per-tenant notification inbox (PR #143). Mirrors the postgres
    // schema v6 — same column shape so the row mappers stay parallel.
    // sqlite has no JSONB; `metadata` is TEXT carrying a JSON string.
    db.exec(`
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
        metadata TEXT,
        created_at TEXT NOT NULL,
        read_at TEXT,
        archived_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_notifications_tenant_created
        ON notifications (tenant_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_notifications_tenant_status
        ON notifications (tenant_id, status, created_at DESC);
    `);
  },
  9: (db) => {
    // Web Push subscriptions — mirrors the postgres schema v7. See
    // ../postgres/schema.ts:235 for the rationale; same column shape.
    db.exec(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh_key TEXT NOT NULL,
        auth_key TEXT NOT NULL,
        user_agent TEXT,
        created_at TEXT NOT NULL,
        last_used_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_push_subs_endpoint
        ON push_subscriptions (endpoint);
      CREATE INDEX IF NOT EXISTS idx_push_subs_tenant
        ON push_subscriptions (tenant_id, created_at DESC);
    `);
  },
  10: (db) => {
    // Messaging relay-gateway (demo host-extension; NON-normative). Mirrors
    // ../postgres/schema.ts. Device tokens persisted as SHA-256 hash only.
    db.exec(`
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
        enabled INTEGER NOT NULL DEFAULT 0,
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
  11: (db) => {
    // Messaging policies / routing rules / identities / delivery log
    // (demo host-extension; NON-normative). Mirrors ../postgres/schema.ts.
    db.exec(`
      CREATE TABLE IF NOT EXISTS messaging_policies (
        connector_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        dm_policy TEXT NOT NULL,
        group_policy TEXT NOT NULL,
        require_mention INTEGER NOT NULL DEFAULT 0,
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
  12: (db) => {
    // Envelope v2: carry rich outbound fields (media/components/reactions) as a
    // JSON blob so they survive the relay outbound queue. Mirrors postgres mig 10.
    db.exec(`ALTER TABLE relay_outbound ADD COLUMN extra TEXT;`);
  },
  13: (db) => {
    // Per-session turn history so messaging gets chat-style continuity: each
    // inbound run threads the recent prior turns into `messages[]`, and the
    // assistant reply is persisted on run completion. Mirrors postgres mig 11.
    db.exec(`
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
  14: (db) => {
    // Per-connector access gates: pairing requests (short-lived) + allowlist
    // (approved peers). Mirrors postgres mig 12.
    db.exec(`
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
  15: (db) => {
    // Routing rules may bind to an agent (RFC 0070 dispatch) instead of a
    // workflow. Mutex enforced at the route handler. Mirrors postgres mig 13.
    db.exec(`ALTER TABLE messaging_routing_rules ADD COLUMN agent_id TEXT;`);
  },
  16: (db) => {
    // User-authored agents — backs the Agents-tab "+ Author new" form
    // (`POST /v1/host/openwop-app/agents`) added 2026-05-28. Pack-installed
    // agents stay in the registry as today (RFC 0003 §C); these rows
    // are merged into the same `getAgentRegistry().list()` at boot so
    // `GET /v1/agents` projects both sources without consumers
    // distinguishing. The `agent_id` shape for user records is
    // `user.<tenantId>.<persona-slug>` — the prefix avoids collision
    // with pack-installed ids (which always begin with their pack
    // name, never `user.`).
    //
    // `tool_allowlist` is JSON-encoded text (sqlite has no JSON
    // column type); the shape mirrors `ResolvedAgentManifest.toolAllowlist`.
    // `memory_*` mirror `memoryShape` booleans. `confidence_threshold`
    // is optional (real, 0.0-1.0).
    //
    // `system_prompt` carries the inline body — there's no pack-file
    // ref for user agents; the form fields the text directly. SR-1
    // (RFC 0072 §A: system prompts never cross the read API) still
    // holds: the inventory route projects `systemPromptRef` only, and
    // for user agents that ref is synthesized but not surfaced.
    db.exec(`
      CREATE TABLE IF NOT EXISTS user_agents (
        agent_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        persona TEXT NOT NULL,
        label TEXT,
        description TEXT,
        model_class TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        tool_allowlist TEXT NOT NULL DEFAULT '[]',
        memory_scratchpad INTEGER NOT NULL DEFAULT 0,
        memory_conversation INTEGER NOT NULL DEFAULT 0,
        memory_long_term INTEGER NOT NULL DEFAULT 0,
        confidence_threshold REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_user_agents_tenant
        ON user_agents (tenant_id, created_at DESC);
    `);
  },
  17: (db) => {
    // Per-run serialized scheduler snapshot for DAG-aware resume.
    // Mirrors the postgres `scheduler_snapshot` column (postgres
    // schema already has it). Without this, `persistSnapshot` in
    // executor.ts silently dropped the snapshot on the sqlite path
    // (the in-memory DSN used by the public demo), and every resume
    // fell back to the legacy `resumeFromNodeIndex` path. That path
    // marks every node before the resume index as `completed` and
    // the resume target as `ready` — semantics that work for purely
    // linear workflows but corrupt any DAG with parallel suspends
    // (the other suspended branches get re-launched, suspend again,
    // and the original interrupts pile up). Real symptom: 4 parallel
    // approval nodes, user approves all 4, only the last one
    // actually drives the run forward.
    db.exec(`
      ALTER TABLE runs ADD COLUMN scheduler_snapshot TEXT;
    `);
  },
  18: (db) => {
    // Generic key→JSON store backing the reference app-extension stores (Kanban
    // boards, agent roster, org-chart) so they survive a restart. Coarse by
    // design — each service serializes its whole collection to one key.
    db.exec(`
      CREATE TABLE IF NOT EXISTS host_ext_kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  19: (db) => {
    // Durable webhook-delivery retry queue. Backs the background worker
    // (`webhookWorker.ts`): a delivery is enqueued `pending`, claimed under
    // a time-boxed lease (`claimed_by` + `claim_expires_at`) so multiple
    // worker instances can't double-deliver, then either marked `delivered`
    // (terminal) or rescheduled with backoff — flipping to terminal `dead`
    // once `attempts` reaches `max_attempts`. Epoch-ms integers throughout
    // (the lease/backoff math is purely numeric; no ISO round-trip needed).
    // The (status, next_attempt_at) index serves the due-claim scan.
    db.exec(`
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
        next_attempt_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
        ON webhook_deliveries (status, next_attempt_at);
    `);
  },
  20: (db) => {
    // Multi-instance run-dispatch lease (crash recovery). A dispatching
    // instance stamps `dispatch_owner` (its worker/instance id) + a
    // time-boxed `dispatch_lease_expires_at` (epoch-ms) on a run when it
    // starts executing it. If that instance crashes, the lease expires and
    // a survivor's reaper re-claims the orphaned run (`claimOrphanedRuns`)
    // for re-dispatch — without two instances racing the same run, because
    // the claim runs in a single write transaction and excludes rows whose
    // lease is still live. Both columns are nullable (a run with no live
    // dispatcher carries NULL/NULL). The (status, dispatch_lease_expires_at)
    // index serves the orphan-claim scan.
    db.exec(`
      ALTER TABLE runs ADD COLUMN dispatch_owner TEXT;
      ALTER TABLE runs ADD COLUMN dispatch_lease_expires_at INTEGER;
      CREATE INDEX IF NOT EXISTS idx_runs_dispatch_lease
        ON runs (status, dispatch_lease_expires_at);
    `);
  },
  21: (db) => {
    // Append-only index of agent-attributed runs (RFC 0086). Written once when
    // a run is created carrying heartbeat/schedule/kanban/approval attribution;
    // the live status comes from the runs table at query time (joined), so this
    // row never needs updating. Lets fleet / per-agent / failure activity
    // queries filter by (tenant, roster) directly instead of scanning the most
    // recent N runs and filtering in memory.
    db.exec(`
      CREATE TABLE IF NOT EXISTS agent_run_activity (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        roster_id TEXT NOT NULL,
        agent_id TEXT,
        source TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_agent_run_activity_tenant_roster
        ON agent_run_activity (tenant_id, roster_id, created_at);

      -- Backfill from existing runs so the activity feed isn't empty after this
      -- migration. Pick the first present attribution block (heartbeat →
      -- schedule → kanban → approval), matching recordRunAttribution's priority.
      -- json_extract returns NULL for non-JSON/absent, so the WHERE keeps only
      -- agent-attributed runs.
      INSERT OR IGNORE INTO agent_run_activity (run_id, tenant_id, roster_id, agent_id, source, created_at)
      SELECT run_id, tenant_id,
        COALESCE(json_extract(metadata,'$.heartbeat.rosterId'), json_extract(metadata,'$.schedule.rosterId'),
                 json_extract(metadata,'$.kanban.rosterId'),    json_extract(metadata,'$.approval.rosterId')),
        COALESCE(json_extract(metadata,'$.heartbeat.agentId'),  json_extract(metadata,'$.schedule.agentId'),
                 json_extract(metadata,'$.kanban.agentId'),     json_extract(metadata,'$.approval.agentId')),
        CASE
          WHEN json_extract(metadata,'$.heartbeat.rosterId') IS NOT NULL THEN 'heartbeat'
          WHEN json_extract(metadata,'$.schedule.rosterId')  IS NOT NULL THEN 'schedule'
          WHEN json_extract(metadata,'$.kanban.rosterId')    IS NOT NULL THEN 'kanban'
          ELSE 'approval'
        END,
        created_at
      FROM runs
      -- json_valid guards json_extract (sqlite raises on malformed JSON; AND
      -- short-circuits so json_extract only runs on valid-JSON rows). In practice
      -- metadata is always JSON.stringify output, but stay defensive.
      WHERE json_valid(metadata)
        AND COALESCE(json_extract(metadata,'$.heartbeat.rosterId'), json_extract(metadata,'$.schedule.rosterId'),
                     json_extract(metadata,'$.kanban.rosterId'),    json_extract(metadata,'$.approval.rosterId')) IS NOT NULL;
    `);
  },
  22: (db) => {
    // Windowed run-budget counter for the autonomous daemons (scheduler +
    // heartbeat). One row per (tenant, time-window) bucket; an atomic
    // upsert-increment makes the ceiling multi-instance-safe so self-firing
    // autonomy can't run away on cost. Stale buckets are harmless (a fixed
    // integer per past window) and pruned best-effort by the budget service.
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_budget (
        bucket TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_run_budget_window ON run_budget (window_start);
    `);
  },
  23: (db) => {
    // FORWARD-FIX for the RFC 0056 annotations table — see postgres mig 20.
    // annotations was declared in v1, but a DB initialized before that
    // declaration landed never re-runs v1 (forward-only migrations), so it can
    // be missing on a long-lived DB. Idempotent; a no-op on fresh DBs.
    db.exec(`
      CREATE TABLE IF NOT EXISTS annotations (
        annotation_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_annotations_run
        ON annotations (run_id, created_at);
    `);
  },
  24: (db) => {
    // RFC 0093 §A.3 — webhook subscriptions are tenant-scoped end-to-end.
    // `tenant_id` is the tenant established at registration (the membership
    // gate in routes/webhooks.ts); list/delete and the delivery fanout all
    // filter on it. Pre-existing rows (registered before this migration)
    // migrate to the 'default' tenant — the tenant every pre-RFC registration
    // actually ran under (tenantOf() fallback). Mirrors postgres mig 21.
    //
    // Defensive ADD COLUMN (mig-23 forward-fix convention): a DB whose
    // __schema_version was pinned forward synthetically (the migration unit
    // tests) may lack the v1 tables entirely, and sqlite's ALTER on a missing
    // table aborts the whole forward run. Real long-lived DBs always have the
    // table (declared in v1).
    if (addColumnIfTableExists(db, 'webhooks', 'tenant_id', 'TEXT')) {
      db.exec(`
        UPDATE webhooks SET tenant_id = 'default' WHERE tenant_id IS NULL;
        CREATE INDEX IF NOT EXISTS idx_webhooks_tenant ON webhooks (tenant_id);
      `);
    }
  },
  25: (db) => {
    // RFC 0093 §B.1 — interrupt signed-token expiry. Minted at creation by
    // the suspend manager (default 30 min via OPENWOP_INTERRUPT_TOKEN_TTL_SEC,
    // capped at the interrupt's own timeoutMs deadline when one exists); the
    // signed-token endpoints refuse an expired token with 410
    // interrupt_expired. Pre-existing rows keep NULL (treated as
    // non-expiring — their 30-minute recommended window predates the
    // migration and retroactively expiring them would orphan live demo
    // suspensions). Mirrors postgres mig 22.
    addColumnIfTableExists(db, 'interrupts', 'expires_at', 'TEXT');
  },
  26: (db) => {
    // ADR 0050 — per-recipient notification targeting. `recipient_user_id`
    // NULL = broadcast (tenant-wide, the pre-0050 behavior every existing row
    // keeps); non-NULL = addressed to that one user. The inbox query returns
    // rows where recipient_user_id = me OR recipient_user_id IS NULL. Mirrors
    // postgres mig 23.
    if (addColumnIfTableExists(db, 'notifications', 'recipient_user_id', 'TEXT')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_notifications_tenant_recipient
          ON notifications (tenant_id, recipient_user_id, created_at DESC);
      `);
    }
    // ADR 0050 Phase 3 — role-addressed broadcast: a null-recipient row with a
    // recipient_role is visible only to tenant members holding that role.
    addColumnIfTableExists(db, 'notifications', 'recipient_role', 'TEXT');
  },
  27: (db) => {
    // ADR 0050 — push subscriptions record their owning user so an addressed
    // notification pushes only to that user's devices. Legacy rows keep NULL
    // (broadcast-only — a null owner can't be safely matched). Mirrors
    // postgres mig 24.
    if (addColumnIfTableExists(db, 'push_subscriptions', 'user_id', 'TEXT')) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_push_subs_tenant_user
          ON push_subscriptions (tenant_id, user_id);
      `);
    }
  },
  28: (db) => {
    // ADR 0052 §D4/§D5 — app-tier metadata, sibling to __schema_version. Records
    // the running app version (fresh-vs-upgrade detection) and the applied
    // app-migration counter (§D5 runner). A generic key/value store, distinct
    // from the schema-version axis. Mirrors postgres mig 25.
    db.exec(`
      CREATE TABLE IF NOT EXISTS __app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  },
  29: (db) => {
    // ADR 0102 Phase 2 — per-message author for the edit-authz gate. Nullable +
    // additive; existing rows get a null author (⇒ owner-writable). Mirrors
    // postgres mig 26.
    addColumnIfTableExists(db, 'chat_messages', 'author_subject', 'TEXT');
  },
  30: (db) => {
    // ADR 0106 — per-org daily media-generation usage (TTS chars + STT bytes) for
    // the media cost-governance budget. Mirrors managed_provider_usage (mig 4):
    // tenant = workspace = org at root (ADR 0015). `date` is the UTC calendar day
    // in YYYY-MM-DD form. Mirrors postgres mig 27.
    db.exec(`
      CREATE TABLE IF NOT EXISTS media_provider_usage (
        tenant_id TEXT NOT NULL,
        date TEXT NOT NULL,
        tts_chars INTEGER NOT NULL DEFAULT 0,
        stt_bytes INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, date)
      );
    `);
  },
  31: (db) => {
    // ADR 0050 Phase 3 (drift repair) — re-apply the role-addressed notification
    // column. It was originally appended INSIDE mig 26, so a DB that recorded v26
    // before that line was added never got it and the forward-only migrator never
    // re-runs 26. A NEW version applies it everywhere; addColumnIfTableExists is a
    // no-op when the column is already present. Mirrors postgres mig 28.
    addColumnIfTableExists(db, 'notifications', 'recipient_role', 'TEXT');
  },
  32: (db) => {
    // ADR 0151 — title provenance for conversation auto-titling. Nullable +
    // additive; existing rows keep NULL (⇒ treated as 'default', still auto-
    // titleable). 'auto' = LLM-titled (don't re-run), 'user' = manual rename
    // (never overwrite). Mirrors postgres mig 29.
    addColumnIfTableExists(db, 'chat_sessions', 'title_source', 'TEXT');
  },
  33: (db) => {
    // ADR 0178 — per-org daily BYOK LLM chat token usage (input + output tokens),
    // keyed by provider, for the BYOK chat spend-governance budget. Mirrors
    // managed_provider_usage (mig 4) / media_provider_usage (mig 30): tenant =
    // workspace = org at root (ADR 0015). `date_utc` is the UTC calendar day in
    // YYYY-MM-DD form. Mirrors postgres mig 30.
    db.exec(`
      CREATE TABLE IF NOT EXISTS byok_chat_usage (
        tenant_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        date_utc TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant_id, provider_id, date_utc)
      );
    `);
  },
  34: (db) => {
    // ADR 0369 — index for the runs-reference probe (`hasRunForWorkflow`):
    // the workflow DELETE guard + promote gate look runs up by workflow_id.
    // Mirrors postgres mig 32.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_runs_workflow ON runs (workflow_id);
    `);
  },
  35: (db) => {
    // ADR 0371 — run retention (mirrors postgres mig 33): removal_at +
    // partial index + the 7-day graced backfill for pre-policy terminal runs.
    addColumnIfTableExists(db, 'runs', 'removal_at', 'TEXT');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_removal ON runs (removal_at) WHERE removal_at IS NOT NULL;`);
    db.exec(`
      UPDATE runs SET removal_at = datetime('now', '+7 days')
      WHERE removal_at IS NULL AND status IN ('completed', 'failed', 'cancelled');
    `);
  },
  36: (db) => {
    // ADR 0379 P2 (PR-A) — user_agents PK becomes COMPOSITE (tenant_id,
    // agent_id): the prerequisite for persona-scoped ids (`user.<slug>`), and
    // the structural fold-collision mechanism (two tenants' same-persona rows
    // now share a per-tenant key, so the adopt fold's tenant move collides
    // instead of duplicating). sqlite can't ALTER a PK → table rebuild.
    // Mirrors postgres mig 34.
    // Grade-pass hardening (same DDL, atomic + re-runnable — NOT a semantic
    // edit of a shipped migration): better-sqlite3 exec() auto-commits each
    // statement, so a crash mid-rebuild used to strand a half-migrated DB that
    // wedged every subsequent boot ("user_agents_v2 already exists" — or no
    // user_agents at all in the crash-after-DROP window). BEGIN/COMMIT makes
    // the rebuild all-or-nothing; the DROP IF EXISTS makes a retry clean even
    // against a DB wedged by the pre-hardening code.
    db.exec(`
      BEGIN;
      DROP TABLE IF EXISTS user_agents_v2;
      CREATE TABLE user_agents_v2 (
        agent_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        persona TEXT NOT NULL,
        label TEXT,
        description TEXT,
        model_class TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        tool_allowlist TEXT NOT NULL DEFAULT '[]',
        memory_scratchpad INTEGER NOT NULL DEFAULT 0,
        memory_conversation INTEGER NOT NULL DEFAULT 0,
        memory_long_term INTEGER NOT NULL DEFAULT 0,
        confidence_threshold REAL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, agent_id)
      );
      INSERT INTO user_agents_v2
        SELECT agent_id, tenant_id, persona, label, description, model_class,
               system_prompt, tool_allowlist, memory_scratchpad,
               memory_conversation, memory_long_term, confidence_threshold,
               created_at
        FROM user_agents;
      DROP TABLE user_agents;
      ALTER TABLE user_agents_v2 RENAME TO user_agents;
      CREATE INDEX IF NOT EXISTS idx_user_agents_tenant
        ON user_agents (tenant_id, created_at DESC);
      COMMIT;
    `);
  },
  37: (db) => {
    // ADR 0549 P0 — the HTTP idempotency ledger, keyed (tenant_id, endpoint_id,
    // idempotency_key). Mirrors postgres mig 35.
    //
    // This is a NEW table, not an ALTER of `idempotency`. The old table keeps
    // serving the daemons' fire-once mutex and is deliberately NOT dropped
    // (ADR 0549 CORRECTION 4) — the two lanes are separate concepts with
    // incompatible failure semantics, and separating them is what makes a
    // caller-supplied key structurally unable to collide with a
    // host-generated one.
    //
    // No backfill. A raw legacy key cannot be attributed to a tenant after the
    // fact, and guessing an owner is the very defect being fixed. The
    // consequence is real and accepted: an HTTP key in flight across the
    // deploy loses its cache, so a client retrying mid-deploy creates a second
    // run instead of replaying the first.
    //
    // The lease/state columns are created here even though P0 does not yet
    // drive them, so that P1 turns on behavior without a second table rebuild.
    // `state` is CHECKed rather than free text — an unknown state must be a
    // write error, not a row nobody can interpret.
    db.exec(`
      CREATE TABLE IF NOT EXISTS idempotent_response (
        tenant_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_digest TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending'
          CHECK (state IN ('pending', 'completed', 'released')),
        claim_token TEXT,
        claim_expires_at TEXT,
        response_status INTEGER,
        response_body TEXT,
        run_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, endpoint_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_idempotent_response_age
        ON idempotent_response (created_at);
    `);
  },
  38: (db) => {
    // ADR 0551 P0 — the RFC 0059 agent workspace becomes DURABLE. Mirrors
    // postgres mig 36.
    //
    // Until now the workspace lived in a module-scope `Map`
    // (`host/workspaceStore.ts`), so it died on every process restart and was
    // invisible to a second instance — while `spec/v1/agent-workspace.md` §9
    // requires that "a run replayed on another host MUST observe the same
    // workspace snapshot". A process-local Map fails that even single-instance,
    // because the guarantee is about portability across hosts.
    //
    // Identity is the RFC 0048 owner triple plus the path. All three key
    // columns are NOT NULL: SQLite otherwise permits NULLs in a PRIMARY KEY and
    // treats multiple NULL rows as non-conflicting, which would silently break
    // the If-Match compare-and-set on this adapter while Postgres rejected the
    // same insert.
    db.exec(`
      CREATE TABLE IF NOT EXISTS workspace_files (
        tenant_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        content_type TEXT NOT NULL,
        version INTEGER NOT NULL,
        etag TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (tenant_id, workspace_id, path)
      );
      CREATE INDEX IF NOT EXISTS idx_workspace_files_owner
        ON workspace_files (tenant_id, workspace_id, path);
    `);
  },
  39: (db) => {
    // ADR 0549 P3 — RFC 0150 §B: the Layer-2 invocation log is keyed on the
    // LOGICAL EFFECT IDENTITY, so the column says so. Mirrors postgres mig 37.
    //
    // A pure RENAME, not a rebuild. `provider_key` held a bare hash of the
    // provider request; `invocation_id` holds the §B v2 identity
    // `base64url(sha256("openwop:activity:v2" ‖ tenant ‖ run ‖ node ‖ ordinal ‖
    // providerKey))`, which subsumes it. Renaming preserves every existing row
    // and the primary key, which is what makes pre-P3 records still RESOLVABLE:
    // the executor recomputes the retired v1 provider key on a v2 miss and
    // reads the same row through the same PK (`spec/v1/replay.md` §E
    // dual-read). A DROP-and-recreate would have silently invalidated every
    // in-flight run's cache and re-fired its provider calls.
    //
    // `attempt` deliberately STAYS. §B retired it from the IDENTITY, not from
    // the record: the spec keeps it as telemetry, and ADR 0326 P3a's replay
    // fidelity needs the per-attempt outcome sequence.
    const hasLegacyColumn = db
      .prepare(`SELECT 1 AS present FROM pragma_table_info('invocation_log') WHERE name = 'provider_key'`)
      .get();
    if (hasLegacyColumn) {
      db.exec(`ALTER TABLE invocation_log RENAME COLUMN provider_key TO invocation_id;`);
    }
  },
  40: (db) => {
    // ADR 0551 P1 — the durable dispatch outbox. Mirrors postgres mig 38.
    //
    // Accepted work used to be handed off by `setImmediate(executeRun)`, which
    // is process memory: a Cloud Run instance recycled between the `201` and
    // that callback left a run `pending` with nothing durable recording that
    // anyone meant to start it. This row IS that record, written in the same
    // transaction as the run.
    //
    // `run_id` is the PRIMARY KEY, not a plain column: the ADR keys the intent
    // by run, and a PK makes a second append for one run a write error rather
    // than a second delivery.
    //
    // No backfill. Runs that predate this migration have no outbox row and
    // never will; they keep the recovery story they were created under (the
    // orphan sweeper). Synthesising rows for them would enqueue a re-dispatch
    // of every historical pending run at deploy time — a stampede in exchange
    // for nothing, since the sweeper already covers them.
    //
    // `status` is CHECKed rather than free text (the mig-37 idempotent_response
    // reasoning): an unknown state must be a write error, not a row nobody can
    // interpret. There is no 'dispatched' state — a discharged intent is
    // DELETED, so the queue is self-bounding.
    db.exec(`
      CREATE TABLE IF NOT EXISTS dispatch_outbox (
        run_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'dead')),
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        claimed_by TEXT,
        claim_expires_at INTEGER,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dispatch_outbox_due
        ON dispatch_outbox (status, next_attempt_at);
    `);
  },
  41: (db) => {
    // PR #3409 review fold-in — `listAudit` gained an exact-match `resource`
    // pushdown (the twin-recall consent reader + replay guard were both
    // newest-N-then-filter over a host-global window: the reader truncated a
    // subject's own history behind unrelated rows, and the guard failed OPEN
    // past its window). This index serves the per-subject read newest-first.
    // Partial (resource IS NOT NULL): most audit rows carry no resource and a
    // NULL never matches the exact-match pushdown. Mirrors postgres mig 39.
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_audit_resource_ts
        ON audit_log (resource, timestamp DESC)
        WHERE resource IS NOT NULL;
    `);
  },
  42: (db) => {
    // ADR 0591 P1 — the durable effect ESCAPE ledger (RFC 0158 §C.7 /
    // §Conformance:160). Mirrors postgres mig 40.
    //
    // WHY A SECOND TABLE RATHER THAN COUNTING `invocation_log`. That table is
    // the dedup/replay MEMO, and its `INSERT OR REPLACE` over a PK containing
    // `attempt` is correct for that job. But `attempt` is a constant (the
    // executor's 1-based one-shot stub, `executor.ts:990`), so a second escape
    // of the same identity REPLACES the first row instead of adding one.
    // MEASURED against this exact schema: two writes at `('r1','effect',1,
    // 'ord0')` → ONE row, surviving result `'second'`. A `COUNT(*)` over it
    // therefore returns 1 whether dedup works or is entirely broken — an
    // instrument whose PASS is ambiguous does not witness the property, it
    // certifies its absence. Conflating "memoize the result" with "count the
    // escapes" is what made that count look usable.
    //
    // THE DISCRIMINATOR IS A SURROGATE KEY, and the first draft of this
    // migration got that wrong in a way worth recording, because the wrong
    // version failed precisely in the scenario the table exists to witness.
    //
    // That draft keyed on `(run_id, node_id, invocation_id, escape_seq)` with
    // `escape_seq` supplied by the caller. Any caller-supplied sequence is
    // PROCESS-LOCAL — it restarts at 0 in a resumed process. RFC 0158 §C.7 is
    // driven by killing the host mid-run, so the resumed process re-appends the
    // same identity at seq 0 and hits the pre-kill row. MEASURED against that
    // draft:
    //
    //   process A: append(r/n/ord0, seq 0)   → 1 row
    //   process B: append(r/n/ord0, seq 0)   → UNIQUE constraint failed …
    //                                          count STAYS 1
    //
    // Both halves are disqualifying. Unswallowed, it throws on the ALLOW branch
    // of `assertEffectAllowed` — a durability instrument that breaks the
    // production egress path. Swallowed, the count stays 1, which is the exact
    // `invocation_log` collapse this table was built to escape, reintroduced by
    // its replacement. Deriving the sequence from the table instead (max+1)
    // only trades it for a read-then-write race.
    //
    // So the ledger does not name the escape at all: the row id is generated,
    // every append is unconditionally a new row, and no two appends can ever
    // address the same one. The identity columns are an INDEX, never a key.
    // (Revised before this migration ever ran outside its own test — mig 42 has
    // shipped nowhere, so it is corrected in place rather than stacked on.)
    db.exec(`
      CREATE TABLE IF NOT EXISTS effect_escape_ledger (
        escape_id INTEGER PRIMARY KEY AUTOINCREMENT,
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

  43: (db) => {
    // ADR 0618 — the Layer-2 atomic claim (`idempotency.md` §"Concurrent
    // duplicates (Layer 2)"). A SEPARATE table from `invocation_log` on purpose:
    // the log's PK carries `attempt` and its writer is `INSERT OR REPLACE`, so it
    // can neither key on the retry-stable identity nor report a conflict. This
    // one is keyed exactly on the identity and is only ever inserted-if-absent.
    db.exec(`
      CREATE TABLE IF NOT EXISTS invocation_claim (
        run_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        invocation_id TEXT NOT NULL,
        claimed_at INTEGER NOT NULL,
        PRIMARY KEY (run_id, node_id, invocation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_invocation_claim_run ON invocation_claim(run_id);
    `);
  },
  44: (db) => {
    // v2 charter Phase 4 (P4-C) — THE ERA KEY.
    // `spec/v2/core/persistence.md` §"The era key": `eventLogSchemaVersion` is a
    // per-run key naming the vocabulary its event log is written in. `3` is the
    // v2 era; a run this host creates from here on is stamped `3` at the storage
    // seat (`storage/eventEraAdapter.ts`), which is the ONLY writer of it.
    //
    // NULLABLE WITH NO BACKFILL, DELIBERATELY. Every row that predates this
    // migration keeps a NULL and reads as era `2` (the v1 era) under the
    // absent-⇒-`2` rule. persistence.md is explicit that "absent stays era 2
    // forever; it is never backfilled" and that a host "MUST NOT rewrite
    // historical rows to add an explicit 2" — so there is no UPDATE here, and
    // there must never be one. The snapshot's required `eventLogSchemaVersion`
    // is SYNTHESIZED as `2` for those runs at read time; a missing stored era is
    // not a read error.
    //
    // `ALTER TABLE ... ADD COLUMN` with no default rewrites no rows in sqlite,
    // so this is O(1) on a large `runs` table.
    addColumnIfTableExists(db, 'runs', 'event_log_schema_version', 'INTEGER');
  },
  45: (db) => {
    // v2 charter Phase 4 (P4-D) — THE SUBSCRIBER'S CONTRACT MAJOR.
    // `versioning.md` §5 + `identity.md` §5: under major 2 a runId is the
    // tenant-bound `<tenantId>/<opaque>` projection, and `run-event.schema.json`
    // binds `runId` to that grammar by `$ref` — so the run event nested in a v2
    // webhook delivery is non-conformant carrying a bare uuid.
    //
    // A delivery is an EMISSION, not a response: there is no request header to
    // negotiate from when the worker POSTs. So the contract is stamped on the
    // SUBSCRIPTION at registration and read at fanout.
    //
    // NULLABLE WITH NO BACKFILL, and here the default is the safety property.
    // NULL reads as major 1 (`rowToWebhook`), so every subscription registered
    // before this column existed keeps receiving the bare id it has always
    // received. Projecting unconditionally would silently rewrite the
    // identifiers live v1 subscribers correlate on — the same defect this fixes
    // (an id the receiver cannot match), aimed at the other set of receivers.
    addColumnIfTableExists(db, 'webhooks', 'protocol_major', 'INTEGER');
  },
  46: (db) => {
    // RFC 0187 §A.1 — persist the exact tenant-bound id emitted in the
    // webhook header. NULL means the pre-RFC/major-1 raw subscription id.
    addColumnIfTableExists(db, 'webhook_deliveries', 'wire_subscription_id', 'TEXT');
  },
  47: (db) => {
    // RFC 0201 / ADR 0747 — the Standard Webhooks companion scheme. All four
    // columns are NULLABLE WITH NO BACKFILL, and NULL is the compatibility
    // property: a NULL `signature_algorithms` reads as `["v1"]` (today's
    // behaviour, byte for byte — RFC 0201 §B.8), and the three rotation
    // columns are only ever written by `rotate-secret` on an opted-in row.
    // `previous_secret` holds the SAME at-rest form as `secret` (sealed when
    // KMS is configured) — rotation moves the ciphertext, it never opens it.
    addColumnIfTableExists(db, 'webhooks', 'signature_algorithms', 'TEXT');
    addColumnIfTableExists(db, 'webhooks', 'previous_secret', 'TEXT');
    addColumnIfTableExists(db, 'webhooks', 'previous_secret_expires_at', 'INTEGER');
    addColumnIfTableExists(db, 'webhooks', 'rotated_at', 'INTEGER');
  },
  48: (db) => {
    // RFC 0215 §A.3 / ADR 0752 P2 — the owning tenant on each delivery row
    // (mirrors postgres mig 46). NULLABLE WITH NO BACKFILL: a NULL row predates
    // the column, is not tenant-capped, and drains within minutes.
    addColumnIfTableExists(db, 'webhook_deliveries', 'tenant_id', 'TEXT');
  },
  49: (db) => {
    // RFC 0173 §C.2 — the idempotency key an attempt PRESENTED to its provider,
    // so `GET /runs/{runId}/effects` can report it as `providerKey` (mirrors
    // postgres mig 47). A new column rather than a revival of `provider_key`:
    // mig 39 renamed that column to `invocation_id`, and the invocation id is
    // the host's identity, not what crossed the wire. NULLABLE WITH NO
    // BACKFILL — a NULL row simply reports no `providerKey`, which the
    // projection schema allows, and no earlier row ever recorded one.
    addColumnIfTableExists(db, 'invocation_log', 'presented_key', 'TEXT');
  },
  50: (db) => {
    // ADR 0812 P3d — drop the subscriptions registered under the RETIRED major 1
    // (mirrors postgres mig 48; see it). NULL `protocol_major` reads as 1 (mig 45).
    // Pending deliveries go with the row, delivered/dead rows stay (WHD-16).
    const has = (t: string) => db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t);
    if (!has('webhooks')) return;
    db.transaction(() => {
      if (has('webhook_deliveries')) {
        db.exec(`DELETE FROM webhook_deliveries WHERE status = 'pending' AND subscription_id IN
          (SELECT subscription_id FROM webhooks WHERE protocol_major IS NULL OR protocol_major = 1);`);
      }
      db.exec(`DELETE FROM webhooks WHERE protocol_major IS NULL OR protocol_major = 1;`);
    })();
  },
  51: (db) => {
    // ADR 0987 D2 — the run's concurrency-admission scope (mirrors postgres mig
    // 49; see it). NULLABLE WITH NO BACKFILL; the index serves the per-key count
    // the run insert takes.
    addColumnIfTableExists(db, 'runs', 'admission_key', 'TEXT');
    const has = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runs'`).get();
    if (has) db.exec(`CREATE INDEX IF NOT EXISTS runs_admission_key_status_idx ON runs (admission_key, status);`);
  },
  52: (db) => {
    // ADR 1043 RELAY-LOG-RETENTION-1 — the delivery log's age-out (`pruneDeliveryLog`)
    // deletes by `at` across tenants; the (tenant_id, at) index cannot serve that.
    // Mirrors postgres mig 50.
    const has = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'messaging_delivery_log'`).get();
    if (has) db.exec(`CREATE INDEX IF NOT EXISTS idx_messaging_delivery_log_at ON messaging_delivery_log (at);`);
  },
  53: (db) => {
    // ADR 1114 (#5868) — the by-run lookup that retires a finished step's
    // requests. Mirrors postgres mig 51.
    const has = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notifications'`).get();
    if (has) db.exec(`CREATE INDEX IF NOT EXISTS idx_notifications_tenant_run_request ON notifications (tenant_id, run_id) WHERE interrupt_id IS NOT NULL;`);
  },
  54: (db) => {
    // ADR 1142 D7 (RFC 0260 §C) — the recipe-2 key of an LLM provider call,
    // `"<recipe>:<digest>"`, projected as `cacheKey` on GET /runs/{runId}/effects.
    // Mirrors postgres mig 52. NULLABLE WITH NO BACKFILL: a row recorded before,
    // or with the flag off, projects no `cacheKey`, which §C.3 reads as RFC 0041's recipe.
    addColumnIfTableExists(db, 'invocation_log', 'llm_cache_key', 'TEXT');
  },
  55: (db) => {
    // ADR 1165 — tenant keys on the audit log and the run's child tables, and
    // two duplicate indexes retired. Mirrors postgres mig 53; see it for why the
    // columns are nullable, why existing rows are filled in the background, and
    // why `audit_log` is exempt from tenant teardown.
    if (addColumnIfTableExists(db, 'audit_log', 'tenant_id', 'TEXT')) {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_audit_tenant_ts ON audit_log (tenant_id, timestamp DESC) WHERE tenant_id IS NOT NULL;`);
    }
    addColumnIfTableExists(db, 'events', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'interrupts', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'invocation_log', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'invocation_claim', 'tenant_id', 'TEXT');
    // `UNIQUE (run_id, sequence)` and the workspace_files PRIMARY KEY each
    // already have an automatic index on exactly these columns.
    db.exec(`DROP INDEX IF EXISTS idx_events_run_seq; DROP INDEX IF EXISTS idx_workspace_files_owner;`);
  },
  56: (db) => {
    // ADR 1180 P2 (DOC-2 expand) — the `host_ext_kv` descriptive columns.
    // Mirrors postgres mig 54; see it. Guarded per column (pragma table_info),
    // so re-running is a no-op. Existing rows keep NULLs (and `version` 0)
    // until their next write or the later backfill.
    if (!addColumnIfTableExists(db, 'host_ext_kv', 'ns', 'TEXT')) return;
    addColumnIfTableExists(db, 'host_ext_kv', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'host_ext_kv', 'version', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfTableExists(db, 'host_ext_kv', 'expires_at', 'TEXT');
    db.exec(`
      CREATE INDEX IF NOT EXISTS host_ext_kv_ns_tenant ON host_ext_kv (ns, tenant_id);
      CREATE INDEX IF NOT EXISTS host_ext_kv_expires_at ON host_ext_kv (expires_at) WHERE expires_at IS NOT NULL;
    `);
  },
  57: (db) => {
    // ADR 1186 (WS14 ANA-2) — the analytics event outbox. Mirrors postgres
    // mig 55; see it. Timestamps are ISO-8601 TEXT like every sqlite table;
    // `properties` is JSON TEXT.
    db.exec(`
      CREATE TABLE IF NOT EXISTS analytics_event_outbox (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        subject_ref TEXT NOT NULL,
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        source TEXT NOT NULL,
        properties TEXT NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        exported_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_analytics_outbox_unexported ON analytics_event_outbox (created_at) WHERE exported_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_analytics_outbox_tenant ON analytics_event_outbox (tenant_id, occurred_at);
    `);
  },
  58: () => {
    // ADR 1180 P7 (D5, DOC-10) — postgres mig 56 adds `host_ext_kv.v_json
    // JSONB`. SQLite deliberately adds NO column: its JSON functions
    // (json_extract, and expression indexes on them) read the TEXT `v`
    // directly, so a second TEXT copy would double every row's bytes and buy
    // nothing. This step exists so the two migration ladders stay in lockstep
    // (one step per expand phase); it changes nothing.
  },
  59: (db) => {
    // ADR 1202 (WS15 SEC-3) — `byok_tenant_secrets.expires_at`, ISO TEXT, NULL
    // = never expires. Mirrors postgres mig 57 (on `byok_secrets`, where the
    // tenant rows live there). EXPAND ONLY: every existing row reads NULL, so
    // nothing changes until OPENWOP_BYOK_ANON_PERSIST=on writes an anonymous
    // row. The index is the retention sweep's purge queue (full, like postgres
    // mig 57's; see why there).
    if (!addColumnIfTableExists(db, 'byok_tenant_secrets', 'expires_at', 'TEXT')) return;
    db.exec(`CREATE INDEX IF NOT EXISTS idx_byok_tenant_secrets_expires ON byok_tenant_secrets (expires_at);`);
  },
  60: (db) => {
    // ADR 1185 ISO-9 (Data A+ Wave 3 P6) — a nullable tenant key on the four
    // tables that had none. Mirrors postgres mig 58; see it for why there is no
    // default, no index and no inline backfill. SQLite's ADD COLUMN with no
    // default is a schema-only change. Guarded per column (pragma table_info),
    // so re-running is a no-op.
    addColumnIfTableExists(db, 'chat_messages', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'relay_outbound', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'effect_escape_ledger', 'tenant_id', 'TEXT');
    addColumnIfTableExists(db, 'run_budget', 'tenant_id', 'TEXT');
  },
  61: (db) => {
    // ADR 1200 SEC-7 finding — `messaging_routing_rules.workflow_id` becomes
    // NULLABLE. Mirrors postgres mig 59. Mig 11 created it `NOT NULL`, and mig
    // 15 then let a rule bind to an agent INSTEAD of a workflow (the route
    // enforces exactly one of the two). So every agent-only rule failed its
    // insert and `POST …/messaging/routing` answered 500. Found by the storage
    // contract suite. EXPAND ONLY: every existing row has a workflow_id and
    // keeps it; only the constraint goes.
    //
    // SQLite cannot drop a NOT NULL in place, so this is a table rebuild in the
    // mig 36 shape: one BEGIN/COMMIT (a crash leaves the old table whole), a
    // DROP IF EXISTS of the scratch table (a retry after a crash starts clean),
    // every column copied by name, the index recreated. Skipped when the table
    // is absent (synthetic forward-pinned DBs in the migration unit tests) or
    // the column is already nullable, so re-running is a no-op.
    const col = db
      .prepare(`SELECT "notnull" AS nn FROM pragma_table_info('messaging_routing_rules') WHERE name = 'workflow_id'`)
      .get() as { nn: number } | undefined;
    if (!col || col.nn === 0) return;
    db.exec(`
      BEGIN;
      DROP TABLE IF EXISTS messaging_routing_rules_v2;
      CREATE TABLE messaging_routing_rules_v2 (
        rule_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT,
        pattern TEXT NOT NULL,
        workflow_id TEXT,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        agent_id TEXT
      );
      INSERT INTO messaging_routing_rules_v2
        (rule_id, tenant_id, channel, pattern, workflow_id, priority, created_at, agent_id)
        SELECT rule_id, tenant_id, channel, pattern, workflow_id, priority, created_at, agent_id
        FROM messaging_routing_rules;
      DROP TABLE messaging_routing_rules;
      ALTER TABLE messaging_routing_rules_v2 RENAME TO messaging_routing_rules;
      CREATE INDEX IF NOT EXISTS idx_messaging_routing_tenant
        ON messaging_routing_rules (tenant_id, priority DESC);
      COMMIT;
    `);
  },
  62: (db) => {
    // ADR 1008 P1 — drop `envelope_correlations` (created by mig 5, indexed by
    // mig 6). Mirrors postgres mig 60 (a marker) and, in effect, postgres mig 61
    // (ADR 1008 P2, the drop there).
    //
    // ADR 1007 deleted the AI-envelope acceptor, the table's only writer, and
    // ADR 1008 P1 deleted its storage methods and its run-child cascade deletes
    // in the same release as this step. Production held 0 rows (measured
    // read-only on Postgres, 2026-12-19). SQLite drops it now rather than with
    // Postgres: one process owns the file, so no older binary is still running
    // against it when this step runs, and a table no code deletes from would
    // otherwise keep any pre-ADR-1007 row past its run's deletion and its
    // tenant's erasure. Dropping the table drops its index. IF EXISTS, so a
    // re-run (or a forward-pinned test database without mig 5) is a no-op.
    db.exec(`DROP TABLE IF EXISTS envelope_correlations;`);
  },
  63: () => {
    // ADR 1008 P2 — a deliberate NO-OP, the lockstep step for postgres mig 61
    // (ADR 1215 D9: a schema change adds a step to both ladders). Postgres mig
    // 61 drops `envelope_correlations`; SQLite already dropped it in mig 62.
  },
  64: (db) => {
    // ADR 1221 P2 — `host_ext_kv_ns_expires`, the class sweep's selection index
    // (`kvExpiredPage` / `kvCountExpired`). Mirrors postgres mig 62, and is a
    // full index for the same reason. IF NOT EXISTS, so a re-run is a no-op.
    db.exec(`CREATE INDEX IF NOT EXISTS host_ext_kv_ns_expires ON host_ext_kv (ns, expires_at);`);
  },
  65: (db) => {
    // Who registered a webhook (ADR 0755 correction 2026-12-23). NULLABLE WITH NO
    // BACKFILL: nothing recorded it before, and NULL reads as "unknown", which the
    // operations page shows to an admin. Mirrors postgres mig 63.
    addColumnIfTableExists(db, 'webhooks', 'created_by', 'TEXT');
  },
  66: (db) => {
    // ADR 1226 P5a — `idx_runs_completed`, for `listRunsCompletedBetween`.
    // Mirrors postgres mig 64. IF NOT EXISTS, so a re-run is a no-op.
    db.exec(`CREATE INDEX IF NOT EXISTS idx_runs_completed ON runs (completed_at, run_id);`);
  },
  67: (db) => {
    // ADR 1219 D3 (BLOB-10) — `media_bytes`. Mirrors postgres mig 65; raw bytes
    // in a BLOB. IF NOT EXISTS, so a re-run is a no-op.
    db.exec(`CREATE TABLE IF NOT EXISTS media_bytes (
      tenant_id TEXT NOT NULL,
      token TEXT NOT NULL,
      content BLOB NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, token)
    );`);
  },
  68: (db) => {
    // MSG-2 — a routing rule names a workflow or an agent. Mirrors postgres mig 66.
    // SQLite cannot add a CHECK in place, and a rebuild with one ABORTS the copy
    // (and with it the boot) on any existing row that breaks it. Two triggers give
    // Postgres's NOT VALID instead: inserts and updates are checked, existing rows
    // are left alone. IF NOT EXISTS, so a re-run is a no-op; skipped when the table
    // is absent (synthetic forward-pinned DBs in the migration unit tests). A later
    // rebuild of this table must recreate them.
    const t = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messaging_routing_rules'`).get();
    if (!t) return;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS messaging_routing_rules_target_ins BEFORE INSERT ON messaging_routing_rules
        WHEN NEW.workflow_id IS NULL AND NEW.agent_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: messaging_routing_rules_target'); END;
      CREATE TRIGGER IF NOT EXISTS messaging_routing_rules_target_upd BEFORE UPDATE OF workflow_id, agent_id ON messaging_routing_rules
        WHEN NEW.workflow_id IS NULL AND NEW.agent_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: messaging_routing_rules_target'); END;
    `);
  },
  69: () => {
    // No-op: the SQLite side of postgres mig 67 (MSG-2 VALIDATE). The mig 68
    // triggers check every insert and update, and SQLite has no "validated" state
    // for a trigger to reach. Kept so the two ladders stay in step (ADR 1215 D9).
  },
};

/** Highest defined migration — DERIVED from MIGRATIONS, never a hand-bumped cap
 *  (mirrors postgres schema.ts; prevents the "added a migration, forgot the cap →
 *  it never runs" drift that left `recipient_role` unapplied). */
export const LATEST_SCHEMA_VERSION = Math.max(...Object.keys(MIGRATIONS).map(Number));

/** Defensive ALTER for forward migrations (mig 24/25): adds `column` to
 *  `table` when the table exists and the column doesn't. Returns true when
 *  the table exists (so dependent backfill DDL can run). Synthetic
 *  forward-pinned DBs in the migration unit tests lack the v1 tables; real
 *  long-lived DBs always have them. */
function addColumnIfTableExists(db: Database, table: string, column: string, type: string): boolean {
  const tableExists = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  if (!tableExists) return false;
  const hasColumn = db
    .prepare(`SELECT 1 AS present FROM pragma_table_info(?) WHERE name = ?`)
    .get(table, column);
  if (!hasColumn) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type};`);
  }
  return true;
}

export function applyMigrations(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS __schema_version (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const row = db.prepare(`SELECT version FROM __schema_version WHERE id = 1`).get() as
    | { version: number }
    | undefined;
  const current = row?.version ?? 0;

  for (let v = current + 1; v <= LATEST_SCHEMA_VERSION; v++) {
    const migration = MIGRATIONS[v];
    if (!migration) {
      throw new Error(`Missing migration for schema version ${v}`);
    }
    migration(db);
    // ADR 1163 — stamp the version after EACH step, not once at the end, so a
    // crash between steps resumes at the first unapplied one instead of
    // re-running everything since the last boot. The step itself is not wrapped
    // in a transaction here: two steps open their own (`BEGIN` in the
    // user_agents rebuild, `db.transaction` in a later one) and SQLite cannot
    // nest a raw `BEGIN`. One process owns the file, so there is no second
    // runner to serialise against (the Postgres adapter takes an advisory lock).
    db.prepare(
      `INSERT INTO __schema_version (id, version, applied_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET version = excluded.version, applied_at = excluded.applied_at`,
    ).run(v, new Date().toISOString());
  }
}
