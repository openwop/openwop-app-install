/**
 * ADR 1169 P3 — client for the superadmin data catalog
 * (`GET /host/openwop-app/data-catalog`). The types mirror
 * `backend/typescript/src/host/dataCatalog.ts`.
 */
import { authedHeaders, config, fetchOpts } from './config.js';
import { readErrorCode, readErrorMessage } from './errorEnvelope.js';

export type RetentionClass =
  | { kind: 'permanent'; reason: string }
  | { kind: 'operational'; days: number }
  | { kind: 'event'; days: number }
  | { kind: 'scratch'; hours: number };

export type TenantKeying = 'id-prefix' | 'indexed' | 'field' | 'host-global';

export interface CollectionDeclaration {
  owner: string;
  description: string;
  tenantKey: TenantKeying;
  pii: string[];
  erasure: 'eraser' | 'not-subject-keyed' | 'tenant-only';
  retention: RetentionClass;
  references?: Array<{ field: string; target: string; onDelete: 'cascade' | 'unlink' | 'refuse' | 'keep' }>;
}

export interface DataCatalogEntry {
  namespace: string;
  declared: boolean;
  owner: string;
  indexed: boolean;
  declaration?: CollectionDeclaration;
}

export interface DataCatalog {
  version: 1;
  summary: { namespaces: number; declared: number; undeclared: number; withPii: number };
  entries: DataCatalogEntry[];
}

export class DataCatalogRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DataCatalogRequestError';
  }
}

export async function getDataCatalog(): Promise<DataCatalog> {
  const res = await fetch(`${config.baseUrl}/host/openwop-app/data-catalog`, fetchOpts({ headers: authedHeaders() }));
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    // grade-code UI-5 — the canonical envelope's `error` is a string CODE and the
    // text is top-level `message`; read both through the one envelope reader.
    try { const body: unknown = await res.json(); message = readErrorMessage(body) ?? readErrorCode(body) ?? message; } catch { /* keep the status line */ }
    throw new DataCatalogRequestError(res.status, message);
  }
  return (await res.json()) as DataCatalog;
}
