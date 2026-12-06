/**
 * Types for `rls-cost-bench.mjs` (ADR 1185 ISO-11), for the backend live test
 * that imports it under `tsc --noEmit`. The `pg` module is passed in, and typed
 * structurally here because `scripts/` cannot resolve `@types/pg`.
 */
export interface PgLike {
  Pool: new (config: object) => unknown;
  Client: new (config: object) => unknown;
}
export type Mode = 'bare' | 'txn' | 'rls' | 'shared' | 'shadow' | 'sess';
export type Workload = 'point' | 'list';
export const SCRATCH_DB_PREFIX: string;
export const SCHEMA_PREFIX: string;
export const APP_ROLE_PREFIX: string;
export const HOST_ROLE_PREFIX: string;
export const MODES: readonly Mode[];
export type RefusalCode = 'not_scratch_database' | 'not_superuser' | 'pglite';
export class RlsBenchRefusal extends Error {
  constructor(code: RefusalCode, message: string);
  readonly code: RefusalCode;
}
export interface RunNames { suffix: string; schema: string; appRole: string; hostRole: string }
export interface Shape { appDsn: string; rows: number; tenants: number; names: RunNames }
export type ProbeResult = { ok: true } | { ok: false; code: RefusalCode; reason: string };
export interface Cell {
  mode: Mode; workload: Workload; concurrency: number; poolMax: number; roundTrips: number;
  ops: number; opsPerSec: number;
  p50: number | null; p95: number | null; p99: number | null;
  holdP50: number | null; holdP95: number | null;
  errors: number; firstError: string | null; maxWaiting: number; maxTotal: number;
}
export interface ModelChecks {
  ownerIsQueryingRole: boolean;
  noTenantSeesZero: boolean;
  unfilteredSeesOnlyOwnTenant: boolean;
  crossTenantPointReadIsEmpty: boolean;
  crossTenantWriteRefused: boolean;
  localSettingEmptyAfterCommit: boolean;
  localSettingAfterCommitValue: string | null;
  noTenantAfterCommitSeesZero: boolean;
  sessionSettingLeaksAcrossCheckouts: boolean;
  hostRoleSeesAllRows: boolean;
  hostRoleEndsWithTransaction: boolean;
  sharedPolicyAdmitsHostGlobalRead: boolean;
  sharedPolicyRefusesHostGlobalWrite: boolean;
  ownerWithoutForceBypasses: boolean;
  shadowAdmitsUnscopedRead: boolean;
  shadowLogsUnscopedRows: boolean;
  shadowSilentForOwnTenant: boolean;
  shadowLogsCrossTenantRows: boolean;
  plans: Record<'rlsList' | 'rlsListPolicyOnly' | 'rlsPoint' | 'sharedList' | 'sharedListPolicyOnly' | 'shadowList' | 'shadowPoint', string[]>;
}
export function databaseName(dsn: string): string;
export function runNames(): RunNames;
export function probe(pg: PgLike, dsn: string, opts?: { allowAnyDatabase?: boolean }): Promise<ProbeResult>;
export function setup(pg: PgLike, dsn: string, opts?: { rows?: number; tenants?: number; nullFraction?: number; allowAnyDatabase?: boolean }): Promise<Shape>;
export function teardown(pg: PgLike, dsn: string, shape: Pick<Shape, 'names'>): Promise<void>;
export function runCell(pg: PgLike, appDsn: string, shape: Shape, opts: {
  mode: Mode; workload: Workload; concurrency: number; poolMax?: number;
  durationMs?: number; warmupMs?: number; connectionTimeoutMillis?: number;
}): Promise<Cell>;
export function roundTripFloor(pg: PgLike, appDsn: string, n?: number): Promise<{ p50: number | null; p95: number | null }>;
export function checkModel(pg: PgLike, adminDsn: string, shape: Shape): Promise<ModelChecks>;
