/**
 * ADR 1200 SEC-7 finding — an AGENT-ONLY messaging routing rule round-trips
 * through `POST …/messaging/routing` on BOTH storage backends.
 *
 * The route has always taken exactly one of `workflowId` / `agentId` (mutex in
 * `routes/messaging.ts`), and the agent binding came in as a later column
 * (sqlite mig 15 / postgres mig 13). But the table was created with
 * `workflow_id TEXT NOT NULL`, so every agent-only insert hit a NOT NULL
 * violation on SQLite and Postgres alike: the route answered 500 and an
 * agent-bound routing rule could not be created at all. Sqlite mig 61 /
 * postgres mig 59 make the column nullable.
 *
 * Harness: the REAL messaging routes and the REAL storage adapter (SQLite
 * `memory://`, and the Postgres adapter over pg-mem), mounted on a bare
 * express app with the error-envelope middleware. Only the workspace-admin
 * check (`authorizeManage`, RBAC that needs the whole app) is stubbed to
 * "allowed". The full-stack SQLite path is covered in
 * `messaging-relay-route.test.ts` ("routing rules"). `createApp` cannot boot
 * on pg-mem (its boot sweeps use SQL pg-mem cannot parse), hence this harness.
 *
 * Witness (2026-12-01): with the sqlite mig 61 body emptied the SQLite case
 * is red (500, NOT NULL constraint failed), and with the postgres mig 59 body
 * emptied the pg-mem case is red the same way.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import express from 'express';

const { pgMemAdapters } = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { newDb } = require('pg-mem') as typeof import('pg-mem');
  const adapters = newDb().adapters.createPg();
  // pg-mem cannot parse `LIKE … ESCAPE '\'` (see adr1190-secret-envelope-pgmem);
  // backslash is Postgres's default LIKE escape, so dropping it is the same query.
  const stripEscape = (sql: unknown): unknown => (typeof sql === 'string' ? sql.replace(/ ESCAPE '\\'/g, '') : sql);
  class Pool extends adapters.Pool {
    query(sql: unknown, ...rest: unknown[]): unknown {
      return super.query(stripEscape(sql), ...rest);
    }
  }
  return { pgMemAdapters: { ...adapters, Pool } };
});
vi.mock('pg', () => ({ default: pgMemAdapters, ...pgMemAdapters }));
vi.mock('../src/features/connections/routes.js', () => ({
  authorizeManage: async (): Promise<void> => {},
}));

import type { Storage } from '../src/storage/storage.js';
import type { Principal } from '../src/types.js';
import { openStorage } from '../src/storage/index.js';
import { openPostgresStorage } from '../src/storage/postgres/index.js';
import { registerMessagingRoutes } from '../src/routes/messaging.js';
import { errorEnvelopeMiddleware } from '../src/middleware/errorEnvelope.js';
import { applyMigrations } from '../src/storage/sqlite/schema.js';
import { legacyDbAtVersion } from './_legacyDbFixture.js';

interface RuleBody {
  ruleId?: string;
  workflowId?: string;
  agentId?: string;
  rules?: Array<{ ruleId: string; workflowId?: string; agentId?: string }>;
}

/** A wildcard operator, the same shape the dev-token bearer resolves to. */
const OPERATOR: Principal = { principalId: 'test-operator', tenants: ['*'], token: 'test' };

const BACKENDS: Array<{ name: string; open: () => Promise<Storage> }> = [
  { name: 'sqlite', open: () => openStorage('memory://') },
  { name: 'postgres (pg-mem)', open: () => openPostgresStorage('postgres://test/test') },
];

describe.each(BACKENDS)('messaging routing — agent-only rule on $name', ({ open }) => {
  let server: http.Server;
  let storage: Storage;
  let BASE = '';

  // One storage per backend: pg-mem shares one in-memory database across
  // opens, and re-running the migration ladder on it is not supported.
  beforeAll(async () => {
    storage = await open();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.principal = OPERATOR; next(); });
    registerMessagingRoutes(app, { storage });
    app.use(errorEnvelopeMiddleware());
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}/host/openwop-app/messaging`;
  }, 60_000);

  afterAll(async () => {
    await new Promise<void>((res) => server.close(() => res()));
    await storage.close().catch(() => {});
  });

  async function call(method: string, path: string, body?: unknown): Promise<{ status: number; body: RuleBody }> {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as RuleBody };
  }

  it('creates, lists, re-binds and deletes an agent-only rule beside a workflow rule', async () => {
    const agentRule = await call('POST', '/routing', { pattern: '*', agentId: 'core.openwop.agents.assistant', priority: 5 });
    expect(agentRule.status).toBe(201);
    expect(agentRule.body.agentId).toBe('core.openwop.agents.assistant');
    expect(agentRule.body).not.toHaveProperty('workflowId');

    const wfRule = await call('POST', '/routing', { pattern: 'support', workflowId: 'wf.support', priority: 1 });
    expect(wfRule.status).toBe(201);

    const rules = (await call('GET', '/routing')).body.rules ?? [];
    expect(rules).toHaveLength(2);
    // Higher priority first; the agent rule reads back with NO workflowId key
    // (a NULL column must not surface as `workflowId: null`).
    expect(rules[0]).toMatchObject({ ruleId: agentRule.body.ruleId, agentId: 'core.openwop.agents.assistant' });
    expect(rules[0]).not.toHaveProperty('workflowId');
    expect(rules[1]).toMatchObject({ workflowId: 'wf.support' });
    expect(rules[1]).not.toHaveProperty('agentId');

    // Re-binding the same ruleId from agent to workflow (upsert) clears the agent.
    const rebound = await call('POST', '/routing', { ruleId: agentRule.body.ruleId, pattern: '*', workflowId: 'wf.fallback', priority: 5 });
    expect(rebound.status).toBe(201);
    const after = (await call('GET', '/routing')).body.rules ?? [];
    const row = after.find((r) => r.ruleId === agentRule.body.ruleId);
    expect(row).toMatchObject({ workflowId: 'wf.fallback' });
    expect(row).not.toHaveProperty('agentId');

    expect((await call('DELETE', `/routing/${agentRule.body.ruleId}`)).status).toBe(200);
    expect((await call('GET', '/routing')).body.rules).toHaveLength(1);
  });

  it('still refuses a rule with neither, or both, bindings', async () => {
    expect((await call('POST', '/routing', { pattern: '*' })).status).toBe(400);
    expect((await call('POST', '/routing', { pattern: '*', workflowId: 'w', agentId: 'a' })).status).toBe(400);
  });
});

describe('sqlite mig 61 — the rebuild on an existing install', () => {
  /** A real DB rewound to v60, with the table put back in its pre-61 shape
   *  (mig 11's DDL, then mig 15's `agent_id`), so mig 61 has rows to carry. */
  function dbAtV60(): ReturnType<typeof legacyDbAtVersion> {
    const db = legacyDbAtVersion(60);
    db.exec(`
      DROP TABLE messaging_routing_rules;
      CREATE TABLE messaging_routing_rules (
        rule_id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        channel TEXT,
        pattern TEXT NOT NULL,
        workflow_id TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX idx_messaging_routing_tenant ON messaging_routing_rules (tenant_id, priority DESC);
      ALTER TABLE messaging_routing_rules ADD COLUMN agent_id TEXT;
      INSERT INTO messaging_routing_rules (rule_id, tenant_id, channel, pattern, workflow_id, priority, created_at)
        VALUES ('r1', 't1', 'signal', 'support', 'wf.support', 7, '2026-01-01T00:00:00Z');
    `);
    return db;
  }
  const notNull = (db: ReturnType<typeof legacyDbAtVersion>): number | undefined =>
    (db.prepare(`SELECT "notnull" AS nn FROM pragma_table_info('messaging_routing_rules') WHERE name = 'workflow_id'`).get() as { nn: number } | undefined)?.nn;

  it('keeps every row and the index, drops only the NOT NULL, and is a no-op on re-run', () => {
    const db = dbAtV60();
    expect(notNull(db)).toBe(1);

    applyMigrations(db);

    expect(notNull(db)).toBe(0);
    expect(db.prepare(`SELECT rule_id, tenant_id, channel, pattern, workflow_id, agent_id, priority, created_at FROM messaging_routing_rules`).all())
      .toEqual([{ rule_id: 'r1', tenant_id: 't1', channel: 'signal', pattern: 'support', workflow_id: 'wf.support', agent_id: null, priority: 7, created_at: '2026-01-01T00:00:00Z' }]);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_messaging_routing_tenant'`).get()).toBeTruthy();
    db.prepare(`INSERT INTO messaging_routing_rules (rule_id, tenant_id, pattern, agent_id, priority, created_at) VALUES ('r2', 't1', '*', 'a1', 1, '2026-01-02T00:00:00Z')`).run();

    // Re-running the step (a crash after COMMIT but before the version stamp) changes nothing.
    db.prepare(`UPDATE __schema_version SET version = 60 WHERE id = 1`).run();
    applyMigrations(db);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM messaging_routing_rules`).get()).toEqual({ n: 2 });
    db.close();
  });
});
